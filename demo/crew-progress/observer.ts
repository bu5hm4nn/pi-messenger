import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerCrewProgressUi } from "../../crew/progress/widget.ts";
import { scenarioProgress } from "./scenarios.ts";

// Use the real widget and progress reader, without loading the Messenger tool or joining the mesh.
export default function observeCrew(pi: ExtensionAPI): void {
	const cwd = () => process.cwd();
	const scenario = process.env.PI_MESSENGER_DEMO_SCENARIO;
	if (!scenario) return registerCrewProgressUi(pi, { cwd });
	let started: number | undefined;
	registerCrewProgressUi(pi, { cwd, refreshMs: 250, read: () => {
		const now = performance.now();
		return scenarioProgress(scenario, now - (started ??= now));
	} });
}
