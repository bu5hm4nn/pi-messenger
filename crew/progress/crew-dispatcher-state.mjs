import { randomUUID } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const DISPATCH_HEARTBEAT_MS = 2_000;
const FRESH_MS = 12_000;
const latest = (dir) => join(dir, "crew-dispatcher.json");
const statusPath = (dir, id) => join(dir, `crew-dispatcher-${id}.json`);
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
		const bytes = Buffer.alloc(1024);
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

export function beginDispatcher(dir, { sprint_id, generation }) {
	const previous = readRecord(latest(dir));
	const id = randomUUID();
	writeRecord(latest(dir), { id, sprint_id, generation });
	if (validId(previous?.id)) {
		clearObservations(dir, previous.id);
		for (const path of [statusPath(dir, previous.id), settingsPath(dir, previous.id), activityPath(dir, previous.id)]) {
			try { unlinkSync(path); } catch {}
		}
	}
	try { mkdirSync(observations(dir, id)); } catch { /* Optional observation. */ }
	updateDispatcher(dir, id, "starting");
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
