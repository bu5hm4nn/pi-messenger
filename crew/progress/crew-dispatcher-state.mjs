import { createHash, randomUUID } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const DISPATCH_HEARTBEAT_MS = 2_000;
const FRESH_MS = 12_000;
const RECORD_LIMIT_BYTES = 1024;
const latest = (dir) => join(dir, "crew-dispatcher.json");
const statusPath = (dir, id) => join(dir, `crew-dispatcher-${id}.json`);
const backendTicketPath = (dir, id) => join(dir, `crew-dispatcher-${id}-backend-ticket`);
const backendSpawnPath = (dir, id) => join(dir, `crew-dispatcher-${id}-backend-spawn.json`);
const settingsPath = (dir, id) => join(dir, `crew-dispatcher-${id}-settings.json`);
const activityPath = (dir, id) => join(dir, `crew-dispatcher-${id}-activity.json`);
const validId = (id) => typeof id === "string" && /^[0-9a-f-]{36}$/.test(id);
const observations = (dir, id) => join(dir, `crew-dispatcher-${id}-tasks`);
const isLive = (state) => state === "starting" || state === "active";

function clearObservations(dir, id) {
	try { rmSync(observations(dir, id), { recursive: true, force: true }); } catch {}
}

function readRecord(path) {
	let fd;
	try {
		fd = openSync(path, "r");
		const bytes = Buffer.alloc(RECORD_LIMIT_BYTES);
		const size = readSync(fd, bytes, 0, bytes.length);
		return size < bytes.length ? JSON.parse(bytes.toString("utf8", 0, size)) : undefined;
	} catch { return undefined; }
	finally { if (fd !== undefined) closeSync(fd); }
}

function writeRecord(path, value) {
	const stage = `${path}.${randomUUID()}.tmp`;
	try {
		writeFileSync(stage, JSON.stringify(value), { flag: "wx" });
		renameSync(stage, path);
	} finally { try { unlinkSync(stage); } catch {} }
}

export function dispatcherLaunchAdmission(dir, now) {
	try { lstatSync(latest(dir)); } catch (error) {
		return error.code === "ENOENT" ? "ready" : "unconfirmed";
	}
	const marker = readRecord(latest(dir));
	if (!validId(marker?.id)) return "unconfirmed";
	const receipt = readRecord(statusPath(dir, marker.id));
	now ??= Date.now();
	if (receipt?.id !== marker.id || !Number.isFinite(receipt.at) || receipt.at > now) return "unconfirmed";
	if (isLive(receipt.state)) return now - receipt.at <= FRESH_MS ? "live" : "unconfirmed";
	return ["exited", "failed", "stopped"].includes(receipt.state) ? "ready" : "unconfirmed";
}

export function isCurrentDispatcher(dir, id) {
	return validId(id) && readRecord(latest(dir))?.id === id;
}

function physicalBoard(dir) {
	try {
		const board = realpathSync(dir);
		const stat = lstatSync(board, { bigint: true });
		if (!stat.isDirectory()) return undefined;
		// Keep the path for local I/O, not in the bounded records. Device and
		// inode also distinguish replacement at the same canonical path.
		const boardFingerprint = createHash("sha256").update(board).digest("hex");
		return { board, boardFingerprint, device: String(stat.dev), inode: String(stat.ino) };
	} catch { /* Board identity is unavailable. */ }
}

function matchesBoard(record, physical) {
	return physical !== undefined && record?.boardFingerprint === physical.boardFingerprint
		&& record.device === physical.device && record.inode === physical.inode;
}

function matchesLaunch(record, { id, sprint_id, generation }) {
	return typeof sprint_id === "string" && Number.isInteger(generation)
		&& record?.id === id && record.sprint_id === sprint_id && record.generation === generation;
}

function isCurrentBackendLaunch(dir, launch) {
	const physical = physicalBoard(dir);
	return matchesBoard(launch, physical) && matchesLaunch(readRecord(latest(physical.board)), launch);
}

function backendRefusalRecord({ id, sprint_id, generation, boardFingerprint, device, inode }) {
	const proof = { id, sprint_id, generation, boardFingerprint, device, inode, state: "backend-exec-refused" };
	// The proof is larger than the ticket. Reserve room for it before admitting
	// the launch, and use the same exclusive byte limit as readRecord.
	if (Buffer.byteLength(JSON.stringify(proof)) >= RECORD_LIMIT_BYTES) {
		throw new Error("Crew dispatcher launch record is too large.");
	}
	return proof;
}

/** One observer may attempt the backend spawn. An incomplete claim is never retried. */
export function claimDispatcherBackendSpawn(dir, id) {
	if (!validId(id)) return undefined;
	const physical = physicalBoard(dir);
	if (!physical) return undefined;
	const { board } = physical;
	const ticket = backendTicketPath(board, id);
	const launch = readRecord(ticket);
	// Consume only the original board's pre-spawn token. A copied ticket or
	// changed marker cannot supply a new board or scope for the attempt.
	if (launch?.id !== id || !matchesBoard(launch, physical)
		|| !matchesLaunch(readRecord(latest(board)), launch)) return undefined;
	const receipt = readRecord(statusPath(board, id));
	if (receipt?.id !== id || receipt.state !== "starting") return undefined;
	const proof = backendRefusalRecord(launch);
	try { unlinkSync(ticket); }
	catch (error) {
		if (error.code === "ENOENT") return undefined;
		throw error;
	}
	if (!isCurrentBackendLaunch(dir, launch)) return undefined;
	return () => {
		if (!isCurrentBackendLaunch(dir, launch)) return;
		writeRecord(backendSpawnPath(board, id), proof);
	};
}

/** Only proves the observed backend never started for this attempt. It does not
 * prove cessation for any backend that started, or cover other launch paths. */
export function wasDispatcherBackendNeverStarted(dir, { sprint_id, generation }, id) {
	if (!validId(id) || typeof sprint_id !== "string" || !Number.isInteger(generation)) return false;
	const physical = physicalBoard(dir);
	if (!physical) return false;
	const { board } = physical;
	const proof = readRecord(backendSpawnPath(board, id));
	if (proof?.state !== "backend-exec-refused" || !matchesBoard(proof, physical)
		|| !matchesLaunch(proof, { id, sprint_id, generation })) return false;
	const receipt = readRecord(statusPath(board, id));
	if (receipt?.id !== id || receipt.state !== "failed" || receipt.exitCode !== undefined
		|| !Number.isFinite(receipt.at) || receipt.at > Date.now()) return false;
	try { lstatSync(backendTicketPath(board, id)); return false; }
	catch (error) { if (error.code !== "ENOENT") return false; }
	return isCurrentBackendLaunch(dir, proof);
}

export function beginDispatcher(dir, { sprint_id, generation }) {
	const physical = physicalBoard(dir);
	if (!physical) throw new Error("Could not verify the Crew dispatcher board directory.");
	const { board, ...binding } = physical;
	const id = randomUUID();
	const marker = { id, sprint_id, generation };
	const ticket = { ...marker, ...binding };
	backendRefusalRecord(ticket);
	const previous = readRecord(latest(board));
	writeRecord(latest(board), marker);
	if (validId(previous?.id)) {
		clearObservations(board, previous.id);
		for (const path of [statusPath(board, previous.id), backendTicketPath(board, previous.id), backendSpawnPath(board, previous.id), settingsPath(board, previous.id), activityPath(board, previous.id)]) {
			try { unlinkSync(path); } catch {}
		}
	}
	try { mkdirSync(observations(board, id)); } catch { /* Optional observation. */ }
	writeRecord(backendTicketPath(board, id), ticket);
	updateDispatcher(board, id, "starting");
	return id;
}

export function updateDispatcher(dir, id, state, exitCode) {
	if (!validId(id) || readRecord(latest(dir))?.id !== id) return;
	const previous = readRecord(statusPath(dir, id));
	if (previous && !isLive(previous.state)) return;
	writeRecord(statusPath(dir, id), { id, state, at: Date.now(), exitCode });
	if (!isLive(state)) clearObservations(dir, id);
}

/** One lease per observation, not per task, so concurrent reviewers cannot
 * overwrite or end each other. The dispatcher heartbeat alone proves no task
 * liveness. A separate lease also expires if its own process dies. */
export function observeDispatcherTask(dir, snapshot) {
	const { PI_MESSENGER_DISPATCHER_DIR: envDir, PI_MESSENGER_DISPATCHER_ID: launch } = process.env;
	if (!envDir || !validId(launch)) return () => {};
	try {
		if (resolve(envDir) !== resolve(dir) && realpathSync(envDir) !== realpathSync(dir)) return () => {};
	} catch { return () => {}; }
	const file = join(observations(dir, launch), `${randomUUID()}.json`);
	const clear = () => { try { unlinkSync(file); } catch {} };
	const refresh = () => {
		try {
			if (readRecord(latest(dir))?.id !== launch || !isLive(readRecord(statusPath(dir, launch))?.state)) return;
			const activity = snapshot();
			if (activity) writeRecord(file, { launch, at: Date.now(), activity });
			else clear();
		} catch { /* Display metadata must not interfere with dispatch. */ }
	};
	refresh();
	const timer = setInterval(refresh, DISPATCH_HEARTBEAT_MS);
	timer.unref();
	return () => { clearInterval(timer); clear(); };
}

export function readDispatcherTasks(dir, launch, now) {
	if (!validId(launch)) return [];
	const directory = observations(dir, launch);
	let files;
	try { files = readdirSync(directory); } catch { return []; }
	const leases = [];
	for (const name of files) {
		if (!name.endsWith(".json") || !validId(name.slice(0, -5))) continue;
		const record = readRecord(join(directory, name));
		if (record?.launch === launch) leases.push(record);
	}
	// Re-check after scanning so a replaced/exited launch cannot lend activity.
	// Sample the clock after reading the receipt: a heartbeat may have landed
	// during the scan. Explicit `now` still provides a fixed test snapshot.
	const receipt = readRecord(statusPath(dir, launch));
	const readAt = now ?? Date.now();
	const isFresh = (at) => Number.isFinite(at) && at <= readAt && readAt - at <= FRESH_MS;
	if (receipt?.id !== launch || receipt.state !== "active" || !isFresh(receipt.at)
		|| readRecord(latest(dir))?.id !== launch) return [];
	return leases.filter((record) => isFresh(record.at)).map((record) => record.activity);
}

export function recordDispatcherSettings(dir, id, model, thinking) {
	if (!validId(id) || readRecord(latest(dir))?.id !== id) return;
	writeRecord(settingsPath(dir, id), { id, model: model.slice(0, 200), thinking: thinking.slice(0, 24) });
}

export function recordDispatcherActivity(dir, id, activity) {
	if (!validId(id) || readRecord(latest(dir))?.id !== id) return;
	writeRecord(activityPath(dir, id), { id, activity });
}

function readActivity(dir, id) {
	const record = readRecord(activityPath(dir, id));
	return record?.id === id && ["idle", "turn", "waiting"].includes(record.activity)
		? { activity: record.activity } : {};
}

function readSettings(dir, id) {
	const record = readRecord(settingsPath(dir, id));
	return record?.id === id && typeof record.model === "string" && typeof record.thinking === "string"
		? { model: record.model, thinking: record.thinking } : {};
}

export function readDispatcher(dir, { sprint_id, generation }, now) {
	const marker = readRecord(latest(dir));
	if (!validId(marker?.id) || marker.sprint_id !== sprint_id || marker.generation !== generation) return undefined;
	const receipt = readRecord(statusPath(dir, marker.id));
	now ??= Date.now();
	if (receipt?.id !== marker.id || !Number.isFinite(receipt.at) || receipt.at > now) return { state: "unknown" };
	const settings = readSettings(dir, marker.id);
	switch (receipt.state) {
		case "starting":
		case "active": return now - receipt.at <= FRESH_MS
			? { state: receipt.state, ...settings, ...readActivity(dir, marker.id), ...(receipt.state === "active" ? { launchId: marker.id } : {}) }
			: { state: "unknown", ...settings };
		case "exited":
		case "stopped": return { state: receipt.state, ...settings };
		case "failed": return { state: "failed", exitCode: Number.isInteger(receipt.exitCode) ? receipt.exitCode : undefined, ...settings };
		default: return { state: "unknown" };
	}
}
