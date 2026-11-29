// Detached observer survives the launching Pi/CLI. It runs the same dispatcher
// argv with inherited backend.log descriptors and reports process state only.
import { spawn } from "node:child_process";
import { DISPATCH_HEARTBEAT_MS, updateDispatcher } from "./crew-dispatcher-state.mjs";

const [directory, id, bin, ...args] = process.argv.slice(2);
function report(state, code) {
	try { updateDispatcher(directory, id, state, code); }
	catch { /* Observation failure must not stop dispatch. */ }
}

function spawnFailed(error) {
	console.error(`sprint_do refused: crew backend process failed to spawn (${error.message}); check the dispatcher executable and retry from a quiescent board.`);
	report("failed");
	process.exitCode = 1;
}

let child;
try {
	child = spawn(bin, args, { stdio: "inherit",
		env: { ...process.env, PI_MESSENGER_DISPATCHER_DIR: directory, PI_MESSENGER_DISPATCHER_ID: id } });
}
catch (error) { spawnFailed(error); }
if (child) {
	let timer;
	child.once("spawn", () => {
		report("active");
		timer = setInterval(() => report("active"), DISPATCH_HEARTBEAT_MS);
	});
	child.once("error", (error) => { clearInterval(timer); spawnFailed(error); });
	child.once("exit", (code, signal) => {
		clearInterval(timer);
		report(signal ? "stopped" : code === 0 ? "exited" : "failed", code);
		process.exitCode = code ?? 1;
	});
	for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
		process.on(signal, () => child.kill(signal));
	}
}
