import fs from "node:fs";
import path from "node:path";
import { codePointLength, HARD_LIMITS, utf8ByteLength } from "../core/schema/limits.js";
import {
  TASK_PRIORITIES,
  type TaskPriority,
  type TaskRecord,
  type TaskStatus,
  validateTaskRecord,
} from "../core/schema/task.js";
import { generateTaskId, slugifyTitle, taskDirName } from "../core/task/id.js";
import type { LegacyTaskSource } from "./detect.js";

export interface ConvertedTaskPlan {
  source: LegacyTaskSource;
  legacyKey: string;
  legacyParentKey: string | null;
  newId: string;
  newDirRel: string;
  record: TaskRecord;
  planMdContent: string;
  legacyRawJson: string | null;
  overflowNotes: string[];
  extraFilesToCopy: Array<{ fromAbs: string; relDestInsideNewDir: string }>;
}

function clampCodePoints(raw: string, maxCp: number, singleLine: boolean): { value: string; truncated: boolean } {
  let cleaned = singleLine
    ? raw.replace(/[\r\n\t]+/g, " ").replace(/[\x00-\x1f\x7f]/g, "").replace(/\s+/g, " ").trim()
    : raw.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "").trim();
  const cps = Array.from(cleaned);
  if (cps.length <= maxCp) {
    return { value: cleaned, truncated: false };
  }
  cleaned = `${cps.slice(0, Math.max(1, maxCp - 1)).join("").trimEnd()}…`;
  return { value: cleaned, truncated: true };
}

function mapLegacyStatus(raw: unknown, archived: boolean): TaskStatus {
  const s = typeof raw === "string" ? raw.toLowerCase().trim() : "";
  if (archived || s === "done" || s === "completed") return "completed";
  if (s === "in_progress" || s === "active") return "in_progress";
  if (s === "pending_review" || s === "review") return "pending_review";
  if (s === "cancelled" || s === "canceled") return "cancelled";
  return "pending";
}

function mapLegacyPriority(raw: unknown): TaskPriority {
  if (typeof raw === "string") {
    const up = raw.toUpperCase().trim() as TaskPriority;
    if ((TASK_PRIORITIES as readonly string[]).includes(up)) return up;
  }
  return "P2";
}

function parseIsoOrFallback(raw: unknown, fallbackIso: string): string {
  if (typeof raw !== "string" || !raw.trim()) return fallbackIso;
  const trimmed = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return `${trimmed}T00:00:00.000Z`;
  }
  const parsed = Date.parse(trimmed);
  return Number.isNaN(parsed) ? fallbackIso : new Date(parsed).toISOString();
}

function ensureFitsByteCap(record: TaskRecord, overflowNotes: string[]): TaskRecord {
  let current = record;
  let serialized = `${JSON.stringify(current, null, 2)}\n`;
  if (utf8ByteLength(serialized) <= HARD_LIMITS.taskJsonMaxBytes) {
    return current;
  }

  // Progressively trim prose summary fields (full text is preserved in plan.md & legacy/)
  const shrink = (r: TaskRecord): TaskRecord => ({
    ...r,
    description: clampCodePoints(r.description, 120, false).value,
    progress: {
      summary: clampCodePoints(r.progress.summary, 100, false).value,
      next_action: clampCodePoints(r.progress.next_action, 80, true).value,
    },
    verification: {
      ...r.verification,
      summary: clampCodePoints(r.verification.summary, 100, false).value,
    },
  });
  current = shrink(current);
  overflowNotes.push("Trimmed long prose fields to respect task.json 4 KiB byte cap; full text preserved in plan.md/legacy/.");

  serialized = `${JSON.stringify(current, null, 2)}\n`;
  if (utf8ByteLength(serialized) > HARD_LIMITS.taskJsonMaxBytes) {
    current = {
      ...current,
      description: clampCodePoints(current.description, 60, true).value,
      docs: current.docs.slice(0, 2),
      tags: current.tags.slice(0, 3),
    };
  }
  return current;
}

export function convertLegacyTasks(
  sources: readonly LegacyTaskSource[],
  existingIds: Set<string>,
  nowIso: string,
): ConvertedTaskPlan[] {
  const allocatedIds = new Set<string>(existingIds);
  const plans: ConvertedTaskPlan[] = [];
  const keyToNewId = new Map<string, string>();

  // Pass 1: convert every legacy source independently & allocate short-hash IDs
  for (const src of sources) {
    const newId = generateTaskId(allocatedIds);
    allocatedIds.add(newId);

    if (src.kind === "trellis-task") {
      const jsonPath = path.join(src.absPath, "task.json");
      let rawObj: Record<string, unknown> = {};
      let rawText: string | null = null;
      if (fs.existsSync(jsonPath)) {
        rawText = fs.readFileSync(jsonPath, "utf8");
        try {
          const parsed = JSON.parse(rawText);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            rawObj = parsed as Record<string, unknown>;
          }
        } catch {
          rawObj = {};
        }
      }

      const overflowNotes: string[] = [];
      const rawTitle =
        (typeof rawObj.title === "string" && rawObj.title.trim()) ||
        (typeof rawObj.name === "string" && rawObj.name.trim()) ||
        src.dirName;
      const rawDesc = typeof rawObj.description === "string" ? rawObj.description : "";
      const rawNotes = typeof rawObj.notes === "string" ? rawObj.notes : "";

      const titleRes = clampCodePoints(rawTitle, HARD_LIMITS.taskTitleCp, true);
      if (titleRes.truncated) {
        overflowNotes.push(`title exceeded ${HARD_LIMITS.taskTitleCp} cp (${codePointLength(rawTitle)} cp) -> full title kept in plan.md & legacy/.`);
      }

      const descRes = clampCodePoints(rawDesc, HARD_LIMITS.taskDescriptionCp, false);
      if (descRes.truncated) {
        overflowNotes.push(`description exceeded ${HARD_LIMITS.taskDescriptionCp} cp (${codePointLength(rawDesc)} cp) -> full text moved to plan.md & legacy/.`);
      }

      const extraKeys = Object.keys(rawObj).filter(
        (k) =>
          ![
            "id",
            "name",
            "title",
            "description",
            "status",
            "priority",
            "assignee",
            "parent",
            "createdAt",
            "completedAt",
          ].includes(k),
      );
      if (extraKeys.length > 0) {
        overflowNotes.push(`Legacy fields archived in legacy/trellis-v0-task.json: ${extraKeys.join(", ")}`);
      }

      const slugSource =
        (typeof rawObj.name === "string" && rawObj.name.trim()) ||
        src.dirName.replace(/^\d{2}-\d{2}-/, "") ||
        titleRes.value;
      const slug = slugifyTitle(slugSource);
      const newDirName = taskDirName(newId, slug);
      const ym = src.archiveMonth || nowIso.slice(0, 7);
      const newDirRel = src.archived
        ? `.trellis/tasks/archive/${ym}/${newDirName}`
        : `.trellis/tasks/${newDirName}`;

      const status = mapLegacyStatus(rawObj.status, src.archived);
      const priority = mapLegacyPriority(rawObj.priority);
      const ownerRaw = typeof rawObj.assignee === "string" && rawObj.assignee.trim() ? rawObj.assignee.trim() : null;
      const owner =
        status === "in_progress" && ownerRaw
          ? clampCodePoints(ownerRaw, HARD_LIMITS.taskOwnerCp, true).value
          : null;

      const createdAt = parseIsoOrFallback(rawObj.createdAt, nowIso);
      const completedAt =
        status === "completed" || status === "cancelled"
          ? parseIsoOrFallback(rawObj.completedAt, nowIso)
          : null;

      const prdPath = path.join(src.absPath, "prd.md");
      let planMdContent = fs.existsSync(prdPath)
        ? fs.readFileSync(prdPath, "utf8")
        : `# ${rawTitle}\n\n${rawDesc}\n`;

      if (titleRes.truncated || descRes.truncated || rawNotes.trim()) {
        const appendix = [
          "\n---",
          "## Migrated Legacy Details (from Trellis)",
          `- Legacy directory: \`${src.dirName}\``,
          titleRes.truncated ? `- Full original title: ${rawTitle}` : "",
          descRes.truncated ? `\n### Original Description\n\n${rawDesc}` : "",
          rawNotes.trim() ? `\n### Legacy Notes\n\n${rawNotes.trim()}` : "",
        ]
          .filter(Boolean)
          .join("\n");
        planMdContent = `${planMdContent.trimEnd()}\n${appendix}\n`;
      }

      const docs = [`${newDirRel}/plan.md`];
      if (rawText !== null) {
        docs.push(`${newDirRel}/legacy/trellis-v0-task.json`);
      }

      const extraFilesToCopy: ConvertedTaskPlan["extraFilesToCopy"] = [];
      for (const entry of fs.readdirSync(src.absPath, { withFileTypes: true })) {
        if (entry.isSymbolicLink() || entry.name === "task.json" || entry.name === "prd.md") continue;
        const fromAbs = path.join(src.absPath, entry.name);
        if (entry.name === "implement.jsonl" || entry.name === "check.jsonl") {
          extraFilesToCopy.push({ fromAbs, relDestInsideNewDir: `legacy/${entry.name}` });
        } else {
          extraFilesToCopy.push({ fromAbs, relDestInsideNewDir: entry.name });
        }
      }

      let record: TaskRecord = {
        schema_version: 1,
        rev: 1,
        id: newId,
        slug,
        title: titleRes.value,
        description: descRes.value,
        status,
        priority,
        parent: null, // Remapped in pass 2
        depends_on: [],
        owner,
        claimed_at: owner ? nowIso : null,
        progress: {
          summary: `Migrated from legacy Trellis (${src.dirName}).`,
          next_action: status === "completed" || status === "cancelled" ? "" : "Review plan.md and verify current state",
        },
        hold_reason: null,
        verification:
          status === "completed"
            ? {
                state: "waived",
                summary: "Migrated completed task from legacy Trellis.",
                evidence: [],
              }
            : {
                state: "unverified",
                summary: "",
                evidence: [],
              },
        tags: ["migrated"],
        docs,
        created_at: createdAt,
        updated_at: nowIso,
        completed_at: completedAt,
      };

      record = ensureFitsByteCap(record, overflowNotes);
      // Enforce Core's exact validation pipeline!
      const validated = validateTaskRecord(record, HARD_LIMITS).record;

      const legacyParentKey = typeof rawObj.parent === "string" && rawObj.parent.trim() ? rawObj.parent.trim() : null;
      keyToNewId.set(src.dirName, newId);
      if (typeof rawObj.id === "string" && rawObj.id.trim()) {
        keyToNewId.set(rawObj.id.trim(), newId);
      }

      plans.push({
        source: src,
        legacyKey: src.dirName,
        legacyParentKey,
        newId,
        newDirRel,
        record: validated,
        planMdContent,
        legacyRawJson: rawText,
        overflowNotes,
        extraFilesToCopy,
      });
    } else {
      // mini-trellis work dir or single markdown file
      const overflowNotes: string[] = [];
      const planSrcAbs =
        src.kind === "mini-work-dir" ? path.join(src.absPath, "task_plan.md") : src.absPath;
      const planMdContent = fs.readFileSync(planSrcAbs, "utf8");
      const firstHeading =
        planMdContent
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find((l) => l.length > 0)
          ?.replace(/^#+\s*/, "") || src.dirName;

      const titleRes = clampCodePoints(firstHeading, HARD_LIMITS.taskTitleCp, true);
      if (titleRes.truncated) {
        overflowNotes.push(`mini-trellis plan title exceeded ${HARD_LIMITS.taskTitleCp} cp; full heading preserved in plan.md.`);
      }

      const slug = slugifyTitle(src.dirName.replace(/^\d{2}-\d{2}-/, "") || titleRes.value);
      const newDirName = taskDirName(newId, slug);
      const newDirRel = `.trellis/tasks/${newDirName}`;

      const extraFilesToCopy: ConvertedTaskPlan["extraFilesToCopy"] = [];
      if (src.kind === "mini-work-dir") {
        for (const entry of fs.readdirSync(src.absPath, { withFileTypes: true })) {
          if (entry.isSymbolicLink() || entry.name === "task_plan.md") continue;
          extraFilesToCopy.push({
            fromAbs: path.join(src.absPath, entry.name),
            relDestInsideNewDir: entry.name,
          });
        }
      }

      const record: TaskRecord = {
        schema_version: 1,
        rev: 1,
        id: newId,
        slug,
        title: titleRes.value,
        description: "",
        status: "pending",
        priority: "P2",
        parent: null,
        depends_on: [],
        owner: null,
        claimed_at: null,
        progress: {
          summary: `Migrated from mini-trellis (${src.relPath}); verify current state in plan.md.`,
          next_action: "Open plan.md and verify remaining acceptance criteria",
        },
        hold_reason: null,
        verification: {
          state: "unverified",
          summary: "",
          evidence: [],
        },
        tags: ["migrated"],
        docs: [`${newDirRel}/plan.md`],
        created_at: nowIso,
        updated_at: nowIso,
        completed_at: null,
      };

      const validated = validateTaskRecord(ensureFitsByteCap(record, overflowNotes), HARD_LIMITS).record;
      keyToNewId.set(src.dirName, newId);

      plans.push({
        source: src,
        legacyKey: src.dirName,
        legacyParentKey: null,
        newId,
        newDirRel,
        record: validated,
        planMdContent,
        legacyRawJson: null,
        overflowNotes,
        extraFilesToCopy,
      });
    }
  }

  // Pass 2: remap parent IDs using keyToNewId and re-validate through Core validator
  for (const plan of plans) {
    if (!plan.legacyParentKey) continue;
    const mapped = keyToNewId.get(plan.legacyParentKey);
    if (mapped && mapped !== plan.newId) {
      plan.record = validateTaskRecord({ ...plan.record, parent: mapped }, HARD_LIMITS).record;
    }
  }

  return plans;
}
