import { z } from "zod";
import { ValidationError } from "../errors.js";
import {
  assertSerializedBytes,
  CONTEXT_LIMITS,
  type FieldLimits,
  HARD_LIMITS,
  mergeStricterLimits,
} from "./limits.js";
import { formatCanonicalJson } from "./task.js";

export const WRITE_EVENTS = [
  "project.set",
  "task.create",
  "task.update",
  "task.claim",
  "task.release",
  "task.done",
  "task.cancel",
  "task.reopen",
  "task.dep.add",
  "task.dep.rm",
  "task.archive",
] as const;

export type WriteEvent = (typeof WRITE_EVENTS)[number];

const hookDefSchema = z
  .object({
    name: z.string().min(1).max(64),
    command: z.string().min(1).max(256),
    args: z.array(z.string().max(256)).max(32).default([]),
    events: z.array(z.enum(WRITE_EVENTS)).max(WRITE_EVENTS.length).optional(),
    timeout_ms: z.number().int().min(100).max(15_000).default(5_000),
  })
  .strict();

export type HookDef = z.infer<typeof hookDefSchema>;

const packageEntrySchema = z
  .object({
    path: z.string().min(1).max(160),
    spec_layers: z.array(z.string().min(1).max(48)).max(12).optional(),
  })
  .strict();

export const configRecordSchema = z
  .object({
    schema_version: z.literal(1),
    context: z
      .object({
        max_chars: z.number().int().min(800).max(CONTEXT_LIMITS.hardMaxChars).default(CONTEXT_LIMITS.defaultMaxChars),
        max_tasks_shown: z
          .number()
          .int()
          .min(1)
          .max(CONTEXT_LIMITS.hardMaxTasksShown)
          .default(CONTEXT_LIMITS.defaultMaxTasksShown),
        include_git: z.boolean().default(false),
      })
      .strict()
      .default({}),
    limits: z.record(z.string(), z.number().int().min(1)).default({}),
    hooks: z
      .object({
        pre_write: z.array(hookDefSchema).max(16).default([]),
        post_write: z.array(hookDefSchema).max(16).default([]),
      })
      .strict()
      .default({}),
    history_bridge: z
      .object({
        provider: z.enum(["deja-vu", "none"]).default("deja-vu"),
        binary: z.string().min(1).max(256).default("deja"),
        timeout_ms: z.number().int().min(500).max(15_000).default(4_000),
        embed: z.literal(false).default(false),
      })
      .strict()
      .default({}),
    packages: z.record(z.string().min(1).max(64), packageEntrySchema).default({}),
    archive: z
      .object({
        auto_archive_on_done: z.boolean().default(false),
      })
      .strict()
      .default({}),
  })
  .strict();

export type ConfigRecord = z.infer<typeof configRecordSchema>;

export function createDefaultConfig(): ConfigRecord {
  return configRecordSchema.parse({ schema_version: 1 });
}

export function validateConfigRecord(input: unknown): {
  config: ConfigRecord;
  limits: FieldLimits;
  serialized: string;
} {
  const parsed = configRecordSchema.safeParse(input);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const field = first && first.path.length > 0 ? first.path.join(".") : "config.json";
    throw new ValidationError(first?.message ?? "Invalid config.json schema.", {
      field,
      hint: "Check .trellis/config.json against trellis-zero schema (embed must always be false).",
    });
  }

  const config = parsed.data;
  const knownKeys = new Set(Object.keys(HARD_LIMITS));
  for (const key of Object.keys(config.limits)) {
    if (!knownKeys.has(key)) {
      throw new ValidationError(`Unknown limit key "${key}" in config.json.`, {
        field: `limits.${key}`,
      });
    }
  }
  const limits = mergeStricterLimits(config.limits as Partial<FieldLimits>);

  const serialized = formatCanonicalJson(config);
  assertSerializedBytes("config.json", serialized, HARD_LIMITS.configJsonMaxBytes);

  return { config, limits, serialized };
}
