import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { recordDispatcherActivity, recordDispatcherSettings, type DispatcherActivity } from "./crew-dispatcher-state.mjs";

// Loaded only in the detached dispatcher. Observe its effective Pi selection;
// never infer it from the worker config or change model routing.
export default function observeDispatcher(pi: ExtensionAPI): void {
	const directory = process.env.PI_MESSENGER_DISPATCHER_DIR;
	const id = process.env.PI_MESSENGER_DISPATCHER_ID;
	if (!directory || !id) return;
	const report = (activity: DispatcherActivity) => {
		try { recordDispatcherActivity(directory, id, activity); }
		catch { /* Display metadata must not interfere with dispatch. */ }
	};
	pi.on("session_start", (_event, ctx) => {
		report("idle");
		const model = ctx.model;
		if (!model) return;
		try { recordDispatcherSettings(directory, id, `${model.provider}/${model.id}`, pi.getThinkingLevel()); }
		catch { /* Display metadata must not interfere with dispatch. */ }
	});
	observeTurns(pi, report);
}

function observeTurns(pi: ExtensionAPI, report: (activity: DispatcherActivity) => void): void {
	const work = new Set<string>();
	let inTurn = false;
	const idle = () => { inTurn = false; work.clear(); report("idle"); };
	pi.on("turn_start", () => { inTurn = true; report("turn"); });
	pi.on("tool_execution_start", (event) => {
		if (!inTurn || event.toolName !== "pi_messenger" || event.args?.action !== "work") return;
		// The tool holds Pi's turn open while awaiting independent Crew workers.
		work.add(event.toolCallId);
		report("waiting");
	});
	pi.on("tool_execution_end", (event) => {
		if (work.delete(event.toolCallId) && inTurn && work.size === 0) report("turn");
	});
	pi.on("turn_end", idle);
	pi.on("agent_end", idle);
	pi.on("session_shutdown", idle);
}
