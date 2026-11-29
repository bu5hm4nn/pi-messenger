import { randomUUID } from "node:crypto";
import { closeSync, openSync, readSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const DISPATCH_HEARTBEAT_MS = 2_000;
const FRESH_MS = 12_000;
const latest = (dir) => join(dir, "crew-dispatcher.json");
const statusPath = (dir, id) => join(dir, `crew-dispatcher-${id}.json`);
const settingsPath = (dir, id) => join(dir, `crew-dispatcher-${id}-settings.json`);
const activityPath = (dir, id) => join(dir, `crew-dispatcher-${id}-activity.json`);
const validId = (id) => typeof id === "string" && /^[0-9a-f-]{36}$/.test(id);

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

export function beginDispatcher(dir, { sprint_id, generation }) {
	const previous = readRecord(latest(dir));
	const id = randomUUID();
	writeRecord(latest(dir), { id, sprint_id, generation });
	if (validId(previous?.id)) {
		for (const path of [statusPath(dir, previous.id), settingsPath(dir, previous.id), activityPath(dir, previous.id)]) {
			try { unlinkSync(path); } catch {}
		}
	}
	updateDispatcher(dir, id, "starting");
	return id;
}

export function updateDispatcher(dir, id, state, exitCode) {
	if (!validId(id) || readRecord(latest(dir))?.id !== id) return;
	writeRecord(statusPath(dir, id), { id, state, at: Date.now(), exitCode });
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

export function readDispatcher(dir, { sprint_id, generation }, now = Date.now()) {
	const marker = readRecord(latest(dir));
	if (!validId(marker?.id) || marker.sprint_id !== sprint_id || marker.generation !== generation) return undefined;
	const receipt = readRecord(statusPath(dir, marker.id));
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
