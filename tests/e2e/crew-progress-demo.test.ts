import { runCrewProgressPty } from "./crew-progress-pty.ts";
import { describe, expect, test } from "vitest";
import { SCENARIO_NAMES, SCENARIO_STEP_MS, scenarioProgress } from "../../demo/crew-progress/scenarios.ts";
import { renderCrewProgressWidget } from "../../crew/progress/widget.ts";

function at(name: string, step: number) {
	return scenarioProgress(name, step * SCENARIO_STEP_MS);
}

function ui(name: string, step: number): string {
	return renderCrewProgressWidget(at(name, step), true).join("\n");
}

describe("offline Crew demos", () => {
	test("review retry keeps the task identity and can finish cleanly on attempt two", () => {
		expect(ui("review-retry", 1)).toMatch(/task-1.*reviewing/);
		expect(ui("review-retry", 2)).toMatch(/task-1.*queued.*\[NEEDS_WORK\]/);
		expect(at("review-retry", 3).runs[0]?.tasks[0]).toMatchObject({ crew_task_id: "task-1", attempt: 2, state: "running" });
		expect(ui("review-retry", 100)).toMatch(/task-1.*completed.*\[SHIP\]/);
	});

	test("negative verdict, startup failure, stop and lost identity have distinct terminal displays", () => {
		expect(ui("review-blocked", 100)).toMatch(/task-1.*blocked.*\[MAJOR_RETHINK\]/);
		expect(ui("dispatcher-failed", 100)).toContain("Dispatcher · failed (exit 1)");
		expect(ui("dispatcher-stopped", 100)).toContain("Dispatcher · stopped");
		const lost = ui("observation-lost", 100);
		expect(lost).toContain("stale run identity");
		expect(lost).not.toContain("reviewing");
		expect(lost).not.toContain("Dispatcher");
	});

	test("all plays the advertised scenarios in order and holds the final frame", () => {
		const ids = new Set(Array.from({ length: 100 }, (_, step) => at("all", step).runs[0]?.sprint_id));
		expect([...ids]).toEqual(SCENARIO_NAMES.filter((name) => name !== "all").map((name) => `demo-${name}`));
		expect(ui("all", 100)).toBe(ui("observation-lost", 100));
		expect(() => at("toString", 0)).toThrow(/Unknown scenario/);
	});
});

test.runIf(process.env.PI_MESSENGER_E2E === "1")("fullscreen Pi shows the shared demo's review transition", async () => {
	const { compact, reviewing, blocked, cleared } = await runCrewProgressPty();
	expect(compact).toContain("Ctrl+O expand");
	expect(reviewing).toContain("Ctrl+O collapse");
	expect(reviewing).toContain("task-1 Write alpha.txt · reviewing");
	expect(blocked).toContain("task-1 Write alpha.txt · blocked [MAJOR_RETHINK]");
	expect(cleared).not.toContain("demo-review-blocked");
	expect(cleared).not.toContain("Write alpha.txt");
}, 35_000);
