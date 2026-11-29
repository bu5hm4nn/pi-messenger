import type { CrewIdentity } from "./projection.ts";

export type DispatcherActivity = "idle" | "turn" | "waiting";
export type DispatcherProgress = { model?: string; thinking?: string; activity?: DispatcherActivity; launchId?: string } & (
	| { state: "starting" | "active" | "exited" | "stopped" | "unknown" }
	| { state: "failed"; exitCode?: number }
);

export const DISPATCH_HEARTBEAT_MS: number;
export function beginDispatcher(dir: string, scope: CrewIdentity): string;
export function updateDispatcher(dir: string, id: string, state: Exclude<DispatcherProgress["state"], "unknown">, exitCode?: number): void;
export function recordDispatcherActivity(dir: string, id: string, activity: DispatcherActivity): void;
export function recordDispatcherSettings(dir: string, id: string, model: string, thinking: string): void;
export function readDispatcher(dir: string, scope: CrewIdentity, now?: number): DispatcherProgress | undefined;
