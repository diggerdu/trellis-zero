import type { ConfigRecord } from "../schema/config.js";
import { CONTEXT_LIMITS } from "../schema/limits.js";
import type { ProjectRecord } from "../schema/project.js";
import type { GitSnapshot } from "../../infrastructure/git/snapshot.js";
import type { WorkspacePaths } from "../../infrastructure/fs/root.js";
import type { EffectiveTaskState, TaskGraphView, TaskNodeView } from "../task/dag.js";
import { buildKnowledgeCatalog } from "./catalog.js";

export interface ContextBuildInput {
  paths: WorkspacePaths;
  config: ConfigRecord;
  project: ProjectRecord | null;
  projectCorruptError: string | null;
  git: GitSnapshot | null;
  graph: TaskGraphView;
  activeTaskId: string | null;
  dejaAvailable: boolean;
  maxCharsOverride?: number;
  compact?: boolean;
}

export interface ContextCounts {
  in_progress: number;
  pending_review: number;
  ready: number;
  blocked: number;
  completed_active: number;
  cancelled_active: number;
  corrupt: number;
  unfinished_total: number;
}

export interface BuiltContext {
  text: string;
  chars: number;
  max_chars: number;
  truncated: boolean;
  counts: ContextCounts;
  shown_task_ids: string[];
  omitted_unfinished: number;
  corrupt_files: string[];
  active_task_id: string | null;
}

const STATE_RANK: Record<EffectiveTaskState, number> = {
  in_progress: 0,
  pending_review: 1,
  ready: 2,
  blocked: 3,
  completed: 4,
  cancelled: 5,
};

function clipInline(text: string, maxLen: number): string {
  const single = text.replace(/\s+/g, " ").trim();
  const cp = Array.from(single);
  if (cp.length <= maxLen) return single;
  return `${cp.slice(0, Math.max(1, maxLen - 1)).join("")}…`;
}

function formatTaskLine(node: TaskNodeView): string {
  const t = node.task;
  const parts = [`- [${t.priority}] ${t.id} ${clipInline(t.title, 64)} (${node.effective_state})`];
  if (node.children_progress) {
    parts.push(`[${node.children_progress.completed}/${node.children_progress.total}]`);
  }
  if (t.owner) {
    parts.push(`@${t.owner}`);
  }

  let detail = "";
  if (node.effective_state === "blocked") {
    const reasons: string[] = [];
    if (node.blocked_by_deps.length > 0) {
      reasons.push(`deps: ${node.blocked_by_deps.join(", ")}`);
    }
    if (t.hold_reason) {
      reasons.push(`hold: ${clipInline(t.hold_reason, 70)}`);
    }
    if (reasons.length > 0) detail = ` — ${reasons.join("; ")}`;
  } else if (t.progress.next_action) {
    detail = ` — next: ${clipInline(t.progress.next_action, 75)}`;
  } else if (t.verification.state !== "unverified" && t.verification.summary) {
    detail = ` — verify(${t.verification.state}): ${clipInline(t.verification.summary, 65)}`;
  }

  return `${parts.join(" ")}${detail}`;
}

function buildProjectSection(
  project: ProjectRecord | null,
  corruptError: string | null,
): string {
  const lines = ["## Project"];
  if (corruptError) {
    lines.push(`[!] .trellis/project.json is invalid (${clipInline(corruptError, 120)}). Run \`trellis-zero doctor\`.`);
    return lines.join("\n");
  }
  if (!project) {
    lines.push("Project brief not configured yet. Read README.md or run `trellis-zero project set`.");
    return lines.join("\n");
  }
  lines.push(`${project.name}: ${clipInline(project.summary, 240)}`);
  if (project.current_focus) {
    lines.push(`Focus: ${clipInline(project.current_focus, 200)}`);
  }
  if (project.architecture.length > 0) {
    lines.push(`Stack: ${project.architecture.slice(0, 5).map((a) => clipInline(a, 70)).join(" · ")}`);
  }
  return lines.join("\n");
}

function buildGitSection(git: GitSnapshot | null): string | null {
  if (!git || !git.isRepo) return null;
  const lines = [
    "## Git",
    `Branch: ${git.branch ?? "unknown"} | Dirty files: ${git.dirtyCount}`,
  ];
  if (git.recentCommits.length > 0) {
    lines.push(`Recent: ${git.recentCommits.slice(0, 2).join(" | ")}`);
  }
  return lines.join("\n");
}

function buildActiveTaskSection(graph: TaskGraphView, activeTaskId: string | null): string | null {
  if (!activeTaskId) return null;
  const node = graph.nodes.get(activeTaskId);
  if (!node) {
    return `## Session Task\nBound task ${activeTaskId} is missing or corrupt. Run \`trellis-zero doctor\`.`;
  }
  const t = node.task;
  const lines = [
    "## Session Task",
    `${t.id} [${t.priority}] ${t.title} (status=${t.status}, effective=${node.effective_state}${t.owner ? `, owner=${t.owner}` : ""})`,
  ];
  if (t.description) lines.push(`Goal: ${clipInline(t.description, 220)}`);
  if (t.progress.summary) lines.push(`Progress: ${clipInline(t.progress.summary, 160)}`);
  if (t.progress.next_action) lines.push(`Next: ${clipInline(t.progress.next_action, 140)}`);
  if (t.hold_reason) lines.push(`Hold: ${clipInline(t.hold_reason, 140)}`);
  if (node.blocked_by_deps.length > 0) lines.push(`Blocked by: ${node.blocked_by_deps.join(", ")}`);
  if (t.verification.summary) {
    lines.push(`Verification (${t.verification.state}): ${clipInline(t.verification.summary, 140)}`);
  }
  if (t.docs.length > 0) {
    lines.push(`Docs: ${t.docs.slice(0, 4).join(", ")}`);
  }
  return lines.join("\n");
}

function buildHintsSection(dejaAvailable: boolean): string {
  const cmds = [
    "`trellis-zero task show <id>`",
    "`trellis-zero task ready`",
    "`trellis-zero recall <query>`",
  ];
  if (dejaAvailable) {
    cmds.push("`trellis-zero history search <query>`");
  }
  return `## On-Demand Commands\n${cmds.join(" · ")}`;
}

export function buildProjectContext(input: ContextBuildInput): BuiltContext {
  const requestedMax = input.maxCharsOverride ?? input.config.context.max_chars;
  const maxChars = Math.max(
    600,
    Math.min(requestedMax, CONTEXT_LIMITS.hardMaxChars),
  );
  const maxTasksShown = input.config.context.max_tasks_shown;

  const counts: ContextCounts = {
    in_progress: 0,
    pending_review: 0,
    ready: 0,
    blocked: 0,
    completed_active: 0,
    cancelled_active: 0,
    corrupt: input.graph.corrupt.length,
    unfinished_total: 0,
  };

  const unfinished: TaskNodeView[] = [];
  for (const node of input.graph.active) {
    switch (node.effective_state) {
      case "in_progress":
        counts.in_progress++;
        unfinished.push(node);
        break;
      case "pending_review":
        counts.pending_review++;
        unfinished.push(node);
        break;
      case "ready":
        counts.ready++;
        unfinished.push(node);
        break;
      case "blocked":
        counts.blocked++;
        unfinished.push(node);
        break;
      case "completed":
        counts.completed_active++;
        break;
      case "cancelled":
        counts.cancelled_active++;
        break;
    }
  }
  counts.unfinished_total = unfinished.length;

  unfinished.sort((a, b) => {
    const sr = STATE_RANK[a.effective_state] - STATE_RANK[b.effective_state];
    if (sr !== 0) return sr;
    if (a.task.priority !== b.task.priority) return a.task.priority.localeCompare(b.task.priority);
    return a.task.id.localeCompare(b.task.id);
  });

  const projectSec = buildProjectSection(input.project, input.projectCorruptError);
  const gitSec = input.config.context.include_git ? buildGitSection(input.git) : null;
  const sessionSec = buildActiveTaskSection(input.graph, input.activeTaskId);
  const hintsSec = buildHintsSection(input.dejaAvailable);
  const catalog = buildKnowledgeCatalog(input.paths, Math.min(600, Math.floor(maxChars * 0.2)));
  const knowledgeSec = catalog.text ? `## Knowledge\n${catalog.text}` : null;

  const headerLines = [
    "## Unfinished Tasks",
    `Summary: in_progress=${counts.in_progress} | pending_review=${counts.pending_review} | ready=${counts.ready} | blocked=${counts.blocked}${counts.corrupt > 0 ? ` | corrupt=${counts.corrupt}` : ""}`,
  ];
  if (input.graph.cycles.length > 0) {
    headerLines.push(`[!] Dependency cycle detected: ${input.graph.cycles[0]!.join(" -> ")}. Run \`trellis-zero doctor\`.`);
  }
  if (input.graph.corrupt.length > 0) {
    const sample = input.graph.corrupt
      .slice(0, 3)
      .map((c) => c.file_rel)
      .join(", ");
    const more = input.graph.corrupt.length > 3 ? ` (+${input.graph.corrupt.length - 3} more)` : "";
    headerLines.push(`[!] Corrupt task records (${input.graph.corrupt.length}): ${sample}${more} — run \`trellis-zero doctor\`.`);
  }

  // Reserve budget for non-task sections first, then fill unfinished tasks cleanly
  const assemble = (
    taskLines: string[],
    omitted: number,
    includeGit: boolean,
    includeKnowledge: boolean,
    includeSession: boolean,
  ): string => {
    const taskBlock = [...headerLines];
    if (counts.unfinished_total === 0) {
      taskBlock.push("(no unfinished tasks)");
    } else {
      taskBlock.push(...taskLines);
      if (omitted > 0) {
        taskBlock.push(`... +${omitted} more unfinished task(s) (run \`trellis-zero task list\`)`);
      }
    }

    const blocks: string[] = [];
    if (input.compact) {
      blocks.push("Context was compacted. Re-read the bound task's plan.md or run `trellis-zero recall <query>` for exact constraints.");
    }
    blocks.push(projectSec);
    if (includeGit && gitSec) blocks.push(gitSec);
    if (includeSession && sessionSec) blocks.push(sessionSec);
    blocks.push(taskBlock.join("\n"));
    if (includeKnowledge && knowledgeSec) blocks.push(knowledgeSec);
    blocks.push(hintsSec);
    return blocks.join("\n\n");
  };

  let includeGit = Boolean(gitSec);
  let includeKnowledge = Boolean(knowledgeSec);
  let includeSession = Boolean(sessionSec);

  // Drop lowest-priority optional sections only if even the skeleton exceeds maxChars
  if (assemble([], counts.unfinished_total, includeGit, includeKnowledge, includeSession).length > maxChars) {
    includeGit = false;
  }
  if (assemble([], counts.unfinished_total, includeGit, includeKnowledge, includeSession).length > maxChars) {
    includeKnowledge = false;
  }
  if (assemble([], counts.unfinished_total, includeGit, includeKnowledge, includeSession).length > maxChars) {
    includeSession = false;
  }

  const shownLines: string[] = [];
  const shownIds: string[] = [];
  const maxToConsider = Math.min(unfinished.length, maxTasksShown);

  for (let i = 0; i < maxToConsider; i++) {
    const node = unfinished[i]!;
    const line = formatTaskLine(node);
    const nextLines = [...shownLines, line];
    const nextOmitted = unfinished.length - nextLines.length;
    const candidate = assemble(nextLines, nextOmitted, includeGit, includeKnowledge, includeSession);
    if (candidate.length > maxChars) {
      break;
    }
    shownLines.push(line);
    shownIds.push(node.task.id);
  }

  const omittedUnfinished = unfinished.length - shownLines.length;
  let finalText = assemble(shownLines, omittedUnfinished, includeGit, includeKnowledge, includeSession);
  let truncated = omittedUnfinished > 0 || catalog.truncated;

  // Absolute hard safety guarantee: never exceed maxChars
  if (finalText.length > maxChars) {
    const marker = "\n[truncated; run `trellis-zero task list`]";
    finalText = `${finalText.slice(0, Math.max(0, maxChars - marker.length))}${marker}`;
    truncated = true;
  }

  return {
    text: finalText,
    chars: finalText.length,
    max_chars: maxChars,
    truncated,
    counts,
    shown_task_ids: shownIds,
    omitted_unfinished: omittedUnfinished,
    corrupt_files: input.graph.corrupt.map((c) => c.file_rel),
    active_task_id: input.activeTaskId,
  };
}
