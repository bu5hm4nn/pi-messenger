import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { appendFeedEvent, type FeedEvent } from "../../feed.ts";
import { applyReview, completeTask, createPlan, createTask, getCrewDir, startTask } from "../../crew/store.ts";
import { beginDispatcher, updateDispatcher } from "../../crew/progress/crew-dispatcher-state.mjs";
import { readCrewProgress } from "../../crew/progress/projection.ts";
import { beginTaskReview } from "../../crew/progress/review-activity.ts";
import { renderCrewProgressWidget } from "../../crew/progress/widget.ts";

const scratch: string[] = [];
afterEach(() => { for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true }); });

function board() {
  const cwd = mkdtempSync(join(tmpdir(), "crew-progress-board-"));
  scratch.push(cwd);
  createPlan(cwd, "README.md");
  const task = createTask(cwd, "Write alpha.txt");
  return { cwd, dir: getCrewDir(cwd), task };
}

function render(cwd: string, local = false) {
  return renderCrewProgressWidget(readCrewProgress(cwd, local), true).join("\n");
}

test("detached board and feed carry the same task through review, retry, and block", () => {
  const { cwd, dir, task } = board();
  const identity = { sprint_id: "crew-e2e", generation: 1 };
  writeFileSync(join(dir, "config.json"), JSON.stringify(identity));
  const dispatcher_id = beginDispatcher(dir, identity);
  updateDispatcher(dir, dispatcher_id, "active");
  const event = (type: FeedEvent["type"], attempt: number, preview?: string) => appendFeedEvent(cwd, {
    type, target: task.id, agent: "crew-reviewer", ts: new Date().toISOString(), preview,
    review: { id: "11111111-2222-4333-8444-555555555555", attempt, dispatcher_id },
  });
  const complete = () => completeTask(cwd, task.id, "Done", undefined, "demo-worker");
  const apply = (verdict: "NEEDS_WORK" | "MAJOR_RETHINK") => applyReview(cwd, task.id, {
    verdict, reviewed_at: new Date().toISOString(), summary: "Demo verdict", issues: [], suggestions: [],
  }, { status: "done", owner: "demo-worker" });
  expect(startTask(cwd, task.id, "demo-worker")).not.toBeNull();
  expect(render(cwd)).toMatch(/task-1.*running/);
  expect(complete()).not.toBeNull();
  event("task.review.start", 1);
  expect(render(cwd)).toMatch(/task-1.*reviewing/);
  expect(readCrewProgress(cwd).runs[0]?.completed_count).toBe(0);
  event("task.review.end", 1);
  expect(apply("NEEDS_WORK")).not.toBeNull();
  event("task.review", 1, "NEEDS_WORK");
  expect(render(cwd)).toMatch(/task-1.*queued.*NEEDS_WORK/);
  expect(startTask(cwd, task.id, "demo-worker")).not.toBeNull();
  expect(complete()).not.toBeNull();
  event("task.review.start", 2);
  expect(render(cwd)).toMatch(/task-1.*reviewing/);
  event("task.review.end", 2);
  expect(apply("MAJOR_RETHINK")).not.toBeNull();
  event("task.review", 2, "MAJOR_RETHINK");
  expect(render(cwd)).toMatch(/task-1.*blocked.*MAJOR_RETHINK/);
});

test("native session sees its own active reviewer with no dispatcher registration", () => {
  const { cwd, task } = board();
  expect(startTask(cwd, task.id, "demo-worker")).not.toBeNull();
  expect(completeTask(cwd, task.id, "Done", undefined, "demo-worker")).not.toBeNull();
  const end = beginTaskReview(cwd, task.id, "review", 1);
  try {
    expect(render(cwd, true)).toMatch(/task-1.*reviewing/);
    expect(render(cwd, false)).not.toContain("reviewing");
  } finally { end(); }
  expect(render(cwd, true)).toMatch(/task-1.*completed/);
});
