import * as fs from "node:fs";
import * as path from "node:path";
import { execSync } from "node:child_process";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MessengerState } from "../../lib.ts";
import { createTempCrewDirs } from "../helpers/temp-dirs.ts";

vi.mock("../../crew/agents.ts", () => ({
  spawnAgents: vi.fn(),
}));

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

function git(args: string, cwd: string): string {
  return execSync(`git ${args}`, { cwd, encoding: "utf-8", env: GIT_ENV }).trim();
}

function initRepo(cwd: string): string {
  git("init -q -b main", cwd);
  fs.writeFileSync(path.join(cwd, ".gitignore"), ".pi/\n");
  fs.writeFileSync(path.join(cwd, "README.md"), "# repo\n");
  git("add .", cwd);
  git("commit -qm init", cwd);
  return git("rev-parse HEAD", cwd);
}

function commitFile(cwd: string, file: string, content: string, message: string): void {
  fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
  fs.writeFileSync(path.join(cwd, file), content);
  git("add .", cwd);
  git(`commit -qm "${message}"`, cwd);
}

interface Fixture {
  cwd: string;
  base: string;
  taskId: string;
}

async function createReviewedTask({ completed = true } = {}): Promise<Fixture> {
  const store = await import("../../crew/store.ts");
  const dirs = createTempCrewDirs();
  const cwd = dirs.cwd;
  const base = initRepo(cwd);
  store.createPlan(cwd, "docs/PRD.md");
  const task = store.createTask(cwd, "Build feature");
  const claimed = store.claimTaskForDispatch(cwd, task.id, "TestWorker");
  store.startTask(cwd, task.id, "TestWorker", {
    baseCommit: base,
    dispatchToken: claimed?.dispatch_token,
  });
  if (completed) {
    store.completeTask(cwd, task.id, "Done", undefined, "TestWorker", { dispatchToken: claimed?.dispatch_token });
  }

  // crew-reviewer agent so reviewImplementation passes discovery
  const agentsDir = path.join(cwd, ".pi", "messenger", "crew", "agents");
  fs.mkdirSync(agentsDir, { recursive: true });
  fs.writeFileSync(
    path.join(agentsDir, "crew-reviewer.md"),
    `---\nname: crew-reviewer\ndescription: Test reviewer\n---\nYou are a test reviewer.\n`
  );

  return { cwd, base, taskId: task.id };
}

describe("reviewImplementation diff source", () => {
  let spawnAgentsMock: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    vi.resetModules();
    const agents = await import("../../crew/agents.ts");
    spawnAgentsMock = agents.spawnAgents as ReturnType<typeof vi.fn>;
    spawnAgentsMock.mockReset();
    spawnAgentsMock.mockResolvedValue([
      { exitCode: 0, output: "## Verdict: SHIP\nLooks good.\n" },
    ]);
  });

  async function runReview(cwd: string, taskId: string): Promise<string> {
    const { reviewImplementation } = await import("../../crew/handlers/review.ts");
    const r = await reviewImplementation(cwd, taskId);
    const details = (r as { details?: Record<string, unknown> }).details ?? {};
    expect(details).toEqual(expect.objectContaining({ mode: "review", taskId }));
    expect(spawnAgentsMock).toHaveBeenCalledTimes(1);
    return spawnAgentsMock.mock.calls[0][0][0].task as string;
  }

  it("reports the task attempt's review start and ends it even if the reviewer rejects", async () => {
    const { cwd, taskId } = await createReviewedTask();
    const { readFeedEvents } = await import("../../feed.ts");
    const { reviewImplementation } = await import("../../crew/handlers/review.ts");
    const { beginDispatcher, updateDispatcher } = await import("../../crew/progress/crew-dispatcher-state.mjs");
    const { readCrewProgress } = await import("../../crew/progress/projection.ts");
    const dir = path.join(cwd, ".pi", "messenger", "crew");
    const identity = { sprint_id: "review-diff", generation: 1 };
    fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify(identity));
    const dispatcherId = beginDispatcher(dir, identity);
    updateDispatcher(dir, dispatcherId, "active");
    vi.stubEnv("PI_MESSENGER_DISPATCHER_DIR", dir);
    vi.stubEnv("PI_MESSENGER_DISPATCHER_ID", dispatcherId);
    const state = () => readCrewProgress(cwd).runs[0]?.tasks[0]?.state;
    try {
      spawnAgentsMock.mockImplementationOnce(async () => {
        expect(state()).toBe("review");
        const [start] = readFeedEvents(cwd, 1);
        expect(start).toMatchObject({ type: "task.review.start", target: taskId,
          review: { id: expect.any(String), attempt: 1, dispatcher_id: dispatcherId } });
        throw new Error("reviewer rejected");
      });
      await expect(reviewImplementation(cwd, taskId)).rejects.toThrow("reviewer rejected");
      expect(state()).toBe("completed");
      const [start, end] = readFeedEvents(cwd, 2);
      expect(end).toMatchObject({ type: "task.review.end", target: taskId, review: start!.review });
    } finally { vi.unstubAllEnvs(); }
  });

  it("projects the persisted verdict of a manual review even without a verdict feed event", async () => {
    const { cwd, taskId } = await createReviewedTask();
    const { execute } = await import("../../crew/handlers/review.ts");
    const { createMockContext } = await import("../helpers/mock-context.ts");
    const { readCrewProgress } = await import("../../crew/progress/projection.ts");
    const { readFeedEvents } = await import("../../feed.ts");
    const run = () => readCrewProgress(cwd, true).runs[0];
    spawnAgentsMock.mockImplementationOnce(async () => {
      expect(run()?.tasks[0]?.state).toBe("review");
      return [{ exitCode: 0, output: "## Verdict: SHIP\nLooks good.\n" }];
    });
    const response = await execute({ action: "review", target: taskId }, createMockContext(cwd));
    expect(response.details).toMatchObject({ applied: true });
    expect(run()?.tasks[0]).toMatchObject({ state: "completed", review_verdict: "SHIP" });
    expect(readFeedEvents(cwd, 10).filter((event) => event.type === "task.review")).toEqual([]);
  });

  it("keeps an in-progress SHIP as feedback, not as a verdict on the later task.done", async () => {
    const { cwd, taskId } = await createReviewedTask({ completed: false });
    const { getTask } = await import("../../crew/store.ts");
    const { execute: review } = await import("../../crew/handlers/review.ts");
    const { execute: task } = await import("../../crew/handlers/task.ts");
    const { createMockContext } = await import("../helpers/mock-context.ts");
    const { readCrewProgress } = await import("../../crew/progress/projection.ts");
    const ctx = createMockContext(cwd);
    const row = () => readCrewProgress(cwd, true).runs[0]?.tasks[0];

    expect((await review({ action: "review", target: taskId }, ctx)).details).toMatchObject({ applied: true });
    expect(row()?.review_verdict).toBe("SHIP");
    const dispatchToken = getTask(cwd, taskId)?.dispatch_token;
    expect(dispatchToken).toBeTruthy();
    vi.stubEnv("PI_CREW_DISPATCH", dispatchToken);
    try {
      const done = await task("done", { id: taskId, summary: "Additional work finished" },
        { agentName: "TestWorker" } as MessengerState, ctx);
      expect(done.details).toMatchObject({ mode: "task.done", task: { status: "done" } });
    } finally { vi.unstubAllEnvs(); }
    expect(row()?.state).toBe("completed");
    expect(row()?.review_verdict).toBeUndefined();
    expect(getTask(cwd, taskId)).toMatchObject({ last_review: { verdict: "SHIP" },
      last_review_attempt: { reviewed_status: "in_progress" } });
  });

  it("retains manual review feedback after a split without showing a verdict on the milestone", async () => {
    const { cwd, taskId } = await createReviewedTask({ completed: false });
    const store = await import("../../crew/store.ts");
    const { execute: review } = await import("../../crew/handlers/review.ts");
    const { execute: task } = await import("../../crew/handlers/task.ts");
    const { createMockContext } = await import("../helpers/mock-context.ts");
    const { readCrewProgress } = await import("../../crew/progress/projection.ts");
    const ctx = createMockContext(cwd);
    const parent = () => readCrewProgress(cwd, true).runs[0]?.tasks.find(row => row.crew_task_id === taskId);

    const reviewed = await review({ action: "review", target: taskId }, ctx);
    expect(reviewed.details).toMatchObject({ applied: true });
    expect(parent()?.review_verdict).toBe("SHIP");

    const split = await task("split", { id: taskId, subtasks: [{ title: "Part one" }, { title: "Part two" }] },
      { agentName: "Splitter" } as MessengerState, ctx);
    expect(split.details).toMatchObject({ phase: "execute" });
    expect(parent()?.state).toBe("queued");
    expect(parent()?.review_verdict).toBeUndefined();

    const children = store.getTask(cwd, taskId)!.depends_on;
    expect(children).toHaveLength(2);
    for (const id of children) {
      expect(store.startTask(cwd, id, "TestWorker")).not.toBeNull();
      expect(store.completeTask(cwd, id, "Child done")).not.toBeNull();
    }
    expect(parent()?.state).toBe("completed");
    expect(parent()?.review_verdict).toBeUndefined();
    expect(store.getTask(cwd, taskId)?.last_review?.verdict).toBe("SHIP");
  });

  it("diffs the task branch (three-dot), not main checkout HEAD", async () => {
    const { cwd, taskId } = await createReviewedTask();

    git(`checkout -qb task/${taskId}`, cwd);
    commitFile(cwd, "src/feature.ts", "export const marker = 'task-work';\n", "feat: task work");
    git("checkout -q main", cwd);
    commitFile(cwd, "src/unrelated.ts", "export const unrelated = true;\n", "chore: other work");

    const prompt = await runReview(cwd, taskId);

    expect(prompt).toContain("task-work");
    expect(prompt).toContain("feat: task work");
    expect(prompt).not.toContain("unrelated = true");
    expect(prompt).not.toContain("chore: other work");
  });

  it("diffs a task branch that lives in a linked worktree", async () => {
    const { cwd, taskId } = await createReviewedTask();

    const wtPath = cwd + "-wt";
    git(`worktree add -q -b task/${taskId} ${wtPath}`, cwd);
    commitFile(wtPath, "src/wt-feature.ts", "export const wtMarker = 'worktree-work';\n", "feat: worktree work");

    try {
      const prompt = await runReview(cwd, taskId);

      expect(prompt).toContain("worktree-work");
      expect(prompt).toContain("feat: worktree work");
    } finally {
      fs.rmSync(wtPath, { recursive: true, force: true });
    }
  });

  it("surfaces an error in the prompt when the task branch has an empty diff", async () => {
    const { cwd, taskId } = await createReviewedTask();

    git(`branch task/${taskId}`, cwd);

    const prompt = await runReview(cwd, taskId);

    expect(prompt).toContain("**ERROR:**");
    expect(prompt).toContain(`task/${taskId}`);
    expect(prompt).not.toContain("*No changes*");
  });

  it("keeps git diff failures distinct from empty task branches", async () => {
    const { cwd, taskId } = await createReviewedTask();
    const store = await import("../../crew/store.ts");
    git(`branch task/${taskId}`, cwd);
    store.updateTask(cwd, taskId, { base_commit: "missing-base" });

    const prompt = await runReview(cwd, taskId);

    expect(prompt).toContain("*Failed to get diff:");
    expect(prompt).not.toContain("exists but has no changes");
  });

  it("falls back to base..HEAD when no task branch exists", async () => {
    const { cwd, taskId } = await createReviewedTask();

    commitFile(cwd, "src/head-only.ts", "export const headOnly = true;\n", "feat: head work");

    const prompt = await runReview(cwd, taskId);

    expect(prompt).toContain("headOnly = true");
    expect(prompt).toContain("feat: head work");
  });
});
