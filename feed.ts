/**
 * Pi Messenger - Activity Feed
 *
 * Append-only JSONL feed stored at <cwd>/.pi/messenger/feed.jsonl
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { acquireDirMutex, releaseDirMutex, tryAcquireDirMutex } from "./dir-mutex.ts";

export type FeedEventType =
  | "join"
  | "leave"
  | "reserve"
  | "release"
  | "message"
  | "commit"
  | "test"
  | "edit"
  | "task.start"
  | "task.done"
  | "task.review"
  | "task.review.start"
  | "task.review.end"
  | "task.block"
  | "task.unblock"
  | "task.reset"
  | "task.delete"
  | "task.split"
  | "task.revise"
  | "task.revise-tree"
  | "task.approve"
  | "task.reject"
  | "plan.start"
  | "plan.pass.start"
  | "plan.pass.done"
  | "plan.review.start"
  | "plan.review.done"
  | "plan.done"
  | "plan.cancel"
  | "plan.failed"
  | "stuck"
  | "crew.idle";

export interface FeedEvent {
  ts: string;
  /**
   * Monotonically increasing identity assigned at write time. The overlay
   * advances its cursor on seq, so events sharing a timestamp are all seen.
   * Absent on lines written before the field existed.
   */
  seq?: number;
  agent: string;
  type: FeedEventType;
  target?: string;
  preview?: string;
  review?: { id: string; attempt: number; dispatcher_id?: string };
}

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

function sanitizeReview(review: FeedEvent["review"]): FeedEvent["review"] {
  if (!review || !UUID.test(review.id) || !Number.isSafeInteger(review.attempt) || review.attempt < 0) return undefined;
  return { id: review.id, attempt: review.attempt,
    dispatcher_id: review.dispatcher_id && UUID.test(review.dispatcher_id) ? review.dispatcher_id : undefined };
}

function feedPath(cwd: string): string {
  return path.join(cwd, ".pi", "messenger", "feed.jsonl");
}

function sanitizeInlineText(value?: string): string | undefined {
  if (!value) return undefined;
  const normalized = value
    .replaceAll("\r", " ")
    .replaceAll("\n", " ")
    .replaceAll("\t", " ")
    .replace(/\s+/g, " ")
    .trim();
  return normalized.length > 0 ? normalized : undefined;
}

function sanitizeAgentName(value: string): string {
  return sanitizeInlineText(value) ?? "unknown";
}

export function sanitizeFeedEvent(event: FeedEvent): FeedEvent {
  return {
    ts: event.ts,
    seq: typeof event.seq === "number" && Number.isFinite(event.seq) && event.seq >= 0
      ? Math.trunc(event.seq)
      : undefined,
    type: event.type,
    agent: sanitizeAgentName(event.agent),
    target: sanitizeInlineText(event.target),
    preview: sanitizeInlineText(event.preview),
    ...(event.review === undefined ? {} : { review: sanitizeReview(event.review) }),
  };
}

/**
 * Allocate the next feed sequence. Callers must hold the feed sequence guard
 * so read-max + append is one critical section across processes.
 */
function nextFeedSeq(cwd: string): number {
  // A short tail scan survives a malformed last line without restarting at 1.
  const recent = readFeedEvents(cwd, 8);
  let max = 0;
  for (const event of recent) {
    if (typeof event.seq === "number" && event.seq > max) max = event.seq;
  }
  return max + 1;
}

/**
 * Append one event. Returns false when the best-effort append was skipped
 * (e.g. feed-sequence guard timeout), so callers that own transition state can
 * retry instead of recording an event that never landed.
 */
export function appendFeedEvent(cwd: string, event: FeedEvent): boolean {
  const p = feedPath(cwd);
  try {
    const feedDir = path.dirname(p);
    if (!fs.existsSync(feedDir)) {
      fs.mkdirSync(feedDir, { recursive: true });
    }

    // Sequence allocation and the append are one critical section: two
    // processes appending in the same millisecond must not share a seq, or the
    // overlay cursor would skip one of them. If the guard cannot be acquired,
    // defer/drop this best-effort event: computing a seq without the lock could
    // mint a duplicate identity.
    let guard: ReturnType<typeof acquireDirMutex>;
    try {
      guard = acquireDirMutex(path.join(feedDir, ".feed-seq"), { timeoutMs: 2000 });
    } catch {
      return false;
    }
    try {
      const sanitized = sanitizeFeedEvent({ ...event, seq: nextFeedSeq(cwd) });
      fs.appendFileSync(p, JSON.stringify(sanitized) + "\n");
      return true;
    } finally {
      releaseDirMutex(guard);
    }
  } catch {
    // Best effort
    return false;
  }
}

export function readFeedEvents(cwd: string, limit: number = 20): FeedEvent[] {
  const p = feedPath(cwd);
  const maxEvents = Math.trunc(limit);
  if (!Number.isFinite(maxEvents) || maxEvents <= 0) return [];
  if (!fs.existsSync(p)) return [];

  try {
    const fd = fs.openSync(p, "r");
    try {
      // Read backward in chunks, carrying the partial first line of each chunk
      // as raw bytes so lines (and multibyte sequences) are only decoded once complete.
      const events: FeedEvent[] = [];
      let position = fs.fstatSync(fd).size;
      let carry = Buffer.alloc(0);
      const chunkSize = 64 * 1024;

      while (position > 0 && events.length < maxEvents) {
        const start = Math.max(0, position - chunkSize);
        const chunk = Buffer.allocUnsafe(position - start);
        const bytesRead = fs.readSync(fd, chunk, 0, chunk.length, start);
        const current = bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead);
        const combined = carry.length > 0 ? Buffer.concat([current, carry]) : current;
        const firstNewline = combined.indexOf(0x0a);
        let complete: Buffer;

        if (start === 0) {
          complete = combined;
          carry = Buffer.alloc(0);
        } else if (firstNewline === -1) {
          carry = combined;
          position = start;
          continue;
        } else {
          carry = combined.subarray(0, firstNewline);
          complete = combined.subarray(firstNewline + 1);
        }

        const lines = complete.toString("utf-8").split("\n");
        for (let i = lines.length - 1; i >= 0 && events.length < maxEvents; i--) {
          if (!lines[i]) continue;
          try {
            events.push(sanitizeFeedEvent(JSON.parse(lines[i]) as FeedEvent));
          } catch {
            // Skip malformed lines and continue scanning backward.
          }
        }
        position = start;
      }

      return events.reverse();
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return [];
  }
}

export function pruneFeed(cwd: string, maxEvents: number): void {
  const p = feedPath(cwd);
  if (!fs.existsSync(p)) return;

  try {
    // Prune must serialize with append on the same .feed-seq guard, otherwise
    // a rewrite can erase an event that an appender just gave a fresh identity.
    // On contention skip this prune entirely rather than writing unguarded.
    const feedDir = path.dirname(p);
    const guard = tryAcquireDirMutex(path.join(feedDir, ".feed-seq"));
    if (!guard) return;

    try {
      const content = fs.readFileSync(p, "utf-8").trim();
      if (!content) return;
      const lines = content.split("\n");
      if (lines.length <= maxEvents) return;
      const pruned = lines.slice(-maxEvents);
      fs.writeFileSync(p, pruned.join("\n") + "\n");
    } finally {
      releaseDirMutex(guard);
    }
  } catch {
    // Best effort
  }
}

const CREW_EVENT_TYPES = new Set<FeedEventType>([
  "task.start",
  "task.done",
  "task.review",
  "task.review.start",
  "task.review.end",
  "task.block",
  "task.unblock",
  "task.reset",
  "task.delete",
  "task.split",
  "task.revise",
  "task.revise-tree",
  "task.approve",
  "task.reject",
  "plan.start",
  "plan.pass.start",
  "plan.pass.done",
  "plan.review.start",
  "plan.review.done",
  "plan.done",
  "plan.cancel",
  "plan.failed",
  "crew.idle",
]);

export function formatFeedLine(event: FeedEvent): string {
  const sanitized = sanitizeFeedEvent(event);
  const time = new Date(sanitized.ts).toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", hour12: false });
  const isCrew = CREW_EVENT_TYPES.has(sanitized.type);
  const prefix = isCrew ? "[Crew] " : "";
  let line = `${time} ${prefix}${sanitized.agent}`;

  const rawPreview = sanitized.preview;
  const preview = rawPreview
    ? rawPreview.length > 90 ? rawPreview.slice(0, 87) + "..." : rawPreview
    : "";
  const withPreview = (base: string) => preview ? `${base} — ${preview}` : base;
  const target = sanitized.target ?? "";

  switch (sanitized.type) {
    case "join": line += " joined"; break;
    case "leave": line = withPreview(line + " left"); break;
    case "reserve": line += ` reserved ${target}`; break;
    case "release": line += ` released ${target}`; break;
    case "message":
      if (target) {
        line += ` → ${target}`;
        if (preview) line += `: ${preview}`;
      } else {
        line += " ✦";
        if (preview) line += ` ${preview}`;
      }
      break;
    case "commit":
      line += preview ? ` committed "${preview}"` : " committed";
      break;
    case "test":
      line += preview ? ` ran tests (${preview})` : " ran tests";
      break;
    case "edit": line += ` editing ${target}`; break;
    case "task.start": line += withPreview(` started ${target}`); break;
    case "task.done": line += withPreview(` completed ${target}`); break;
    case "task.review": line += withPreview(` reviewed ${target}`); break;
    case "task.review.start": line += ` started reviewing ${target}`; break;
    case "task.review.end": line += ` finished reviewing ${target}`; break;
    case "task.block": line += withPreview(` blocked ${target}`); break;
    case "task.unblock": line += withPreview(` unblocked ${target}`); break;
    case "task.reset": line += withPreview(` reset ${target}`); break;
    case "task.delete": line += withPreview(` deleted ${target}`); break;
    case "task.split": line += withPreview(` split ${target}`); break;
    case "task.revise": line += withPreview(` revised ${target}`); break;
    case "task.revise-tree": line += withPreview(` revised ${target} + dependents`); break;
    case "task.approve": line += withPreview(` approved ${target}`); break;
    case "task.reject": line += withPreview(` rejected ${target}`); break;
    case "plan.start": line += withPreview(" planning started"); break;
    case "plan.pass.start": line += withPreview(" planning pass started"); break;
    case "plan.pass.done": line += withPreview(" planning pass finished"); break;
    case "plan.review.start": line += withPreview(" planning review started"); break;
    case "plan.review.done": line += withPreview(" planning review finished"); break;
    case "plan.done": line += withPreview(" planning completed"); break;
    case "plan.cancel": line += " planning cancelled"; break;
    case "plan.failed": line += withPreview(" planning failed"); break;
    case "stuck": line += " appears stuck"; break;
    case "crew.idle": line += withPreview(" went idle — outstanding work; run work to resume"); break;
    default: line += ` ${sanitized.type}`; break;
  }
  return line;
}

export function isCrewEvent(type: FeedEventType): boolean {
  return CREW_EVENT_TYPES.has(type);
}

export function logFeedEvent(
  cwd: string,
  agent: string,
  type: FeedEventType,
  target?: string,
  preview?: string
): boolean {
  return appendFeedEvent(cwd, {
    ts: new Date().toISOString(),
    agent,
    type,
    target,
    preview,
  });
}
