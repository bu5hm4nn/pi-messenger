import { spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { releaseDirMutex, tryAcquireDirMutex } from "../../dir-mutex.ts";
import { beginDispatcher, dispatcherLaunchAdmission, updateDispatcher } from "./crew-dispatcher-state.mjs";
import type { CrewIdentity } from "./projection.ts";

export interface ObservedDispatcherOptions {
  cwd: string;
  /** Existing board directory, relative to the project cwd or absolute. */
  boardDir: string;
  identity: CrewIdentity;
  bin: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
  /** Only after the host has independently stopped/ruled out all previous board writers. */
  replaceUnconfirmedDispatcher?: boolean;
}

/** Start detached observation and return its launch ID, not a spawn or exit acknowledgment. */
export function spawnObservedDispatcher(options: ObservedDispatcherOptions): string {
  const { cwd, identity, bin, args, env = process.env } = options;
  const boardDir = resolve(cwd, options.boardDir);
  const guard = tryAcquireDirMutex(join(boardDir, ".dispatcher-launch"));
  if (!guard) throw new Error("Could not acquire the Crew dispatcher launch guard; no dispatcher was started.");
  try {
    const admission = dispatcherLaunchAdmission(boardDir);
    if (admission === "live") throw new Error("A Crew dispatcher is already starting or active on this board.");
    if (admission === "unconfirmed" && !options.replaceUnconfirmedDispatcher) {
      throw new Error("Previous Crew dispatcher state is unconfirmed. Verify the observer, dispatcher, and board writers have stopped before replacing it.");
    }
    const log = openSync(join(boardDir, "backend.log"), "a");
    try {
      const id = beginDispatcher(boardDir, identity);
      const observer = fileURLToPath(new URL("./crew-dispatcher-process.mjs", import.meta.url));
      const fail = () => {
        try { updateDispatcher(boardDir, id, "failed"); } catch { /* keep the original error */ }
      };
      try {
        const child = spawn(process.execPath, [observer, boardDir, id, bin, ...args], {
          cwd, env: { ...env, PI_SUBAGENT_CHILD: "1" }, detached: true, stdio: ["ignore", log, log],
        });
        child.on("error", (error) => {
          fail();
          process.stderr.write(`Crew dispatcher failed to spawn: ${error.message}\n`);
        });
        child.unref();
        return id;
      } catch (error) {
        fail();
        throw error;
      }
    } finally { closeSync(log); }
  } finally { releaseDirMutex(guard); }
}
