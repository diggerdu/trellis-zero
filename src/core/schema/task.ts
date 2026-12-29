import { z } from "zod";
import { ValidationError } from "../errors.js";
import {
  assertCodePoints,
  assertSerializedBytes,
  type FieldLimits,
  HARD_LIMITS,
} from "./limits.js";

export const TASK_ID_REGEX = /^t-[0-9a-f]{6}$/;
export const TASK_SLUG_REGEX = /^[a-z0-9][a-z0-9-]{0,47}$/;
export const TASK_TAG_REGEX = /^[a-z0-9][a-z0-9._-]{0,31}$/;

export const TASK_STATUSES = [
  "pending",
  "in_progress",
  "pending_review",
  "completed",
  "cancelled",
] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const TASK_PRIORITIES = ["P0", "P1", "P2", "P3", "P4"] as const;
export type TaskPriority = (typeof TASK_PRIORITIES)[number];

export const VERIFICATION_STATES = ["unverified", "partial", "verified", "waived"] as const;
export type VerificationState = (typeof VERIFICATION_STATES)[number];

const isoTimestampSchema = z.string().datetime({ offset: true });

export const taskRecordSchema = z
  .object({
    schema_version: z.literal(1),
    rev: z.number().int().min(1),
    id: z.string().regex(TASK_ID_REGEX, "Invalid task ID format (expected t-xxxxxx)."),
    slug: z.string().regex(TASK_SLUG_REGEX, "Invalid task slug format."),
    title: z.string(),
    description: z.string(),
    status: z.enum(TASK_STATUSES),
    priority: z.enum(TASK_PRIORITIES),
    parent: z.string().regex(TASK_ID_REGEX, "Invalid parent task ID.").nullable(),
    depends_on: z.array(z.string().regex(TASK_ID_REGEX, "Dependencies must reference task IDs (t-xxxxxx).")),
    owner: z.string().nullable(),
    claimed_at: isoTimestampSchema.nullable(),
    progress: z
      .object({
        summary: z.string(),
        next_action: z.string(),
      })
      .strict(),
    hold_reason: z.string().nullable(),
    verification: z
      .object({
        state: z.enum(VERIFICATION_STATES),
        summary: z.string(),
        evidence: z.array(z.string()),
      })
      .strict(),
    tags: z.array(z.string().regex(TASK_TAG_REGEX, "Invalid tag format.")),
    docs: z.array(z.string()),
    created_at: isoTimestampSchema,
    updated_at: isoTimestampSchema,
    completed_at: isoTimestampSchema.nullable(),
  })
  .strict();

export type TaskRecord = z.infer<typeof taskRecordSchema>;

export function formatCanonicalJson(data: unknown): string {
  return `${JSON.stringify(data, null, 2)}\n`;
}

function validateUniqueArray(field: string, items: string[], maxItems: number): void {
  if (items.length > maxItems) {
    throw new ValidationError(`Field "${field}" exceeds maximum item count (${items.length} > ${maxItems}).`, {
      field,
      actual: items.length,
      limit: maxItems,
      unit: "items",
      hint: field === "verification.evidence"
        ? "Consolidate receipts in findings.md, then use task update <id> --set-evidence <ref> (repeatable)."
        : field === "docs"
          ? "Use task update <id> --set-docs <path> (repeatable) to replace document links."
          : undefined,
    });
  }
  const seen = new Set<string>();
  for (const item of items) {
    if (seen.has(item)) {
      throw new ValidationError(`Field "${field}" contains duplicate entry.`, { field });
    }
    seen.add(item);
  }
}

function validateRelativeDocPath(field: string, p: string, maxCp: number): void {
  assertCodePoints(field, p, maxCp, { singleLine: true, minCp: 1 });
  const normalized = p.replaceAll("\\", "/");
  if (normalized.startsWith("/") || /^[a-zA-Z]:/.test(normalized)) {
    throw new ValidationError(`Field "${field}" must be a repository-relative path.`, { field });
  }
  if (normalized.split("/").some((seg) => seg === "..")) {
    throw new ValidationError(`Field "${field}" cannot contain path traversal ("..").`, { field });
  }
}

export function validateTaskRecord(
  input: unknown,
  limits: FieldLimits = HARD_LIMITS,
): { record: TaskRecord; serialized: string } {
  const parsed = taskRecordSchema.safeParse(input);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const field = first && first.path.length > 0 ? first.path.join(".") : "task.json";
    const msg =
      first?.code === "unrecognized_keys"
        ? `Unknown field(s) rejected in "${field}": ${first.keys.join(", ")}.`
        : first?.message ?? "Invalid task.json schema.";
    throw new ValidationError(msg, {
      field,
      hint: "task.json has a strict schema; move custom or long notes into plan.md or findings.md.",
    });
  }

  const rec = parsed.data;

  assertCodePoints("title", rec.title, limits.taskTitleCp, {
    singleLine: true,
    minCp: 1,
    hint: "Keep title concise; put details in description or plan.md.",
  });
  assertCodePoints("description", rec.description, limits.taskDescriptionCp, {
    singleLine: false,
    hint: "Keep description a concise goal; move implementation details to plan.md.",
  });
  assertCodePoints("progress.summary", rec.progress.summary, limits.taskProgressSummaryCp, {
    singleLine: false,
    hint: "Keep progress.summary concise; move step logs to progress.md.",
  });
  assertCodePoints("progress.next_action", rec.progress.next_action, limits.taskNextActionCp, {
    singleLine: true,
  });
  if (rec.hold_reason !== null) {
    assertCodePoints("hold_reason", rec.hold_reason, limits.taskHoldReasonCp, {
      singleLine: true,
      minCp: 1,
    });
  }
  if (rec.owner !== null) {
    assertCodePoints("owner", rec.owner, limits.taskOwnerCp, { singleLine: true, minCp: 1 });
  }
  assertCodePoints("verification.summary", rec.verification.summary, limits.taskVerificationSummaryCp, {
    singleLine: false,
    hint: "Keep the observed result here; move detailed verification logs to findings.md.",
  });

  if (rec.parent === rec.id) {
    throw new ValidationError("Task cannot be its own parent.", { field: "parent" });
  }
  if (rec.depends_on.includes(rec.id)) {
    throw new ValidationError("Task cannot depend on itself.", { field: "depends_on" });
  }

  validateUniqueArray("depends_on", rec.depends_on, limits.taskDependsOnMaxItems);
  validateUniqueArray("tags", rec.tags, limits.taskTagsMaxItems);
  for (let i = 0; i < rec.tags.length; i++) {
    assertCodePoints(`tags[${i}]`, rec.tags[i]!, limits.taskTagCp, { singleLine: true, minCp: 1 });
  }

  validateUniqueArray("verification.evidence", rec.verification.evidence, limits.taskEvidenceMaxItems);
  for (let i = 0; i < rec.verification.evidence.length; i++) {
    assertCodePoints(`verification.evidence[${i}]`, rec.verification.evidence[i]!, limits.taskEvidenceItemCp, {
      singleLine: true,
      minCp: 1,
    });
  }

  validateUniqueArray("docs", rec.docs, limits.taskDocsMaxItems);
  for (let i = 0; i < rec.docs.length; i++) {
    validateRelativeDocPath(`docs[${i}]`, rec.docs[i]!, limits.taskDocPathCp);
  }

  const serialized = formatCanonicalJson(rec);
  assertSerializedBytes("task.json", serialized, limits.taskJsonMaxBytes);

  return { record: rec, serialized };
}
