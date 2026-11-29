import { join } from "node:path";
import type { Task } from "../types.ts";
import { observeDispatcherTask } from "./crew-dispatcher-state.mjs";

export interface ReviewActivity {
  kind: "review";
  taskId: string;
  createdAt: string;
  attempt: number;
  generation: number;
  status: Task["status"];
  dispatchToken?: string;
  owner?: string;
  startedAt?: string;
  completedAt?: string;
}

const active = new Map<string, Set<ReviewActivity>>();

export function beginTaskReview(cwd: string, task: Task): () => void {
  const activity: ReviewActivity = {
    kind: "review",
    taskId: task.id,
    createdAt: task.created_at,
    attempt: task.attempt_count ?? 0,
    generation: task.generation ?? 0,
    status: task.status,
    dispatchToken: task.completed_dispatch ?? task.dispatch_token,
    owner: task.completed_by ?? task.assigned_to,
    startedAt: task.started_at,
    completedAt: task.completed_at,
  };
  const reviews = active.get(cwd) ?? new Set<ReviewActivity>();
  active.set(cwd, reviews);
  reviews.add(activity);
  const stop = observeDispatcherTask(join(cwd, ".pi", "messenger", "crew"), () => activity);
  return () => {
    stop();
    if (reviews.delete(activity) && reviews.size === 0) active.delete(cwd);
  };
}

export function activeTaskReviews(cwd: string): Iterable<ReviewActivity> {
  return active.get(cwd) ?? [];
}
