// Read-only Crew board projection. Hosts supply scope identity when they have one.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { readDispatcher, type DispatcherProgress } from "./crew-dispatcher-state.mjs";
import { activeTaskReviews } from "./review-activity.ts";

/** Which sanctioned run scope a progress row describes. */
export type CrewRunScope = "ordinary" | "scoped";

/** Observable task state. `completed` means CREW completed the attempt, never
 * that Scrumble accepted the story. */
export type CrewTaskState = "queued" | "running" | "review" | "blocked" | "completed" | "unknown";

/** Run-level state. `stale` never carries `running: true`. */
export type CrewRunStatus = "running" | "queued" | "blocked" | "finished" | "stopped" | "stale";

export interface CrewProgressTask {
	crew_task_id: string;
	title: string;
	/** Optional task identity supplied by an integrating host. */
	external_task_id?: string;
	state: CrewTaskState;
	/** Worker model recorded on the attempt, when the engine reports it. */
	model?: string;
	/** Last observable Crew review verdict (SHIP | NEEDS_WORK | MAJOR_RETHINK). */
	review_verdict?: string;
	attempt?: number;
}

export interface CrewRoleSettings { model?: string; thinking?: string }

export interface CrewProgressRun {
	scope: CrewRunScope;
	sprint_id: string;
	generation: number | null;
	/** Optional host-specific completion clarification. */
	completionNote?: string;
	/** Scoped runs only: the run slot identity and validated code revision. */
	run_id?: string;
	story_id?: string;
	code_revision?: string;
	/** True only when the recorded identity still matches the current run config. */
	verified: boolean;
	/** True only for a verified run with at least one running task. */
	running: boolean;
	status: CrewRunStatus;
	/** Process observation; distinct from any task's execution or completion. */
	dispatcher?: DispatcherProgress;
	worker?: CrewRoleSettings;
	reviewer?: CrewRoleSettings;
	task_count: number;
	completed_count: number;
	/** Bounded task list (see tasks_truncated for the exact remainder). */
	tasks: CrewProgressTask[];
	tasks_truncated: number;
}

export interface CrewProgressProjection {
	observed_at: string;
	/** Runs selected by the host for this session. */
	runs: CrewProgressRun[];
}

/** Bounded read: the widest task list the UI will ever receive per run. */
export const CREW_PROGRESS_TASK_LIMIT = 50;
const TITLE_LIMIT = 120;
const VERDICT_LIMIT = 40;

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Read a JSON file; any failure is absence, never an invented fact. */
function readJson(path: string): unknown {
	try { return JSON.parse(readFileSync(path, "utf8")); } catch { return undefined; }
}

function readDirectory(path: string): string[] {
	try { return readdirSync(path).sort(); } catch { return []; }
}

function stringField(record: unknown, key: string): string | undefined {
	if (!isObject(record)) return undefined;
	const value = record[key];
	return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function numberField(record: unknown, key: string): number | undefined {
	if (!isObject(record)) return undefined;
	const value = record[key];
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function bounded(value: string, limit: number): string {
	return value.length <= limit ? value : `${value.slice(0, Math.max(0, limit - 1))}…`;
}

function taskState(status: unknown): CrewTaskState {
	switch (status) {
		case "todo": return "queued";
		case "in_progress": return "running";
		case "blocked": return "blocked";
		case "review": case "in_review": return "review";
		case "done": case "completed": case "reviewed": return "completed";
		default: return "unknown";
	}
}

/**
 * Observe the Crew engine's typed review boundaries and final verdicts. An
 * unreadable feed contributes nothing; board status stays authoritative unless
 * a live dispatcher on the same task attempt has recorded a review start.
 */
type ActiveReview = { id: string; attempt: number };

function reviewActivity(active: Map<string, ActiveReview>, target: string, event: JsonObject, launchId?: string): void {
	const review = event.review;
	if (!launchId || !isObject(review) || review.dispatcher_id !== launchId || typeof review.id !== "string"
		|| typeof review.attempt !== "number" || !Number.isSafeInteger(review.attempt) || review.attempt < 0) return;
	if (event.type === "task.review.start") active.set(target, { id: review.id, attempt: review.attempt });
	if (event.type === "task.review.end" && active.get(target)?.id === review.id) active.delete(target);
}

function reviewEvidence(feedPath: string, dispatcher?: DispatcherProgress) {
	const verdicts = new Map<string, string>();
	const active = new Map<string, ActiveReview>();
	let text: string;
	try { text = readFileSync(feedPath, "utf8"); } catch { return { verdicts, active }; }
	const launchId = dispatcher?.state === "active" ? dispatcher.launchId : undefined;
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		let event: unknown;
		try { event = JSON.parse(line); } catch { continue; }
		if (!isObject(event) || typeof event.target !== "string") continue;
		if (event.type !== "task.review") { reviewActivity(active, event.target, event, launchId); continue; }
		const verdict = /\b(MAJOR_RETHINK|NEEDS_WORK|SHIP)\b/.exec(stringField(event, "preview") ?? "")?.[1];
		if (verdict !== undefined) verdicts.set(event.target, verdict);
	}
	return { verdicts, active };
}

interface TaskRead {
	tasks: CrewProgressTask[];
	total: number;
	completed: number;
}

/** Read a crew board's task JSONs. States are only mapped when the run identity
 * is verified; otherwise every state is `unknown` (never `running`). */
function boardTasks(crewDir: string, verified: boolean, feedPath: string, dispatcher?: DispatcherProgress, localReviews = new Map<string, number>()): TaskRead {
	const directory = join(crewDir, "tasks");
	const { verdicts, active } = reviewEvidence(feedPath, dispatcher);
	const tasks: CrewProgressTask[] = [];
	let completed = 0;
	for (const name of readDirectory(directory)) {
		if (!/^task-\d+\.json$/.test(name)) continue;
		const crewTaskId = basename(name, ".json");
		const record = readJson(join(directory, name));
		const rawState = verified ? taskState((record as JsonObject | undefined)?.status) : "unknown";
		const attempt = numberField(record, "attempt_count");
		const review = active.get(crewTaskId);
		const reviewing = (review?.attempt === (attempt ?? 0) || localReviews.get(crewTaskId) === (attempt ?? 0))
			&& (rawState === "completed" || rawState === "running" || rawState === "review");
		const state = reviewing ? "review" : rawState;
		if (state === "completed") completed += 1;
		const verdict = state === "review" ? undefined : verdicts.get(crewTaskId);
		const model = verified ? stringField(record, "model") : undefined;
		tasks.push({
			crew_task_id: crewTaskId,
			title: bounded(stringField(record, "title") ?? stringField(record, "summary") ?? crewTaskId, TITLE_LIMIT),
			state,
			...(model === undefined ? {} : { model: bounded(model, 160) }),
			...(verdict === undefined ? {} : { review_verdict: bounded(verdict, VERDICT_LIMIT) }),
			...(attempt === undefined ? {} : { attempt }),
		});
	}
	return {
		tasks: tasks.slice(0, CREW_PROGRESS_TASK_LIMIT),
		total: tasks.length,
		completed,
	};
}

interface RunStateSummary {
	status: CrewRunStatus;
	running: boolean;
}

function summarize(tasks: CrewProgressTask[], taskCount: number, completedCount: number, verified: boolean): RunStateSummary {
	if (!verified) return { status: "stale", running: false };
	if (tasks.some((task) => task.state === "running" || task.state === "review")) return { status: "running", running: true };
	if (taskCount > 0 && completedCount >= taskCount) return { status: "finished", running: false };
	if (tasks.some((task) => task.state === "blocked")) return { status: "blocked", running: false };
	if (tasks.some((task) => task.state === "queued")) return { status: "queued", running: false };
	return { status: "stopped", running: false };
}

export interface CrewIdentity {
	sprint_id: string;
	generation: number;
}

function roleSettings(crewDir: string, identity?: CrewIdentity): Pick<CrewProgressRun, "worker" | "reviewer"> {
	const config = readJson(join(crewDir, "config.json"));
	if (!isObject(config) || (identity && (config.sprint_id !== identity.sprint_id || config.generation !== identity.generation))) return {};
	const roles: Pick<CrewProgressRun, "worker" | "reviewer"> = {};
	for (const role of ["worker", "reviewer"] as const) {
		const configuredModel = stringField(config.models, role);
		const suffix = /:(off|minimal|low|medium|high|xhigh|max)$/.exec(configuredModel ?? "");
		const model = suffix ? configuredModel?.slice(0, -suffix[0].length) : configuredModel;
		const thinking = suffix?.[1] ?? stringField(config.thinking, role);
		if (model || thinking) roles[role] = { model: model && bounded(model, 160), thinking: thinking && bounded(thinking, 24) };
	}
	return roles;
}

export interface CrewBoardScope {
	boardDir: string;
	identity?: CrewIdentity;
	verified?: boolean;
	scope?: CrewRunScope;
	label?: string;
	completionNote?: string;
	/** Set only when the Crew reviewer runs in this Pi process. */
	localCwd?: string;
}

export function readCrewBoardProgress(options: CrewBoardScope): CrewProgressRun | undefined {
	const { boardDir, identity } = options;
	const verified = options.verified ?? (!identity || boardMatches(boardDir, identity));
	const dispatcher = verified && identity ? readDispatcher(boardDir, identity) : undefined;
	const localReviews = verified && options.localCwd ? activeTaskReviews(options.localCwd) : undefined;
	const board = boardTasks(boardDir, verified, join(dirname(boardDir), "feed.jsonl"), dispatcher, localReviews);
	if (board.total === 0) return undefined;
	return {
		scope: options.scope ?? "ordinary", sprint_id: options.label ?? identity?.sprint_id ?? "",
		generation: identity?.generation ?? null, verified, dispatcher, completionNote: options.completionNote,
		...summarize(board.tasks, board.total, board.completed, verified),
		...(verified ? roleSettings(boardDir, identity) : {}),
		task_count: board.total, completed_count: board.completed, tasks: board.tasks,
		tasks_truncated: board.total - board.tasks.length,
	};
}

function boardMatches(directory: string, identity: CrewIdentity): boolean {
	const marker = readJson(join(directory, "config.json"));
	return isObject(marker) && marker.sprint_id === identity.sprint_id && marker.generation === identity.generation;
}

export function readCrewProgress(cwd: string, nativeSession = false): CrewProgressProjection {
	const boardDir = join(cwd, ".pi", "messenger", "crew");
	if (!existsSync(join(boardDir, "plan.json"))) return { observed_at: new Date().toISOString(), runs: [] };
	const config = readJson(join(boardDir, "config.json"));
	const sprint_id = stringField(config, "sprint_id");
	const generation = numberField(config, "generation");
	const identity = sprint_id && generation !== undefined ? { sprint_id, generation } : undefined;
	const run = readCrewBoardProgress({ boardDir, identity, localCwd: nativeSession ? cwd : undefined });
	return { observed_at: new Date().toISOString(), runs: run ? [run] : [] };
}
