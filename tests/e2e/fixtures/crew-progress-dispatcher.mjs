// Offline backend: use the real task store and review publisher, not a model or
// canned widget projection. The PTY test controls when the reviewer returns.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { applyReview, claimTaskForDispatch, completeTask, reviewAttempt, startTask } from "../../../crew/store.ts";
import { beginTaskReview } from "../../../crew/progress/review-activity.ts";

const [taskId, finish] = process.argv.slice(2);
const cwd = process.cwd();
const owner = "offline-worker";
const dispatchToken = claimTaskForDispatch(cwd, taskId, owner)?.dispatch_token;
assert.ok(dispatchToken);
assert.ok(startTask(cwd, taskId, owner, { dispatchToken }));
const completed = completeTask(cwd, taskId, "Offline fixture done", undefined, owner, { dispatchToken });
assert.ok(completed);
const stop = beginTaskReview(cwd, completed);
try {
  const timeout = AbortSignal.timeout(20_000);
  while (!existsSync(finish)) await delay(50, undefined, { signal: timeout });
  assert.ok(applyReview(cwd, taskId, {
    verdict: "MAJOR_RETHINK", reviewed_at: new Date().toISOString(), summary: "Offline fixture rejected", issues: [], suggestions: [],
  }, { status: "done", owner, dispatchToken, reviewedAttempt: reviewAttempt(completed) }));
} finally {
  stop();
}
process.exitCode = 7;
