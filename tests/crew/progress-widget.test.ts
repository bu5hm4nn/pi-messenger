// Parent-session Crew progress UI (spec/09 progress reads, story P1.16): the
// widget is a compact silent indicator that expands to observable task states on
// Pi's native expansion, clears when there is nothing to show, and never
// writes, chats or triggers an assistant turn. Tests drive the pure renderer and
// a fake ExtensionAPI/ctx; no real TUI, store or crew runtime is involved.
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import type { CrewProgressProjection, CrewProgressRun } from "../../crew/progress/projection.ts";
import { CREW_PROGRESS_FRAME_MS, CREW_PROGRESS_REFRESH_MS, CREW_PROGRESS_RETENTION_MS, CREW_PROGRESS_WIDGET_ID,
	createCrewProgressController, registerCrewProgressUi, renderCrewProgressWidget,
	type CrewProgressWidgetFactory } from "../../crew/progress/widget.ts";

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

function ordinaryRun(overrides: Partial<CrewProgressRun> = {}): CrewProgressRun {
	return {
		scope: "ordinary", sprint_id: "sprint-35", generation: 1, verified: true, running: true,
		status: "running", task_count: 4, completed_count: 1, tasks_truncated: 0, completionNote: "crew done — not story acceptance",
		tasks: [
			{ crew_task_id: "task-1", title: "Queued work", state: "queued" },
			{ crew_task_id: "task-2", title: "Running work", external_task_id: "story-a.task-002", state: "running" },
			{ crew_task_id: "task-3", title: "Blocked work", state: "blocked" },
			{ crew_task_id: "task-4", title: "Done work", state: "completed", review_verdict: "SHIP" },
		],
		...overrides,
	};
}

function scopedRun(overrides: Partial<CrewProgressRun> = {}): CrewProgressRun {
	return {
		scope: "scoped", sprint_id: "sprint-35", generation: 1, verified: true, running: false,
		status: "finished", task_count: 1, completed_count: 1, tasks_truncated: 0, completionNote: "crew done — not story acceptance",
		run_id: "run-11111111-2222-3333-4444-555555555555", story_id: "story-b", code_revision: "a".repeat(40),
		tasks: [{ crew_task_id: "task-1", title: "Scoped done", state: "completed" }],
		...overrides,
	};
}

function projection(...runs: CrewProgressRun[]): CrewProgressProjection {
	return { observed_at: "2026-11-01T12:00:00Z", runs };
}

interface FakePi {
	pi: ExtensionAPI;
	handlers: Map<string, (event: unknown, ctx: unknown) => unknown>;
	shortcuts: Array<{ key: string; options: { description: string; handler: (ctx: unknown) => unknown } }>;
	setWidgetCalls: Array<{ id: string; content: unknown }>;
	notify: ReturnType<typeof vi.fn>;
	sendMessage: ReturnType<typeof vi.fn>;
	appendEntry: ReturnType<typeof vi.fn>;
	ctx: { hasUI: boolean; ui: { setWidget: (id: string, content: unknown) => void; notify: ReturnType<typeof vi.fn>; getToolsExpanded: () => boolean } };
	setToolsExpanded: (expanded: boolean) => void;
}

function fakePi(withWidget = true): FakePi {
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	const shortcuts: FakePi["shortcuts"] = [];
	const setWidgetCalls: Array<{ id: string; content: unknown }> = [];
	const notify = vi.fn();
	const sendMessage = vi.fn();
	const appendEntry = vi.fn();
	let toolsExpanded = false;
	const ui: FakePi["ctx"]["ui"] = withWidget
		? { setWidget: (id: string, content: unknown) => { setWidgetCalls.push({ id, content }); }, notify, getToolsExpanded: () => toolsExpanded }
		: { notify } as FakePi["ctx"]["ui"];
	const pi = {
		on(name: string, handler: (event: unknown, ctx: unknown) => unknown) { handlers.set(name, handler); },
		registerShortcut(key: string, options: FakePi["shortcuts"][number]["options"]) { shortcuts.push({ key, options }); },
		sendMessage, appendEntry,
	} as unknown as ExtensionAPI;
	return { pi, handlers, shortcuts, setWidgetCalls, notify, sendMessage, appendEntry, ctx: { hasUI: true, ui },
		setToolsExpanded: (expanded) => { toolsExpanded = expanded; } };
}

function renderFactory(content: unknown, width = 200): string[] {
	expect(typeof content).toBe("function");
	const factory = content as CrewProgressWidgetFactory;
	return factory({}).render(width);
}

describe("crew progress widget rendering", () => {
	test("collapsed shows compact scope, identity, counts and the discoverable control", () => {
		const lines = renderCrewProgressWidget(projection(ordinaryRun(), scopedRun()), false);

		expect(lines).toHaveLength(2);
		expect(lines[0]).toContain("Crew · sprint-35 (1 running, 1 queued, 1 blocked, 1/4 done)");
		expect(lines[0]).toContain("Ctrl+O expand");
		expect(lines[1]).toMatch(/Crew · scoped.*story-b/);
		expect(lines.join("\n")).not.toContain("task-2");
		expect(lines.join("\n")).not.toContain("Running work");
	});

	test("expanded lists task ids, titles and observable states with the review verdict", () => {
		const lines = renderCrewProgressWidget(projection(ordinaryRun()), true);
		const text = lines.join("\n");

		expect(lines[0]).toContain("Ctrl+O collapse");
		expect(text).toMatch(/├─.*task-1.*Queued work.*queued/);
		expect(text).toMatch(/task-2.*Running work.*running.*story-a\.task-002/);
		expect(text).toMatch(/task-3.*blocked/);
		expect(text).toMatch(/└─.*task-4.*completed.*\[SHIP\]/);
	});

	test("shows a separate dispatcher thread above tasks, even when collapsed", () => {
		const queued = ordinaryRun({ status: "queued", running: false, task_count: 1, completed_count: 0,
			tasks: [{ crew_task_id: "task-1", title: "Waiting for dispatch", state: "queued" }],
			dispatcher: { state: "active" },
		});
		const collapsed = renderCrewProgressWidget(projection(queued), false);
		expect(collapsed).toHaveLength(2);
		expect(collapsed[1]).toContain("Dispatcher · starting Crew");
		const expanded = renderCrewProgressWidget(projection(queued), true);
		expect(expanded[1]).toContain("Dispatcher");
		expect(expanded[2]).toContain("Waiting for dispatch");
		expect(renderCrewProgressWidget(projection({ ...queued, dispatcher: { state: "failed", exitCode: 7 } }), false)[1])
			.toContain("Dispatcher · failed (exit 7)");
		expect(renderCrewProgressWidget(projection({ ...queued, verified: false }), false)).toHaveLength(1);
	});

	test("stale, stopped and finished runs never read as running or as story acceptance", () => {
		const stale = renderCrewProgressWidget(projection(ordinaryRun({
			status: "stale", running: false, verified: false,
			tasks: ordinaryRun().tasks.map((task) => ({ ...task, state: "unknown" as const })),
		})), false)[0]!;
		expect(stale).toMatch(/stale run identity — not running/);
		expect(stale).not.toContain("●");

		const stopped = renderCrewProgressWidget(projection(scopedRun({ status: "stopped", running: false })), false)[0]!;
		expect(stopped).toMatch(/stopped — not running/);

		const finished = renderCrewProgressWidget(projection(scopedRun()), false)[0]!;
		expect(finished).toMatch(/crew done — not story acceptance/);
	});

	test("bounds the expanded task list and names the remainder", () => {
		const run = ordinaryRun({
			task_count: 40,
			tasks: Array.from({ length: 30 }, (_, index) => ({
				crew_task_id: `task-${index + 1}`, title: `Task ${index + 1}`, state: "queued" as const,
			})),
			tasks_truncated: 10,
		});
		const lines = renderCrewProgressWidget(projection(run), true);
		// Ctrl+O shows every projected row, with the hidden remainder explicit.
		expect(lines).toHaveLength(1 + 30 + 1);
		expect(lines.at(-1)).toMatch(/… 10 more tasks \(not shown\)/);
	});

	test("no runs render nothing so the host can clear the widget", () => {
		expect(renderCrewProgressWidget({ observed_at: "2026-11-01T12:00:00Z", runs: [] }, false)).toEqual([]);
	});
});

describe("crew progress controller", () => {
	test("follows host expansion; only a plain left header click overrides it locally", () => {
		let current = projection(ordinaryRun());
		let toolsExpanded = false;
		const calls: Array<{ id: string; content: unknown }> = [];
		const controller = createCrewProgressController({
			cwd: () => "/isolated/store",
			read: () => current,
			getToolsExpanded: () => toolsExpanded,
			setWidget: (id, content) => calls.push({ id, content }),
		});

		controller.refresh();
		expect(calls).toHaveLength(1);
		expect(calls[0]?.id).toBe(CREW_PROGRESS_WIDGET_ID);
		const tui = { requestRender: vi.fn() };
		const component = (calls[0]?.content as CrewProgressWidgetFactory)(tui);
		const rendered = () => component.render(200).join("\n");
		expect(rendered()).not.toContain("Running work");
		toolsExpanded = true;
		expect(rendered()).toContain("Running work");
		for (const event of [undefined, { button: "left", type: "press", y: 0 },
			{ button: "right", type: "click", y: 0 }, { button: "left", type: "click", y: 1 },
			{ button: "left", type: "click", y: 0, shift: true }]) {
			expect(component.handleMouse?.(event)).toBeUndefined();
		}
		expect(component.handleMouse?.({ button: "left", type: "click", y: 0 })).toEqual({ handled: true });
		expect(rendered()).not.toContain("Running work");
		expect(tui.requestRender).toHaveBeenCalledOnce();
		toolsExpanded = false;
		expect(rendered()).not.toContain("Running work");
		toolsExpanded = true;
		expect(rendered()).toContain("Running work");

		current = projection();
		controller.refresh();
		expect(calls.at(-1)?.content).toBeUndefined();
		expect(component.render(200)).toEqual([]);

		controller.dispose();
		expect(calls.at(-1)?.content).toBeUndefined();
	});

	test("a quiet refresh with unchanged text does not republish the widget", () => {
		const calls: Array<{ id: string; content: unknown }> = [];
		const controller = createCrewProgressController({
			cwd: () => "/isolated/store",
			read: () => projection(ordinaryRun()),
			setWidget: (id, content) => calls.push({ id, content }),
		});
		controller.refresh();
		controller.refresh();
		expect(calls).toHaveLength(1);
	});

	test("compact preview prioritizes active tasks, adjusts to terminal height, and Ctrl+O shows all observed rows", () => {
		const setWidget = vi.fn<(id: string, content: CrewProgressWidgetFactory | undefined) => void>();
		let expanded = false;
		const run = ordinaryRun({
			worker: { model: "provider/worker", thinking: "low" }, reviewer: { model: "provider/reviewer", thinking: "high" },
			dispatcher: { state: "active", model: "provider/dispatcher", thinking: "medium" },
		});
		run.tasks[2] = { ...run.tasks[2]!, state: "review" };
		createCrewProgressController({ cwd: () => "/s", setWidget, read: () => projection(run), getToolsExpanded: () => expanded }).refresh();
		const tui = { terminal: { rows: 12 } };
		const theme = { fg: vi.fn((_tone, line: string) => line) };
		const view = setWidget.mock.calls[0]?.[1]?.(tui, theme);
		const render = () => view!.render(200);
		expect(render()).toHaveLength(3);
		expect(render()[1]).toContain("(provider/dispatcher · medium)");
		expect(theme.fg).toHaveBeenCalledWith("dim", " (provider/dispatcher · medium)");
		expect(render()[2]).toContain("(cfg provider/worker · low)");
		tui.terminal.rows = 16;
		expect(render()).toHaveLength(4);
		expect(render()[3]).toContain("(cfg provider/reviewer · high)");
		expanded = true;
		tui.terminal.rows = 8;
		expect(render()).toHaveLength(6);
		expect(render()[2]).toContain("Queued work");
		expect(render()[5]).toContain("Done work");
	});

	test("waits for dispatcher exit before showing green Crew completion", () => {
		let current = projection(scopedRun({ dispatcher: { state: "active" } }));
		const setWidget = vi.fn<(id: string, content: CrewProgressWidgetFactory | undefined) => void>();
		const controller = createCrewProgressController({ cwd: () => "/s", read: () => current, setWidget });
		controller.refresh();
		const theme = { fg: vi.fn((_tone, line: string) => line) };
		const view = setWidget.mock.calls[0]?.[1]?.({}, theme);
		expect(view?.render(160).join("\n")).toMatch(/tasks done · waiting for dispatcher[\s\S]+Dispatcher · finishing/);
		expect(theme.fg.mock.calls.map(([tone]) => tone)).toEqual(["accent", "accent"]);

		current = projection(scopedRun({ dispatcher: { state: "failed", exitCode: 2 } }));
		controller.refresh();
		expect(view?.render(160).join("\n")).toMatch(/tasks done · dispatcher failed[\s\S]+Dispatcher · failed \(exit 2\)/);
		current = projection(scopedRun({ dispatcher: { state: "exited" } }));
		controller.refresh();
		theme.fg.mockClear();
		expect(view?.render(160).join("\n")).toMatch(/crew done — not story acceptance[\s\S]+✓ Dispatcher · completed/);
		expect(theme.fg.mock.calls.map(([tone]) => tone)).toEqual(["success", "success"]);
		controller.dispose();
	});

	test("removes a settled run after ten seconds, even while another run is working", () => {
		vi.useFakeTimers();
		let current = projection(ordinaryRun(), scopedRun({ dispatcher: { state: "active", activity: "waiting" } }));
		const setWidget = vi.fn<(id: string, content: CrewProgressWidgetFactory | undefined) => void>();
		const controller = createCrewProgressController({ cwd: () => "/board", setWidget, read: () => current });
		controller.refresh();
		const view = setWidget.mock.calls[0]?.[1]?.({});
		const render = () => view!.render(180).join("\n");
		vi.advanceTimersByTime(2 * CREW_PROGRESS_RETENTION_MS);
		expect(render()).toContain("waiting for dispatcher");

		current = projection(ordinaryRun(), scopedRun({ dispatcher: { state: "exited" } }));
		controller.refresh();
		vi.advanceTimersByTime(CREW_PROGRESS_RETENTION_MS - 1);
		controller.refresh();
		expect(render()).toContain("Dispatcher · completed");
		vi.advanceTimersByTime(1);
		expect(render()).not.toContain("scoped");
		expect(render()).toContain("sprint-35");
		controller.dispose();
	});

	test("hides idle outcomes without remounting on poll, and reappears when work resumes", () => {
		vi.useFakeTimers();
		const failed = ordinaryRun({ status: "queued", running: false, dispatcher: { state: "failed", exitCode: 1 } });
		let current = projection(failed);
		const setWidget = vi.fn<(id: string, content: CrewProgressWidgetFactory | undefined) => void>();
		const controller = createCrewProgressController({ cwd: () => "/board", setWidget, read: () => current });
		controller.refresh();
		expect(renderFactory(setWidget.mock.calls[0]?.[1]).join("\n")).toContain("failed (exit 1)");
		vi.advanceTimersByTime(CREW_PROGRESS_RETENTION_MS);
		expect(setWidget.mock.calls.at(-1)).toEqual([CREW_PROGRESS_WIDGET_ID, undefined]);
		controller.refresh();
		expect(setWidget).toHaveBeenCalledTimes(2);
		current = projection(ordinaryRun());
		controller.refresh();
		expect(setWidget.mock.calls.at(-1)?.[1]).toBeTypeOf("function");
		controller.dispose();
		expect(vi.getTimerCount()).toBe(0);
	});

	test("a changed board or dispatcher outcome gets ten seconds, but duplicate observations do not", () => {
		vi.useFakeTimers();
		const queued = ordinaryRun({ status: "queued", running: false, task_count: 1, completed_count: 0,
			dispatcher: { state: "failed", exitCode: 1 },
			tasks: [{ crew_task_id: "task-1", title: "Waiting work", state: "queued" }],
		});
		let current = projection(queued);
		const setWidget = vi.fn<(id: string, content: CrewProgressWidgetFactory | undefined) => void>();
		const controller = createCrewProgressController({ cwd: () => "/board", setWidget, read: () => current });
		controller.refresh();
		vi.advanceTimersByTime(CREW_PROGRESS_RETENTION_MS);
		expect(setWidget.mock.calls.at(-1)?.[1]).toBeUndefined();

		const blocked = { ...queued, status: "blocked" as const,
			tasks: [{ ...queued.tasks[0]!, state: "blocked" as const }] };
		current = projection(blocked);
		controller.refresh();
		expect(renderFactory(setWidget.mock.calls.at(-1)?.[1])[0]).toContain("blocked — not running");
		vi.advanceTimersByTime(CREW_PROGRESS_RETENTION_MS - 1);
		const heartbeat = { state: "failed" as const, exitCode: 1, at: Date.now() };
		current = { observed_at: new Date().toISOString(), runs: [{ ...blocked, dispatcher: heartbeat }] };
		controller.refresh();
		expect(setWidget).toHaveBeenCalledTimes(3);
		vi.advanceTimersByTime(1);
		expect(setWidget.mock.calls.at(-1)?.[1]).toBeUndefined();
		controller.refresh();
		expect(setWidget).toHaveBeenCalledTimes(4);

		current = projection({ ...blocked, dispatcher: { state: "failed", exitCode: 7 } });
		controller.refresh();
		expect(renderFactory(setWidget.mock.calls.at(-1)?.[1])[1]).toContain("failed (exit 7)");
		vi.advanceTimersByTime(CREW_PROGRESS_RETENTION_MS);
		controller.refresh();
		expect(setWidget).toHaveBeenCalledTimes(6);
		expect(setWidget.mock.calls.at(-1)?.[1]).toBeUndefined();
		controller.dispose();
	});

	test("dispatcher stays still while waiting for workers, then spins during its own turn", () => {
		vi.useFakeTimers();
		const read = vi.fn(() => projection(ordinaryRun({ dispatcher: { state: "active", activity: "waiting" } })));
		const setWidget = vi.fn<(id: string, content: CrewProgressWidgetFactory | undefined) => void>();
		const controller = createCrewProgressController({ cwd: () => "/s", setWidget, read, getToolsExpanded: () => true });
		controller.refresh();
		const view = setWidget.mock.calls[0]?.[1]?.({});
		const render = () => view!.render(180);
		const first = render();
		expect(first[1]).toContain("○ Dispatcher · waiting for Crew");
		vi.advanceTimersByTime(CREW_PROGRESS_FRAME_MS);
		expect(render()[1]).toBe(first[1]);
		expect(render()[3]).not.toBe(first[3]);

		read.mockReturnValue(projection(ordinaryRun({ dispatcher: { state: "active", activity: "turn" } })));
		controller.refresh();
		expect(render()[1]).toContain("⠙ Dispatcher · active");
		vi.advanceTimersByTime(CREW_PROGRESS_FRAME_MS);
		expect(render()[1]).toContain("⠹ Dispatcher · active");
		controller.dispose();
	});

	test("animates only verified running work without rereading and stops on finish or disposal", () => {
		vi.useFakeTimers();
		let current = projection(ordinaryRun());
		const read = vi.fn(() => current);
		const redraw = vi.fn();
		const setWidget = vi.fn<(id: string, content: CrewProgressWidgetFactory | undefined) => void>();
		const controller = createCrewProgressController({ cwd: () => "/s", read, setWidget, getToolsExpanded: () => true });
		controller.refresh();
		const theme = { fg: vi.fn((_tone, line: string) => line) };
		const view = setWidget.mock.calls[0]?.[1]?.({ requestRender: redraw }, theme);
		const first = view?.render(100) ?? [];
		expect(theme.fg).toHaveBeenCalledWith("accent", expect.stringContaining("Crew"));
		expect(first[2]).toContain("⠋ task-2");
		vi.advanceTimersByTime(CREW_PROGRESS_FRAME_MS);
		const next = view?.render(100) ?? [];
		expect(next[0]?.[0]).not.toBe(first[0]?.[0]);
		expect(next[2]).toContain("⠙ task-2");
		for (const index of [1, 3, 4]) expect(next[index]).toBe(first[index]);
		expect(read).toHaveBeenCalledOnce();
		expect(redraw).toHaveBeenCalledOnce();

		current = projection(ordinaryRun({ tasks: [{ crew_task_id: "task-2", title: "Running work", state: "review" }] }));
		controller.refresh();
		expect(view?.render(100)[1]).toContain("⠙ task-2 Running work · reviewing");
		vi.advanceTimersByTime(CREW_PROGRESS_FRAME_MS);
		expect(view?.render(100)[1]).toContain("⠹ task-2 Running work · reviewing");

		current = projection(scopedRun());
		controller.refresh();
		expect(setWidget).toHaveBeenCalledOnce();
		expect(view?.render(100)[0]).toContain("not story acceptance");
		redraw.mockClear();
		vi.advanceTimersByTime(2 * CREW_PROGRESS_FRAME_MS);
		expect(redraw).not.toHaveBeenCalled();

		current = projection(ordinaryRun());
		controller.refresh();
		controller.dispose();
		expect(vi.getTimerCount()).toBe(0);
	});

	test("a long scoped identity does not hide counts or the native expansion hint", () => {
		const setWidget = vi.fn<(id: string, content: CrewProgressWidgetFactory | undefined) => void>();
		createCrewProgressController({ cwd: () => "/s", getToolsExpanded: () => false, setWidget,
			read: () => projection(scopedRun({ story_id: `story-${"界".repeat(60)}` })),
		}).refresh();
		const line = renderFactory(setWidget.mock.calls[0]?.[1], 84)[0];
		expect(line).toContain("1/1 done");
		expect(line).toContain("Ctrl+O expand");
		expect(line).toMatch(/…$/);
	});

	test("rendered lines are fitted to the width", () => {
		const content = (() => {
			const calls: Array<{ id: string; content: unknown }> = [];
			createCrewProgressController({
				cwd: () => "/s", read: () => projection(ordinaryRun()),
				setWidget: (id, widget) => calls.push({ id, content: widget }),
			}).refresh();
			return calls.at(-1)?.content;
		})();
		const lines = renderFactory(content, 20);
		expect(lines.every((line) => line.length <= 20)).toBe(true);
		const header = renderFactory(content, 200)[0]!; // all single-cell glyphs
		expect(renderFactory(content, header.length)[0]).toBe(header);
		expect(renderFactory(content, header.length - 1)[0]).toBe(`${header.slice(0, -2)}…`);
	});

	test("a blocked header is not truncated when it exactly fits Pi's visible width", () => {
		const setWidget = vi.fn<(id: string, content: CrewProgressWidgetFactory | undefined) => void>();
		const controller = createCrewProgressController({ cwd: () => "/s", setWidget,
			read: () => projection(ordinaryRun({ status: "blocked", running: false })),
		});
		try {
			controller.refresh();
			const view = setWidget.mock.calls[0]![1]!({});
			const header = view.render(200)[0]!;
			expect(header).toContain("blocked — not running");
			expect(view.render(visibleWidth(header))[0]).toBe(header);
		} finally {
			controller.dispose();
		}
	});
});

describe("crew progress registration", () => {
	beforeEach(() => { vi.stubEnv("PI_SUBAGENT_CHILD", "0"); });

	test("refreshes silently and uses Pi's expansion without registering a shortcut", () => {
		vi.useFakeTimers();
		const target = fakePi();
		const read = vi.fn(() => projection(ordinaryRun()));
		registerCrewProgressUi(target.pi, { cwd: () => "/isolated/store", read, refreshMs: 1000 });

		expect(target.shortcuts).toHaveLength(0);

		target.handlers.get("session_start")?.({}, target.ctx);
		expect(read).toHaveBeenCalledTimes(1);
		expect(target.setWidgetCalls.at(-1)?.id).toBe(CREW_PROGRESS_WIDGET_ID);

		vi.advanceTimersByTime(3000);
		expect(read).toHaveBeenCalledTimes(4);

		target.setToolsExpanded(true);
		const expanded = renderFactory(target.setWidgetCalls.at(-1)?.content);
		expect(expanded.join("\n")).toContain("task-2");

		// Silent: no notification, no message and no transcript entry.
		expect(target.notify).not.toHaveBeenCalled();
		expect(target.sendMessage).not.toHaveBeenCalled();
		expect(target.appendEntry).not.toHaveBeenCalled();

		target.handlers.get("session_shutdown")?.({}, target.ctx);
		expect(target.setWidgetCalls.at(-1)?.content).toBeUndefined();
		const readsAfterShutdown = read.mock.calls.length;
		vi.advanceTimersByTime(CREW_PROGRESS_REFRESH_MS);
		expect(read.mock.calls).toHaveLength(readsAfterShutdown);
	});

	test("a reload replaces the controller without orphaning the old indicator", () => {
		vi.useFakeTimers();
		const target = fakePi();
		const read = vi.fn(() => projection(ordinaryRun()));
		registerCrewProgressUi(target.pi, { cwd: () => "/isolated/store", read, refreshMs: 1000 });

		target.handlers.get("session_start")?.({}, target.ctx);
		target.handlers.get("session_start")?.({}, target.ctx);
		expect(read).toHaveBeenCalledTimes(2);
		// The first controller was disposed (widget cleared) before the second published.
		expect(target.setWidgetCalls.some((call) => call.content === undefined)).toBe(true);

		vi.advanceTimersByTime(1000);
		expect(read).toHaveBeenCalledTimes(3);
	});

	test("a host without ui.setWidget is a no-op, and child sessions never register", () => {
		vi.useFakeTimers();
		const unsupported = fakePi(false);
		const read = vi.fn(() => projection(ordinaryRun()));
		registerCrewProgressUi(unsupported.pi, { cwd: () => "/isolated/store", read, refreshMs: 1000 });

		expect(() => unsupported.handlers.get("session_start")?.({}, unsupported.ctx)).not.toThrow();
		vi.advanceTimersByTime(3000);
		expect(read).not.toHaveBeenCalled();
		expect(unsupported.notify).not.toHaveBeenCalled();

		vi.stubEnv("PI_SUBAGENT_CHILD", "1");
		const child = fakePi();
		registerCrewProgressUi(child.pi, { cwd: () => "/isolated/store", read });
		expect(child.shortcuts).toHaveLength(0);
	});
});
