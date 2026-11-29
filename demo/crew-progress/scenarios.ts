import type { CrewProgressProjection, CrewProgressRun, CrewProgressTask } from "../../crew/progress/projection.ts";
import type { DispatcherProgress } from "../../crew/progress/crew-dispatcher-state.mjs";

export const SCENARIO_STEP_MS = 4_000;
type TaskState = CrewProgressTask["state"];
type Verdict = "SHIP" | "NEEDS_WORK" | "MAJOR_RETHINK";

function live(activity: NonNullable<DispatcherProgress["activity"]>): DispatcherProgress {
	return { state: "active", activity, model: "demo/dispatcher", thinking: "low" };
}

function frame(scenario: string, state: TaskState, dispatcher: DispatcherProgress, verdict?: Verdict, attempt = 1): CrewProgressRun {
	const running = state === "running" || state === "review";
	const stopped = dispatcher.state === "stopped";
	const status = stopped ? "stopped" : running ? "running" : state === "completed" ? "finished" : state === "unknown" ? "stale" : state;
	return {
		scope: "ordinary", sprint_id: `demo-${scenario}`, generation: 1, verified: stopped || state !== "unknown", running, status,
		dispatcher, worker: { model: "demo/worker", thinking: "low" }, reviewer: { model: "demo/reviewer", thinking: "medium" },
		task_count: 1, completed_count: state === "completed" ? 1 : 0, tasks_truncated: 0,
		tasks: [{ crew_task_id: "task-1", title: "Write alpha.txt", state, attempt, ...(verdict ? { review_verdict: verdict } : {}) }],
	};
}

const scenarios = {
	"review-retry": [
		frame("review-retry", "running", live("waiting")),
		frame("review-retry", "review", live("waiting")),
		frame("review-retry", "queued", live("turn"), "NEEDS_WORK"),
		frame("review-retry", "running", live("waiting"), undefined, 2),
		frame("review-retry", "review", live("waiting"), undefined, 2),
		frame("review-retry", "completed", { state: "exited" }, "SHIP", 2),
	],
	"review-blocked": [
		frame("review-blocked", "running", live("waiting")),
		frame("review-blocked", "review", live("waiting")),
		frame("review-blocked", "blocked", { state: "exited" }, "MAJOR_RETHINK"),
	],
	"dispatcher-failed": [
		frame("dispatcher-failed", "queued", { state: "starting" }),
		frame("dispatcher-failed", "queued", live("turn")),
		frame("dispatcher-failed", "queued", { state: "failed", exitCode: 1 }),
	],
	"dispatcher-stopped": [
		frame("dispatcher-stopped", "running", live("waiting")),
		frame("dispatcher-stopped", "review", live("waiting")),
		frame("dispatcher-stopped", "unknown", { state: "stopped" }),
	],
	"observation-lost": [
		frame("observation-lost", "running", live("waiting")),
		frame("observation-lost", "review", live("waiting")),
		frame("observation-lost", "unknown", { state: "unknown" }),
	],
} satisfies Record<string, CrewProgressRun[]>;

export const SCENARIO_NAMES = [...Object.keys(scenarios), "all"];

export function scenarioProgress(name: string, elapsedMs: number): CrewProgressProjection {
	if (!SCENARIO_NAMES.includes(name)) throw new Error(`Unknown scenario ${JSON.stringify(name)}. Choose: ${SCENARIO_NAMES.join(", ")}`);
	const steps = name === "all" ? Object.values(scenarios).flat() : scenarios[name as keyof typeof scenarios];
	const index = Math.min(steps.length - 1, Math.floor(Math.max(0, elapsedMs) / SCENARIO_STEP_MS));
	return { observed_at: new Date().toISOString(), runs: [steps[index]!] };
}
