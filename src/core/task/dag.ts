import { ValidationError } from "../errors.js";
import type { TaskPriority, TaskRecord } from "../schema/task.js";

export type EffectiveTaskState =
  | "in_progress"
  | "pending_review"
  | "ready"
  | "blocked"
  | "completed"
  | "cancelled";

export interface DepIssue {
  dep_id: string;
  kind: "unsatisfied" | "cancelled_dep" | "broken_dep";
  status?: string;
}

export interface ChildrenProgress {
  completed: number;
  total: number;
}

export interface TaskNodeView {
  task: TaskRecord;
  archived: boolean;
  dir_rel: string;
  effective_state: EffectiveTaskState;
  blocked_by_deps: string[];
  dep_issues: DepIssue[];
  blocked_by_hold: boolean;
  unblocks: string[];
  children_progress: ChildrenProgress | null;
}

export interface CorruptTaskEntry {
  dir_rel: string;
  file_rel: string;
  id_hint: string | null;
  error: string;
}

export interface TaskGraphView {
  nodes: Map<string, TaskNodeView>;
  active: TaskNodeView[];
  archived: TaskNodeView[];
  corrupt: CorruptTaskEntry[];
  cycles: string[][];
}

const PRIORITY_ORDER: Record<TaskPriority, number> = {
  P0: 0,
  P1: 1,
  P2: 2,
  P3: 3,
  P4: 4,
};

export function comparePriorityThenCreated(a: TaskRecord, b: TaskRecord): number {
  const pa = PRIORITY_ORDER[a.priority];
  const pb = PRIORITY_ORDER[b.priority];
  if (pa !== pb) return pa - pb;
  if (a.created_at !== b.created_at) return a.created_at.localeCompare(b.created_at);
  return a.id.localeCompare(b.id);
}

/**
 * Detect any cycle in the directed dependency graph (task -> depends_on).
 * Returns the first cycle path found (e.g. ["t-aaa", "t-bbb", "t-aaa"]), or null.
 */
export function findDependencyCycle(edges: ReadonlyMap<string, readonly string[]>): string[] | null {
  const WHITE = 0;
  const GRAY = 1;
  const BLACK = 2;

  const color = new Map<string, number>();
  const stack: string[] = [];

  const dfs = (node: string): string[] | null => {
    color.set(node, GRAY);
    stack.push(node);

    const deps = edges.get(node) ?? [];
    for (const dep of deps) {
      const c = color.get(dep) ?? WHITE;
      if (c === GRAY) {
        const idx = stack.indexOf(dep);
        return [...stack.slice(idx), dep];
      }
      if (c === WHITE && edges.has(dep)) {
        const found = dfs(dep);
        if (found) return found;
      }
    }

    stack.pop();
    color.set(node, BLACK);
    return null;
  };

  for (const node of [...edges.keys()].sort()) {
    if ((color.get(node) ?? WHITE) === WHITE) {
      const cycle = dfs(node);
      if (cycle) return cycle;
    }
  }
  return null;
}

export function assertNoDependencyCycle(tasks: readonly TaskRecord[]): void {
  const edges = new Map<string, readonly string[]>();
  for (const t of tasks) {
    edges.set(t.id, t.depends_on);
  }
  const cycle = findDependencyCycle(edges);
  if (cycle) {
    throw new ValidationError(
      `Dependency cycle detected: ${cycle.join(" -> ")}.`,
      {
        field: "depends_on",
        cycle,
        hint: "Task dependencies must form a directed acyclic graph (DAG).",
      },
      "DEPENDENCY_CYCLE",
    );
  }
}

export interface LoadedTaskEntry {
  task: TaskRecord;
  archived: boolean;
  dir_rel: string;
}

export function buildTaskGraph(
  entries: readonly LoadedTaskEntry[],
  corrupt: readonly CorruptTaskEntry[] = [],
): TaskGraphView {
  const byId = new Map<string, LoadedTaskEntry>();
  for (const e of entries) {
    byId.set(e.task.id, e);
  }

  const corruptIds = new Set<string>();
  for (const c of corrupt) {
    if (c.id_hint) corruptIds.add(c.id_hint);
  }

  // Group children by parent ID (including archived children so parent progress never regresses)
  const childrenByParent = new Map<string, TaskRecord[]>();
  for (const e of entries) {
    if (e.task.parent) {
      const list = childrenByParent.get(e.task.parent) ?? [];
      list.push(e.task);
      childrenByParent.set(e.task.parent, list);
    }
  }

  // Track which downstream active tasks are waiting solely on a given blocker
  const depIssuesById = new Map<string, DepIssue[]>();
  const blockedByDepsMap = new Map<string, string[]>();

  for (const e of entries) {
    const issues: DepIssue[] = [];
    const blockers: string[] = [];
    for (const depId of e.task.depends_on) {
      if (corruptIds.has(depId)) {
        issues.push({ dep_id: depId, kind: "broken_dep" });
        blockers.push(depId);
        continue;
      }
      const depEntry = byId.get(depId);
      if (!depEntry) {
        issues.push({ dep_id: depId, kind: "broken_dep" });
        blockers.push(depId);
      } else if (depEntry.task.status === "completed") {
        // Satisfied
      } else if (depEntry.task.status === "cancelled") {
        issues.push({ dep_id: depId, kind: "cancelled_dep", status: "cancelled" });
        blockers.push(depId);
      } else {
        issues.push({ dep_id: depId, kind: "unsatisfied", status: depEntry.task.status });
        blockers.push(depId);
      }
    }
    depIssuesById.set(e.task.id, issues);
    blockedByDepsMap.set(e.task.id, blockers);
  }

  // Compute unblocks: if task X completes, which active tasks had X as their sole remaining blocker (and no hold)?
  const unblocksMap = new Map<string, string[]>();
  for (const e of entries) {
    if (e.archived || e.task.status === "completed" || e.task.status === "cancelled") continue;
    const blockers = blockedByDepsMap.get(e.task.id) ?? [];
    if (blockers.length === 1 && e.task.hold_reason === null) {
      const soleBlocker = blockers[0]!;
      const list = unblocksMap.get(soleBlocker) ?? [];
      list.push(e.task.id);
      unblocksMap.set(soleBlocker, list);
    }
  }

  const nodes = new Map<string, TaskNodeView>();
  const active: TaskNodeView[] = [];
  const archived: TaskNodeView[] = [];

  for (const e of entries) {
    const depIssues = depIssuesById.get(e.task.id) ?? [];
    const blockedByDeps = blockedByDepsMap.get(e.task.id) ?? [];
    const blockedByHold = e.task.hold_reason !== null;

    let effective: EffectiveTaskState;
    if (e.task.status === "completed") {
      effective = "completed";
    } else if (e.task.status === "cancelled") {
      effective = "cancelled";
    } else if (e.task.status === "pending_review") {
      effective = "pending_review";
    } else if (blockedByDeps.length > 0 || blockedByHold) {
      effective = "blocked";
    } else if (e.task.status === "in_progress") {
      effective = "in_progress";
    } else {
      effective = "ready";
    }

    const kids = childrenByParent.get(e.task.id);
    const childrenProgress: ChildrenProgress | null = kids
      ? {
          completed: kids.filter((k) => k.status === "completed").length,
          total: kids.length,
        }
      : null;

    const view: TaskNodeView = {
      task: e.task,
      archived: e.archived,
      dir_rel: e.dir_rel,
      effective_state: effective,
      blocked_by_deps: blockedByDeps,
      dep_issues: depIssues,
      blocked_by_hold: blockedByHold,
      unblocks: (unblocksMap.get(e.task.id) ?? []).sort(),
      children_progress: childrenProgress,
    };

    nodes.set(e.task.id, view);
    if (e.archived) {
      archived.push(view);
    } else {
      active.push(view);
    }
  }

  active.sort((a, b) => comparePriorityThenCreated(a.task, b.task));
  archived.sort((a, b) => comparePriorityThenCreated(a.task, b.task));

  const edges = new Map<string, readonly string[]>();
  for (const e of entries) {
    edges.set(e.task.id, e.task.depends_on);
  }
  const cycle = findDependencyCycle(edges);

  return {
    nodes,
    active,
    archived,
    corrupt: [...corrupt],
    cycles: cycle ? [cycle] : [],
  };
}
