import { z } from "zod";
import { ValidationError } from "../errors.js";
import {
  assertCodePoints,
  assertSerializedBytes,
  type FieldLimits,
  HARD_LIMITS,
} from "./limits.js";
import { formatCanonicalJson } from "./task.js";

const isoTimestampSchema = z.string().datetime({ offset: true });

export const projectRecordSchema = z
  .object({
    schema_version: z.literal(1),
    rev: z.number().int().min(1),
    name: z.string(),
    summary: z.string(),
    current_focus: z.string(),
    architecture: z.array(z.string()),
    key_docs: z.array(
      z
        .object({
          path: z.string(),
          note: z.string(),
        })
        .strict(),
    ),
    updated_at: isoTimestampSchema,
  })
  .strict();

export type ProjectRecord = z.infer<typeof projectRecordSchema>;

export function validateProjectRecord(
  input: unknown,
  limits: FieldLimits = HARD_LIMITS,
): { record: ProjectRecord; serialized: string } {
  const parsed = projectRecordSchema.safeParse(input);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const field = first && first.path.length > 0 ? first.path.join(".") : "project.json";
    const msg =
      first?.code === "unrecognized_keys"
        ? `Unknown field(s) rejected in "${field}": ${first.keys.join(", ")}.`
        : first?.message ?? "Invalid project.json schema.";
    throw new ValidationError(msg, { field });
  }

  const rec = parsed.data;

  assertCodePoints("name", rec.name, limits.projectNameCp, { singleLine: true, minCp: 1 });
  assertCodePoints("summary", rec.summary, limits.projectSummaryCp, { singleLine: false, minCp: 1 });
  assertCodePoints("current_focus", rec.current_focus, limits.projectCurrentFocusCp, {
    singleLine: false,
  });

  if (rec.architecture.length > limits.projectArchMaxItems) {
    throw new ValidationError(
      `Field "architecture" exceeds maximum item count (${rec.architecture.length} > ${limits.projectArchMaxItems}).`,
      {
        field: "architecture",
        actual: rec.architecture.length,
        limit: limits.projectArchMaxItems,
        unit: "items",
      },
    );
  }
  for (let i = 0; i < rec.architecture.length; i++) {
    assertCodePoints(`architecture[${i}]`, rec.architecture[i]!, limits.projectArchItemCp, {
      singleLine: true,
      minCp: 1,
    });
  }

  if (rec.key_docs.length > limits.projectKeyDocsMaxItems) {
    throw new ValidationError(
      `Field "key_docs" exceeds maximum item count (${rec.key_docs.length} > ${limits.projectKeyDocsMaxItems}).`,
      {
        field: "key_docs",
        actual: rec.key_docs.length,
        limit: limits.projectKeyDocsMaxItems,
        unit: "items",
      },
    );
  }
  const seenPaths = new Set<string>();
  for (let i = 0; i < rec.key_docs.length; i++) {
    const doc = rec.key_docs[i]!;
    assertCodePoints(`key_docs[${i}].path`, doc.path, limits.projectKeyDocPathCp, {
      singleLine: true,
      minCp: 1,
    });
    const norm = doc.path.replaceAll("\\", "/");
    if (norm.startsWith("/") || norm.split("/").some((s) => s === "..")) {
      throw new ValidationError(`key_docs[${i}].path must be a safe repo-relative path.`, {
        field: `key_docs[${i}].path`,
      });
    }
    if (seenPaths.has(norm)) {
      throw new ValidationError(`Duplicate key_docs path at index ${i}.`, { field: "key_docs" });
    }
    seenPaths.add(norm);
    assertCodePoints(`key_docs[${i}].note`, doc.note, limits.projectKeyDocNoteCp, {
      singleLine: true,
      minCp: 1,
    });
  }

  const serialized = formatCanonicalJson(rec);
  assertSerializedBytes("project.json", serialized, limits.projectJsonMaxBytes);

  return { record: rec, serialized };
}
