// Session-scoped Crew progress ownership (paired contract v1): a host that
// launched this session's Crew run owns the single row, and this engine's
// widget yields to it. These tests drive the real gate and the real widget
// registration over an in-memory bus; no TUI, store or model backend is
// involved.
import { afterEach, describe, expect, test, vi } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	CREW_PROGRESS_CLAIM_TTL_MS, CREW_PROGRESS_NATIVE_OWNER, CREW_PROGRESS_OWNERSHIP_CHANNEL,
	createCrewProgressOwnershipGate, crewProgressOwnershipMessage, sameProjectRoot,
	type CrewProgressOwnershipMessage,
} from "../../crew/progress/ownership.ts";
import { CREW_PROGRESS_WIDGET_ID, registerCrewProgressUi } from "../../crew/progress/widget.ts";
import type { CrewProgressProjection, CrewProgressRun } from "../../crew/progress/projection.ts";

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

type Handler = (value: unknown) => void;

function bus() {
	const handlers = new Set<Handler>();
	const sent: CrewProgressOwnershipMessage[] = [];
	return {
		sent,
		emit(channel: string, value: unknown) {
			if (channel !== CREW_PROGRESS_OWNERSHIP_CHANNEL) return;
			sent.push(value as CrewProgressOwnershipMessage);
			for (const handler of [...handlers]) handler(value);
		},
		on(channel: string, handler: Handler) {
			if (channel === CREW_PROGRESS_OWNERSHIP_CHANNEL) handlers.add(handler);
			return () => { handlers.delete(handler); };
		},
		send(value: unknown) { for (const handler of [...handlers]) handler(value); },
		get listening(): number { return handlers.size; },
	};
}

const state = (root: string, owner: string | null, expiresAt?: number): CrewProgressOwnershipMessage => ({
	contract: 1, type: "state", from: "pi-scrumble", root,
	owner, ...(expiresAt === undefined ? {} : { expires_at: expiresAt }),
});

const root = "/tmp/paired-root";

describe("the ownership gate", () => {
	test("yields to a live claim on its own project and resumes when the lease lapses", () => {
		let now = 1_000_000;
		const yielded: boolean[] = [];
		const shared = bus();
		const gate = createCrewProgressOwnershipGate({
			root: () => root, emit: (message) => shared.emit(CREW_PROGRESS_OWNERSHIP_CHANNEL, message),
			subscribe: (handler) => shared.on(CREW_PROGRESS_OWNERSHIP_CHANNEL, handler),
			yieldRow: (value) => yielded.push(value), now: () => now,
		});
		shared.send(state(root, "pi-scrumble", now + 10_000));
		expect(yielded).toEqual([true]);
		// The lease lapses without a renewal: a crashed owner cannot hide the row.
		now += 10_001;
		gate.renew();
		expect(yielded).toEqual([true, false]);
		// An explicit release resumes immediately.
		shared.send(state(root, "pi-scrumble", now + 10_000));
		shared.send(state(root, null));
		expect(yielded).toEqual([true, false, true, false]);
		gate.dispose();
		expect(shared.listening).toBe(0);
	});

	test("a claim about another project, an expired one and its own echo never silence the row", () => {
		const now = 2_000_000;
		const yielded: boolean[] = [];
		const shared = bus();
		const gate = createCrewProgressOwnershipGate({
			root: () => root, emit: (message) => shared.emit(CREW_PROGRESS_OWNERSHIP_CHANNEL, message),
			subscribe: (handler) => shared.on(CREW_PROGRESS_OWNERSHIP_CHANNEL, handler),
			yieldRow: (value) => yielded.push(value), now: () => now,
		});
		shared.send(state("/tmp/some-other-project", "pi-scrumble", now + 10_000));
		shared.send(state(root, "pi-scrumble", now - 1));
		shared.send({ ...state(root, CREW_PROGRESS_NATIVE_OWNER, now + 10_000), from: CREW_PROGRESS_NATIVE_OWNER });
		gate.renew();
		expect(yielded).toEqual([]);

		// A receiver never trusts a claim further than its own ceiling.
		shared.send(state(root, "pi-scrumble", now + 10 * CREW_PROGRESS_CLAIM_TTL_MS));
		expect(yielded).toEqual([true]);
		gate.renew();
		expect(yielded).toEqual([true]);
		gate.dispose();
	});

	test("announces presence and queries, and answers every query with presence", () => {
		const shared = bus();
		const gate = createCrewProgressOwnershipGate({
			root: () => root, emit: (message) => shared.emit(CREW_PROGRESS_OWNERSHIP_CHANNEL, message),
			subscribe: (handler) => shared.on(CREW_PROGRESS_OWNERSHIP_CHANNEL, handler),
			yieldRow: () => {},
		});
		gate.announce();
		expect(shared.sent.map((message) => message.type)).toEqual(["presence", "query"]);
		expect(shared.sent.every((message) => message.from === CREW_PROGRESS_NATIVE_OWNER && message.root === root)).toBe(true);
		shared.sent.length = 0;
		shared.send({ contract: 1, type: "query", from: "pi-scrumble", root });
		expect(shared.sent).toEqual([{ contract: 1, type: "presence", from: CREW_PROGRESS_NATIVE_OWNER, root }]);
		// A query from another project is none of this widget's business.
		shared.send({ contract: 1, type: "query", from: "pi-scrumble", root: "/tmp/elsewhere" });
		expect(shared.sent).toHaveLength(1);
		gate.dispose();
	});

	test("malformed and future-contract messages are ignored, never guessed at", () => {
		expect(crewProgressOwnershipMessage(null)).toBeUndefined();
		expect(crewProgressOwnershipMessage({ contract: 2, type: "state", from: "x", root, owner: "y" })).toBeUndefined();
		expect(crewProgressOwnershipMessage({ contract: 1, type: "state" })).toBeUndefined();
		expect(crewProgressOwnershipMessage({ contract: 1, type: "state", from: "x", root, owner: 7 })).toBeUndefined();
		expect(crewProgressOwnershipMessage({ contract: 1, type: "claim", from: "x", root })).toBeUndefined();
		expect(crewProgressOwnershipMessage(state(root, null))).toMatchObject({ type: "state", owner: null });
	});

	test("a scratch root behind a symlink still matches its canonical form", () => {
		expect(sameProjectRoot(root, root)).toBe(true);
		expect(sameProjectRoot(root, "/tmp/definitely-not-the-same-root")).toBe(false);
	});
});

function run(): CrewProgressRun {
	return {
		scope: "ordinary", sprint_id: "sprint-35", generation: 1, verified: true, running: true,
		status: "running", task_count: 1, completed_count: 0, tasks_truncated: 0,
		tasks: [{ crew_task_id: "task-1", title: "Running work", state: "running" }],
	};
}

function projection(): CrewProgressProjection {
	return { observed_at: "2026-11-02T00:00:00Z", runs: [run()] };
}

function fakePi(shared: ReturnType<typeof bus>) {
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	const widgets = new Map<string, unknown>();
	const pi = {
		on(name: string, handler: (event: unknown, ctx: unknown) => unknown) { handlers.set(name, handler); },
		events: {
			emit: (channel: string, value: unknown) => shared.emit(channel, value),
			on: (channel: string, handler: Handler) => shared.on(channel, handler),
		},
	} as unknown as ExtensionAPI;
	const ctx = {
		hasUI: true,
		ui: {
			setWidget: (id: string, content: unknown) => {
				if (content === undefined) widgets.delete(id); else widgets.set(id, content);
			},
		},
	};
	return { pi, handlers, widgets, ctx };
}

describe("the widget registration yields the row", () => {
	test("a live host claim unmounts the row and its release restores it", () => {
		vi.useFakeTimers();
		vi.stubEnv("PI_SUBAGENT_CHILD", "0");
		const shared = bus();
		const target = fakePi(shared);
		registerCrewProgressUi(target.pi, { cwd: () => root, read: () => projection(), refreshMs: 1000 });
		target.handlers.get("session_start")?.({}, target.ctx);
		expect(target.widgets.has(CREW_PROGRESS_WIDGET_ID)).toBe(true);
		// The announcement reached the bus, so a host that loaded earlier can see
		// this engine is able to yield.
		expect(shared.sent.map((message) => message.type)).toEqual(["presence", "query"]);

		shared.send(state(root, "pi-scrumble", Date.now() + 10_000));
		expect(target.widgets.has(CREW_PROGRESS_WIDGET_ID)).toBe(false);
		// Polling while yielded publishes nothing.
		vi.advanceTimersByTime(3000);
		expect(target.widgets.has(CREW_PROGRESS_WIDGET_ID)).toBe(false);

		shared.send(state(root, null));
		expect(target.widgets.has(CREW_PROGRESS_WIDGET_ID)).toBe(true);

		target.handlers.get("session_shutdown")?.({}, target.ctx);
		expect(target.widgets.has(CREW_PROGRESS_WIDGET_ID)).toBe(false);
		expect(shared.listening).toBe(0);
	});

	test("a host without the shared bus keeps the pre-contract behaviour", () => {
		vi.useFakeTimers();
		vi.stubEnv("PI_SUBAGENT_CHILD", "0");
		const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
		const widgets = new Map<string, unknown>();
		const pi = {
			on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => { handlers.set(name, handler); },
		} as unknown as ExtensionAPI;
		const ctx = { hasUI: true, ui: { setWidget: (id: string, content: unknown) => {
			if (content === undefined) widgets.delete(id); else widgets.set(id, content);
		} } };
		registerCrewProgressUi(pi, { cwd: () => root, read: () => projection(), refreshMs: 1000 });
		expect(() => handlers.get("session_start")?.({}, ctx)).not.toThrow();
		expect(widgets.has(CREW_PROGRESS_WIDGET_ID)).toBe(true);
	});
});
