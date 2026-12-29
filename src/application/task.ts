import fs from "node:fs";
import path from "node:path";
import { ConflictError, NotFoundError, ValidationError } from "../core/errors.js";
import type {
  TaskPriority,
  TaskRecord,
  TaskStatus,
  VerificationState,
} from "../core/schema/task.js";
import type { EffectiveTaskState, TaskGraphView, TaskNodeView } from "../core/task/dag.js";
import { generateTaskId, slugifyTitle, taskDirName } from "../core/task/id.js";
import {
  applyClaim,
  applyDone,
  applyRelease,
  assertExpectedRev,
  assertStatusTransition,
  hasVerification,
} from "../core/task/lifecycle.js";
import { executeTaskWrite } from "../core/task/pipeline.js";
import {
  assertValidTaskIdFormat,
  clearSessionActiveTask,
  loadSessionState,
  loadTaskGraph,
  loadWorkspaceConfig,
  resolveTaskOrThrow,
  saveSessionState,
} from "../core/task/store.js";
import { bumpStateRevSync } from "../infrastructure/fs/atomic.js";
import type { WorkspacePaths } from "../infrastructure/fs/root.js";

function renderInitialPlanMd(task: TaskRecord): string {
  return `# ${task.title}

- **Task ID**: \`${task.id}\`
- **Priority**: ${task.priority}
${task.parent ? `- **Parent**: \`${task.parent}\`\n` : ""}${task.depends_on.length > 0 ? `- **Depends on**: ${task.depends_on.map((d) => `\`${d}\``).join(", ")}\n` : ""}
## Goal

${task.description || "(Describe the agreed goal and boundaries here.)"}

## Acceptance Criteria

- [ ] Define verifiable acceptance criteria and record observed evidence before running \`trellis-zero task done ${task.id}\`.

## Notes & Decisions

`;
}

export interface CreateTaskInput {
  title: string;
  description?: string;
  slug?: string;
  priority?: TaskPriority;
  parent?: string;
  dependsOn?: string[];
  tags?: string[];
  docs?: string[];
  nextAction?: string;
  holdReason?: string;
  owner?: string;
  bindSession?: { sessionKey: string; host: "pi" | "codex" | "claude" | "cli" };
  lockTimeoutMs?: number;
}

export async function createTask(paths: WorkspacePaths, input: CreateTaskInput) {
  const res = await executeTaskWrite(
    paths,
    "task.create",
    ({ graph, nowIso }) => {
      const existingIds = new Set<string>(graph.nodes.keys());
      for (const c of graph.corrupt) {
        if (c.id_hint) existingIds.add(c.id_hint);
      }

      const id = generateTaskId(existingIds);
      const slug = input.slug ? input.slug.trim() : slugifyTitle(input.title);
      const dirName = taskDirName(id, slug);
      const targetDirRel = `.trellis/tasks/${dirName}`;

      let parentId: string | null = null;
      if (input.parent) {
        assertValidTaskIdFormat("parent", input.parent);
        const parentResolved = resolveTaskOrThrow(graph, input.parent);
        parentId = parentResolved.task.id;
      }

      const deps: string[] = [];
      for (const rawDep of input.dependsOn ?? []) {
        assertValidTaskIdFormat("depends_on", rawDep);
        const resolved = resolveTaskOrThrow(graph, rawDep);
        if (!deps.includes(resolved.task.id)) deps.push(resolved.task.id);
      }

      const planRel = `${targetDirRel}/plan.md`;
      const docs = Array.from(new Set([planRel, ...(input.docs ?? [])]));
      const status: TaskStatus = input.owner ? "in_progress" : "pending";

      const record: TaskRecord = {
        schema_version: 1,
        rev: 1,
        id,
        slug,
        title: input.title,
        description: input.description ?? "",
        status,
        priority: input.priority ?? "P2",
        parent: parentId,
        depends_on: deps,
        owner: input.owner ?? null,
        claimed_at: input.owner ? nowIso : null,
        progress: {
          summary: "",
          next_action: input.nextAction ?? "",
        },
        hold_reason: input.holdReason ?? null,
        verification: {
          state: "unverified",
          summary: "",
          evidence: [],
        },
        tags: Array.from(new Set(input.tags ?? [])),
        docs,
        created_at: nowIso,
        updated_at: nowIso,
        completed_at: null,
      };

      return {
        targetDirRel,
        before: null,
        after: record,
        extraFiles: [
          {
            relInsideTaskDir: "plan.md",
            content: renderInitialPlanMd(record),
            onlyIfMissing: true,
          },
        ],
      };
    },
    input.lockTimeoutMs !== undefined ? { timeoutMs: input.lockTimeoutMs } : undefined,
  );

  if (input.bindSession) {
    bindSessionTask(
      paths,
      res.data.task.id,
      input.bindSession.sessionKey,
      input.bindSession.host,
    );
  }

  return res;
}

export interface UpdateTaskInput {
  title?: string;
  description?: string;
  status?: TaskStatus;
  priority?: TaskPriority;
  parent?: string | null;
  progressSummary?: string;
  nextAction?: string;
  holdReason?: string | null;
  verificationState?: VerificationState;
  verificationSummary?: string;
  addEvidence?: string[];
  setEvidence?: string[];
  addDocs?: string[];
  setDocs?: string[];
  addTags?: string[];
  removeTags?: string[];
  expectedRev?: number;
  lockTimeoutMs?: number;
}

export async function updateTask(
  paths: WorkspacePaths,
  idOrPrefix: string,
  input: UpdateTaskInput,
) {
  return executeTaskWrite(
    paths,
    "task.update",
    ({ graph, nowIso }) => {
      const current = resolveTaskOrThrow(graph, idOrPrefix);
      if (current.archived) {
        throw new ValidationError(`Cannot update archived task ${current.task.id}.`, {
          field: "id",
        });
      }
      assertExpectedRev(current.task.rev, input.expectedRev, current.task.owner);

      const nextStatus = input.status ?? current.task.status;
      if (nextStatus === "completed" && current.task.status !== "completed") {
        throw new ValidationError(
          `Use \`trellis-zero task done ${current.task.id} --evidence <ref>\` to complete a task with verification evidence.`,
          { field: "status" },
          "USE_TASK_DONE",
        );
      }
      assertStatusTransition(current.task.status, nextStatus);

      let parentId = current.task.parent;
      if (input.parent !== undefined) {
        if (input.parent === null) {
          parentId = null;
        } else {
          assertValidTaskIdFormat("parent", input.parent);
          parentId = resolveTaskOrThrow(graph, input.parent).task.id;
        }
      }

      const nextTags = new Set(current.task.tags);
      for (const t of input.addTags ?? []) nextTags.add(t);
      for (const t of input.removeTags ?? []) nextTags.delete(t);

      if (input.setEvidence && input.addEvidence?.length) {
        throw new ValidationError("Cannot combine --add-evidence with --set-evidence or --clear-evidence.");
      }
      if (input.setDocs && input.addDocs?.length) {
        throw new ValidationError("Cannot combine --add-doc with --set-docs or --clear-docs.");
      }
      const nextEvidence = [...new Set(
        input.setEvidence ?? [...current.task.verification.evidence, ...(input.addEvidence ?? [])],
      )];
      const nextDocs = [...new Set(input.setDocs ?? [...current.task.docs, ...(input.addDocs ?? [])])];
      if (nextStatus === "completed" && current.task.verification.evidence.some((ref) => !nextEvidence.includes(ref))) {
        throw new ValidationError("Reopen the completed task before removing verification evidence.");
      }

      const next: TaskRecord = {
        ...current.task,
        rev: current.task.rev + 1,
        title: input.title ?? current.task.title,
        description: input.description ?? current.task.description,
        status: nextStatus,
        priority: input.priority ?? current.task.priority,
        parent: parentId,
        progress: {
          summary: input.progressSummary ?? current.task.progress.summary,
          next_action: input.nextAction ?? current.task.progress.next_action,
        },
        hold_reason: input.holdReason !== undefined ? input.holdReason : current.task.hold_reason,
        verification: {
          state: input.verificationState ?? current.task.verification.state,
          summary: input.verificationSummary ?? current.task.verification.summary,
          evidence: nextEvidence,
        },
        tags: [...nextTags],
        docs: nextDocs,
        updated_at: nowIso,
      };
      if (next.verification.state === "verified" && !hasVerification(nextEvidence, next.verification.summary)) {
        throw new ValidationError("Verified tasks require evidence or a verification summary.", {
          field: "verification",
          hint: "Supply --verification-summary or set --verification-state unverified when clearing evidence.",
        }, "VERIFICATION_REQUIRED");
      }

      return {
        targetDirRel: current.dir_rel,
        before: current.task,
        after: next,
      };
    },
    input.lockTimeoutMs !== undefined ? { timeoutMs: input.lockTimeoutMs } : undefined,
  );
}

export async function claimTask(
  paths: WorkspacePaths,
  idOrPrefix: string,
  options: {
    owner: string;
    expectedRev?: number;
    bindSession?: { sessionKey: string; host: "pi" | "codex" | "claude" | "cli" };
    lockTimeoutMs?: number;
  },
) {
  let changed = false;
  const res = await executeTaskWrite(
    paths,
    "task.claim",
    ({ graph, nowIso }) => {
      const current = resolveTaskOrThrow(graph, idOrPrefix);
      if (current.archived) {
        throw new ConflictError("TASK_ARCHIVED", `Cannot claim archived task ${current.task.id}.`);
      }
      assertExpectedRev(current.task.rev, options.expectedRev, current.task.owner);
      const decision = applyClaim(current.task, graph, options.owner, nowIso);
      changed = decision.changed;
      return {
        targetDirRel: current.dir_rel,
        before: current.task,
        after: decision.next,
      };
    },
    options.lockTimeoutMs !== undefined ? { timeoutMs: options.lockTimeoutMs } : undefined,
  );

  if (options.bindSession) {
    bindSessionTask(
      paths,
      res.data.task.id,
      options.bindSession.sessionKey,
      options.bindSession.host,
    );
  }

  return { ...res, changed };
}

export async function claimNextReadyTask(
  paths: WorkspacePaths,
  options: {
    owner: string;
    priority?: TaskPriority;
    bindSession?: { sessionKey: string; host: "pi" | "codex" | "claude" | "cli" };
    lockTimeoutMs?: number;
  },
) {
  const res = await executeTaskWrite(
    paths,
    "task.claim",
    ({ graph, nowIso }) => {
      const candidate = graph.active.find(
        (n) =>
          n.effective_state === "ready" &&
          n.task.owner === null &&
          (!options.priority || n.task.priority === options.priority),
      );
      if (!candidate) {
        throw new NotFoundError(
          "NO_READY_TASK",
          "No claimable ready tasks available.",
          { hint: "Check `trellis-zero task blocked` or `trellis-zero task list`." },
        );
      }
      const decision = applyClaim(candidate.task, graph, options.owner, nowIso);
      return {
        targetDirRel: candidate.dir_rel,
        before: candidate.task,
        after: decision.next,
      };
    },
    options.lockTimeoutMs !== undefined ? { timeoutMs: options.lockTimeoutMs } : undefined,
  );

  if (options.bindSession) {
    bindSessionTask(
      paths,
      res.data.task.id,
      options.bindSession.sessionKey,
      options.bindSession.host,
    );
  }

  return res;
}

export async function releaseTask(
  paths: WorkspacePaths,
  idOrPrefix: string,
  options: { owner?: string; force?: boolean; expectedRev?: number; lockTimeoutMs?: number } = {},
) {
  return executeTaskWrite(
    paths,
    "task.release",
    ({ graph, nowIso }) => {
      const current = resolveTaskOrThrow(graph, idOrPrefix);
      if (current.archived) {
        throw new ValidationError(`Cannot release archived task ${current.task.id}.`);
      }
      assertExpectedRev(current.task.rev, options.expectedRev, current.task.owner);
      const next = applyRelease(current.task, options.owner, Boolean(options.force), nowIso);
      return {
        targetDirRel: current.dir_rel,
        before: current.task,
        after: next,
      };
    },
    options.lockTimeoutMs !== undefined ? { timeoutMs: options.lockTimeoutMs } : undefined,
  );
}

export async function completeTask(
  paths: WorkspacePaths,
  idOrPrefix: string,
  options: {
    evidence?: string[];
    verificationSummary?: string;
    waiveVerification?: string;
    ignoreDeps?: boolean;
    expectedRev?: number;
    lockTimeoutMs?: number;
  },
) {
  return executeTaskWrite(
    paths,
    "task.done",
    ({ graph, nowIso }) => {
      const current = resolveTaskOrThrow(graph, idOrPrefix);
      if (current.archived) {
        throw new ValidationError(`Task ${current.task.id} is already archived.`);
      }
      assertExpectedRev(current.task.rev, options.expectedRev, current.task.owner);
      const next = applyDone(current.task, graph, options, nowIso);
      return {
        targetDirRel: current.dir_rel,
        before: current.task,
        after: next,
      };
    },
    options.lockTimeoutMs !== undefined ? { timeoutMs: options.lockTimeoutMs } : undefined,
  );
}

export async function cancelTask(
  paths: WorkspacePaths,
  idOrPrefix: string,
  options: { reason: string; expectedRev?: number; lockTimeoutMs?: number },
) {
  return executeTaskWrite(
    paths,
    "task.cancel",
    ({ graph, nowIso }) => {
      const current = resolveTaskOrThrow(graph, idOrPrefix);
      if (current.archived) {
        throw new ValidationError(`Cannot cancel archived task ${current.task.id}.`);
      }
      assertExpectedRev(current.task.rev, options.expectedRev, current.task.owner);
      assertStatusTransition(current.task.status, "cancelled");
      const next: TaskRecord = {
        ...current.task,
        rev: current.task.rev + 1,
        status: "cancelled",
        hold_reason: null,
        owner: null,
        claimed_at: null,
        progress: {
          summary: options.reason,
          next_action: "",
        },
        completed_at: nowIso,
        updated_at: nowIso,
      };
      return {
        targetDirRel: current.dir_rel,
        before: current.task,
        after: next,
      };
    },
    options.lockTimeoutMs !== undefined ? { timeoutMs: options.lockTimeoutMs } : undefined,
  );
}

export async function reopenTask(
  paths: WorkspacePaths,
  idOrPrefix: string,
  options: { reason: string; expectedRev?: number; lockTimeoutMs?: number },
) {
  return executeTaskWrite(
    paths,
    "task.reopen",
    ({ graph, nowIso }) => {
      const current = resolveTaskOrThrow(graph, idOrPrefix);
      if (current.archived) {
        throw new ValidationError(`Cannot reopen archived task ${current.task.id} in place.`);
      }
      assertExpectedRev(current.task.rev, options.expectedRev, current.task.owner);
      assertStatusTransition(current.task.status, "pending", true);
      const next: TaskRecord = {
        ...current.task,
        rev: current.task.rev + 1,
        status: "pending",
        owner: null,
        claimed_at: null,
        progress: {
          summary: options.reason,
          next_action: current.task.progress.next_action,
        },
        completed_at: null,
        updated_at: nowIso,
      };
      return {
        targetDirRel: current.dir_rel,
        before: current.task,
        after: next,
      };
    },
    options.lockTimeoutMs !== undefined ? { timeoutMs: options.lockTimeoutMs } : undefined,
  );
}

export async function addTaskDependency(
  paths: WorkspacePaths,
  taskIdOrPrefix: string,
  blockerIdOrPrefix: string,
  options: { expectedRev?: number; lockTimeoutMs?: number } = {},
) {
  return executeTaskWrite(
    paths,
    "task.dep.add",
    ({ graph, nowIso }) => {
      assertValidTaskIdFormat("depends_on", blockerIdOrPrefix);
      const target = resolveTaskOrThrow(graph, taskIdOrPrefix);
      if (target.archived) {
        throw new ValidationError(`Cannot edit dependencies of archived task ${target.task.id}.`);
      }
      assertExpectedRev(target.task.rev, options.expectedRev, target.task.owner);

      const blocker = resolveTaskOrThrow(graph, blockerIdOrPrefix);
      if (blocker.task.id === target.task.id) {
        throw new ValidationError("Task cannot depend on itself.", { field: "depends_on" });
      }
      if (target.task.depends_on.includes(blocker.task.id)) {
        return {
          targetDirRel: target.dir_rel,
          before: target.task,
          after: target.task,
        };
      }

      const next: TaskRecord = {
        ...target.task,
        rev: target.task.rev + 1,
        depends_on: [...target.task.depends_on, blocker.task.id],
        updated_at: nowIso,
      };
      return {
        targetDirRel: target.dir_rel,
        before: target.task,
        after: next,
      };
    },
    options.lockTimeoutMs !== undefined ? { timeoutMs: options.lockTimeoutMs } : undefined,
  );
}

export async function removeTaskDependency(
  paths: WorkspacePaths,
  taskIdOrPrefix: string,
  blockerIdOrPrefix: string,
  options: { expectedRev?: number; lockTimeoutMs?: number } = {},
) {
  return executeTaskWrite(
    paths,
    "task.dep.rm",
    ({ graph, nowIso }) => {
      const target = resolveTaskOrThrow(graph, taskIdOrPrefix);
      if (target.archived) {
        throw new ValidationError(`Cannot edit dependencies of archived task ${target.task.id}.`);
      }
      assertExpectedRev(target.task.rev, options.expectedRev, target.task.owner);
      const nextDeps = target.task.depends_on.filter((d) => d !== blockerIdOrPrefix);
      if (nextDeps.length === target.task.depends_on.length) {
        throw new NotFoundError(
          "DEPENDENCY_NOT_FOUND",
          `Task ${target.task.id} does not depend on ${blockerIdOrPrefix}.`,
        );
      }

      const next: TaskRecord = {
        ...target.task,
        rev: target.task.rev + 1,
        depends_on: nextDeps,
        updated_at: nowIso,
      };
      return {
        targetDirRel: target.dir_rel,
        before: target.task,
        after: next,
      };
    },
    options.lockTimeoutMs !== undefined ? { timeoutMs: options.lockTimeoutMs } : undefined,
  );
}

export async function archiveTask(
  paths: WorkspacePaths,
  idOrPrefix: string,
  options: { force?: boolean; lockTimeoutMs?: number } = {},
) {
  const res = await executeTaskWrite(
    paths,
    "task.archive",
    ({ graph, nowIso }) => {
      const current = resolveTaskOrThrow(graph, idOrPrefix);
      if (current.archived) {
        throw new ValidationError(`Task ${current.task.id} is already archived.`);
      }
      if (
        !options.force &&
        current.task.status !== "completed" &&
        current.task.status !== "cancelled"
      ) {
        throw new ValidationError(
          `Cannot archive non-terminal task ${current.task.id} (status=${current.task.status}).`,
          {
            field: "status",
            hint: "Complete or cancel the task first, or pass --force explicitly.",
          },
        );
      }

      const ym = nowIso.slice(0, 7);
      const dirName = path.basename(current.dir_rel);
      const destDirRel = `.trellis/tasks/archive/${ym}/${dirName}`;
      const oldPrefix = `${current.dir_rel}/`;
      const newPrefix = `${destDirRel}/`;
      const updatedDocs = current.task.docs.map((d) =>
        d.startsWith(oldPrefix) ? `${newPrefix}${d.slice(oldPrefix.length)}` : d,
      );

      const next: TaskRecord = {
        ...current.task,
        rev: current.task.rev + 1,
        docs: updatedDocs,
        updated_at: nowIso,
      };

      return {
        targetDirRel: destDirRel,
        moveFromDirRel: current.dir_rel,
        before: current.task,
        after: next,
      };
    },
    options.lockTimeoutMs !== undefined ? { timeoutMs: options.lockTimeoutMs } : undefined,
  );

  // Clear any session bindings pointing to the archived task
  if (fs.existsSync(paths.sessionsDir)) {
    for (const entry of fs.readdirSync(paths.sessionsDir)) {
      if (!entry.endsWith(".json")) continue;
      const key = entry.slice(0, -".json".length);
      const s = loadSessionState(paths, key);
      if (s?.active_task === res.data.task.id) {
        clearSessionActiveTask(paths, key);
      }
    }
  }

  return res;
}

export function bindSessionTask(
  paths: WorkspacePaths,
  idOrPrefix: string,
  sessionKey: string,
  host: "pi" | "codex" | "claude" | "cli",
): { session_key: string; active_task: string } {
  const { limits } = loadWorkspaceConfig(paths);
  const graph = loadTaskGraph(paths, limits);
  const target = resolveTaskOrThrow(graph, idOrPrefix);
  const existing = loadSessionState(paths, sessionKey);
  saveSessionState(paths, {
    schema_version: 1,
    session_key: sessionKey,
    host,
    active_task: target.task.id,
    last_context_hash: existing?.last_context_hash ?? null,
    last_source: existing?.last_source ?? null,
    updated_at: new Date().toISOString(),
  });
  bumpStateRevSync(paths.repoRoot);
  return { session_key: sessionKey, active_task: target.task.id };
}

export function unbindSessionTask(paths: WorkspacePaths, sessionKey: string): void {
  clearSessionActiveTask(paths, sessionKey);
  bumpStateRevSync(paths.repoRoot);
}

export function getTaskGraphSnapshot(paths: WorkspacePaths): TaskGraphView {
  const { limits } = loadWorkspaceConfig(paths);
  return loadTaskGraph(paths, limits);
}

export function listTasks(
  paths: WorkspacePaths,
  filters: {
    status?: EffectiveTaskState | TaskStatus;
    owner?: string;
    tag?: string;
    includeArchived?: boolean;
    unfinishedOnly?: boolean;
  } = {},
): { items: TaskNodeView[]; corrupt: TaskGraphView["corrupt"]; cycles: string[][] } {
  const graph = getTaskGraphSnapshot(paths);
  let pool = filters.includeArchived ? [...graph.active, ...graph.archived] : [...graph.active];
  if (filters.status) {
    pool = pool.filter((n) => n.effective_state === filters.status || n.task.status === filters.status);
  } else if (filters.unfinishedOnly) {
    pool = pool.filter((n) => n.task.status !== "completed" && n.task.status !== "cancelled");
  }
  if (filters.owner) {
    pool = pool.filter((n) => n.task.owner === filters.owner);
  }
  if (filters.tag) {
    pool = pool.filter((n) => n.task.tags.includes(filters.tag!));
  }
  return { items: pool, corrupt: graph.corrupt, cycles: graph.cycles };
}

export function showTask(paths: WorkspacePaths, idOrPrefix: string): {
  node: TaskNodeView;
  children: TaskNodeView[];
  dependents: string[];
} {
  const graph = getTaskGraphSnapshot(paths);
  const resolved = resolveTaskOrThrow(graph, idOrPrefix);
  const node = graph.nodes.get(resolved.task.id)!;
  const children = [...graph.nodes.values()].filter((n) => n.task.parent === node.task.id);
  const dependents = [...graph.nodes.values()]
    .filter((n) => n.task.depends_on.includes(node.task.id))
    .map((n) => n.task.id)
    .sort();
  return { node, children, dependents };
}

export function listReadyTasks(
  paths: WorkspacePaths,
  options: { priority?: TaskPriority; limit?: number } = {},
): { items: TaskNodeView[]; corrupt: TaskGraphView["corrupt"] } {
  const graph = getTaskGraphSnapshot(paths);
  let items = graph.active.filter(
    (n) =>
      n.effective_state === "ready" &&
      n.task.owner === null &&
      (!options.priority || n.task.priority === options.priority),
  );
  if (options.limit !== undefined && options.limit > 0) {
    items = items.slice(0, options.limit);
  }
  return { items, corrupt: graph.corrupt };
}

export function listBlockedTasks(paths: WorkspacePaths): {
  items: TaskNodeView[];
  corrupt: TaskGraphView["corrupt"];
} {
  const graph = getTaskGraphSnapshot(paths);
  const items = graph.active.filter((n) => n.effective_state === "blocked");
  return { items, corrupt: graph.corrupt };
}

export function getDependencyGraphSummary(paths: WorkspacePaths, focusId?: string) {
  const graph = getTaskGraphSnapshot(paths);
  const targetNodes = focusId
    ? (() => {
        const focus = resolveTaskOrThrow(graph, focusId);
        const related = new Set<string>([focus.task.id]);
        for (const dep of focus.task.depends_on) related.add(dep);
        for (const n of graph.nodes.values()) {
          if (n.task.depends_on.includes(focus.task.id) || n.task.parent === focus.task.id) {
            related.add(n.task.id);
          }
        }
        return [...related]
          .map((id) => graph.nodes.get(id))
          .filter((n): n is TaskNodeView => Boolean(n));
      })()
    : graph.active;

  return {
    nodes: targetNodes.map((n) => ({
      id: n.task.id,
      title: n.task.title,
      priority: n.task.priority,
      status: n.task.status,
      effective_state: n.effective_state,
      parent: n.task.parent,
      depends_on: n.task.depends_on,
      blocked_by_deps: n.blocked_by_deps,
      hold_reason: n.task.hold_reason,
      unblocks: n.unblocks,
    })),
    cycles: graph.cycles,
    corrupt: graph.corrupt,
  };
}
