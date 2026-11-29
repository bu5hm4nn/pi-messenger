import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test, vi } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { spawnObservedDispatcher } from "../../crew/progress/dispatcher.ts";
import observeDispatcher from "../../crew/progress/crew-dispatcher-observer.ts";
import { beginDispatcher, observeDispatcherTask, readDispatcher, readDispatcherTasks, recordDispatcherSettings, updateDispatcher } from "../../crew/progress/crew-dispatcher-state.mjs";

vi.mock("node:fs", async (importOriginal) => {
	const fs = await importOriginal<typeof import("node:fs")>();
	return { ...fs, readdirSync: vi.fn(fs.readdirSync) };
});

const scope = { sprint_id: "sprint-1", generation: 1 };
const observerPath = fileURLToPath(new URL("../../crew/progress/crew-dispatcher-process.mjs", import.meta.url));
const scratch: string[] = [];
afterEach(() => {
	vi.unstubAllEnvs();
	vi.useRealTimers();
	for (const dir of scratch.splice(0)) rmSync(dir, { force: true, recursive: true });
});

function board() {
	const root = mkdtempSync(join(tmpdir(), "crew-dispatcher-"));
	scratch.push(root);
	const messenger = join(root, ".pi", "messenger");
	const dir = join(messenger, "crew");
	mkdirSync(dir, { recursive: true });
	return { root, messenger, dir };
}

test("matches generation and latest launch; expired startup becomes unknown", () => {
	const { dir } = board();
	const previous = beginDispatcher(dir, scope);
	expect(readDispatcher(dir, scope)).toEqual({ state: "starting" });
	expect(readDispatcher(dir, { ...scope, generation: 2 })).toBeUndefined();
	expect(readDispatcher(dir, scope, Date.now() + 60_000)).toEqual({ state: "unknown" });
	const current = beginDispatcher(dir, scope);
	updateDispatcher(dir, current, "active");
	recordDispatcherSettings(dir, current, "provider/demo", "medium");
	updateDispatcher(dir, previous, "failed", 7);
	recordDispatcherSettings(dir, previous, "provider/stale", "high");
	expect(readDispatcher(dir, scope)).toEqual({ state: "active", model: "provider/demo", thinking: "medium", launchId: current });
});

test("a heartbeat that lands during the lease scan does not hide live work", async () => {
	const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
	vi.useFakeTimers();
	const { dir } = board();
	const id = beginDispatcher(dir, scope);
	updateDispatcher(dir, id, "active");
	vi.stubEnv("PI_MESSENGER_DISPATCHER_DIR", dir);
	vi.stubEnv("PI_MESSENGER_DISPATCHER_ID", id);
	const activity = { taskId: "task-1", kind: "review" };
	const stop = observeDispatcherTask(dir, () => activity);
	try {
		const start = Date.now();
		vi.mocked(readdirSync).mockImplementationOnce((...args) => {
			vi.setSystemTime(start + 1);
			updateDispatcher(dir, id, "active");
			return fs.readdirSync(...args);
		});
		expect(readDispatcherTasks(dir, id)).toEqual([activity]);
		// A fixed clock is still deterministic and rejects a future receipt.
		expect(readDispatcherTasks(dir, id, start)).toEqual([]);
	} finally { stop(); }
});

test("observes Pi turns, excluding the time the work tool waits for workers", () => {
	const { dir } = board();
	const id = beginDispatcher(dir, scope);
	updateDispatcher(dir, id, "active");
	vi.stubEnv("PI_MESSENGER_DISPATCHER_DIR", dir);
	vi.stubEnv("PI_MESSENGER_DISPATCHER_ID", id);
	const handlers = new Map<string, (event?: unknown, ctx?: unknown) => void>();
	const pi = { on: (name: string, fn: () => void) => handlers.set(name, fn) } as unknown as ExtensionAPI;
	observeDispatcher(pi);
	const activity = () => readDispatcher(dir, scope)?.activity;
	handlers.get("session_start")?.({}, { model: undefined });
	expect(activity()).toBe("idle");
	handlers.get("turn_start")?.();
	expect(activity()).toBe("turn");
	const work = { toolCallId: "1", toolName: "pi_messenger", args: { action: "work" } };
	handlers.get("tool_execution_start")?.(work);
	expect(activity()).toBe("waiting");
	handlers.get("tool_execution_end")?.({ ...work, toolCallId: "2" });
	expect(activity()).toBe("waiting");
	handlers.get("tool_execution_end")?.(work);
	expect(activity()).toBe("turn");
	handlers.get("turn_end")?.();
	expect(activity()).toBe("idle");
	updateDispatcher(dir, id, "exited", 0);
	expect(activity()).toBeUndefined();
});

test("relaunch refuses live and unconfirmed dispatchers unless quiescence has been confirmed for an unconfirmed receipt", async () => {
	const { root, dir } = board();
	const previous = beginDispatcher(dir, scope);
	const next = { ...scope, generation: 2 };
	const options = { cwd: root, boardDir: dir, identity: next, bin: process.execPath, args: ["-e", ""] };
	expect(() => spawnObservedDispatcher({ ...options, replaceUnconfirmedDispatcher: true })).toThrow(/already starting or active/);
	writeFileSync(join(dir, `crew-dispatcher-${previous}.json`), JSON.stringify({ id: previous, state: "active", at: Date.now() - 60_000 }));
	expect(() => spawnObservedDispatcher(options)).toThrow(/unconfirmed/);
	expect(readDispatcher(dir, scope)).toEqual({ state: "unknown" });
	expect(readDispatcher(dir, next)).toBeUndefined();

	spawnObservedDispatcher({ ...options, replaceUnconfirmedDispatcher: true });
	await vi.waitFor(() => expect(readDispatcher(dir, next)).toEqual({ state: "exited" }));
	expect(readDispatcher(dir, scope)).toBeUndefined();

	// A superseded observer that wakes up late must not execute its argv.
	const late = spawnSync(process.execPath, [observerPath, dir, previous, process.execPath, "-e", 'console.log("obsolete backend ran")'],
		{ encoding: "utf8", timeout: 2_000 });
	expect(late.status).toBe(1);
	expect(late.stderr).toContain("superseded");
	expect(late.stdout).not.toContain("obsolete backend ran");
});

test.runIf(process.platform !== "win32").each([143, 7])("forwarded TERM followed by numeric exit %s is classified by the matching signal only", async (code) => {
	const { root, dir } = board();
	const ready = join(root, "ready");
	const id = beginDispatcher(dir, scope);
	const observer = spawn(process.execPath, [observerPath, dir, id, process.execPath, "-e", `
		process.on("SIGTERM", () => process.exit(${code}));
		require("node:fs").writeFileSync(${JSON.stringify(ready)}, "");
		setTimeout(() => process.exit(99), 3_000);
	`], { cwd: root, stdio: "ignore" });
	const exited = once(observer, "exit");
	try {
		await vi.waitFor(() => expect(existsSync(ready)).toBe(true));
		observer.kill("SIGTERM");
		expect(await exited).toEqual([code, null]);
		expect(readDispatcher(dir, scope)).toEqual(code === 143 ? { state: "stopped" } : { state: "failed", exitCode: code });
	} finally {
		if (observer.exitCode === null) observer.kill("SIGTERM");
		await exited;
	}
});

test.runIf(process.platform !== "win32")("failed signal deliveries leave a spawned backend observed until actual exit", async () => {
	const { root, dir } = board();
	const ready = join(root, "ready");
	const finish = join(root, "finish");
	const id = beginDispatcher(dir, scope);
	const receiptPath = join(dir, `crew-dispatcher-${id}.json`);
	const heartbeat = () => JSON.parse(readFileSync(receiptPath, "utf8")).at;
	// Simulate Node's kill error paths without changing real process permissions.
	const preload = `import { ChildProcess } from "node:child_process";
		ChildProcess.prototype.kill = function (signal) {
			if (signal === "SIGHUP") throw new Error("kill ENOSYS");
			this.emit("error", Object.assign(new Error("kill EPERM"), { code: "EPERM" }));
			return false;
		};`;
	const observer = spawn(process.execPath, [`--import=data:text/javascript,${encodeURIComponent(preload)}`,
		observerPath, dir, id, process.execPath, "-e", `
		const { existsSync, writeFileSync } = require("node:fs");
		writeFileSync(${JSON.stringify(ready)}, "");
		setInterval(() => { if (existsSync(${JSON.stringify(finish)})) process.exit(143); }, 20).unref();
		setTimeout(() => process.exit(99), 6_000);
	`], { cwd: root, stdio: ["ignore", "ignore", "pipe"] });
	const exited = once(observer, "exit");
	let errors = "";
	observer.stderr.on("data", (chunk) => { errors += chunk; });
	try {
		await vi.waitFor(() => expect(existsSync(ready)).toBe(true));
		observer.kill("SIGTERM");
		await vi.waitFor(() => expect(errors.match(/kill EPERM/g)).toHaveLength(1));
		observer.kill("SIGTERM");
		await vi.waitFor(() => expect(errors.match(/kill EPERM/g)).toHaveLength(2));
		observer.kill("SIGHUP");
		await vi.waitFor(() => expect(errors).toContain("kill ENOSYS"));
		const at = heartbeat();
		expect(readDispatcher(dir, scope)?.state).toBe("active");
		expect(() => spawnObservedDispatcher({ cwd: root, boardDir: dir, identity: scope, bin: process.execPath,
			args: ["-e", ""], replaceUnconfirmedDispatcher: true })).toThrow(/already starting or active/);
		await vi.waitFor(() => expect(heartbeat()).toBeGreaterThan(at), { timeout: 3_000 });
		writeFileSync(finish, "");
		expect(await exited).toEqual([143, null]);
		expect(readDispatcher(dir, scope)).toEqual({ state: "failed", exitCode: 143 });
	} finally {
		writeFileSync(finish, "");
		await exited;
	}
}, 10_000);

test("relative board paths resolve against the project cwd, not the launcher cwd", async () => {
	const { root, dir } = board();
	expect(root).not.toBe(process.cwd());
	spawnObservedDispatcher({ cwd: root, boardDir: ".pi/messenger/crew", identity: scope, bin: process.execPath,
		args: ["-e", ""],
	});
	await vi.waitFor(() => expect(readDispatcher(dir, scope)).toEqual({ state: "exited" }));
});

test("a backend spawn error still produces a terminal failure", async () => {
	const { root, dir } = board();
	spawnObservedDispatcher({ cwd: root, boardDir: dir, identity: scope, bin: join(root, "nonexistent-backend"), args: [] });
	await vi.waitFor(() => expect(readDispatcher(dir, scope)).toEqual({ state: "failed", exitCode: undefined }));
});

test("detached dispatcher reports live process and a standalone numeric 143 as a failure", async () => {
	const { root, dir } = board();
	spawnObservedDispatcher({ cwd: root, boardDir: dir, identity: scope, bin: process.execPath,
		args: ["-e", "setTimeout(() => process.exit(143), 900)"],
	});
	expect(readDispatcher(dir, scope)).toEqual({ state: "starting" });
	await vi.waitFor(() => expect(readDispatcher(dir, scope)).toMatchObject({ state: "active" }));
	await vi.waitFor(() => expect(readDispatcher(dir, scope)).toEqual({ state: "failed", exitCode: 143 }), { timeout: 3000 });
});
