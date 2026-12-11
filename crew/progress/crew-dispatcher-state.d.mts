import type { CrewIdentity } from "./projection.ts";

export type DispatcherActivity = "idle" | "turn" | "waiting";
export type DispatcherProgress = { model?: string; thinking?: string; activity?: DispatcherActivity; launchId?: string } & (
	| { state: "starting" | "active" | "exited" | "stopped" | "unknown" }
	| { state: "failed"; exitCode?: number }
);

export const DISPATCH_HEARTBEAT_MS: number;
export function dispatcherLaunchAdmission(dir: string, now?: number): "ready" | "live" | "unconfirmed";
export function isCurrentDispatcher(dir: string, id: string): boolean;
/** True only for a verified exec refusal for this board and launch, not for terminal status or all-writer cessation. */
export function wasDispatcherBackendNeverStarted(dir: string, scope: CrewIdentity, id: string): boolean;
export function beginDispatcher(dir: string, scope: CrewIdentity): string;
export function updateDispatcher(dir: string, id: string, state: Exclude<DispatcherProgress["state"], "unknown">, exitCode?: number): void;
export function recordDispatcherActivity(dir: string, id: string, activity: DispatcherActivity): void;
export function recordDispatcherSettings(dir: string, id: string, model: string, thinking: string): void;
export function readDispatcher(dir: string, scope: CrewIdentity, now?: number): DispatcherProgress | undefined;
export function observeDispatcherTask(dir: string, snapshot: () => object | undefined): () => void;
export function readDispatcherTasks(dir: string, launch: string, now?: number): unknown[];
