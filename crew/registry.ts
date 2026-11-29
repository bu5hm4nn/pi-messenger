/**
 * Crew - Unified Worker Registry
 *
 * Single registry for both regular workers and lobby workers.
 * Replaces the separate maps in agents.ts and lobby.ts.
 */

import type { ChildProcess } from "node:child_process";
import { join } from "node:path";
import { observeDispatcherTask } from "./progress/crew-dispatcher-state.mjs";
import type { CoordinationLevel } from "./utils/config.ts";

interface BaseWorkerEntry {
  proc: ChildProcess;
  name: string;
  cwd: string;
  taskId: string;
  /** Dispatch reservation held for the assigned task, if any. */
  dispatchToken?: string;
}

export interface RegularWorker extends BaseWorkerEntry {
  type: "worker";
}

export interface LobbyWorkerEntry extends BaseWorkerEntry {
  type: "lobby";
  lobbyId: string;
  assignedTaskId: string | null;
  coordination: CoordinationLevel;
  startedAt: number;
  promptTmpDir: string | null;
  aliveFile: string | null;
}

export type WorkerEntry = RegularWorker | LobbyWorkerEntry;

const workers = new Map<string, WorkerEntry>();
const stopObservation = new Map<string, () => void>();

/** Display evidence only: require a spawned process and its exact reservation. */
export function workerActivity(entry: WorkerEntry) {
  const taskId = entry.type === "lobby" ? entry.assignedTaskId : entry.taskId;
  if (!taskId || !entry.dispatchToken || !entry.proc.pid || entry.proc.exitCode !== null || entry.proc.signalCode != null) return;
  return { kind: "worker" as const, taskId, dispatchToken: entry.dispatchToken, owner: entry.name };
}

function makeKey(cwd: string, taskId: string): string {
  return `${cwd}::${taskId}`;
}

export function registerWorker(entry: WorkerEntry): void {
  const key = makeKey(entry.cwd, entry.taskId);
  stopObservation.get(key)?.();
  workers.set(key, entry);
  stopObservation.set(key, observeDispatcherTask(join(entry.cwd, ".pi", "messenger", "crew"), () => workerActivity(entry)));
}

export function unregisterWorker(cwd: string, taskId: string, proc: ChildProcess): void {
  const key = makeKey(cwd, taskId);
  // A reset can let a new process register before the old child emits close.
  if (workers.get(key)?.proc !== proc) return;
  stopObservation.get(key)?.();
  stopObservation.delete(key);
  workers.delete(key);
}

export function findWorkerByTask(cwd: string, taskId: string): WorkerEntry | null {
  const direct = workers.get(makeKey(cwd, taskId));
  if (direct) return direct;
  for (const entry of workers.values()) {
    if (entry.cwd !== cwd) continue;
    if (entry.type === "lobby" && entry.assignedTaskId === taskId) return entry;
  }
  return null;
}

export function hasActiveWorker(cwd: string, taskId: string): boolean {
  const entry = findWorkerByTask(cwd, taskId);
  if (!entry) return false;
  return entry.proc.exitCode === null && !entry.proc.killed;
}

export function killWorkerByTask(cwd: string, taskId: string): boolean {
  const entry = findWorkerByTask(cwd, taskId);
  if (!entry) return false;
  if (entry.proc.exitCode === null && !entry.proc.killed) {
    entry.proc.kill("SIGTERM");
    const ref = entry.proc;
    const timer = setTimeout(() => {
      if (ref.exitCode === null) ref.kill("SIGKILL");
    }, 5000);
    timer.unref();
    return true;
  }
  return false;
}

export function killAll(cwd?: string): void {
  for (const entry of workers.values()) {
    if (cwd && entry.cwd !== cwd) continue;
    if (entry.proc.exitCode === null && !entry.proc.killed) {
      entry.proc.kill("SIGTERM");
    }
    unregisterWorker(entry.cwd, entry.taskId, entry.proc);
  }
}

export function getLobbyWorkers(cwd: string): LobbyWorkerEntry[] {
  const result: LobbyWorkerEntry[] = [];
  for (const entry of workers.values()) {
    if (entry.cwd === cwd && entry.type === "lobby") result.push(entry);
  }
  return result;
}

export function getAvailableLobbyWorkers(cwd: string): LobbyWorkerEntry[] {
  const result: LobbyWorkerEntry[] = [];
  for (const entry of workers.values()) {
    if (entry.cwd !== cwd || entry.type !== "lobby") continue;
    if (entry.assignedTaskId) continue;
    if (entry.proc.exitCode !== null) continue;
    result.push(entry);
  }
  return result;
}

export function getLobbyWorkerCount(cwd: string): number {
  let count = 0;
  for (const entry of workers.values()) {
    if (entry.cwd === cwd && entry.type === "lobby" && !entry.assignedTaskId && entry.proc.exitCode === null) count++;
  }
  return count;
}

/**
 * All live workers for a cwd, both regular (spawnAgents) and lobby types.
 * Use for crew-wide liveness checks — the lobby-only getters miss
 * type:'worker' entries spawned by spawnAgents.
 *
 * Liveness predicate: exitCode === null only. Deliberately excludes no
 * `proc.killed` check — a killed process whose signal has been sent but not
 * yet acted on is still running and must count as live for idle detection.
 */
export function getLiveWorkers(cwd: string): WorkerEntry[] {
  const result: WorkerEntry[] = [];
  for (const entry of workers.values()) {
    if (entry.cwd !== cwd) continue;
    if (entry.proc.exitCode === null) result.push(entry);
  }
  return result;
}
