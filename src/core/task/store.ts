import fs from "node:fs";
import path from "node:path";
import { NotFoundError, ValidationError } from "../errors.js";
import {
  type ConfigRecord,
  createDefaultConfig,
  validateConfigRecord,
} from "../schema/config.js";
import type { FieldLimits } from "../schema/limits.js";
import { type ProjectRecord, validateProjectRecord } from "../schema/project.js";
import {
  type DeveloperProfile,
  developerProfileSchema,
  type SessionState,
  sessionStateSchema,
  validateDeveloperName,
} from "../schema/session.js";
import { TASK_ID_REGEX, type TaskRecord, validateTaskRecord } from "../schema/task.js";
import { atomicWriteTrellisFileSync } from "../../infrastructure/fs/atomic.js";
import {
  assertWithinTrellis,
  toPosixRel,
  type WorkspacePaths,
} from "../../infrastructure/fs/root.js";
import {
  buildTaskGraph,
  type CorruptTaskEntry,
  type LoadedTaskEntry,
  type TaskGraphView,
} from "./dag.js";

export interface LoadedConfig {
  config: ConfigRecord;
  limits: FieldLimits;
  warnings: string[];
}

export function loadWorkspaceConfig(paths: WorkspacePaths): LoadedConfig {
  if (!fs.existsSync(paths.configPath)) {
    const def = createDefaultConfig();
    const { config, limits } = validateConfigRecord(def);
    return { config, limits, warnings: [] };
  }
  const safePath = assertWithinTrellis(paths.trellisDir, paths.configPath);
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(safePath, "utf8"));
  } catch (err) {
    throw new ValidationError(
      `Malformed JSON in .trellis/config.json: ${(err as Error).message}`,
      { field: "config.json" },
      "CORRUPT_CONFIG",
    );
  }
  const { config, limits } = validateConfigRecord(raw);
  return { config, limits, warnings: [] };
}

export interface LoadedProject {
  project: ProjectRecord | null;
  corruptError: string | null;
}

export function loadWorkspaceProject(
  paths: WorkspacePaths,
  limits: FieldLimits,
): LoadedProject {
  if (!fs.existsSync(paths.projectPath)) {
    return { project: null, corruptError: null };
  }
  try {
    const safePath = assertWithinTrellis(paths.trellisDir, paths.projectPath);
    const raw = JSON.parse(fs.readFileSync(safePath, "utf8"));
    const { record } = validateProjectRecord(raw, limits);
    return { project: record, corruptError: null };
  } catch (err) {
    return { project: null, corruptError: (err as Error).message };
  }
}

function extractIdHint(dirName: string): string | null {
  const m = /^(t-[0-9a-f]{6})(?:-|$)/.exec(dirName);
  return m?.[1] ?? null;
}

function scanTaskDirectories(
  paths: WorkspacePaths,
  limits: FieldLimits,
  baseDir: string,
  archived: boolean,
  entries: LoadedTaskEntry[],
  corrupt: CorruptTaskEntry[],
): void {
  if (!fs.existsSync(baseDir)) return;
  let dirEntries: fs.Dirent[];
  try {
    dirEntries = fs.readdirSync(baseDir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const dirent of dirEntries) {
    if (dirent.name.startsWith(".")) continue;
    if (!archived && dirent.name === "archive") continue;
    if (dirent.isSymbolicLink() || !dirent.isDirectory()) continue;

    const taskDirAbs = path.join(baseDir, dirent.name);
    const taskJsonAbs = path.join(taskDirAbs, "task.json");
    const dirRel = toPosixRel(paths.repoRoot, taskDirAbs);
    const fileRel = toPosixRel(paths.repoRoot, taskJsonAbs);

    if (!fs.existsSync(taskJsonAbs)) {
      corrupt.push({
        dir_rel: dirRel,
        file_rel: fileRel,
        id_hint: extractIdHint(dirent.name),
        error: "Missing task.json inside task directory.",
      });
      continue;
    }

    try {
      const safeJson = assertWithinTrellis(paths.trellisDir, taskJsonAbs);
      const st = fs.lstatSync(safeJson);
      if (st.size > limits.taskJsonMaxBytes * 4) {
        // Hard guard before JSON.parse so an externally stuffed multi-MB file cannot stall reads
        corrupt.push({
          dir_rel: dirRel,
          file_rel: fileRel,
          id_hint: extractIdHint(dirent.name),
          error: `task.json size (${st.size} bytes) far exceeds limit (${limits.taskJsonMaxBytes} bytes).`,
        });
        continue;
      }
      const rawText = fs.readFileSync(safeJson, "utf8");
      const raw = JSON.parse(rawText) as unknown;
      const { record } = validateTaskRecord(raw, limits);
      // Verify file size on disk against byte limit as well
      const actualBytes = Buffer.byteLength(rawText, "utf8");
      if (actualBytes > limits.taskJsonMaxBytes) {
        corrupt.push({
          dir_rel: dirRel,
          file_rel: fileRel,
          id_hint: record.id,
          error: `task.json on disk exceeds byte limit (${actualBytes} > ${limits.taskJsonMaxBytes}).`,
        });
        continue;
      }
      entries.push({ task: record, archived, dir_rel: dirRel });
    } catch (err) {
      corrupt.push({
        dir_rel: dirRel,
        file_rel: fileRel,
        id_hint: extractIdHint(dirent.name),
        error: (err as Error).message,
      });
    }
  }
}

export function loadTaskGraph(paths: WorkspacePaths, limits: FieldLimits): TaskGraphView {
  const entries: LoadedTaskEntry[] = [];
  const corrupt: CorruptTaskEntry[] = [];

  // Scan active tasks
  scanTaskDirectories(paths, limits, paths.tasksDir, false, entries, corrupt);

  // Scan archived tasks (.trellis/tasks/archive/YYYY-MM/<id>-<slug>)
  if (fs.existsSync(paths.archiveDir)) {
    let monthDirs: fs.Dirent[] = [];
    try {
      monthDirs = fs.readdirSync(paths.archiveDir, { withFileTypes: true });
    } catch {
      monthDirs = [];
    }
    for (const m of monthDirs) {
      if (m.isSymbolicLink() || !m.isDirectory() || m.name.startsWith(".")) continue;
      const monthPath = path.join(paths.archiveDir, m.name);
      // Support both archive/YYYY-MM/<task> and flat archive/<task> if task.json directly inside
      if (fs.existsSync(path.join(monthPath, "task.json"))) {
        scanTaskDirectories(paths, limits, paths.archiveDir, true, entries, corrupt);
        break;
      }
      scanTaskDirectories(paths, limits, monthPath, true, entries, corrupt);
    }
  }

  return buildTaskGraph(entries, corrupt);
}

export function resolveTaskOrThrow(
  graph: TaskGraphView,
  idOrPrefix: string,
): { task: TaskRecord; archived: boolean; dir_rel: string } {
  const clean = idOrPrefix.trim();
  const exact = graph.nodes.get(clean);
  if (exact) {
    return { task: exact.task, archived: exact.archived, dir_rel: exact.dir_rel };
  }

  // Allow unambiguous prefix match (e.g. a3f8c1 or t-a3f8)
  const normalized = clean.startsWith("t-") ? clean : `t-${clean}`;
  const matches = [...graph.nodes.values()].filter((n) => n.task.id.startsWith(normalized));
  if (matches.length === 1) {
    const only = matches[0]!;
    return { task: only.task, archived: only.archived, dir_rel: only.dir_rel };
  }
  if (matches.length > 1) {
    throw new ValidationError(
      `Ambiguous task ID prefix "${clean}" matches ${matches.map((m) => m.task.id).join(", ")}.`,
      { field: "id", hint: "Provide the full task ID (t-xxxxxx)." },
      "AMBIGUOUS_TASK_ID",
    );
  }

  throw new NotFoundError("TASK_NOT_FOUND", `Task "${clean}" not found.`, {
    field: "id",
    hint: "Run `trellis-zero task list --include-archived` to see all tasks.",
  });
}

export function sanitizeSessionKey(raw: string): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 96);
  return cleaned || "default";
}

export function loadSessionState(paths: WorkspacePaths, sessionKey: string): SessionState | null {
  const safeKey = sanitizeSessionKey(sessionKey);
  const filePath = path.join(paths.sessionsDir, `${safeKey}.json`);
  if (!fs.existsSync(filePath)) return null;
  try {
    const safePath = assertWithinTrellis(paths.trellisDir, filePath);
    const parsed = sessionStateSchema.safeParse(JSON.parse(fs.readFileSync(safePath, "utf8")));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function saveSessionState(paths: WorkspacePaths, state: SessionState): void {
  const parsed = sessionStateSchema.parse(state);
  const safeKey = sanitizeSessionKey(parsed.session_key);
  const filePath = path.join(paths.sessionsDir, `${safeKey}.json`);
  atomicWriteTrellisFileSync(paths.trellisDir, filePath, `${JSON.stringify(parsed, null, 2)}\n`);
}

export function clearSessionActiveTask(paths: WorkspacePaths, sessionKey: string): void {
  const existing = loadSessionState(paths, sessionKey);
  if (!existing) return;
  saveSessionState(paths, {
    ...existing,
    active_task: null,
    updated_at: new Date().toISOString(),
  });
}

export function loadDeveloperProfile(paths: WorkspacePaths): DeveloperProfile | null {
  if (!fs.existsSync(paths.developerPath)) return null;
  try {
    const safePath = assertWithinTrellis(paths.trellisDir, paths.developerPath);
    const parsed = developerProfileSchema.safeParse(JSON.parse(fs.readFileSync(safePath, "utf8")));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function saveDeveloperProfile(paths: WorkspacePaths, rawName: string): DeveloperProfile {
  const name = validateDeveloperName(rawName);
  const profile: DeveloperProfile = {
    schema_version: 1,
    name,
    updated_at: new Date().toISOString(),
  };
  atomicWriteTrellisFileSync(
    paths.trellisDir,
    paths.developerPath,
    `${JSON.stringify(profile, null, 2)}\n`,
  );
  return profile;
}

export function resolveDefaultOwner(paths: WorkspacePaths, explicitOwner?: string): string | null {
  if (explicitOwner && explicitOwner.trim()) return explicitOwner.trim();
  const envUser = process.env.TRELLIS_ZERO_USER?.trim();
  if (envUser) return envUser;
  return loadDeveloperProfile(paths)?.name ?? null;
}

export function assertValidTaskIdFormat(field: string, id: string): void {
  if (!TASK_ID_REGEX.test(id)) {
    throw new ValidationError(
      `Field "${field}" must be a valid task ID (t-xxxxxx); Markdown headings or acceptance items cannot be dependency targets.`,
      {
        field,
        hint: "Split independently deliverable results into a subtask and depend on its task ID.",
      },
      "INVALID_TASK_ID",
    );
  }
}
