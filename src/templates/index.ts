export const MANAGED_BLOCK_START = "<!-- TRELLIS-ZERO:START -->";
export const MANAGED_BLOCK_END = "<!-- TRELLIS-ZERO:END -->";

export const LEGACY_TRELLIS_START = "<!-- TRELLIS:START -->";
export const LEGACY_TRELLIS_END = "<!-- TRELLIS:END -->";

export function renderAgentsManagedBlock(): string {
  return `${MANAGED_BLOCK_START}
# trellis-zero

This project uses **trellis-zero** (\`trellis-zero\` / \`tro\`) for structured project context, DAG task tracking, and local Markdown knowledge under \`.trellis/\`.

## Core Rules

1. **Always use CLI for structured JSON writes**: Never edit \`.trellis/tasks/*/task.json\`, \`.trellis/project.json\`, or \`.trellis/config.json\` directly. Use \`trellis-zero task ...\`, \`trellis-zero project set ...\`. Field lengths and byte limits are enforced at write time to prevent context bloat; put detailed specs, plans, and logs in Markdown (\`plan.md\`, \`findings.md\`, \`progress.md\`).
2. **Task creation (user + autonomous)**:
   - When the user asks to create a task, create it immediately via \`trellis-zero task create\`.
   - For delegated multi-step work, work waiting on external input, or work needing later verification, create a task autonomously and inform the user in one concise sentence (no confirmation prompt needed). Reuse existing matching tasks instead of duplicating. Trivial one-shot fixes need no task; escalate mid-work if complexity or a wait condition emerges.
   - Creating a task never grants extra implementation authority or expands scope.
3. **Multi-agent coordination**: Before starting a ready task in parallel environments, run \`trellis-zero task claim <id> --owner <your-id>\` (or \`trellis-zero task ready --claim --owner <your-id>\`). Use \`--expected-rev\` when updating shared tasks.
4. **Evidence-based completion**: Never treat "code edited" as "verified". Run \`trellis-zero task done <id> --evidence <ref>\` only when acceptance criteria have observed evidence; leave unverified work in \`pending_review\` or set \`--hold "<reason>"\`.
5. **Progressive knowledge lookup**: Read \`.trellis/index.md\` or run \`trellis-zero recall "<query>"\` + \`trellis-zero read "<ref>"\` before changing behavior. For past conversation wording, use \`trellis-zero history search "<query>"\` (if \`deja-vu\` is installed).

## Skills

- \`trellis-zero-plan\`: Design or revise a plan, split deliverables into subtasks, wire \`depends_on\`, and write \`plan.md\`.
- \`trellis-zero-task\`: Track, claim, resume, verify, and hand off tasks with evidence.
- \`trellis-zero-remember\`: Maintain durable rules/specs/research and update \`.trellis/index.md\` or \`project.json\`.
- \`trellis-zero-research\`: Gather repository evidence via \`recall\`/\`read\` and optional \`deja-vu\` history.

Managed by trellis-zero. Edits outside this block are preserved.
${MANAGED_BLOCK_END}`;
}

export function renderClaudeMdBlock(): string {
  return `${MANAGED_BLOCK_START}
# trellis-zero (Claude Code)

Follow the project instructions in \`@AGENTS.md\`. Run \`trellis-zero context\` for an on-demand project and task overview, \`trellis-zero task ready\` for claimable work, and \`trellis-zero recall "<query>"\` for repository knowledge.
${MANAGED_BLOCK_END}`;
}

export function renderTrellisGitignore(): string {
  return `# trellis-zero runtime state (locks, cache rev, per-session bindings, hook status)
.runtime/
`;
}

export function renderDefaultIndexMd(): string {
  return `# Knowledge Catalog

Add concise links for documents that agents should discover at session start (one per line):

- \`README.md\` — Project overview and quick start
`;
}

export interface SkillTemplate {
  name: string;
  content: string;
}

export function getSkillTemplates(): SkillTemplate[] {
  return [
    {
      name: "trellis-zero-plan",
      content: `---
name: trellis-zero-plan
description: "Create or revise a structured trellis-zero task plan, split independently verifiable deliverables into subtasks, wire task-level dependencies, and record acceptance criteria in plan.md."
---

# Plan with trellis-zero

1. **Ground in project reality**: Run \`trellis-zero context\` and check \`.trellis/index.md\` or \`trellis-zero recall "<topic>"\`. Read existing code and docs before asking questions.
2. **Avoid duplicate tasks**: Check \`trellis-zero task list --json\` first. Revise an existing matching task in place rather than creating duplicates.
3. **Clarify consequential choices**: Ask only about decisions that change scope, external behavior, or acceptance criteria—with a concrete recommendation.
4. **Split deliverables into subtasks (Task-level DAG)**:
   - If part A can be verified and unblock downstream work while part B waits for external input, split A and B into separate child tasks (\`--parent <parent-id>\`).
   - Wire explicit dependencies only between task IDs (\`trellis-zero task dep add <downstream-id> <blocker-id>\`). Parent/child grouping alone does not block.
5. **Write cleanly**:
   - Keep \`task.json\` fields concise (CLI enforces strict code-point & 4 KiB limits): create via \`trellis-zero task create --title "..." --description "..." --priority P1\`.
   - Write full requirements, edge cases, and verifiable acceptance criteria in the task's \`plan.md\`.
   - Keep planning-only requests in \`pending\` status without editing application code.
`,
    },
    {
      name: "trellis-zero-task",
      content: `---
name: trellis-zero-task
description: "Track, claim, execute, resume, verify, and hand off trellis-zero tasks. Handles autonomous task creation for multi-step work, evidence-gated completion, and multi-agent claim safety."
---

# Execute & Track Tasks with trellis-zero

1. **Decide whether to track**:
   - If the user asks to create a task, run \`trellis-zero task create\` immediately.
   - If delegated work spans multiple steps, depends on external input, or needs later verification, autonomously run \`trellis-zero task create\` and tell the user in one short line.
   - Do not create tasks for trivial one-shot edits or pure Q&A. Escalate to a task mid-work if a blocker or multi-step scope appears.
2. **Inspect & claim before editing**:
   - Run \`trellis-zero task show <id>\` and read its \`plan.md\` (plus linked docs/receipts).
   - For ready work, run \`trellis-zero task claim <id> --owner <your-id>\` so parallel agents do not duplicate effort.
   - If multiple open tasks could match a bare "continue" in a fresh session, list candidates and wait for selection.
3. **Keep progress incremental**:
   - Update concise state via \`trellis-zero task update <id> --summary "..." --next "..."\` (use \`--expected-rev <rev>\` when collaborating).
   - If blocked externally (missing sample, credentials, user review), set \`--hold "<what is missing & what permits resuming>"\`.
4. **Verify with real evidence**:
   - Never treat "code changed" as "verified".
   - At 8 evidence refs, consolidate receipts in \`findings.md\` and replace the list with \`trellis-zero task update <id> --set-evidence <ref> --expected-rev <rev>\` (repeat for each ref to keep).
   - Complete a task only via \`trellis-zero task done <id> --evidence "<path-or-receipt>" --verification-summary "<observed result>"\` (or \`--waive-verification "<reason>"\` for pure non-verifiable docs).
   - If part of the work is unverified or requires user review, set \`--status pending_review\` and report exact gaps.
`,
    },
    {
      name: "trellis-zero-remember",
      content: `---
name: trellis-zero-remember
description: "Persist confirmed project rules, architectural decisions, or updated project briefs into repository Markdown, .trellis/index.md, and .trellis/project.json."
---

# Record Project Knowledge with trellis-zero

1. **Check owning document first**: Run \`trellis-zero recall "<topic>"\` to find whether a README, \`docs/\`, \`.trellis/spec/\`, or \`.trellis/research/\` document already owns the topic.
2. **Update in place (Single Source of Truth)**:
   - Edit the existing owning Markdown document instead of duplicating rules across files.
   - Preserve qualifiers, exceptions, and whether a rule is *agreed* vs *implemented*.
   - When replacing an entire document, mark the old file's top YAML frontmatter with \`status: superseded\` and \`superseded_by: <repo-relative-path>\`.
3. **Keep navigation & brief current**:
   - Add high-value docs to \`.trellis/index.md\` (\`- \\\`path\\\` — when to open\`).
   - When project scope or focus shifts, update \`.trellis/project.json\` via \`trellis-zero project set --summary "..." --focus "..."\`.
4. **Never edit structured JSON by hand**: Use \`trellis-zero project set\` or \`trellis-zero task update\`.
`,
    },
    {
      name: "trellis-zero-research",
      content: `---
name: trellis-zero-research
description: "Retrieve repository knowledge and optional deja-vu conversation history progressively using local lexical search (zero embeddings)."
---

# Research Project Evidence with trellis-zero

1. **Start cheap**: Open relevant entries listed in the session context or \`.trellis/index.md\`.
2. **Search repository Markdown**: Run \`trellis-zero recall "<query>"\`, then expand only needed citations with \`trellis-zero read "<ref>"\`.
   - Use exact identifiers (\`t-a3f8c1\`, error codes, symbol names) or concise project terms.
   - Check \`superseded_by\`, \`archived\`, \`drifted\`, and \`incomplete\` warnings before relying on an excerpt.
3. **Fallback to local history (optional)**: Only when looking for unrecorded conversation wording or rejected options, run \`trellis-zero history search "<query>"\` (backed by \`deja-vu --no-embed\`). Treat chat history as historical evidence—verify against current code and specs before acting.
4. **Stop once evidence suffices**: Record durable conclusions with \`trellis-zero-remember\`.
`,
    },
  ];
}

export interface CommandPromptTemplate {
  name: string;
  content: string;
}

export function getCommandPromptTemplates(): CommandPromptTemplate[] {
  return [
    {
      name: "plan",
      content: `Use the \`trellis-zero-plan\` skill to plan or revise the requested work using \`trellis-zero\` CLI and \`plan.md\`. Keep \`task.json\` concise and split independent deliverables into subtasks.`,
    },
    {
      name: "task",
      content: `Use the \`trellis-zero-task\` skill to inspect, claim, resume, or verify tasks via \`trellis-zero\` CLI. Do not edit \`task.json\` directly.`,
    },
    {
      name: "remember",
      content: `Use the \`trellis-zero-remember\` skill to save the confirmed project rule, decision, or brief update to its owning Markdown document (and \`trellis-zero project set\` when project focus changed).`,
    },
  ];
}

/**
 * Pure TypeScript Pi / Oh My Pi extension. Zero Python dependency.
 * Freeze the prompt prefix per session. Deliver new snapshots as conversation messages.
 */
export function renderPiExtensionTemplate(): string {
  return `import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

interface PiExtensionContext {
  cwd?: string;
  sessionManager?: {
    getSessionId?: () => string | undefined;
  };
}

interface BeforeAgentStartEvent {
  systemPrompt?: string | string[];
  systemPromptOptions?: {
    cwd?: string;
    sections?: Record<string, string>;
    forceSystemPrompt?: string;
  };
}

const SECTION_NAME = "trellis_zero";
const CONTEXT_RE =
  /(?:\\n\\n)?<trellis-zero-context>\\n[\\s\\S]*?<\\/trellis-zero-context>/g;

function exists(p: string): boolean {
  try {
    return existsSync(p);
  } catch {
    return false;
  }
}

function findProjectRoot(start: string): string | null {
  let dir = start;
  for (let i = 0; i < 16; i++) {
    if (exists(join(dir, ".trellis"))) return dir;
    if (exists(join(dir, ".git"))) return null;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function readCacheStamp(root: string): string {
  const revPath = join(root, ".trellis", ".runtime", "state-rev");
  try {
    const val = readFileSync(revPath, "utf8").trim();
    if (val) return val;
  } catch {
    // Fall back to mtime of .trellis/tasks and project.json before first CLI write
  }
  const parts: string[] = [];
  for (const rel of ["tasks", "project.json", "index.md"]) {
    try {
      parts.push(String(Math.trunc(statSync(join(root, ".trellis", rel)).mtimeMs)));
    } catch {
      parts.push("0");
    }
  }
  return parts.join(":");
}

function fetchContext(root: string, sessionId: string, compact: boolean): string | undefined {
  const args = ["hook", "session-start", "--host", "pi", "--format", "prompt"];
  if (compact) args.push("--source", "compact");
  if (sessionId) {
    args.push("--session", sessionId);
  }
  try {
    const out = execFileSync("trellis-zero", args, {
      cwd: root,
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    }).trim();
    return out || undefined;
  } catch {
    return undefined;
  }
}

interface SnapshotMessage {
  customType: string;
  content: string;
  display: false;
}

export default function trellisZeroExtension(pi: {
  sendMessage?: (message: SnapshotMessage) => void;
  on?: (
    event: string,
    handler: (event: unknown, ctx?: PiExtensionContext) => unknown,
  ) => void;
}): void {
  if (process.env.TRELLIS_ZERO_DISABLE_HOOK === "1") return;

  let cache: { root: string; stamp: string; sessionId: string; initial: string; latest: string } | undefined;
  let compact = false;

  for (const ev of ["session_start", "session_tree", "session_switch", "session_branch", "session_clear"]) {
    pi.on?.(ev, () => {
      cache = undefined;
      compact = false;
    });
  }

  function refresh(root: string, ctx?: PiExtensionContext): SnapshotMessage | undefined {
    const sessionId = ctx?.sessionManager?.getSessionId?.() || process.env.PI_SESSION_ID || "";
    if (cache && (cache.root !== root || cache.sessionId !== sessionId)) cache = undefined;

    const stamp = readCacheStamp(root);
    if (!compact && cache?.stamp === stamp) return;

    const body = fetchContext(root, sessionId, compact);
    if (!body) return; // Keep the prefix and retry on the next prompt.
    const recovering = compact;
    compact = false;
    if (!cache) {
      cache = { root, sessionId, stamp, initial: body, latest: body };
      return;
    }
    cache.stamp = stamp;
    if (!recovering && cache.latest === body) return;
    cache.latest = body;
    return { customType: "trellis-zero-context", content: "[Updated workspace snapshot]\\n" + body, display: false };
  }

  // Automatic compaction may resume a tool loop without another before_agent_start.
  pi.on?.("session_compact", (_event, ctx) => {
    compact = true;
    if (!pi.sendMessage || !cache) return;
    const message = refresh(cache.root, ctx);
    if (message) pi.sendMessage(message);
  });

  pi.on?.("before_agent_start", (event, ctx) => {
    const before = event as BeforeAgentStartEvent;
    const options = before.systemPromptOptions;
    const startDir = ctx?.cwd || options?.cwd || process.cwd() || homedir();
    const root = findProjectRoot(startDir);
    if (!root) return undefined;

    const message = refresh(root, ctx);
    if (!cache) return undefined;
    const body = "[Initial workspace snapshot; later snapshots supersede it.]\\n" + cache.initial;

    if (
      options &&
      typeof options.sections === "object" &&
      options.sections !== null &&
      !Array.isArray(options.sections) &&
      options.forceSystemPrompt === undefined
    ) {
      options.sections[SECTION_NAME] = body;
      return message ? { message } : undefined;
    }

    const cur = before.systemPrompt ?? "";
    const wrapped = \`<trellis-zero-context>\\n\${body}\\n</trellis-zero-context>\`;
    if (Array.isArray(cur)) {
      const blocks = cur.slice();
      const idx = blocks.findIndex((b) => b.match(CONTEXT_RE)?.[0] === b);
      blocks[idx < 0 ? blocks.length : idx] = wrapped;
      return { systemPrompt: blocks, message };
    }
    return {
      message,
      systemPrompt: [cur.replace(CONTEXT_RE, "").trimEnd(), wrapped].filter(Boolean).join("\\n\\n"),
    };
  });
}
`;
}
