import { spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beginDispatcher, updateDispatcher } from "./crew-dispatcher-state.mjs";
import type { CrewIdentity } from "./projection.ts";

export interface ObservedDispatcherOptions {
  cwd: string;
  boardDir: string;
  identity: CrewIdentity;
  bin: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
}

/** Start a detached backend and observe it without loading Messenger in the parent. */
export function spawnObservedDispatcher(options: ObservedDispatcherOptions): void {
  const { cwd, boardDir, identity, bin, args, env = process.env } = options;
  const log = openSync(join(boardDir, "backend.log"), "a");
  try {
    const id = beginDispatcher(boardDir, identity);
    const observer = fileURLToPath(new URL("./crew-dispatcher-process.mjs", import.meta.url));
    const child = spawn(process.execPath, [observer, boardDir, id, bin, ...args], {
      cwd, env: { ...env, PI_SUBAGENT_CHILD: "1" }, detached: true, stdio: ["ignore", log, log],
    });
    child.on("error", (error) => {
      try { updateDispatcher(boardDir, id, "failed"); } catch { /* keep the original error */ }
      process.stderr.write(`Crew dispatcher failed to spawn: ${error.message}\n`);
    });
    child.unref();
  } finally { closeSync(log); }
}
