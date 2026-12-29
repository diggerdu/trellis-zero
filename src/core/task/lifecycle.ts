import { ConflictError, ValidationError } from "../errors.js";
import type { TaskRecord, TaskStatus } from "../schema/task.js";
import type { TaskGraphView } from "./dag.js";

const ALLOWED_TRANSITIONS: Record<TaskStatus, readonly TaskStatus[]> = {
  pending: ["pending", "in_progress", "pending_review", "completed", "cancelled"],
  in_progress: ["in_progress", "pending", "pending_review", "completed", "cancelled"],
  pending_review: ["pending_review", "in_progress", "completed", "cancelled"],
  completed: ["completed"], // Use explicit reopen() to leave terminal state
  cancelled: ["cancelled"],
};

export function assertStatusTransition(from: TaskStatus, to: TaskStatus, allowReopen = false): void {
  if (allowReopen && (from === "completed" || from === "cancelled")) {
    if (to === "pending" || to === "in_progress") return;
  }
  if (!ALLOWED_TRANSITIONS[from].includes(to)) {
    throw new ValidationError(
      `Invalid status transition from "${from}" to "${to}".`,
      {
        field: "status",
        hint:
          from === "completed" || from === "cancelled"
            ? "Use `trellis-zero task reopen <id> --reason <text>` to reopen a terminal task."
            : undefined,
      },
      "INVALID_TRANSITION",
    );
  }
}

export function assertExpectedRev(currentRev: number, expectedRev?: number, owner?: string | null): void {
  if (expectedRev !== undefined && currentRev !== expectedRev) {
    throw new ConflictError(
      "REV_CONFLICT",
      `Expected rev ${expectedRev}, but current rev is ${currentRev}.`,
      {
        expected_rev: expectedRev,
        current_rev: currentRev,
        owner: owner ?? null,
        hint: "Re-read the latest task state with `trellis-zero task show <id>` before retrying.",
      },
    );
  }
}

export interface ClaimDecision {
  changed: boolean;
  next: TaskRecord;
}

export function applyClaim(
  task: TaskRecord,
  graph: TaskGraphView,
  owner: string,
  nowIso: string,
): ClaimDecision {
  if (task.status === "completed" || task.status === "cancelled") {
    throw new ConflictError(
      "TASK_TERMINAL",
      `Cannot claim task ${task.id}: task is already ${task.status}.`,
      { status: task.status },
    );
  }

  const node = graph.nodes.get(task.id);
  if (node && node.blocked_by_deps.length > 0) {
    throw new ConflictError(
      "TASK_BLOCKED",
      `Cannot claim task ${task.id}: blocked by dependencies (${node.blocked_by_deps.join(", ")}).`,
      { status: "blocked", blocked_by: node.blocked_by_deps },
    );
  }
  if (task.hold_reason !== null) {
    throw new ConflictError(
      "TASK_ON_HOLD",
      `Cannot claim task ${task.id}: task has active hold_reason.`,
      { status: "blocked", hint: "Clear hold_reason before claiming." },
    );
  }

  if (task.owner !== null && task.owner !== owner) {
    throw new ConflictError(
      "ALREADY_CLAIMED",
      `Task ${task.id} is already claimed by "${task.owner}".`,
      {
        owner: task.owner,
        claimed_at: task.claimed_at,
        status: task.status,
        hint: "Pick another ready task via `trellis-zero task ready`, or coordinate release.",
      },
    );
  }

  if (task.owner === owner && task.status === "in_progress") {
    return { changed: false, next: task };
  }

  return {
    changed: true,
    next: {
      ...task,
      rev: task.rev + 1,
      status: "in_progress",
      owner,
      claimed_at: nowIso,
      updated_at: nowIso,
    },
  };
}

export function applyRelease(
  task: TaskRecord,
  owner: string | undefined,
  force: boolean,
  nowIso: string,
): TaskRecord {
  if (task.status === "completed" || task.status === "cancelled") {
    throw new ValidationError(`Cannot release terminal task ${task.id} (${task.status}).`, {
      field: "status",
    });
  }
  if (!force && owner && task.owner && task.owner !== owner) {
    throw new ConflictError(
      "OWNER_MISMATCH",
      `Task ${task.id} is owned by "${task.owner}", not "${owner}".`,
      { owner: task.owner, hint: "Pass --force to override ownership." },
    );
  }

  return {
    ...task,
    rev: task.rev + 1,
    owner: null,
    claimed_at: null,
    status: task.status === "in_progress" ? "pending" : task.status,
    updated_at: nowIso,
  };
}

export function hasVerification(evidence: string[] = [], summary = ""): boolean {
  return Boolean(summary.trim()) || evidence.some((ref) => Boolean(ref.trim()));
}

export interface DoneOptions {
  evidence?: string[];
  verificationSummary?: string;
  waiveVerification?: string;
  ignoreDeps?: boolean;
}

export function applyDone(
  task: TaskRecord,
  graph: TaskGraphView,
  opts: DoneOptions,
  nowIso: string,
): TaskRecord {
  assertStatusTransition(task.status, "completed");

  const node = graph.nodes.get(task.id);
  if (!opts.ignoreDeps && node && node.blocked_by_deps.length > 0) {
    throw new ValidationError(
      `Cannot complete task ${task.id} while dependencies remain incomplete: ${node.blocked_by_deps.join(", ")}.`,
      {
        field: "depends_on",
        hint: "Finish upstream dependencies first, or pass --ignore-deps explicitly.",
      },
      "UNRESOLVED_DEPENDENCIES",
    );
  }

  const mergedEvidence = Array.from(
    new Set([...task.verification.evidence, ...(opts.evidence ?? [])]),
  );

  const hasNewEvidence = hasVerification(opts.evidence, opts.verificationSummary);
  const alreadyVerified = task.verification.state === "verified" &&
    hasVerification(mergedEvidence, opts.verificationSummary ?? task.verification.summary);
  const waived = Boolean(opts.waiveVerification?.trim());

  if (!hasNewEvidence && !alreadyVerified && !waived) {
    throw new ValidationError(
      `Cannot mark task ${task.id} completed without verification evidence or an explicit waiver.`,
      {
        field: "verification",
        hint: "Provide --evidence <ref> or --verification-summary <text>, or --waive-verification <reason>. Leave as pending_review if still unverified.",
      },
      "VERIFICATION_REQUIRED",
    );
  }

  const nextVerification = waived
    ? {
        state: "waived" as const,
        summary: opts.waiveVerification!,
        evidence: mergedEvidence,
      }
    : {
        state: "verified" as const,
        summary: opts.verificationSummary ?? (task.verification.summary || "Verified with recorded evidence."),
        evidence: mergedEvidence,
      };

  return {
    ...task,
    rev: task.rev + 1,
    status: "completed",
    hold_reason: null,
    verification: nextVerification,
    completed_at: nowIso,
    updated_at: nowIso,
  };
}
