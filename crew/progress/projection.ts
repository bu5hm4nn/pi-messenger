// Read-only Crew board projection. Hosts supply scope identity when they have one.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { readDispatcher, readDispatcherTasks, type DispatcherProgress } from "./crew-dispatcher-state.mjs";
import { activeTaskReviews } from "./review-activity.ts";
import { getLiveWorkers, workerActivity } from "../registry.ts";
import { hasWorkActivity } from "../live-progress.ts";

/** Which sanctioned run scope a progress row describes. */
export type CrewRunScope = "ordinary" | "scoped";

/** Observable task state. `completed` means CREW completed the attempt, never
 * that Scrumble accepted the story. */
export type CrewTaskState = "queued" | "running" | "review" | "blocked" | "completed" | "unknown";

/** Run-level state. `stale` never carries `running: true`. */
export type CrewRunStatus = "running" | "queued" | "blocked" | "finished" | "settling" | "unknown" | "stopped" | "stale";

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
	/** True only for a verified run with at least one running or reviewing task. */
	running: boolean;
	status: CrewRunStatus;
	/** Process observation; distinct from any task's execution or completion. */
	dispatcher?: DispatcherProgress;
	worker?: CrewRoleSettings;
	reviewer?: CrewRoleSettings;
	task_count: number;
	completed_count: number;
	/** Full-board counts, including rows omitted from the detail list. */
	task_state_counts?: Record<CrewTaskState, number>;
	/** Fingerprint of meaningful task outcomes across the full board. */
	task_outcome_key?: string;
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
export const CREW_TASK_STATE_ORDER = { running: 0, review: 1, blocked: 2, queued: 3, completed: 4, unknown: 5 };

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

function reviewMatches(review: JsonObject, task: JsonObject): boolean {
	return typeof review.createdAt === "string" && review.createdAt === task.created_at
		&& review.attempt === (task.attempt_count ?? 0) && review.generation === (task.generation ?? 0)
		&& review.status === task.status && review.dispatchToken === (task.completed_dispatch ?? task.dispatch_token)
		&& review.owner === (task.completed_by ?? task.assigned_to)
		&& review.startedAt === task.started_at && review.completedAt === task.completed_at;
}

function reviewVerdict(task: JsonObject): string | undefined {
	const attempt = task.last_review_attempt;
	if (!isObject(attempt) || typeof attempt.created_at !== "string" || attempt.created_at !== task.created_at
		|| attempt.attempt_count !== (task.attempt_count ?? 0) || attempt.generation !== (task.generation ?? 0)) return;
	// A manual review of ongoing work is not a review of the later completion.
	// Reviews of done attempts may also appear on their reopened/blocked rows.
	if (attempt.reviewed_status !== "done"
		&& !(attempt.reviewed_status === "in_progress" && task.status === "in_progress")) return;
	const verdict = stringField(task.last_review, "verdict");
	if (verdict === "SHIP" || verdict === "NEEDS_WORK" || verdict === "MAJOR_RETHINK") return verdict;
}

function taskState(task: JsonObject, activities: JsonObject[]): CrewTaskState {
	const status = task.status;
	if ((status === "done" || status === "in_progress")
		&& activities.some((activity) => activity.kind === "review" && reviewMatches(activity, task))) return "review";
	switch (status) {
		case "todo": return "queued";
		case "in_progress": return hasWorker(task, activities) ? "running" : "unknown";
		case "blocked": return "blocked";
		case "done": case "completed": case "reviewed": return "completed";
		default: return "unknown";
	}
}

function hasWorker(task: JsonObject, activities: JsonObject[]): boolean {
	const completed = task.status === "done";
	const token = stringField(task, completed ? "completed_dispatch" : "dispatch_token");
	const owner = stringField(task, completed ? "completed_by" : "assigned_to");
	return !!token && !!owner && activities.some((activity) => activity.kind === "worker"
		&& activity.dispatchToken === token && activity.owner === owner);
}

function taskActivities(boardDir: string, dispatcher?: DispatcherProgress, localCwd?: string): Map<string, JsonObject[]> {
	const activities = new Map<string, JsonObject[]>();
	const add = (activity: unknown) => {
		if (!isObject(activity) || typeof activity.taskId !== "string") return;
		const entries = activities.get(activity.taskId) ?? [];
		entries.push(activity);
		activities.set(activity.taskId, entries);
	};
	if (dispatcher?.state === "active" && dispatcher.launchId) {
		for (const activity of readDispatcherTasks(boardDir, dispatcher.launchId)) add(activity);
	}
	if (localCwd) {
		for (const entry of getLiveWorkers(localCwd)) add(workerActivity(entry));
		for (const review of activeTaskReviews(localCwd)) add(review);
	}
	return activities;
}

/** Read the full board before limiting its rows. An unverified run cannot
 * borrow worker, review or verdict evidence from its board. */
function boardTasks(crewDir: string, verified: boolean, activities: Map<string, JsonObject[]>) {
	const directory = join(crewDir, "tasks");
	const counts = { running: 0, review: 0, blocked: 0, queued: 0, completed: 0, unknown: 0 };
	const tasks: CrewProgressTask[] = [];
	const outcomes = createHash("sha256");
	let workerDraining = false;
	for (const name of readDirectory(directory)) {
		if (!/^task-\d+\.json$/.test(name)) continue;
		const crewTaskId = basename(name, ".json");
		const record = readJson(join(directory, name));
		const observed = activities.get(crewTaskId) ?? [];
		const state = verified && isObject(record) ? taskState(record, observed) : "unknown";
		counts[state] += 1;
		if (state === "completed" && isObject(record) && hasWorker(record, observed)) workerDraining = true;
		const verdict = verified && state !== "review" && isObject(record) ? reviewVerdict(record) : undefined;
		const attempt = numberField(record, "attempt_count");
		const model = verified ? stringField(record, "model") : undefined;
		const title = bounded(stringField(record, "title") ?? stringField(record, "summary") ?? crewTaskId, TITLE_LIMIT);
		outcomes.update(JSON.stringify([crewTaskId, title, state, attempt, verdict]));
		tasks.push({
			crew_task_id: crewTaskId,
			title,
			state,
			...(model === undefined ? {} : { model: bounded(model, 160) }),
			...(verdict === undefined ? {} : { review_verdict: verdict }),
			...(attempt === undefined ? {} : { attempt }),
		});
	}
	return { tasks, counts, workerDraining, outcomeKey: outcomes.digest("hex") };
}

function summarize(counts: Record<CrewTaskState, number>, taskCount: number, verified: boolean, settling: boolean): CrewRunStatus {
	if (!verified) return "stale";
	if (counts.running || counts.review) return "running";
	if (counts.completed === taskCount) return settling ? "settling" : "finished";
	if (counts.unknown) return "unknown";
	if (counts.blocked) return "blocked";
	if (counts.queued) return "queued";
	return "stopped";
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
	/** Set only when Crew workers/reviewers run in this Pi process. */
	localCwd?: string;
}

export function readCrewBoardProgress(options: CrewBoardScope): CrewProgressRun | undefined {
	const { boardDir, identity } = options;
	const verified = options.verified ?? (!identity || boardMatches(boardDir, identity));
	const dispatcher = verified && identity ? readDispatcher(boardDir, identity) : undefined;
	const localCwd = verified ? options.localCwd : undefined;
	const board = boardTasks(boardDir, verified, taskActivities(boardDir, dispatcher, localCwd));
	const task_count = board.tasks.length;
	if (task_count === 0) return undefined;
	const planCreatedAt = localCwd && stringField(readJson(join(boardDir, "plan.json")), "created_at");
	const settling = board.workerDraining || !!(localCwd && planCreatedAt && hasWorkActivity(localCwd, planCreatedAt));
	const status = summarize(board.counts, task_count, verified, settling);
	const tasks = board.tasks.sort((a, b) => CREW_TASK_STATE_ORDER[a.state] - CREW_TASK_STATE_ORDER[b.state])
		.slice(0, CREW_PROGRESS_TASK_LIMIT);
	return {
		scope: options.scope ?? "ordinary", sprint_id: options.label ?? identity?.sprint_id ?? "",
		generation: identity?.generation ?? null, verified, dispatcher, completionNote: options.completionNote,
		status, running: status === "running",
		...(verified ? roleSettings(boardDir, identity) : {}),
		task_count, completed_count: board.counts.completed, task_state_counts: board.counts, task_outcome_key: board.outcomeKey,
		tasks, tasks_truncated: task_count - tasks.length,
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
