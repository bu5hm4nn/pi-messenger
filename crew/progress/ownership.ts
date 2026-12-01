// Session-scoped Crew progress ownership (paired change; not in the pinned
// revision yet).
//
// Two Pi extensions in one session must never render the same Crew run twice,
// and this engine's own widget cannot check a host's verification: it derives
// the run identity from the board's `config.json`, so a board whose host marker
// or current sprint no longer matches is still rendered as ordinary progress.
// The host that launched the run therefore owns the single Crew progress row
// and says so on Pi's public extension event bus (`pi.events`).
//
// The bus is the seam on purpose: a claim must reach whichever pi-messenger
// installation the session actually loaded, so module identity, module copies
// and widget registration order cannot decide the outcome, and nobody has to
// monkey-patch the widget.
//
// Protocol — channel `crew.progress.ownership`, contract version 1:
//
//   { type: "query",    from, root }
//       Ask every participant to re-announce. Sent on session start and by a
//       participant that has not yet observed the others, so neither
//       extension's load order matters.
//   { type: "presence", from, root }
//       "This extension honours contract 1 and can yield the row." A capable
//       engine answers every query with this, so a claimer can tell a capable
//       engine from an older one that would silently ignore a claim.
//   { type: "state",    from, root, owner, expires_at }
//       A live claim (`owner` names the owning extension, `expires_at` is the
//       lease the owner renews before it lapses) or a release (`owner: null`).
//       An expired or missing lease is no claim: a crashed owner can never
//       hide the row forever.
//
// `root` scopes the conversation to one project, so a claim about an adopted
// Crew project never silences a Crew row in an unrelated project of the same
// session tree.
import { realpathSync } from "node:fs";

/** The channel this contract uses on Pi's shared extension event bus. */
export const CREW_PROGRESS_OWNERSHIP_CHANNEL = "crew.progress.ownership";
/** Contract version carried by every message; a receiver ignores other ones. */
export const CREW_PROGRESS_OWNERSHIP_CONTRACT = 1;
/** Longest a received claim silences this widget, whatever it claims. */
export const CREW_PROGRESS_CLAIM_TTL_MS = 20_000;
/** This extension's name in the conversation. */
export const CREW_PROGRESS_NATIVE_OWNER = "pi-messenger";

export type CrewProgressOwnershipMessage =
	| { contract: typeof CREW_PROGRESS_OWNERSHIP_CONTRACT; type: "query"; from: string; root: string }
	| { contract: typeof CREW_PROGRESS_OWNERSHIP_CONTRACT; type: "presence"; from: string; root: string }
	| {
		contract: typeof CREW_PROGRESS_OWNERSHIP_CONTRACT; type: "state"; from: string; root: string;
		owner: string | null; expires_at?: number;
	};

function text(record: Record<string, unknown>, key: string): string | undefined {
	const value = record[key];
	return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

/** Parse one bus payload; anything unrecognized is not a contract message and
 * is ignored rather than guessed at. */
export function crewProgressOwnershipMessage(value: unknown): CrewProgressOwnershipMessage | undefined {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
	const record = value as Record<string, unknown>;
	if (record.contract !== CREW_PROGRESS_OWNERSHIP_CONTRACT) return undefined;
	const from = text(record, "from");
	const root = text(record, "root");
	if (from === undefined || root === undefined) return undefined;
	if (record.type === "query" || record.type === "presence") {
		return { contract: CREW_PROGRESS_OWNERSHIP_CONTRACT, type: record.type, from, root };
	}
	if (record.type !== "state") return undefined;
	if (record.owner !== null && typeof record.owner !== "string") return undefined;
	const expires = record.expires_at;
	return {
		contract: CREW_PROGRESS_OWNERSHIP_CONTRACT, type: "state", from, root,
		owner: record.owner as string | null,
		...(typeof expires === "number" && Number.isFinite(expires) ? { expires_at: expires } : {}),
	};
}

export interface CrewProgressOwnershipGateOptions {
	/** This widget's project root; a claim about another root is ignored. */
	root: () => string;
	emit: (message: CrewProgressOwnershipMessage) => void;
	subscribe: (handler: (value: unknown) => void) => () => void;
	/** Publish nothing (true) or resume this widget's own projection (false). */
	yieldRow: (yielded: boolean) => void;
	now?: () => number;
}

export interface CrewProgressOwnershipGate {
	/** Announce that this engine can yield, and ask who owns the row. */
	announce: () => void;
	/** Re-evaluate the received claim's lease (the refresh tick calls this). */
	renew: () => void;
	/** Stop listening; the row is the caller's to unmount. */
	dispose: () => void;
}

/** Whether two project roots name the same directory (best effort: a scratch
 * root behind a symlink must still match its canonical form). */
export function sameProjectRoot(left: string, right: string): boolean {
	if (left === right) return true;
	try {
		return realpathSync(left) === realpathSync(right);
	} catch {
		return false;
	}
}

/** Keep this widget silent while another extension holds a live claim on this
 * project's Crew progress row. */
export function createCrewProgressOwnershipGate(options: CrewProgressOwnershipGateOptions): CrewProgressOwnershipGate {
	const now = options.now ?? Date.now;
	let expiresAt = 0;
	let yielded = false;
	const apply = (): void => {
		const next = expiresAt > now();
		if (next === yielded) return;
		yielded = next;
		options.yieldRow(next);
	};
	const announce = (): void => {
		const root = options.root();
		options.emit({ contract: CREW_PROGRESS_OWNERSHIP_CONTRACT, type: "presence", from: CREW_PROGRESS_NATIVE_OWNER, root });
		options.emit({ contract: CREW_PROGRESS_OWNERSHIP_CONTRACT, type: "query", from: CREW_PROGRESS_NATIVE_OWNER, root });
	};
	const handle = (value: unknown): void => {
		const message = crewProgressOwnershipMessage(value);
		if (message === undefined || message.from === CREW_PROGRESS_NATIVE_OWNER) return;
		if (!sameProjectRoot(message.root, options.root())) return;
		if (message.type === "query") {
			// Answer every query: a claimer that loaded before this widget must be
			// able to learn that this engine can yield the row.
			options.emit({ contract: CREW_PROGRESS_OWNERSHIP_CONTRACT, type: "presence", from: CREW_PROGRESS_NATIVE_OWNER, root: message.root });
			return;
		}
		if (message.type !== "state") return;
		const live = message.owner !== null && message.owner !== CREW_PROGRESS_NATIVE_OWNER;
		expiresAt = live ? Math.min(message.expires_at ?? now() + CREW_PROGRESS_CLAIM_TTL_MS, now() + CREW_PROGRESS_CLAIM_TTL_MS) : 0;
		apply();
	};
	const unsubscribe = options.subscribe(handle);
	return {
		announce,
		renew: apply,
		dispose: () => {
			unsubscribe();
			expiresAt = 0;
			yielded = false;
		},
	};
}
