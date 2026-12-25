import { z } from "zod";
import { TASK_ID_REGEX } from "./task.js";

export const sessionStateSchema = z
  .object({
    schema_version: z.literal(1),
    session_key: z.string().min(1).max(128),
    host: z.enum(["pi", "codex", "claude", "cli"]),
    active_task: z.string().regex(TASK_ID_REGEX).nullable(),
    last_context_hash: z.string().max(64).nullable().default(null),
    last_source: z.string().max(32).nullable().default(null),
    updated_at: z.string().datetime({ offset: true }),
  })
  .strict();

export type SessionState = z.infer<typeof sessionStateSchema>;

export const manifestSchema = z
  .object({
    schema_version: z.literal(1),
    tool_version: z.string().min(1).max(32),
    hosts: z.array(z.enum(["pi", "codex", "claude"])),
    files: z.record(z.string(), z.string()), // repo-relative posix path -> sha256 hex
    updated_at: z.string().datetime({ offset: true }),
  })
  .strict();

export type ManagedManifest = z.infer<typeof manifestSchema>;
