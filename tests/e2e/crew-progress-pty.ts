import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const cwd = fileURLToPath(new URL("../../", import.meta.url));
const boot = 'exec "$E2E_NODE" --experimental-strip-types demo/crew-progress/launch.mjs --scenario review-blocked';

function isolatedTerminal() {
  const socket = `pi-crew-e2e-${randomUUID()}`;
  const env = { ...process.env, E2E_NODE: process.execPath };
  return (...args: string[]) => execFileSync("tmux", ["-L", socket, "-f", "/dev/null", ...args], {
    cwd, env, encoding: "utf8", timeout: 2_000, stdio: ["ignore", "pipe", "pipe"],
  });
}

async function waitForScreen(capture: () => string, expected: string, timeoutMs: number, present = true): Promise<string> {
  const deadline = performance.now() + timeoutMs;
  let screen: string;
  do {
    screen = capture();
    if (screen.includes(expected) === present) return screen;
    await delay(100);
  } while (performance.now() < deadline);
  throw new Error(`Pi PTY replay did not ${present ? "show" : "clear"} ${JSON.stringify(expected)}:\n${screen}`);
}

/** Drive real fullscreen Pi through a private tmux server, never the user's sessions. */
export async function runCrewProgressPty(): Promise<{ compact: string; reviewing: string; blocked: string; cleared: string }> {
  const tmux = isolatedTerminal();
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
  }
}
