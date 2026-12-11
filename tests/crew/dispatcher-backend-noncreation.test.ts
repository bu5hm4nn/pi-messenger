import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { spawnObservedDispatcher } from "../../crew/progress/dispatcher.ts";
import { beginDispatcher, readDispatcher, updateDispatcher, wasDispatcherBackendNeverStarted } from "../../crew/progress/crew-dispatcher-state.mjs";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));

const scope = { sprint_id: "sprint-1", generation: 1 };
const bin = "inert-backend";
const signals = ["SIGTERM", "SIGINT", "SIGHUP"] as const;
const argv = process.argv;
const exitCode = process.exitCode;
const originalListeners = signals.map(signal => new Set(process.listeners(signal)));
let dir: string;
let child: EventEmitter;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "dispatcher-noncreation-"));
	child = Object.assign(new EventEmitter(), { unref: vi.fn() });
	vi.mocked(spawn).mockReset().mockReturnValue(child as ReturnType<typeof spawn>);
	vi.spyOn(console, "error").mockImplementation(() => {});
	vi.useFakeTimers();
});

afterEach(() => {
	for (const [i, signal] of signals.entries()) {
		for (const listener of process.listeners(signal)) {
			if (!originalListeners[i].has(listener)) process.removeListener(signal, listener);
		}
	}
	process.argv = argv;
	process.exitCode = exitCode;
	vi.useRealTimers();
	rmSync(dir, { recursive: true, force: true });
});

async function startObserver(id: string, board = dir) {
	vi.resetModules();
	process.argv = [process.execPath, "observer", board, id, bin];
	await import("../../crew/progress/crew-dispatcher-process.mjs");
}

const deniedExec = () => Object.assign(new Error("backend not found"), { syscall: `spawn ${bin}`, code: "ENOENT" });
const proofName = (id: string) => `crew-dispatcher-${id}-backend-spawn.json`;

test("a confirmed exec refusal is board- and attempt-bound and survives an observer/reader restart", async () => {
	const observer = Object.assign(new EventEmitter(), { unref: vi.fn() });
	vi.mocked(spawn).mockReturnValueOnce(observer as unknown as ReturnType<typeof spawn>);
	const id = spawnObservedDispatcher({ cwd: dir, boardDir: dir, identity: scope, bin, args: [] });
	expect(vi.mocked(spawn).mock.calls[0][1]).toEqual([expect.any(String), dir, id, bin]);
	expect(wasDispatcherBackendNeverStarted(dir, scope, id)).toBe(false);
	await startObserver(id);
	expect(spawn).toHaveBeenCalledTimes(2);
	child.emit("error", deniedExec());
	expect(readDispatcher(dir, scope)).toEqual({ state: "failed", exitCode: undefined });
	vi.resetModules();
	const { wasDispatcherBackendNeverStarted: afterRestart } = await import("../../crew/progress/crew-dispatcher-state.mjs");
	expect(afterRestart(dir, scope, id)).toBe(true);
	expect(afterRestart(dir, { ...scope, generation: 2 }, id)).toBe(false);
	expect(afterRestart(dir, scope, "00000000-0000-0000-0000-000000000000")).toBe(false);

	const other = mkdtempSync(join(tmpdir(), "dispatcher-other-board-"));
	try {
		for (const file of ["crew-dispatcher.json", proofName(id), `crew-dispatcher-${id}.json`]) {
			copyFileSync(join(dir, file), join(other, file));
		}
		expect(afterRestart(other, scope, id)).toBe(false);
	} finally { rmSync(other, { recursive: true, force: true }); }

	await startObserver(id);
	expect(spawn).toHaveBeenCalledTimes(2);
	beginDispatcher(dir, scope);
	expect(afterRestart(dir, scope, id)).toBe(false);
});

test("a valid long canonical board path does not block launch or refusal proof", async ({ skip }) => {
	let board = realpathSync(dir);
	while (Buffer.byteLength(board) < 860) {
		board = join(board, "x".repeat(Math.max(1, Math.min(120, 859 - Buffer.byteLength(board)))));
	}
	const probe = join(board, `${proofName("0".repeat(36))}.${"0".repeat(36)}.tmp`);
	try {
		mkdirSync(board, { recursive: true });
		writeFileSync(probe, "", { flag: "wx" });
		unlinkSync(probe);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENAMETOOLONG") { skip(); return; }
		throw error;
	}
	const longPathScope = { ...scope, sprint_id: "s".repeat(150) };
	const id = beginDispatcher(board, longPathScope);
	const { dev, ino } = lstatSync(board, { bigint: true });
	const legacyTicket = { id, ...longPathScope, board, device: String(dev), inode: String(ino) };
	expect(Buffer.byteLength(JSON.stringify(legacyTicket))).toBeGreaterThanOrEqual(1024);
	await startObserver(id, board);
	expect(spawn).toHaveBeenCalledOnce();
	child.emit("error", deniedExec());
	expect(readDispatcher(board, longPathScope)).toEqual({ state: "failed", exitCode: undefined });
	expect(wasDispatcherBackendNeverStarted(board, longPathScope, id)).toBe(true);
});

test("checks the serialized UTF-8 proof budget before changing launch state", async () => {
	const initial = beginDispatcher(dir, scope);
	await startObserver(initial);
	child.emit("error", deniedExec());
	const initialBytes = readFileSync(join(dir, proofName(initial))).length;
	const sprintBytes = 1023 - initialBytes + Buffer.byteLength(scope.sprint_id);
	const fitting = { ...scope, sprint_id: "é".repeat(Math.floor(sprintBytes / 2)) + "s".repeat(sprintBytes % 2) };
	const id = beginDispatcher(dir, fitting);
	await startObserver(id);
	expect(spawn).toHaveBeenCalledTimes(2);
	child.emit("error", deniedExec());
	expect(readFileSync(join(dir, proofName(id))).length).toBe(1023);
	expect(wasDispatcherBackendNeverStarted(dir, fitting, id)).toBe(true);

	expect(() => beginDispatcher(dir, { ...fitting, sprint_id: fitting.sprint_id + "s" })).toThrow(/too large/);
	expect(wasDispatcherBackendNeverStarted(dir, fitting, id)).toBe(true);
});

test("a rename cannot admit the same inode at a different canonical path", async () => {
	const board = join(dir, "board");
	const moved = join(dir, "moved");
	mkdirSync(board);
	const id = beginDispatcher(board, scope);
	renameSync(board, moved);
	await startObserver(id, moved);
	expect(spawn).not.toHaveBeenCalled();
	expect(wasDispatcherBackendNeverStarted(moved, scope, id)).toBe(false);
	renameSync(moved, board);
	await startObserver(id, board);
	expect(spawn).toHaveBeenCalledOnce();
	child.emit("error", deniedExec());
	expect(wasDispatcherBackendNeverStarted(board, scope, id)).toBe(true);
});

test.each(["retargeted alias", "replacement at the original path"])("copied pending state cannot admit a backend: %s", async (scenario) => {
	const board = join(dir, "board");
	const other = join(dir, "other");
	const alias = join(dir, "alias");
	mkdirSync(board);
	mkdirSync(other);
	symlinkSync(board, alias, "dir");
	const id = beginDispatcher(alias, scope);
	for (const file of ["crew-dispatcher.json", `crew-dispatcher-${id}.json`, `crew-dispatcher-${id}-backend-ticket`]) {
		copyFileSync(join(board, file), join(other, file));
	}
	const moved = join(dir, "original");
	if (scenario === "retargeted alias") {
		unlinkSync(alias);
		symlinkSync(other, alias, "dir");
	} else {
		renameSync(board, moved);
		renameSync(other, board);
	}

	await startObserver(id, alias);
	expect(vi.mocked(spawn).mock.calls.length).toBe(0);
	expect(readDispatcher(alias, scope)).toEqual({ state: "starting" });
	expect(wasDispatcherBackendNeverStarted(alias, scope, id)).toBe(false);

	if (scenario === "retargeted alias") {
		unlinkSync(alias);
		symlinkSync(board, alias, "dir");
	} else {
		renameSync(board, other);
		renameSync(moved, board);
	}
	await startObserver(id, alias);
	expect(vi.mocked(spawn).mock.calls.length).toBe(1);
	child.emit("error", deniedExec());
	expect(wasDispatcherBackendNeverStarted(board, scope, id)).toBe(true);
});

test("a mismatched marker cannot rebind a ticket before admission", async () => {
	const id = beginDispatcher(dir, scope);
	const changed = { ...scope, generation: 2 };
	writeFileSync(join(dir, "crew-dispatcher.json"), JSON.stringify({ id, ...changed }));
	await startObserver(id);
	expect(vi.mocked(spawn).mock.calls.length).toBe(0);
	expect(wasDispatcherBackendNeverStarted(dir, changed, id)).toBe(false);
});

test("a mismatched marker cannot receive refusal evidence after admission", async () => {
	const id = beginDispatcher(dir, scope);
	await startObserver(id);
	expect(vi.mocked(spawn).mock.calls.length).toBe(1);
	const marker = join(dir, "crew-dispatcher.json");
	const changed = { ...scope, sprint_id: "sprint-2" };
	writeFileSync(marker, JSON.stringify({ id, ...changed }));
	child.emit("error", deniedExec());
	expect(readDispatcher(dir, changed)).toEqual({ state: "failed", exitCode: undefined });
	expect(wasDispatcherBackendNeverStarted(dir, changed, id)).toBe(false);
	writeFileSync(marker, JSON.stringify({ id, ...scope }));
	expect(wasDispatcherBackendNeverStarted(dir, scope, id)).toBe(false);
});

test("observer loss in the spawn gap closes same-attempt admission without proving non-creation", async () => {
	const id = beginDispatcher(dir, scope);
	await startObserver(id);
	// Neither 'spawn', 'exit' nor an explicit exec refusal reached the observer.
	expect(readDispatcher(dir, scope)).toEqual({ state: "starting" });
	await startObserver(id);
	expect(spawn).toHaveBeenCalledTimes(1);
	expect(wasDispatcherBackendNeverStarted(dir, scope, id)).toBe(false);
});

test("missing or malformed admission cannot start a backend", async () => {
	const id = beginDispatcher(dir, scope);
	const ticket = join(dir, `crew-dispatcher-${id}-backend-ticket`);
	writeFileSync(ticket, "{");
	await startObserver(id);
	rmSync(ticket);
	await startObserver(id);
	expect(spawn).not.toHaveBeenCalled();
	expect(wasDispatcherBackendNeverStarted(dir, scope, id)).toBe(false);
});

test("late admission for a superseded launch cannot start a backend", async () => {
	const old = beginDispatcher(dir, scope);
	beginDispatcher(dir, scope);
	await startObserver(old);
	expect(spawn).not.toHaveBeenCalled();
	expect(wasDispatcherBackendNeverStarted(dir, scope, old)).toBe(false);
});

test("a terminal launcher exit cannot prove anything about a surviving worker", async () => {
	const id = beginDispatcher(dir, scope);
	const worker = new EventEmitter();
	const workerExit = vi.fn();
	worker.on("exit", workerExit);
	await startObserver(id);
	child.emit("spawn");
	child.emit("error", deniedExec()); // Even a spawn-shaped error after 'spawn' is not proof.
	child.emit("exit", 0, null);
	expect(workerExit).not.toHaveBeenCalled();
	expect(readDispatcher(dir, scope)).toEqual({ state: "exited" });
	expect(wasDispatcherBackendNeverStarted(dir, scope, id)).toBe(false);
	worker.emit("exit", 0, null);
	expect(workerExit).toHaveBeenCalledOnce();
	expect(wasDispatcherBackendNeverStarted(dir, scope, id)).toBe(false);
});

test.each(["async", "throw", "status-only"])("does not infer non-creation from an ambiguous %s failure", async failure => {
	const id = beginDispatcher(dir, scope);
	if (failure === "throw") vi.mocked(spawn).mockImplementationOnce(() => { throw deniedExec(); });
	if (failure === "status-only") updateDispatcher(dir, id, "failed");
	else await startObserver(id);
	if (failure === "async") child.emit("error", Object.assign(new Error("ambiguous spawn error"), { code: "ENOENT" }));
	expect(readDispatcher(dir, scope)).toEqual({ state: "failed", exitCode: undefined });
	expect(wasDispatcherBackendNeverStarted(dir, scope, id)).toBe(false);
});

test.each(["missing proof", "malformed proof", "missing status"])("refuses dropped or ambiguous evidence: %s", async damage => {
	const id = beginDispatcher(dir, scope);
	await startObserver(id);
	child.emit("error", deniedExec());
	expect(wasDispatcherBackendNeverStarted(dir, scope, id)).toBe(true);
	const proof = join(dir, proofName(id));
	if (damage === "missing proof") rmSync(proof);
	else if (damage === "malformed proof") writeFileSync(proof, "{");
	else rmSync(join(dir, `crew-dispatcher-${id}.json`));
	expect(wasDispatcherBackendNeverStarted(dir, scope, id)).toBe(false);
	await startObserver(id);
	expect(spawn).toHaveBeenCalledTimes(1);
});
