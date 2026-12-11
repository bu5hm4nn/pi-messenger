// Detached observer survives the launching Pi/CLI. It runs the same dispatcher
// argv with inherited backend.log descriptors. A direct exit is display
// evidence only; this observer does not track descendant writers.
import { spawn } from "node:child_process";
import { constants } from "node:os";
import { claimDispatcherBackendSpawn, DISPATCH_HEARTBEAT_MS, updateDispatcher } from "./crew-dispatcher-state.mjs";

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
let recordBackendNeverStarted;
try { recordBackendNeverStarted = claimDispatcherBackendSpawn(directory, id); }
catch { /* Cannot consume admission. Do not start a backend. */ }
if (!recordBackendNeverStarted) {
	console.error("Crew dispatcher launch was superseded, already attempted, or could not be verified; this observer did not start a backend.");
	process.exitCode = 1;
} else {
	try {
		child = spawn(bin, args, { stdio: "inherit",
			env: { ...process.env, PI_MESSENGER_DISPATCHER_DIR: directory, PI_MESSENGER_DISPATCHER_ID: id } });
	} catch (error) { spawnFailed(error); }
}
if (child) {
	let timer;
	let spawned = false;
	const forwardedExitCodes = new Set();
	const observationError = (error) => {
		console.error(`Crew backend process error after spawn (${error.message}); continuing to observe until exit.`);
	};
	child.once("spawn", () => {
		spawned = true;
		report("active");
		timer = setInterval(() => report("active"), DISPATCH_HEARTBEAT_MS);
	});
	child.on("error", (error) => {
		if (!spawned) {
			// Only an explicit exec refusal from this spawn qualifies. A thrown
			// exception, delivery error or missing spawn event alone does not.
			if (error.syscall === `spawn ${bin}` && ["ENOENT", "EACCES"].includes(error.code)) {
				try { recordBackendNeverStarted(); } catch { /* Proof unavailable. */ }
			}
			spawnFailed(error);
		} else observationError(error);
	});
	child.once("exit", (code, signal) => {
		clearInterval(timer);
		// Some dispatchers handle the signal and exit with the shell convention
		// instead of terminating by signal. The same code without forwarding is
		// just an ordinary failure.
		report(signal || forwardedExitCodes.has(code) ? "stopped" : code === 0 ? "exited" : "failed", code);
		process.exitCode = code ?? 1;
	});
	for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
		process.on(signal, () => {
			// Node emits some delivery errors and throws for unsupported signals.
			try {
				if (child.kill(signal)) forwardedExitCodes.add(128 + constants.signals[signal]);
			} catch (error) { observationError(error); }
		});
	}
}
