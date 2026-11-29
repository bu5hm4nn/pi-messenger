import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const cwd = fileURLToPath(new URL("../../", import.meta.url));
const boot = 'exec "$E2E_NODE" --experimental-strip-types demo/crew-progress/launch.mjs --scenario review-blocked';

function isolatedTerminal(directory: string, env: NodeJS.ProcessEnv) {
  const socket = `pi-crew-e2e-${randomUUID()}`;
  return (...args: string[]) => execFileSync("tmux", ["-u", "-L", socket, "-f", "/dev/null", ...args], {
    cwd: directory, env, encoding: "utf8", timeout: 2_000, stdio: ["ignore", "pipe", "pipe"],
  });
}

async function waitForScreen(capture: () => string, expected: string, timeoutMs: number, present = true): Promise<string> {
  const deadline = performance.now() + timeoutMs;
  let screen: string;
  do {
    screen = capture();
    if (screen.includes("Pane is dead")) throw new Error(`Pi PTY exited early:\n${screen}`);
    if (screen.includes(expected) === present) return screen;
    await delay(100);
  } while (performance.now() < deadline);
  throw new Error(`Pi PTY did not ${present ? "show" : "clear"} ${JSON.stringify(expected)}:\n${screen}`);
}

/** Drive real fullscreen Pi through a private tmux server, never the user's sessions. */
export async function runCrewProgressPty(): Promise<{ compact: string; reviewing: string; blocked: string; cleared: string }> {
  const home = mkdtempSync(join(tmpdir(), "crew-progress-replay-"));
  const tmux = isolatedTerminal(cwd, {
    PATH: process.env.PATH, HOME: home, TMPDIR: home, SHELL: "/bin/sh",
    E2E_NODE: process.execPath, PI_BIN: process.env.PI_BIN,
  });
  const capture = () => tmux("capture-pane", "-p", "-t", "demo");
  try {
    tmux("new-session", "-d", "-s", "demo", "-x", "120", "-y", "30", boot,
      ";", "set-option", "-t", "demo", "remain-on-exit", "on");
    const compact = await waitForScreen(capture, "Ctrl+O expand", 8_000);
    tmux("send-keys", "-t", "demo", "C-o");
    const reviewing = await waitForScreen(capture, "Write alpha.txt · reviewing", 6_000);
    const blocked = await waitForScreen(capture, "MAJOR_RETHINK", 6_000);
    const cleared = await waitForScreen(capture, "demo-review-blocked", 12_000, false);
    tmux("send-keys", "-t", "demo", "/quit", "Enter");
    return { compact, reviewing, blocked, cleared };
  } finally {
    try { tmux("kill-server"); } catch { /* The private server may already have exited. */ }
    rmSync(home, { recursive: true, force: true });
  }
}

const boardObserver = fileURLToPath(new URL("../../demo/crew-progress/observer.ts", import.meta.url));
const bootBoard = 'exec "$E2E_PI" --offline --no-session --no-tools -ne -ns -nc --no-mcp --no-approve --tui-mode fullscreen --agent-dir "$E2E_AGENT" -e "$E2E_OBSERVER"';

/** Observe an actual board in a second process, without an injected projection. */
export async function runCrewBoardPty(directory: string, start: () => void, finishReview: () => void) {
  const tmux = isolatedTerminal(directory, {
    PATH: process.env.PATH, HOME: directory, SHELL: "/bin/sh",
    E2E_PI: process.env.PI_BIN || "pi", E2E_AGENT: join(directory, "agent"), E2E_OBSERVER: boardObserver,
    PI_SUBAGENT_CHILD: "0",
  });
  const capture = () => tmux("capture-pane", "-p", "-t", "board");
  try {
    tmux("new-session", "-d", "-s", "board", "-x", "120", "-y", "30", bootBoard,
      ";", "set-option", "-t", "board", "remain-on-exit", "on");
    await waitForScreen(capture, "Crew · crew-pty (1 queued, 0/1 done)", 8_000);
    tmux("send-keys", "-t", "board", "C-o");
    start();
    const reviewing = await waitForScreen(capture, "Write alpha.txt · reviewing", 8_000);
    finishReview();
    const blocked = await waitForScreen(capture, "Dispatcher · failed (exit 7)", 8_000);
    const cleared = await waitForScreen(capture, "Crew · crew-pty", 12_000, false);
    return { reviewing, blocked, cleared };
  } finally {
    try { tmux("kill-server"); } catch { /* The private server may already have exited. */ }
  }
}
