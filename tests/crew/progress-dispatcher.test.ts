import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { spawnObservedDispatcher } from "../../crew/progress/dispatcher.ts";
import observeDispatcher from "../../crew/progress/crew-dispatcher-observer.ts";
import { beginDispatcher, readDispatcher, recordDispatcherSettings, updateDispatcher } from "../../crew/progress/crew-dispatcher-state.mjs";

const scope = { sprint_id: "sprint-1", generation: 1 };
const scratch: string[] = [];
afterEach(() => {
	vi.unstubAllEnvs();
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

test("detached dispatcher reports live process and nonzero exit separately from tasks", async () => {
	const { root, dir } = board();
	spawnObservedDispatcher({ cwd: root, boardDir: dir, identity: scope, bin: process.execPath,
		args: ["-e", "setTimeout(() => process.exit(7), 900)"],
	});
	expect(readDispatcher(dir, scope)).toEqual({ state: "starting" });
	await vi.waitFor(() => expect(readDispatcher(dir, scope)).toMatchObject({ state: "active" }));
	await vi.waitFor(() => expect(readDispatcher(dir, scope)).toEqual({ state: "failed", exitCode: 7 }), { timeout: 3000 });
});
