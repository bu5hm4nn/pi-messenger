/**
 * Crew - Agent Spawning
 * 
 * Spawns pi processes with progress tracking, truncation, and artifacts.
 */

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { discoverCrewAgents, type CrewAgentConfig } from "./utils/discover.ts";
import { truncateOutput } from "./utils/truncate.ts";
import {
  createProgress,
  parseJsonlLine,
  updateProgress,
  getAssistantText,
  compactEventForArtifact,
  getTerminalProviderError,
  type PiEvent,
} from "./utils/progress.ts";
import {
  getArtifactPaths,
  ensureArtifactsDir,
  writeArtifact,
  writeMetadata,
  appendJsonl
} from "./utils/artifacts.ts";
import { loadCrewConfig, getTruncationForRole, type CrewConfig } from "./utils/config.ts";
import { removeLiveWorker, updateLiveWorker } from "./live-progress.ts";
import { autonomousState, waitForConcurrencyChange } from "./state.ts";
import { registerWorker, unregisterWorker, killAll } from "./registry.ts";
import type { AgentTask, AgentResult } from "./types.ts";
import { generateMemorableName } from "../lib.ts";
import * as crewStore from "./store.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const EXTENSION_DIR = path.resolve(__dirname, "..");

export interface SpawnOptions {
  onProgress?: (results: AgentResult[]) => void;
  crewDir?: string;
  signal?: AbortSignal;
  messengerDirs?: { registry: string; inbox: string };
}

export function shutdownAllWorkers(): void {
  killAll();
}

export function resolveModel(
  taskModel?: string,
  paramModel?: string,
  roleModel?: string,
  configModel?: string,
  sessionModel?: string,
  agentModel?: string,
): string | undefined {
  return taskModel ?? paramModel ?? roleModel ?? configModel ?? sessionModel ?? agentModel;
}

export function getPiCommand(): string {
  return process.platform === "win32" ? "pi.cmd" : "pi";
}

export function pushModelArgs(args: string[], model: string): void {
  const slashIdx = model.indexOf("/");
  if (slashIdx !== -1) {
    args.push("--provider", model.substring(0, slashIdx), "--model", model.substring(slashIdx + 1));
  } else {
    args.push("--model", model);
  }
}

const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh"]);

export function resolveThinking(
  configThinking?: string,
  agentThinking?: string,
): string | undefined {
  const resolved = configThinking ?? agentThinking;
  if (!resolved || resolved === "off") return undefined;
  return resolved;
}

export function modelHasThinkingSuffix(model: string | undefined): boolean {
  if (!model) return false;
  const colonIdx = model.lastIndexOf(":");
  if (colonIdx === -1) return false;
  return THINKING_LEVELS.has(model.substring(colonIdx + 1));
}

export function raceTimeout(promise: Promise<void>, ms: number): Promise<boolean> {
  return new Promise<boolean>(resolve => {
    const timer = setTimeout(() => resolve(false), ms);
    promise.then(
      () => {
        clearTimeout(timer);
        resolve(true);
      },
      () => {
        clearTimeout(timer);
        resolve(false);
      },
    );
  });
}

function discoverWorkerName(
  pid: number | undefined,
  registryDir: string | undefined
): string | null {
  if (!pid || !registryDir || !fs.existsSync(registryDir)) return null;
  try {
    for (const file of fs.readdirSync(registryDir)) {
      if (!file.endsWith(".json")) continue;
      const reg = JSON.parse(fs.readFileSync(path.join(registryDir, file), "utf-8"));
      if (reg.pid === pid) return reg.name;
    }
  } catch {}
  return null;
}

const SHUTDOWN_MESSAGE = `⚠️ SHUTDOWN REQUESTED: Please wrap up your current work.
1. Release any file reservations
2. If the task is not complete, leave it as in_progress (do NOT mark done)
3. Do NOT commit anything
4. Exit`;

/**
 * Spawn multiple agents in parallel with concurrency limit.
 */
export async function spawnAgents(
  tasks: AgentTask[],
  cwd: string,
  options: SpawnOptions = {}
): Promise<AgentResult[]> {
  const crewDir = options.crewDir ?? path.join(cwd, ".pi", "messenger", "crew");
  const config = loadCrewConfig(crewDir);
  const agents = discoverCrewAgents(cwd);
  const runId = randomUUID().slice(0, 8);

  // Setup artifacts directory if enabled
  const artifactsDir = path.join(crewDir, "artifacts");
  if (config.artifacts.enabled) {
    ensureArtifactsDir(artifactsDir, config.artifacts.cleanupDays);
  }

  const results: AgentResult[] = [];
  const queue = tasks.map((task, index) => ({ task, index }));
  const running: Promise<void>[] = [];

  while (queue.length > 0 || running.length > 0) {
    if (options.signal?.aborted && running.length === 0) break;

    while (running.length < autonomousState.concurrency && queue.length > 0) {
      if (options.signal?.aborted) break;
      const { task, index } = queue.shift()!;
      const promise = runAgent(task, index, cwd, agents, config, runId, artifactsDir, options)
        .then(result => {
          results.push(result);
          running.splice(running.indexOf(promise), 1);
          options.onProgress?.(results);
        })
        .catch((error: unknown) => {
          // Never let one launch rejection discard receipts from workers that
          // already started: synthesize a per-task failure and keep draining.
          const message = error instanceof Error ? error.message : String(error);
          const timedOut = error instanceof crewStore.TaskLockTimeoutError;
          const progress = createProgress(task.agent);
          progress.status = "failed";
          progress.error = message;
          results.push({
            agent: task.agent,
            exitCode: 1,
            output: "",
            truncated: false,
            progress,
            taskId: task.taskId,
            workerName: task.workerName ?? generateMemorableName(),
            ...(timedOut ? { errorCode: "task_lock_timeout" } : {}),
            error: message,
          });
          running.splice(running.indexOf(promise), 1);
          options.onProgress?.(results);
        });
      running.push(promise);
    }
    if (running.length > 0) {
      await Promise.race([...running, waitForConcurrencyChange()]);
      if (options.signal?.aborted) continue;
    }
  }

  return results;
}

async function runAgent(
  task: AgentTask,
  index: number,
  cwd: string,
  agents: CrewAgentConfig[],
  config: CrewConfig,
  runId: string,
  artifactsDir: string,
  options: SpawnOptions
): Promise<AgentResult> {
  const agentConfig = agents.find(a => a.name === task.agent);
  const progress = createProgress(task.agent);
  const startTime = Date.now();
  // work.execute pre-generates a unique dispatch identity (memorable display
  // name plus a random suffix) so the task, PI_AGENT_NAME and the result carry
  // the same value; other spawn callers let runAgent generate a display name.
  const workerName = task.workerName ?? generateMemorableName();

  // Persist dispatch ownership at the actual launch point, not while the wave
  // queue is built: a task cancelled before this line must keep no assignee.
  // claimTaskForDispatch re-reads under the per-task guard; if another process
  // claimed it first, skip this launch instead of spawning a duplicate worker.
  let dispatchToken: string | undefined;
  if (task.workerName && task.taskId) {
    const current = crewStore.getTask(cwd, task.taskId);
    if (!current) {
      // Missing task at launch: never spawn a worker for a task file that no
      // longer exists (it would write bookkeeping for a ghost).
      const reason = `Dispatch skipped: ${task.taskId} no longer exists`;
      progress.status = "failed";
      progress.error = reason;
      progress.durationMs = Date.now() - startTime;
      return {
        agent: task.agent,
        exitCode: 1,
        output: "",
        truncated: false,
        progress,
        taskId: task.taskId,
        workerName,
        skipped: true,
        error: reason,
      };
    }
    let claimed: Awaited<ReturnType<typeof crewStore.claimTaskForDispatch>>;
    try {
      claimed = crewStore.claimTaskForDispatch(cwd, task.taskId, workerName, {
        maxAttempts: config.work.maxAttemptsPerTask,
      });
    } catch (err) {
      if (!(err instanceof crewStore.TaskLockTimeoutError)) throw err;
      // Typed per-task failure: this launch is rejected, but the batch keeps
      // draining the workers that did launch.
      const reason = `Dispatch claim timed out for ${task.taskId}: ${err.message}`;
      progress.status = "failed";
      progress.error = reason;
      progress.durationMs = Date.now() - startTime;
      return {
        agent: task.agent,
        exitCode: 1,
        output: "",
        truncated: false,
        progress,
        taskId: task.taskId,
        workerName,
        errorCode: "task_lock_timeout",
        error: reason,
      };
    }
    if (!claimed) {
      const now = crewStore.getTask(cwd, task.taskId);
      const reason = now?.dispatch_token
        ? `Dispatch skipped: ${task.taskId} is reserved for another dispatch`
        : `Dispatch skipped: ${task.taskId} is ${now?.status ?? "unknown"}, not todo (or out of attempts)`;
      progress.status = "failed";
      progress.error = reason;
      progress.durationMs = Date.now() - startTime;
      return {
        agent: task.agent,
        exitCode: 1,
        output: "",
        truncated: false,
        progress,
        taskId: task.taskId,
        workerName,
        skipped: true,
        error: reason,
      };
    }
    dispatchToken = claimed.dispatch_token;
    crewStore.appendTaskProgress(cwd, task.taskId, "system",
      `Assigned to ${task.agent} ${workerName}`);
  }

  const role = agentConfig?.crewRole ?? "worker";
  const maxOutput = task.maxOutput
    ?? agentConfig?.maxOutput
    ?? getTruncationForRole(config, role);

  let artifactPaths = config.artifacts.enabled
    ? getArtifactPaths(artifactsDir, runId, task.agent, index)
    : undefined;

  if (artifactPaths) {
    try {
      writeArtifact(artifactPaths.inputPath, `# Task for ${task.agent}\n\n${task.task}`);
    } catch {
      artifactPaths = undefined;
    }
  }

  return new Promise((resolve) => {
    // Build args for pi command.
    // `-ne` (--no-extensions) disables automatic extension discovery and the
    // built-in extensions for the worker session; only explicitly passed
    // `--extension` paths load. Those paths are EXTENSION_DIR (pi-messenger)
    // plus path-valued `tools` frontmatter entries of the spawned agent, so a
    // project that explicitly lists another extension (intercom, scrumble, …)
    // will load it — `-ne` guarantees no automatic discovery, not isolation.
    const args = ["--mode", "json", "--no-session", "-ne", "-p"];
    const model = task.modelOverride ?? config.models?.[role] ?? agentConfig?.model;
    if (model) pushModelArgs(args, model);

    const thinking = resolveThinking(
      config.thinking?.[role],
      agentConfig?.thinking,
    );
    if (thinking && !modelHasThinkingSuffix(model)) {
      args.push("--thinking", thinking);
    }

    if (agentConfig?.tools?.length) {
      const builtinTools: string[] = [];
      const extensionPaths: string[] = [];
      for (const tool of agentConfig.tools) {
        if (tool.includes("/") || tool.endsWith(".ts") || tool.endsWith(".js")) {
          extensionPaths.push(tool);
        } else {
          builtinTools.push(tool);
        }
      }

      if (builtinTools.length > 0) {
        args.push("--tools", builtinTools.join(","));
      }
      for (const extensionPath of extensionPaths) {
        args.push("--extension", extensionPath);
      }
    }

    // Pass extension so workers can use pi_messenger
    args.push("--extension", EXTENSION_DIR);

    let promptTmpDir: string | null = null;
    if (agentConfig?.systemPrompt) {
      promptTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-messenger-agent-"));
      const promptPath = path.join(promptTmpDir, `${task.agent.replace(/[^\w.-]/g, "_")}.md`);
      fs.writeFileSync(promptPath, agentConfig.systemPrompt, { mode: 0o600 });
      args.push("--append-system-prompt", promptPath);
    }

    args.push(task.task);

    const envOverrides = config.work.env ?? {};
    const workerFlag: Record<string, string> = {};
    if (role === "worker") workerFlag.PI_CREW_WORKER = "1";
    // An explicitly supplied dispatch identity must reach the worker even if a
    // project override renamed crewRole, so task.start can record the same
    // assigned_to the receipt carries.
    if (task.workerName) workerFlag.PI_AGENT_NAME = task.workerName;
    else if (role === "worker") workerFlag.PI_AGENT_NAME = workerName;
    // The reservation token is attached by the extension, never copied by the
    // model: task.start/task.done read it from the environment.
    if (dispatchToken) workerFlag.PI_CREW_DISPATCH = dispatchToken;
    const env = Object.keys(envOverrides).length > 0 || Object.keys(workerFlag).length > 0
      ? { ...process.env, ...envOverrides, ...workerFlag }
      : undefined;

    let proc;
    try {
      proc = spawn(getPiCommand(), args, {
        cwd,
        stdio: ["ignore", "pipe", "pipe"],
        ...(env ? { env } : {}),
      });
    } catch (err) {
      // Launch failed after the claim: release the reservation so the task is
      // dispatchable again (only if the token still matches).
      if (dispatchToken && task.taskId) {
        try { crewStore.releaseDispatch(cwd, task.taskId, dispatchToken); } catch {}
      }
      const message = err instanceof Error ? err.message : String(err);
      progress.status = "failed";
      progress.error = message;
      progress.durationMs = Date.now() - startTime;
      resolve({
        agent: task.agent,
        exitCode: 1,
        output: "",
        truncated: false,
        progress,
        config: agentConfig,
        taskId: task.taskId,
        workerName,
        dispatchToken,
        error: message,
      });
      return;
    }
    if (task.taskId) {
      registerWorker({ type: "worker", proc, name: workerName, cwd, taskId: task.taskId, dispatchToken });
    }
    let gracefulShutdownRequested = false;
    let discoveredWorkerName: string | null = null;

    let jsonlBuffer = "";
    let fullOutput = "";
    let terminalProviderError: string | null = null;

    proc.stdout?.on("data", (data) => {
      try {
        jsonlBuffer += data.toString();
        const lines = jsonlBuffer.split("\n");
        jsonlBuffer = lines.pop() ?? "";

        for (const line of lines) {
          const event = parseJsonlLine(line);
          if (event) {
            updateProgress(progress, event, startTime);
            const assistantText = getAssistantText(event);
            if (assistantText) fullOutput = assistantText;
            if (artifactPaths) {
              try { appendJsonl(artifactPaths.jsonlPath, JSON.stringify(compactEventForArtifact(event))); }
              catch { artifactPaths = undefined; }
            }
            const providerError = getTerminalProviderError(event);
            if (providerError && !terminalProviderError) {
              terminalProviderError = providerError;
              progress.error = providerError;
              proc.kill("SIGTERM");
            }
            if (task.taskId) {
              updateLiveWorker(cwd, task.taskId, {
                taskId: task.taskId,
                agent: task.agent,
                name: workerName,
                progress: {
                  ...progress,
                  recentTools: progress.recentTools.map(tool => ({ ...tool })),
                },
                startedAt: startTime,
              });
            }
          }
        }
      } catch {}
    });

    let stderr = "";
    proc.stderr?.on("data", (data) => { stderr += data.toString(); });

    proc.on("close", (code) => {
      if (task.taskId) {
        removeLiveWorker(cwd, task.taskId);
        unregisterWorker(cwd, task.taskId, proc);
      }
      const exitCode = terminalProviderError ? 1 : code ?? 1;
      progress.status = exitCode === 0 ? "completed" : "failed";
      progress.durationMs = Date.now() - startTime;
      if (terminalProviderError) progress.error = terminalProviderError;
      else if (stderr && exitCode !== 0) progress.error = stderr;

      const truncation = truncateOutput(fullOutput, maxOutput, artifactPaths?.outputPath);

      if (artifactPaths) {
        try {
          writeArtifact(artifactPaths.outputPath, fullOutput);
          writeMetadata(artifactPaths.metadataPath, {
            runId,
            agent: task.agent,
            index,
            exitCode,
            durationMs: progress.durationMs,
            tokens: progress.tokens,
            truncated: truncation.truncated,
            error: progress.error,
          });
        } catch {}
      }

      if (promptTmpDir) {
        try { fs.rmSync(promptTmpDir, { recursive: true, force: true }); } catch {}
      }

      resolve({
        agent: task.agent,
        exitCode,
        output: truncation.text,
        truncated: truncation.truncated,
        progress,
        config: agentConfig,
        taskId: task.taskId,
        workerName,
        dispatchToken,
        wasGracefullyShutdown: gracefulShutdownRequested,
        error: progress.error,
        artifactPaths: artifactPaths ? {
          input: artifactPaths.inputPath,
          output: artifactPaths.outputPath,
          jsonl: artifactPaths.jsonlPath,
          metadata: artifactPaths.metadataPath,
        } : undefined,
      });

      if (gracefulShutdownRequested && discoveredWorkerName && options.messengerDirs?.registry) {
        try {
          fs.unlinkSync(path.join(options.messengerDirs.registry, `${discoveredWorkerName}.json`));
        } catch {}
      }
    });

    // Handle abort signal
    if (options.signal) {
      const gracefulShutdown = async () => {
        gracefulShutdownRequested = true;

        let messageSent = false;
        discoveredWorkerName = discoverWorkerName(proc.pid, options.messengerDirs?.registry);
        if (discoveredWorkerName && options.messengerDirs) {
          try {
            const inboxDir = path.join(options.messengerDirs.inbox, discoveredWorkerName);
            if (fs.existsSync(inboxDir)) {
              const msgFile = path.join(inboxDir, `${Date.now()}-shutdown.json`);
              fs.writeFileSync(msgFile, JSON.stringify({
                id: randomUUID(),
                from: "crew-orchestrator",
                to: discoveredWorkerName,
                text: SHUTDOWN_MESSAGE,
                timestamp: new Date().toISOString(),
                replyTo: null,
              }));
              messageSent = true;
            }
          } catch {}
        }

        if (messageSent) {
          const graceMs = config.work.shutdownGracePeriodMs ?? 30000;
          const exitPromise = new Promise<void>(r => proc.once("exit", () => r()));
          const exited = await raceTimeout(exitPromise, graceMs);
          if (exited) return;
        }

        if (!proc.killed && proc.exitCode === null) {
          proc.kill("SIGTERM");
          const termPromise = new Promise<void>(r => proc.once("exit", () => r()));
          const killed = await raceTimeout(termPromise, 5000);
          if (killed) return;
        } else {
          return;
        }

        if (proc.exitCode === null) {
          proc.kill("SIGKILL");
        }
      };
      if (options.signal.aborted) {
        gracefulShutdown().catch(() => {});
      } else {
        options.signal.addEventListener("abort", () => {
          gracefulShutdown().catch(() => {});
        }, { once: true });
      }
    }
  });
}
