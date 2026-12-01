// Parent-session, read-only Crew progress. Like the subagents widget, it
// follows Pi's native tool expansion and handles a header click locally.
import { stripVTControlCharacters } from "node:util";
import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { CREW_TASK_STATE_ORDER, readCrewProgress, type CrewProgressProjection, type CrewProgressRun, type CrewProgressTask, type CrewRoleSettings } from "./projection.ts";
import { CREW_PROGRESS_OWNERSHIP_CHANNEL, createCrewProgressOwnershipGate, type CrewProgressOwnershipGate, type CrewProgressOwnershipMessage } from "./ownership.ts";

export const CREW_PROGRESS_WIDGET_ID = "pi-messenger-crew-progress";
export const CREW_PROGRESS_REFRESH_MS = 5000;
export const CREW_PROGRESS_FRAME_MS = 120;
export const CREW_PROGRESS_RETENTION_MS = 10_000;
const COMPACT_TASK_LIMIT = 6;
const SPINNER = Array.from("⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏");
const RUN_ICON = { running: "●", queued: "○", blocked: "⊘", finished: "✓", settling: "○", unknown: "?", stopped: "■", stale: "⚠" };
const TASK_ICON = { running: "●", queued: "○", blocked: "⊘", completed: "✓", review: "◈", unknown: "?" };
const RUN_TONE = { running: "accent", queued: "muted", blocked: "warning", finished: "success", settling: "accent", unknown: "warning", stopped: "muted", stale: "warning" } as const;
const TASK_TONE = { running: "accent", queued: "muted", blocked: "warning", completed: "success", review: "accent", unknown: "muted" } as const;

function runIsRunning(run: CrewProgressRun): boolean {
	return run.verified && run.running && run.status === "running";
}

function runCounts(run: CrewProgressRun): string {
	if (!run.verified) return "unverified";
	const counts: string[] = [];
	for (const state of ["running", "review", "queued", "blocked", "unknown"] as const) {
		const count = run.task_state_counts?.[state] ?? run.tasks.filter((task) => task.state === state).length;
		if (count > 0 && (state !== "running" || runIsRunning(run))) {
			counts.push(`${!run.task_state_counts && run.tasks_truncated > 0 ? "≥" : ""}${count} ${state === "review" ? "reviewing" : state}`);
		}
	}
	counts.push(`${run.completed_count}/${run.task_count} done`);
	return counts.join(", ");
}

function finishedCondition(run: CrewProgressRun): string {
	switch (run.dispatcher?.state) {
		case "starting": case "active": return "tasks done · waiting for dispatcher";
		case "failed": return "tasks done · dispatcher failed";
		case "stopped": return "tasks done · dispatcher stopped";
		case "unknown": return "tasks done · dispatcher status unknown";
		default: return run.completionNote ?? "crew done";
	}
}

function runCondition(run: CrewProgressRun, status: CrewProgressRun["status"]): string | undefined {
	switch (status) {
		case "stale": return "stale run identity — not running";
		case "stopped": return "stopped — not running";
		case "finished": return finishedCondition(run);
		case "settling": return "tasks done · settling";
		case "unknown": return "work status unknown";
		case "blocked": return "blocked — not running";
		default: return undefined;
	}
}

function modelBadge(settings: CrewRoleSettings | undefined, configured = false): string {
	const parts = [settings?.model, settings?.thinking].filter(Boolean);
	return parts.length ? ` (${configured ? "cfg " : ""}${parts.join(" · ")})` : "";
}

function taskModelBadge(run: CrewProgressRun, task: CrewProgressTask): string {
	if (task.state === "review") return modelBadge(run.reviewer, true);
	if (!task.model) return modelBadge(run.worker, true);
	const level = run.worker?.model === task.model ? run.worker.thinking : undefined;
	return modelBadge({ model: task.model, thinking: level && `cfg ${level}` });
}

function taskLine(task: CrewProgressTask, last: boolean, activeFrame?: number): string {
	const verdict = task.review_verdict === undefined ? "" : ` [${task.review_verdict}]`;
	const externalId = task.external_task_id === undefined ? "" : ` · ${task.external_task_id}`;
	const state = task.state === "review" ? "reviewing" : task.state;
	const icon = (task.state === "running" || task.state === "review") && activeFrame !== undefined
		? SPINNER[activeFrame % SPINNER.length] : TASK_ICON[task.state];
	return `  ${last ? "└─" : "├─"} ${icon} ${task.crew_task_id} ${task.title} · ${state}${externalId}${verdict}`;
}

type Row = { text: string; tone: Parameters<Theme["fg"]>[0]; badge?: string };
const rowText = (row: Row) => row.text + (row.badge ?? "");

function headerRow(run: CrewProgressRun, frame: number, hidden: number, hint?: string): Row {
	const status = !run.verified || (run.status === "running" && !runIsRunning(run)) ? "stale" : run.status;
	const settling = status === "finished" && dispatcherIsLive(run);
	const unsettled = status === "finished" && run.dispatcher && run.dispatcher.state !== "exited";
	const tone = settling ? "accent" : unsettled ? "warning" : RUN_TONE[status];
	const icon = status === "running" || status === "settling" || (settling && dispatcherInTurn(run)) ? SPINNER[frame % SPINNER.length]
		: settling ? "○" : unsettled ? "⚠" : RUN_ICON[status];
	const scope = run.scope === "scoped" ? "scoped" : run.sprint_id;
	const identity = run.scope === "scoped" ? run.story_id ?? run.run_id : undefined;
	return {
		text: [`${icon} Crew${scope ? ` · ${scope}` : ""} (${runCounts(run)})`, runCondition(run, status), hint,
			hidden ? `+${hidden} task${hidden === 1 ? "" : "s"}` : "", identity].filter(Boolean).join(" · "),
		tone,
	};
}

function dispatcherIsLive(run: CrewProgressRun): boolean {
	return run.verified && (run.dispatcher?.state === "starting" || run.dispatcher?.state === "active");
}

function dispatcherInTurn(run: CrewProgressRun): boolean {
	return dispatcherIsLive(run) && run.dispatcher?.activity === "turn";
}

function liveDispatcherLabel(run: CrewProgressRun): string {
	if (run.status === "finished" || run.status === "settling") return "finishing…";
	if (run.dispatcher?.activity === "waiting") return "waiting for Crew";
	if (run.dispatcher?.state === "starting" || (run.task_state_counts?.queued ?? run.tasks.filter((task) => task.state === "queued").length) === run.task_count) return "starting Crew…";
	if (run.dispatcher?.activity === "turn") return "active";
	return run.dispatcher?.activity === "idle" ? "idle" : "process live";
}

function dispatcherRow(run: CrewProgressRun, frame: number, hasTasksBelow: boolean): Row[] {
	const dispatcher = run.verified ? run.dispatcher : undefined;
	if (!dispatcher) return [];
	const state = dispatcher.state;
	const live = dispatcherIsLive(run);
	const label = live ? liveDispatcherLabel(run)
		: state === "failed" ? `failed${dispatcher.exitCode === undefined ? "" : ` (exit ${dispatcher.exitCode})`}`
		: state === "exited" ? "completed" : state;
	const icon = dispatcherInTurn(run) ? SPINNER[frame % SPINNER.length] : state === "exited" ? "✓" : state === "failed" ? "⚠" : "○";
	return [{ text: `  ${hasTasksBelow ? "├─" : "└─"} ${icon} Dispatcher · ${label}`, badge: modelBadge(dispatcher),
		tone: live ? "accent" : state === "exited" ? "success" : state === "failed" || state === "unknown" ? "warning" : "muted" }];
}

function detailRows(run: CrewProgressRun, shown: CrewProgressTask[], remaining: number, frame: number): Row[] {
	const activeFrame = runIsRunning(run) ? frame : undefined;
	const rows: Row[] = shown.map((task, index) => ({
		text: taskLine(task, index === shown.length - 1 && remaining === 0, activeFrame), tone: TASK_TONE[task.state],
		badge: taskModelBadge(run, task),
	}));
	if (remaining > 0) rows.push({ text: `  └─ … ${remaining} more task${remaining === 1 ? "" : "s"} (not shown)`, tone: "dim" });
	return rows;
}

function taskPreview(runs: CrewProgressRun[], slots: number): Set<CrewProgressTask> {
	if (slots <= 0) return new Set();
	return new Set(runs.flatMap((run) => run.tasks)
		.sort((a, b) => CREW_TASK_STATE_ORDER[a.state] - CREW_TASK_STATE_ORDER[b.state]).slice(0, slots));
}

function widgetRows(runs: CrewProgressRun[], expanded: boolean, frame: number, hint?: string, slots = 0): Row[] {
	const preview = expanded ? undefined : taskPreview(runs, slots);
	return runs.flatMap((run, index) => {
		const shown = preview ? run.tasks.filter((task) => preview.has(task)) : run.tasks;
		const hidden = expanded ? 0 : run.tasks.length - shown.length + run.tasks_truncated;
		const details = detailRows(run, shown, expanded ? run.tasks_truncated : 0, frame);
		return [headerRow(run, frame, hidden, index === 0 ? hint : undefined),
			...dispatcherRow(run, frame, details.length > 0), ...details];
	});
}

export function renderCrewProgressWidget(projection: CrewProgressProjection, expanded: boolean): string[] {
	return widgetRows(projection.runs, expanded, 0, `Ctrl+O ${expanded ? "collapse" : "expand"}`).map(rowText);
}

interface TuiLike { requestRender?: () => void; terminal?: { rows: number } }

function compactTaskSlots(runs: CrewProgressRun[], rows: number, width: number): number {
	if (width < 48) return 0;
	const fixed = runs.length + runs.filter((run) => run.verified && run.dispatcher).length;
	return Math.max(0, Math.min(COMPACT_TASK_LIMIT, Math.floor(rows / 4) - fixed));
}
interface CrewProgressComponent {
	render(width: number): string[];
	invalidate(): void;
	handleMouse(event: unknown): { handled: true } | undefined;
}
export type CrewProgressWidgetFactory = (tui: TuiLike, theme?: Pick<Theme, "fg">) => CrewProgressComponent;

const cleanText = (text: string) => stripVTControlCharacters(text).replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ");

function renderRow(row: Row, width: number, theme?: Pick<Theme, "fg">): string {
	// Pi can insert ANSI resets around the ellipsis; remove them before splitting and styling the badge.
	const fitted = stripVTControlCharacters(truncateToWidth(cleanText(rowText(row)), width, "…"));
	if (!theme) return fitted;
	const badgeStart = row.badge ? cleanText(row.text).length : fitted.length;
	if (fitted.length <= badgeStart) return theme.fg(row.tone, fitted);
	return theme.fg(row.tone, fitted.slice(0, badgeStart)) + theme.fg("dim", fitted.slice(badgeStart));
}

function isHeaderClick(event: unknown): boolean {
	if (event === null || typeof event !== "object") return false;
	const click = event as Record<string, unknown>;
	return click.type === "click" && click.button === "left" && click.y === 0 && !click.shift && !click.alt && !click.ctrl;
}

export interface CrewProgressControllerOptions {
	cwd: () => string;
	read?: (cwd: string) => CrewProgressProjection;
	getToolsExpanded?: () => boolean;
	setWidget: (id: string, content: CrewProgressWidgetFactory | undefined) => void;
}

function visibilityKey(run: CrewProgressRun): string {
	return JSON.stringify([run.scope, run.run_id, run.sprint_id, run.generation]);
}

// Use outcomes, not the whole observation: heartbeat/activity updates and
// display-only model metadata should not postpone dismissal or revive a run.
function outcomeKey(run: CrewProgressRun): string {
	const counts = run.task_state_counts;
	const dispatcher = run.verified ? run.dispatcher : undefined;
	return JSON.stringify([run.verified, run.status, run.task_count, run.completed_count,
		counts && [counts.running, counts.review, counts.blocked, counts.queued, counts.completed, counts.unknown],
		run.task_outcome_key ?? run.tasks.map((task) => [task.crew_task_id, task.title, task.external_task_id, task.state, task.attempt, task.review_verdict]),
		dispatcher?.state, dispatcher?.state === "failed" ? dispatcher.exitCode : undefined]);
}

/** Keep each newly observed result briefly, without reviving duplicate polls. */
function createRunRetention() {
	const deadlines = new Map<string, { outcome: string; deadline: number }>();
	return (runs: CrewProgressRun[], now: number) => {
		const seen = new Set<string>();
		let next = Infinity;
		const visible = runs.filter((run) => {
			const key = visibilityKey(run);
			seen.add(key);
			if (runIsRunning(run) || run.status === "settling" || dispatcherIsLive(run)) {
				deadlines.delete(key);
				return true;
			}
			const outcome = outcomeKey(run);
			const previous = deadlines.get(key);
			const deadline = previous?.outcome === outcome ? previous.deadline : now + CREW_PROGRESS_RETENTION_MS;
			deadlines.set(key, { outcome, deadline });
			if (deadline <= now) return false;
			next = Math.min(next, deadline);
			return true;
		});
		for (const key of deadlines.keys()) if (!seen.has(key)) deadlines.delete(key);
		return { visible, next };
	};
}

export function createCrewProgressController(options: CrewProgressControllerOptions) {
	const read = options.read ?? ((cwd) => readCrewProgress(cwd, true));
	let runs: CrewProgressRun[] = [];
	let snapshot = "[]";
	let requestRender: (() => void) | undefined;
	let animation: ReturnType<typeof setInterval> | undefined;
	let frame = 0;
	let disposed = false;
	const retain = createRunRetention();
	let latest: CrewProgressRun[] = [];
	let cleanup: ReturnType<typeof setTimeout> | undefined;
	// Another extension owns this project's Crew progress row: publish nothing.
	let yielded = false;

	function syncAnimation(): void {
		if (!runs.some((run) => runIsRunning(run) || run.status === "settling" || dispatcherInTurn(run))) {
			if (animation !== undefined) clearInterval(animation);
			animation = undefined;
			frame = 0;
		} else if (animation === undefined) {
			animation = setInterval(() => {
				frame = (frame + 1) % SPINNER.length;
				requestRender?.();
			}, CREW_PROGRESS_FRAME_MS);
			animation.unref?.();
		}
	}

	const widgetFactory: CrewProgressWidgetFactory = (tui, theme) => {
		requestRender = tui.requestRender?.bind(tui);
		let hostExpanded: boolean | undefined;
		let localExpanded: boolean | undefined;
		let cached: { runs: CrewProgressRun[]; frame: number; width: number; slots: number; expanded: boolean; hint?: string; lines: string[] } | undefined;
		const expanded = () => {
			const current = options.getToolsExpanded?.() ?? false;
			if (hostExpanded !== current) localExpanded = undefined;
			hostExpanded = current;
			return localExpanded ?? current;
		};
		return {
			render(width) {
				const showDetails = expanded();
				const hint = options.getToolsExpanded ? `Ctrl+O ${hostExpanded ? "collapse" : "expand"}` : undefined;
				const slots = showDetails ? 0 : compactTaskSlots(runs, tui.terminal?.rows ?? 0, width);
				if (cached?.runs === runs && cached.frame === frame && cached.width === width && cached.slots === slots
					&& cached.expanded === showDetails && cached.hint === hint) return cached.lines;
				const lines = widgetRows(runs, showDetails, frame, hint, slots).map((row) => renderRow(row, width, theme));
				cached = { runs, frame, width, slots, expanded: showDetails, hint, lines };
				return lines;
			},
			invalidate() { cached = undefined; },
			handleMouse(event) {
				if (runs.length === 0 || !isHeaderClick(event)) return undefined;
				localExpanded = !expanded();
				requestRender?.();
				return { handled: true };
			},
		};
	};

	function update(next: CrewProgressRun[]): void {
		// A yielded row keeps the observation internal: nothing is published, and a
		// row already mounted is unmounted, so a host's claim is honoured on the
		// spot instead of at the next poll.
		const published = yielded ? [] : next;
		const key = JSON.stringify(published);
		if (snapshot === key) return;
		const wasMounted = runs.length > 0;
		runs = published;
		snapshot = key;
		syncAnimation();
		if (published.length === 0) {
			options.setWidget(CREW_PROGRESS_WIDGET_ID, undefined);
			requestRender = undefined;
		} else if (!wasMounted) options.setWidget(CREW_PROGRESS_WIDGET_ID, widgetFactory);
		else requestRender?.();
	}

	function present(): void {
		if (cleanup !== undefined) clearTimeout(cleanup);
		cleanup = undefined;
		const now = Date.now();
		const { visible, next } = retain(latest, now);
		update(visible);
		if (Number.isFinite(next)) {
			cleanup = setTimeout(present, next - now);
			cleanup.unref?.();
		}
	}

	return {
		refresh() {
			if (disposed) return;
			latest = read(options.cwd()).runs;
			present();
		},
		/** Yield the row to a live claim, or resume this engine's own projection. */
		setYielded(value: boolean) {
			if (disposed || yielded === value) return;
			yielded = value;
			present();
		},
		dispose() { disposed = true; latest = []; present(); },
	};
}

export interface CrewProgressUiOptions {
	cwd: () => string;
	read?: (cwd: string) => CrewProgressProjection;
	refreshMs?: number;
}

export function registerCrewProgressUi(pi: ExtensionAPI, options: CrewProgressUiOptions): void {
	if (process.env.PI_SUBAGENT_CHILD === "1") return;
	let controller: ReturnType<typeof createCrewProgressController> | undefined;
	let gate: CrewProgressOwnershipGate | undefined;
	let timer: ReturnType<typeof setInterval> | undefined;
	const stop = () => {
		if (timer !== undefined) clearInterval(timer);
		timer = undefined;
		gate?.dispose();
		gate = undefined;
		controller?.dispose();
		controller = undefined;
	};
	pi.on("session_start", (_event, ctx) => {
		stop();
		const ui = ctx?.ui;
		if (!ctx?.hasUI || typeof ui?.setWidget !== "function") return;
		controller = createCrewProgressController({
			cwd: options.cwd, read: options.read,
			getToolsExpanded: typeof ui.getToolsExpanded === "function" ? () => ui.getToolsExpanded() : undefined,
			setWidget: (id, content) => ui.setWidget(id, content),
		});
		// Ownership is negotiated on Pi's session-scoped extension event bus, so a
		// host that launched this Crew run (and alone can verify the board's stored
		// identity) takes the single row: this widget announces that it can yield,
		// answers every query, and publishes nothing while a live claim names this
		// project root. Without such a claim the row stays this engine's own.
		gate = crewProgressGate(pi, options, (yielded) => controller?.setYielded(yielded));
		gate?.announce();
		controller.refresh();
		timer = setInterval(() => {
			gate?.renew();
			controller?.refresh();
		}, options.refreshMs ?? CREW_PROGRESS_REFRESH_MS);
		timer.unref?.();
	});
	pi.on("session_shutdown", stop);
}

/** The bus seam, or nothing when the host exposes no shared bus (an old Pi, a
 * tool-only fake): the row then behaves exactly as before this contract. */
function crewProgressGate(pi: ExtensionAPI, options: CrewProgressUiOptions,
	yieldRow: (yielded: boolean) => void): CrewProgressOwnershipGate | undefined {
	const events = pi.events;
	if (!events || typeof events.on !== "function" || typeof events.emit !== "function") return undefined;
	const emit = (message: CrewProgressOwnershipMessage): void => {
		try {
			events.emit(CREW_PROGRESS_OWNERSHIP_CHANNEL, message);
		} catch {
			// A bus bound to a replaced session must never break a repaint.
		}
	};
	try {
		return createCrewProgressOwnershipGate({
			root: options.cwd, emit,
			subscribe: (handler) => events.on(CREW_PROGRESS_OWNERSHIP_CHANNEL, handler),
			yieldRow,
		});
	} catch {
		return undefined;
	}
}
