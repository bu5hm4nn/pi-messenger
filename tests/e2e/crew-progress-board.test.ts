import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ChildProcess } from "node:child_process";
import { afterEach, expect, test, vi } from "vitest";
import { appendFeedEvent, type FeedEvent } from "../../feed.ts";
import { applyReview, blockTask, claimTaskForDispatch, completeTask, createPlan, createTask, deletePlan,
  getCrewDir, getTask, resetTask, reviewAttempt, setTaskSpec, startTask } from "../../crew/store.ts";
import { beginDispatcher, readDispatcher, updateDispatcher } from "../../crew/progress/crew-dispatcher-state.mjs";
import { spawnObservedDispatcher } from "../../crew/progress/dispatcher.ts";
import { runCrewBoardPty } from "./crew-progress-pty.ts";
import { CREW_PROGRESS_TASK_LIMIT, readCrewBoardProgress, readCrewProgress } from "../../crew/progress/projection.ts";
import { beginTaskReview } from "../../crew/progress/review-activity.ts";
import { CREW_PROGRESS_RETENTION_MS, createCrewProgressController, renderCrewProgressWidget } from "../../crew/progress/widget.ts";
import { registerWorker, unregisterWorker } from "../../crew/registry.ts";
import type { ReviewFeedback } from "../../crew/types.ts";

const scratch: string[] = [];
const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const stop of cleanup.splice(0)) stop();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true });
});

function board() {
  const cwd = mkdtempSync(join(tmpdir(), "crew-progress-board-"));
  scratch.push(cwd);
  createPlan(cwd, "README.md");
  const task = createTask(cwd, "Write alpha.txt");
  return { cwd, dir: getCrewDir(cwd), task };
}

function detached(dir: string) {
  const identity = { sprint_id: "crew-e2e", generation: 1 };
  writeFileSync(join(dir, "config.json"), JSON.stringify(identity));
  const launch = beginDispatcher(dir, identity);
  updateDispatcher(dir, launch, "active");
  vi.stubEnv("PI_MESSENGER_DISPATCHER_DIR", dir);
  vi.stubEnv("PI_MESSENGER_DISPATCHER_ID", launch);
  return { launch, identity };
}

function feed(cwd: string, taskId: string, type: FeedEvent["type"], attempt: number, dispatcher_id?: string, preview?: string) {
  return appendFeedEvent(cwd, {
    type, target: taskId, agent: "crew-reviewer", ts: new Date().toISOString(), preview,
    review: { id: "11111111-2222-4333-8444-555555555555", attempt, dispatcher_id },
  });
}

function review(cwd: string, taskId: string) {
  const stop = beginTaskReview(cwd, getTask(cwd, taskId)!);
  cleanup.push(stop);
  return stop;
}

function trackWorker(cwd: string, taskId: string, dispatchToken: string | undefined) {
  const proc = { pid: 1, exitCode: null, signalCode: null as NodeJS.Signals | null };
  const child = proc as unknown as ChildProcess;
  registerWorker({ type: "worker", cwd, taskId, proc: child, name: "demo-worker", dispatchToken });
  const stop = () => unregisterWorker(cwd, taskId, child);
  cleanup.push(stop);
  return { proc, stop };
}

function start(cwd: string, taskId: string) {
  const token = claimTaskForDispatch(cwd, taskId, "demo-worker")!.dispatch_token;
  expect(startTask(cwd, taskId, "demo-worker", { dispatchToken: token })).not.toBeNull();
  return token;
}

function complete(cwd: string, taskId: string, token?: string) {
  expect(completeTask(cwd, taskId, "Done", undefined, "demo-worker", { dispatchToken: token })).not.toBeNull();
}

function feedback(verdict: ReviewFeedback["verdict"]): ReviewFeedback {
  return { verdict, reviewed_at: new Date().toISOString(), summary: "Demo verdict", issues: [], suggestions: [] };
}

function render(cwd: string, local = false) {
  return renderCrewProgressWidget(readCrewProgress(cwd, local), true).join("\n");
}

test.each([false, true])("persisted in_progress requires exact live ownership (native: %s)", (local) => {
  const { cwd, dir, task } = board();
  if (!local) detached(dir);
  const token = start(cwd, task.id);
  const run = () => readCrewProgress(cwd, local).runs[0];
  expect(run()).toMatchObject({ status: "unknown", running: false, tasks: [{ state: "unknown" }] });
  expect(render(cwd, local)).toContain("work status unknown");
  expect(render(cwd, local)).not.toContain("not running");
  trackWorker(cwd, task.id, "obsolete-token");
  expect(run()?.tasks[0]?.state).toBe("unknown");
  const { proc, stop } = trackWorker(cwd, task.id, token);
  expect(run()).toMatchObject({ status: "running", running: true, tasks: [{ state: "running" }] });
  proc.signalCode = "SIGTERM";
  if (!local) stop();
  expect(run()?.tasks[0]?.state).toBe("unknown");
});

test("a native task.done remains settling while its own worker drains", () => {
  const { cwd, task } = board();
  const token = start(cwd, task.id);
  const { stop } = trackWorker(cwd, task.id, token);
  complete(cwd, task.id, token);
  expect(readCrewProgress(cwd, true).runs[0]).toMatchObject({ status: "settling", running: false, completed_count: 1 });
  expect(render(cwd, true)).toContain("tasks done · settling");
  expect(render(cwd, true)).not.toContain("crew done");
  stop();
  expect(render(cwd, true)).toContain("crew done");
});

test("summarizes and prioritizes the full board before the widget's 50-row cap", () => {
  const { cwd, dir } = board();
  for (let i = 2; i <= 100; i++) {
    writeFileSync(join(dir, "tasks", `task-${i}.json`), JSON.stringify({ id: `task-${i}`, title: `Task ${i}`, status: "todo" }));
  }
  // Put the interesting rows beyond the old lexicographic truncation boundary.
  writeFileSync(join(dir, "tasks", ".task-seq"), "9995\n");
  const running = createTask(cwd, "Running");
  const reviewing = createTask(cwd, "Reviewing");
  const blocked = createTask(cwd, "Blocked");
  const done = createTask(cwd, "Completed");
  const token = start(cwd, running.id);
  trackWorker(cwd, running.id, token);
  complete(cwd, reviewing.id, start(cwd, reviewing.id));
  const stop = review(cwd, reviewing.id);
  blockTask(cwd, blocked.id, "Needs help");
  complete(cwd, done.id, start(cwd, done.id));
  const run = () => readCrewProgress(cwd, true).runs[0]!;
  expect(run()).toMatchObject({ status: "running", running: true, task_count: 104, completed_count: 1, tasks_truncated: 54 });
  expect(run().tasks).toHaveLength(CREW_PROGRESS_TASK_LIMIT);
  expect(run().tasks.slice(0, 3).map((task) => [task.crew_task_id, task.state])).toEqual([
    [running.id, "running"], [reviewing.id, "review"], [blocked.id, "blocked"],
  ]);
  expect(run().tasks).not.toContainEqual(expect.objectContaining({ crew_task_id: done.id }));
  expect(renderCrewProgressWidget(readCrewProgress(cwd, true), false)[0]).toContain(
    "(1 running, 1 reviewing, 100 queued, 1 blocked, 1/104 done)",
  );
  expect(render(cwd, true)).toContain("54 more tasks (not shown)");
  stop();
  complete(cwd, running.id, token);
  expect(run()).toMatchObject({ status: "blocked", running: false, completed_count: 3 });
});

test("a persisted verdict beyond the row cap re-arms a dismissed widget only once", () => {
  vi.useFakeTimers();
  const { cwd, task } = board();
  for (let i = 0; i < CREW_PROGRESS_TASK_LIMIT; i++) createTask(cwd, `Queued task ${i}`);
  complete(cwd, task.id, start(cwd, task.id));
  const before = readCrewProgress(cwd).runs[0]!;
  expect(before.tasks.every((row) => row.crew_task_id !== task.id)).toBe(true);
  expect(before.tasks_truncated).toBe(1);

  const setWidget = vi.fn();
  const controller = createCrewProgressController({ cwd: () => cwd, setWidget });
  cleanup.push(controller.dispose);
  controller.refresh();
  expect(setWidget.mock.lastCall?.[1]).toBeTypeOf("function");
  vi.advanceTimersByTime(CREW_PROGRESS_RETENTION_MS);
  expect(setWidget.mock.lastCall?.[1]).toBeUndefined();

  const ship = () => applyReview(cwd, task.id, feedback("SHIP"), { status: "done", owner: "demo-worker" });
  expect(ship()).not.toBeNull();
  expect(readCrewProgress(cwd).runs[0]).toMatchObject({ tasks: before.tasks, task_state_counts: before.task_state_counts });
  controller.refresh();
  expect(setWidget.mock.lastCall?.[1]).toBeTypeOf("function");
  vi.advanceTimersByTime(CREW_PROGRESS_RETENTION_MS - 1);
  expect(ship()).not.toBeNull(); // Same verdict with a new review timestamp.
  controller.refresh();
  vi.advanceTimersByTime(1);
  controller.refresh();
  expect(setWidget.mock.lastCall?.[1]).toBeUndefined();
  expect(setWidget).toHaveBeenCalledTimes(4);
});

test.each([false, true])("overlapping reviews survive missing feed ends (native: %s)", (local) => {
  const { cwd, dir, task } = board();
  const launch = local ? undefined : detached(dir).launch;
  complete(cwd, task.id, start(cwd, task.id));
  expect(feed(cwd, task.id, "task.review.start", 1, launch)).toBe(true);
  expect(render(cwd, local)).not.toContain("reviewing"); // feed alone proves nothing
  const first = review(cwd, task.id);
  const second = review(cwd, task.id);
  expect(render(cwd, local)).toMatch(/task-1.*reviewing/);
  expect(readCrewProgress(cwd, local).runs[0]?.completed_count).toBe(0);
  second(); // previously ending the latest review erased the older one
  expect(render(cwd, local)).toMatch(/task-1.*reviewing/);
  rmSync(join(dir, "..", "feed.jsonl")); // entire feed can be pruned while a review is live
  expect(render(cwd, local)).toMatch(/task-1.*reviewing/);
  feed(cwd, task.id, "task.review.start", 1, launch);
  first(); // neither reviewer publishes its end to this feed
  expect(render(cwd, local)).toMatch(/task-1.*completed/);
  expect(render(cwd, local)).not.toContain("reviewing");
});

test("detached leases are fenced by receipt freshness, terminal receipt and replacement launch", () => {
  vi.useFakeTimers();
  const { cwd, dir, task } = board();
  const { launch, identity } = detached(dir);
  const worker = createTask(cwd, "Running alongside review");
  trackWorker(cwd, worker.id, start(cwd, worker.id));
  complete(cwd, task.id, start(cwd, task.id));
  review(cwd, task.id);
  const state = (id: string) => readCrewProgress(cwd).runs[0]?.tasks.find((t) => t.crew_task_id === id)?.state;
  expect(state(task.id)).toBe("review");
  expect(state(worker.id)).toBe("running");
  vi.advanceTimersByTime(13_000); // lease heartbeats do not rescue a dead dispatcher
  expect(readCrewProgress(cwd).runs[0]?.dispatcher).toMatchObject({ state: "unknown" });
  expect(state(task.id)).toBe("completed");
  expect(state(worker.id)).toBe("unknown");

  // A live dispatcher heartbeat alone cannot keep a dead publisher's lease alive.
  vi.setSystemTime(Date.now() + 13_000);
  updateDispatcher(dir, launch, "active");
  expect(state(task.id)).toBe("completed");
  expect(state(worker.id)).toBe("unknown");
  vi.advanceTimersByTime(2_000);
  expect(state(task.id)).toBe("review");
  const replacement = beginDispatcher(dir, identity);
  updateDispatcher(dir, replacement, "active");
  expect(state(task.id)).toBe("completed");
  expect(state(worker.id)).toBe("unknown");
  vi.stubEnv("PI_MESSENGER_DISPATCHER_ID", replacement);
  review(cwd, task.id);
  expect(state(task.id)).toBe("review");
  updateDispatcher(dir, replacement, "failed", 7);
  updateDispatcher(dir, replacement, "active"); // late heartbeat cannot supersede terminal receipt
  expect(readCrewProgress(cwd).runs[0]?.dispatcher).toMatchObject({ state: "failed" });
  expect(state(task.id)).toBe("completed");
});

test("persisted verdicts follow retry and replan, not the best-effort feed or recycled task ID", () => {
  const { cwd, dir, task } = board();
  complete(cwd, task.id, start(cwd, task.id));
  const stop = review(cwd, task.id);
  const apply = (verdict: ReviewFeedback["verdict"]) => applyReview(cwd, task.id, feedback(verdict), { status: "done", owner: "demo-worker" });
  expect(apply("NEEDS_WORK")).not.toBeNull();
  expect(render(cwd, true)).toMatch(/task-1.*queued.*NEEDS_WORK/);
  const retry = start(cwd, task.id);
  expect(render(cwd, true)).not.toContain("NEEDS_WORK");
  complete(cwd, task.id, retry);
  expect(render(cwd, true)).not.toContain("reviewing"); // still-live review is for attempt one
  stop();
  expect(apply("MAJOR_RETHINK")).not.toBeNull();
  expect(render(cwd)).toMatch(/task-1.*blocked.*MAJOR_RETHINK/);
  resetTask(cwd, task.id);
  expect(getTask(cwd, task.id)?.last_review?.verdict).toBe("MAJOR_RETHINK"); // retain retry feedback
  expect(render(cwd)).not.toContain("MAJOR_RETHINK");

  // Leave an old review in flight across the external board replacement.
  complete(cwd, task.id, start(cwd, task.id));
  review(cwd, task.id);
  deletePlan(cwd);
  // Simulate a legacy/external replan that replaced the entire task directory.
  rmSync(join(dir, "tasks", ".task-seq"));
  createPlan(cwd, "replacement.md");
  const replacement = createTask(cwd, "Replacement");
  expect(replacement.id).toBe(task.id);
  feed(cwd, task.id, "task.review", 1, undefined, "MAJOR_RETHINK");
  expect(render(cwd)).not.toContain("MAJOR_RETHINK");
  for (let i = 0; i < 2; i++) {
    start(cwd, task.id);
    resetTask(cwd, task.id);
  }
  complete(cwd, task.id, start(cwd, task.id)); // same attempt number as the old review
  expect(apply("SHIP")).not.toBeNull();
  expect(render(cwd, true)).toMatch(/task-1.*completed.*SHIP/);
  const stale = readCrewBoardProgress({ boardDir: dir, verified: false });
  expect(stale?.tasks[0]?.review_verdict).toBeUndefined();
});

test("a verdict applied after a spec edit retains the reviewed generation, not the new one", () => {
  const { cwd, task } = board();
  complete(cwd, task.id, start(cwd, task.id));
  const snapshot = getTask(cwd, task.id)!;
  expect(setTaskSpec(cwd, task.id, "Updated requirements")).toBe(true);
  expect(applyReview(cwd, task.id, feedback("SHIP"), {
    status: "done", dispatchToken: snapshot.completed_dispatch, reviewedAttempt: reviewAttempt(snapshot),
  })?.last_review?.verdict).toBe("SHIP"); // engine gate unchanged
  expect(render(cwd)).not.toContain("SHIP");
});

test.runIf(process.env.PI_MESSENGER_E2E === "1")("fullscreen Pi follows a real Crew board and detached review receipt offline", async () => {
  const { cwd, dir, task } = board();
  const identity = { sprint_id: "crew-pty", generation: 1 };
  writeFileSync(join(dir, "config.json"), JSON.stringify(identity));
  const fixture = fileURLToPath(new URL("./fixtures/crew-progress-dispatcher.mjs", import.meta.url));
  const gate = join(cwd, "review-may-finish");
  const finishReview = () => writeFileSync(gate, "");
  let started = false;
  try {
    const { reviewing, blocked, cleared } = await runCrewBoardPty(cwd, () => {
      spawnObservedDispatcher({ cwd, boardDir: dir, identity, bin: process.execPath,
        args: ["--experimental-strip-types", fixture, task.id, gate], env: { PATH: process.env.PATH, HOME: cwd },
      });
      started = true;
    }, finishReview);
    expect(reviewing).toContain("Ctrl+O collapse");
    expect(reviewing).toContain("task-1 Write alpha.txt · reviewing");
    expect(blocked).toContain("task-1 Write alpha.txt · blocked [MAJOR_RETHINK]");
    expect(blocked).toContain("Dispatcher · failed (exit 7)");
    expect(cleared).not.toContain("Write alpha.txt");
  } finally {
    if (started) {
      finishReview();
      await vi.waitFor(() => expect(readDispatcher(dir, identity)?.state).toBe("failed"), { timeout: 3_000 });
    }
  }
}, 45_000);
