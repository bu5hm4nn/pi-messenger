// In-process review observation supports native Messenger sessions, where there
// is no detached dispatcher or run receipt. Host observers use the feed instead.
const active = new Map<string, Map<string, Map<string, number>>>();

export function beginTaskReview(cwd: string, taskId: string, id: string, attempt: number): () => void {
  const tasks = active.get(cwd) ?? new Map<string, Map<string, number>>();
  const reviews = tasks.get(taskId) ?? new Map<string, number>();
  active.set(cwd, tasks);
  tasks.set(taskId, reviews);
  reviews.set(id, attempt);
  return () => {
    reviews.delete(id);
    if (reviews.size === 0) tasks.delete(taskId);
    if (tasks.size === 0) active.delete(cwd);
  };
}

export function activeTaskReviews(cwd: string): Map<string, number> {
  return new Map(Array.from(active.get(cwd) ?? [], ([taskId, reviews]) => [taskId, Math.max(...reviews.values())]));
}
