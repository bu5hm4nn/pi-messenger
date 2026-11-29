import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnObservedDispatcher } from "../../crew/progress/dispatcher.ts";
import { createPlan, createTask, getCrewDir } from "../../crew/store.ts";
import { SCENARIO_NAMES } from "./scenarios.ts";

const piBin = process.env.PI_BIN || "pi";
const observer = fileURLToPath(new URL("./observer.ts", import.meta.url));
const messenger = fileURLToPath(new URL("../../index.ts", import.meta.url));
const dispatcher = fileURLToPath(new URL("../../crew/progress/crew-dispatcher-observer.ts", import.meta.url));
const usage = `Usage:
  node --experimental-strip-types demo/crew-progress/launch.mjs --scenario <${SCENARIO_NAMES.join("|")}>
  node --experimental-strip-types demo/crew-progress/launch.mjs --launch <provider/worker-model> <provider/reviewer-model>
--scenario is offline; --launch makes real model calls.`;

function fixtureEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !key.startsWith("GIT_") && !["PI_MESSENGER_DIR", "PI_MESSENGER_DEMO_SCENARIO", "PI_MESSENGER_DISPATCHER_ID", "PI_MESSENGER_DISPATCHER_DIR"].includes(key)));
}

function git(cwd, env, ...args) {
  execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], { cwd, env, stdio: "inherit" });
}

function prepare(cwd, env, worker, reviewer) {
  git(cwd, env, "init", "-q");
  writeFileSync(join(cwd, ".gitignore"), "/.pi/\n");
  writeFileSync(join(cwd, "validate.sh"), `#!/bin/sh\nset -eu\ncase "\${1:-}" in alpha|beta) ;; *) exit 2 ;; esac\ntest "$(head -n 1 "$1.txt")" = "Crew demo: $1"\nsleep 20\nprintf 'Crew demo validated: %s\\n' "$1"\n`);
  writeFileSync(join(cwd, "README.md"), "# Disposable Crew progress demo\n\nWrite and validate alpha.txt, then beta.txt.\n");
  git(cwd, env, "add", ".gitignore", "validate.sh", "README.md");
  git(cwd, env, "-c", "user.name=Crew Demo", "-c", "user.email=crew-demo@example.invalid", "commit", "-qm", "Seed disposable Crew demo");
  git(cwd, env, "config", "user.name", "Crew Demo");
  git(cwd, env, "config", "user.email", "crew-demo@example.invalid");
  createPlan(cwd, "README.md");
  const identity = { sprint_id: "live-demo", generation: 1 };
  writeFileSync(join(getCrewDir(cwd), "config.json"), JSON.stringify({ ...identity, models: { worker, reviewer },
    dependencies: "strict", concurrency: { workers: 1, max: 1 }, review: { enabled: true, maxIterations: 2 } }));
  const detail = (name) => `Create only ${name}.txt with the line Crew demo: ${name}. Run sh validate.sh ${name} and record its observed result.`;
  const alpha = createTask(cwd, "Write and validate alpha.txt", detail("alpha"));
  createTask(cwd, "Write and validate beta.txt", detail("beta"), [alpha.id]);
  return identity;
}

function launchCrew(cwd, env, worker, reviewer) {
  const identity = prepare(cwd, env, worker, reviewer);
  const boardDir = getCrewDir(cwd);
  env.PI_MESSENGER_DIR = join(cwd, ".pi", "messenger");
  spawnObservedDispatcher({ cwd, boardDir, identity, bin: piBin, env, args: [
    "--no-session", "--no-mcp", "--no-approve", "-ne", "-e", messenger, "-e", dispatcher, "--model", worker, "-p",
    'First call pi_messenger with action "join". Then call pi_messenger with action "work" and autonomous true. Do nothing else.',
  ] });
  console.log(`Live Crew dispatched. Backend log: ${join(boardDir, "backend.log")}`);
}

function observe(cwd, env, scenario) {
  const args = ["--offline", "--no-session", "-ne", "-ns", "-nc", "--no-mcp", "--no-approve", "--tui-mode", "fullscreen", "-e", observer];
  if (scenario) {
    env.PI_MESSENGER_DEMO_SCENARIO = scenario;
    args.push("--agent-dir", join(cwd, "agent"), "--no-tools");
  }
  const result = spawnSync(piBin, args, { cwd, stdio: "inherit", env: { ...env, PI_SUBAGENT_CHILD: "0" } });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}

function main(args) {
  if (args.length === 0 || args[0] === "--help") return console.log(usage);
  const scenario = args.length === 2 && args[0] === "--scenario" && SCENARIO_NAMES.includes(args[1]) ? args[1] : undefined;
  const live = args.length === 3 && args[0] === "--launch" && args.slice(1).every((id) => /^[^/\s]+\/\S+$/.test(id) && !/[<>]/.test(id));
  if (!scenario && !live) throw new Error(usage);
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("Run the demo from an interactive terminal.");
  const env = fixtureEnv();
  execFileSync(piBin, ["--version"], { env, stdio: "ignore" });
  const cwd = mkdtempSync(join(realpathSync(tmpdir()), "pi-messenger-crew-demo-"));
  if (live) launchCrew(cwd, env, args[1], args[2]);
  else console.log(`Simulated Crew scenario: ${scenario}. No Crew backend or model calls.`);
  console.log(`Scratch folder: ${cwd}\nPress Ctrl+O for tasks.`);
  observe(cwd, env, scenario);
}

try { main(process.argv.slice(2)); }
catch (error) { console.error(`Crew demo: ${error.message}`); process.exitCode = 1; }
