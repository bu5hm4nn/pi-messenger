/**
 * Crew - Type Definitions
 * 
 * Simplified PRD-based workflow types.
 */

import type { MaxOutputConfig } from "./utils/truncate.ts";
import type { AgentProgress } from "./utils/progress.ts";
import type { CrewAgentConfig } from "./utils/discover.ts";

// =============================================================================
// Plan Types
// =============================================================================

export interface Plan {
  prd: string;                   // Path to PRD file (relative to cwd)
  prompt?: string;               // Inline prompt text (when no PRD file)
  created_at: string;            // ISO timestamp
  updated_at: string;            // ISO timestamp
  task_count: number;            // Total tasks
  completed_count: number;       // Completed tasks
}

// =============================================================================
// Task Types
// =============================================================================

export type TaskStatus = "todo" | "in_progress" | "done" | "blocked";

export interface TaskEvidence {
  commits?: string[];            // Commit SHAs
  tests?: string[];              // Test commands/files run
  prs?: string[];                // PR URLs
}

export type TaskApprovalDecisionStatus = "pending" | "approved" | "rejected";
export type TaskApprovalStatus = "not_required" | TaskApprovalDecisionStatus;

interface TaskApprovalMetadata {
  plan?: string;
  feedback?: string;
  decided_by?: string;
  decided_at?: string;
}

export type TaskApproval =
  | ({ required: false; status: "not_required" } & TaskApprovalMetadata)
  | ({ required: true; status: TaskApprovalDecisionStatus } & TaskApprovalMetadata);

export interface Task {
  id: string;                    // task-N format
  title: string;
  status: TaskStatus;
  milestone?: boolean;
  model?: string;
  role?: string;                 // Team role assignment
  risk_labels?: string[];        // Team risk labels for approval policy
  approval?: TaskApproval;       // Team lead approval state
  depends_on: string[];          // Task IDs this depends on
  skills?: string[];             // Skill names from planner
  created_at: string;            // ISO timestamp
  updated_at: string;            // ISO timestamp
  started_at?: string;           // When task.start was called
  completed_at?: string;         // When task.done was called
  base_commit?: string;          // Git commit SHA at task.start
  assigned_to?: string;          // Agent name currently working on it
  summary?: string;              // Completion summary from task.done
  evidence?: TaskEvidence;       // Evidence from task.done
  completed_by?: string;         // Worker identity that called task.done
  blocked_reason?: string;       // Reason from task.block
  attempt_count: number;         // Lifetime attempts (audit/completion import; never reset)
  /**
   * Lifetime attempt_count observed when an explicit task reset last renewed
   * the retry budget. Attempts since that reset = attempt_count - baseline
   * (clamped at 0). Absent on legacy records, which keeps their original
   * lifetime accounting. Only explicit reset/cascade-reset write it; automatic
   * recoveries never do. Hydration repairs a baseline above attempt_count.
   */
  budget_baseline?: number;
  review_count?: number;         // How many times reviewed
  last_review?: ReviewFeedback;  // Feedback from last review (for retry)
  /** Attempt actually observed by the reviewer; feedback may outlive it. */
  last_review_attempt?: ReviewAttempt;
  /** Live dispatch reservation. Present only while a claim is outstanding. */
  dispatch_token?: string;
  /** Dispatch token that produced the current completion (review attribution). */
  completed_dispatch?: string;
  /** Monotonic document revision, bumped by every guarded task write. */
  rev?: number;
  /** Spec generation, bumped on every spec edit (stale-edit precondition). */
  generation?: number;
  /**
   * Spec layout version. 0/undefined means the legacy `<id>.md` file; positive
   * values select `<id>.spec.<version>.md`. The task JSON is the only pointer,
   * so readers can never combine a newer generation with older content.
   */
  spec_version?: number;
  /**
   * A split has been accepted but its milestone links are not committed yet.
   * Claims, starts and milestone auto-completion must refuse this task.
   */
  pending_split?: boolean;
}

export interface ReviewAttempt {
  reviewed_status: TaskStatus;
  created_at: string;
  attempt_count: number;
  generation: number;
}

export interface ReviewFeedback {
  verdict: ReviewVerdict;
  summary: string;
  issues: string[];
  suggestions: string[];
  reviewed_at: string;           // ISO timestamp
}

// =============================================================================
// Crew Params (Tool Parameters)
// =============================================================================

export interface CrewParams {
  // Action
  action?: string;

  // Plan
  prd?: string;                  // PRD file path for plan action

  // Task IDs
  id?: string;                   // Task ID (task-N)
  taskId?: string;               // Swarm task ID (for claim/unclaim/complete)

  // Creation
  title?: string;
  dependsOn?: string[];
  role?: string;
  riskLabels?: string[];
  approval?: TaskApproval;

  // Completion
  summary?: string;
  evidence?: TaskEvidence;

  // Content
  content?: string;                // Task description/spec content
  count?: number;
  subtasks?: { title: string; content?: string }[];

  // Review / Team memory
  target?: string;               // Task ID to review
  type?: "plan" | "impl" | "decision" | "interface" | "risk" | "handoff";

  // Plan options
  autoWork?: boolean;

  // Work options
  autonomous?: boolean;
  concurrency?: number;
  model?: string;

  // Task reset
  cascade?: boolean;

  // Revision
  prompt?: string;

  // Feed
  limit?: number;

  // Coordination
  spec?: string;
  to?: string | string[];
  message?: string;
  replyTo?: string;
  paths?: string[];
  reason?: string;
  name?: string;
  notes?: string;
  autoRegisterPath?: "add" | "remove" | "list";
}

// =============================================================================
// Review Types
// =============================================================================

export type ReviewVerdict = "SHIP" | "NEEDS_WORK" | "MAJOR_RETHINK";

export interface ReviewResult {
  verdict: ReviewVerdict;
  summary: string;
  issues?: string[];
  suggestions?: string[];
}

// =============================================================================
// Agent Spawning Types
// =============================================================================

export interface AgentTask {
  agent: string;
  task: string;
  taskId?: string;
  modelOverride?: string;
  maxOutput?: MaxOutputConfig;
  /** Runtime worker identity; becomes PI_AGENT_NAME and the task's assigned_to. */
  workerName?: string;
  /** Dispatch reservation to start; minted at the launch point when omitted. */
  dispatchToken?: string;
}

export interface AgentResult {
  agent: string;
  exitCode: number;
  output: string;
  truncated: boolean;
  progress: AgentProgress;
  config?: CrewAgentConfig;
  taskId?: string;
  /** Runtime worker identity (PI_AGENT_NAME) used to fence stale receipts. */
  workerName?: string;
  /** Dispatch token reserved for this launch (fences its receipts). */
  dispatchToken?: string;
  /** Dispatch was abandoned because the task was no longer claimable. */
  skipped?: boolean;
  /** Typed per-task launch failure (e.g. "task_lock_timeout"). */
  errorCode?: string;
  wasGracefullyShutdown?: boolean;
  error?: string;
  artifactPaths?: {
    input: string;
    output: string;
    jsonl: string;
    metadata: string;
  };
}

// =============================================================================
// Callback Types
// =============================================================================

export type AppendEntryFn = (type: string, data: unknown) => void;
