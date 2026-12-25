import fs from "node:fs";
import path from "node:path";
import type { WriteEvent } from "../schema/config.js";
import type { FieldLimits } from "../schema/limits.js";
import { type ProjectRecord, validateProjectRecord } from "../schema/project.js";
import { type TaskRecord, validateTaskRecord } from "../schema/task.js";
import { atomicWriteTrellisFileSync, bumpStateRevSync } from "../../infrastructure/fs/atomic.js";
import { withWriteLock, type WriteLockOptions } from "../../infrastructure/fs/lock.js";
import { assertWithinTrellis, toPosixRel, type WorkspacePaths } from "../../infrastructure/fs/root.js";
import { runPostWriteHooks, runPreWriteHooks } from "../../infrastructure/hooks/runner.js";
import { assertNoDependencyCycle, type TaskGraphView } from "./dag.js";
import { loadTaskGraph, loadWorkspaceConfig, loadWorkspaceProject } from "./store.js";

export interface WritePipelineResult<T> {
  data: T;
  stateRev: string;
  warnings: string[];
}

export interface TaskMutationContext {
  paths: WorkspacePaths;
  limits: FieldLimits;
  graph: TaskGraphView;
  nowIso: string;
}

export interface TaskMutationPlan {
  targetDirRel: string;
  before: TaskRecord | null;
  after: TaskRecord;
  extraFiles?: Array<{ relInsideTaskDir: string; content: string; onlyIfMissing?: boolean }>;
  /** Optional archive move performed atomically inside the lock after task.json validation. */
  moveFromDirRel?: string;
}

/**
 * Single authoritative write pipeline for all task.json mutations:
 * lock -> load fresh state -> compute next -> strict schema/bytes/DAG validation ->
 * pre-write hooks (with re-entrancy guard & timeout) -> atomic write + state-rev ->
 * unlock -> post-write hooks (best-effort warnings).
 */
export async function executeTaskWrite(
  paths: WorkspacePaths,
  event: WriteEvent,
  mutator: (ctx: TaskMutationContext) => TaskMutationPlan,
  lockOptions?: WriteLockOptions,
): Promise<WritePipelineResult<{ task: TaskRecord; dir_rel: string }>> {
  let hookPayload: { event: WriteEvent; target_path: string; before: unknown; after: unknown } | null = null;
  let postHooks: ReturnType<typeof loadWorkspaceConfig>["config"]["hooks"]["post_write"] = [];

  const result = await withWriteLock(
    paths.trellisDir,
    event,
    async (lockHandle) => {
      const { config, limits } = loadWorkspaceConfig(paths);
      postHooks = config.hooks.post_write;
      const graph = loadTaskGraph(paths, limits);
      const nowIso = new Date().toISOString();

      const plan = mutator({ paths, limits, graph, nowIso });

      // 1. Validate single record schema, code-point caps, and UTF-8 byte cap
      const { record: validatedTask, serialized } = validateTaskRecord(plan.after, limits);

      // 2. Validate DAG acyclicity on the merged graph (including this write)
      const mergedTasks: TaskRecord[] = [];
      let replaced = false;
      for (const n of graph.nodes.values()) {
        if (n.task.id === validatedTask.id) {
          mergedTasks.push(validatedTask);
          replaced = true;
        } else {
          mergedTasks.push(n.task);
        }
      }
      if (!replaced) mergedTasks.push(validatedTask);
      assertNoDependencyCycle(mergedTasks);

      // 3. Validate target path stays strictly inside .trellis/
      const taskDirAbs = assertWithinTrellis(
        paths.trellisDir,
        path.resolve(paths.repoRoot, plan.targetDirRel),
      );
      const taskJsonAbs = assertWithinTrellis(paths.trellisDir, path.join(taskDirAbs, "task.json"));
      const targetRel = toPosixRel(paths.repoRoot, taskJsonAbs);

      // 4. Pre-write hooks (may veto before any file is touched)
      hookPayload = {
        event,
        target_path: targetRel,
        before: plan.before,
        after: validatedTask,
      };
      await runPreWriteHooks(config.hooks.pre_write, paths.repoRoot, hookPayload, lockHandle.nonce);

      // 5. Commit atomically
      if (plan.moveFromDirRel) {
        const fromAbs = assertWithinTrellis(
          paths.trellisDir,
          path.resolve(paths.repoRoot, plan.moveFromDirRel),
        );
        fs.mkdirSync(path.dirname(taskDirAbs), { recursive: true });
        fs.renameSync(fromAbs, taskDirAbs);
      } else {
        fs.mkdirSync(taskDirAbs, { recursive: true });
      }

      atomicWriteTrellisFileSync(paths.trellisDir, taskJsonAbs, serialized);

      if (plan.extraFiles) {
        for (const extra of plan.extraFiles) {
          const extraAbs = assertWithinTrellis(
            paths.trellisDir,
            path.join(taskDirAbs, extra.relInsideTaskDir),
          );
          if (extra.onlyIfMissing && fs.existsSync(extraAbs)) continue;
          atomicWriteTrellisFileSync(paths.trellisDir, extraAbs, extra.content);
        }
      }

      const stateRev = bumpStateRevSync(paths.repoRoot);
      return {
        data: { task: validatedTask, dir_rel: toPosixRel(paths.repoRoot, taskDirAbs) },
        stateRev,
      };
    },
    lockOptions,
  );

  const warnings = hookPayload
    ? await runPostWriteHooks(postHooks, paths.repoRoot, hookPayload)
    : [];

  return { ...result, warnings };
}

export async function executeProjectWrite(
  paths: WorkspacePaths,
  mutator: (ctx: {
    current: ProjectRecord | null;
    limits: FieldLimits;
    nowIso: string;
  }) => ProjectRecord,
  lockOptions?: WriteLockOptions,
): Promise<WritePipelineResult<ProjectRecord>> {
  let hookPayload: { event: WriteEvent; target_path: string; before: unknown; after: unknown } | null = null;
  let postHooks: ReturnType<typeof loadWorkspaceConfig>["config"]["hooks"]["post_write"] = [];

  const result = await withWriteLock(
    paths.trellisDir,
    "project.set",
    async (lockHandle) => {
      const { config, limits } = loadWorkspaceConfig(paths);
      postHooks = config.hooks.post_write;
      const { project: current } = loadWorkspaceProject(paths, limits);
      const nowIso = new Date().toISOString();

      const next = mutator({ current, limits, nowIso });
      const { record: validated, serialized } = validateProjectRecord(next, limits);
      const projectJsonAbs = assertWithinTrellis(paths.trellisDir, paths.projectPath);

      hookPayload = {
        event: "project.set",
        target_path: toPosixRel(paths.repoRoot, projectJsonAbs),
        before: current,
        after: validated,
      };
      await runPreWriteHooks(config.hooks.pre_write, paths.repoRoot, hookPayload, lockHandle.nonce);

      atomicWriteTrellisFileSync(paths.trellisDir, projectJsonAbs, serialized);
      const stateRev = bumpStateRevSync(paths.repoRoot);
      return { data: validated, stateRev };
    },
    lockOptions,
  );

  const warnings = hookPayload
    ? await runPostWriteHooks(postHooks, paths.repoRoot, hookPayload)
    : [];

  return { ...result, warnings };
}
