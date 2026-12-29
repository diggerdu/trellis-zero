import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { Command } from "commander";
import { getProjectContext, handleSessionStartHook } from "../../application/context.js";
import { runDoctor } from "../../application/doctor.js";
import { listRecentHistory, searchHistory, showHistorySession } from "../../application/history.js";
import { initWorkspace, refreshWorkspace, uninstallWorkspace } from "../../application/init.js";
import { readKnowledgeRefs, recallKnowledge } from "../../application/knowledge.js";
import { setProject, showProject } from "../../application/project.js";
import {
  addTaskDependency,
  archiveTask,
  bindSessionTask,
  cancelTask,
  claimNextReadyTask,
  claimTask,
  completeTask,
  createTask,
  getDependencyGraphSummary,
  listBlockedTasks,
  listReadyTasks,
  listTasks,
  releaseTask,
  removeTaskDependency,
  reopenTask,
  showTask,
  unbindSessionTask,
  updateTask,
} from "../../application/task.js";
import {
  EXIT_CODES,
  TrellisError,
  ValidationError,
} from "../../core/errors.js";
import type { TaskPriority, TaskStatus, VerificationState } from "../../core/schema/task.js";
import { DEVELOPER_NAME_REGEX, validateDeveloperName } from "../../core/schema/session.js";
import { loadDeveloperProfile, resolveDefaultOwner } from "../../core/task/store.js";
import {
  buildWorkspacePaths,
  findProjectRoot,
  requireProjectRoot,
} from "../../infrastructure/fs/root.js";
import { detectLegacyArtifacts } from "../../migrate/detect.js";
import { runMigrate } from "../../migrate/index.js";
import {
  type HostId,
  loadManifest,
  SUPPORTED_HOSTS,
  TOOL_VERSION,
} from "../hosts/shared.js";
import {
  buildHostCheckboxChoices,
  isInteractiveTerminal,
  PromptCancelledError,
  promptCheckbox,
  promptText,
} from "./prompt.js";

function collectValues(value: string, prev: string[] = []): string[] {
  return [...prev, value];
}

function oneOf<T>(options: string, ...values: (T | undefined)[]): T | undefined {
  const supplied = values.filter((v) => v !== undefined);
  if (supplied.length > 1) {
    throw new ValidationError(`Specify only one of ${options}.`, { field: "cli" });
  }
  return supplied[0];
}

function parseOptionalInt(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n)) {
    throw new ValidationError(`Option "--${name}" must be an integer.`, { field: name });
  }
  return n;
}

function parseHostsFlags(opts: {
  pi?: boolean;
  codex?: boolean;
  claude?: boolean;
  all?: boolean;
  hosts?: string;
}): HostId[] {
  if (opts.all) return [...SUPPORTED_HOSTS];
  const hosts = new Set<HostId>();
  if (opts.pi) hosts.add("pi");
  if (opts.codex) hosts.add("codex");
  if (opts.claude) hosts.add("claude");
  if (opts.hosts) {
    for (const part of opts.hosts.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)) {
      if (part === "pi" || part === "codex" || part === "claude") {
        hosts.add(part);
      } else {
        throw new ValidationError(`Unsupported host "${part}". Supported: pi, codex, claude.`, {
          field: "hosts",
        });
      }
    }
  }
  return [...hosts];
}

function emitResult(
  jsonMode: boolean,
  data: unknown,
  humanRenderer: () => string,
  warnings: string[] = [],
): void {
  if (jsonMode) {
    const envelope: Record<string, unknown> = { ok: true, data };
    if (warnings.length > 0) envelope.warnings = warnings;
    process.stdout.write(`${JSON.stringify(envelope, null, 2)}\n`);
    return;
  }
  const text = humanRenderer();
  if (text) process.stdout.write(`${text.endsWith("\n") ? text : `${text}\n`}`);
  for (const w of warnings) {
    process.stderr.write(`[warn] ${w}\n`);
  }
}

function emitError(jsonMode: boolean, err: unknown): number {
  if (err instanceof TrellisError) {
    if (jsonMode) {
      process.stdout.write(`${JSON.stringify({ ok: false, error: err.toJSON() }, null, 2)}\n`);
    } else {
      process.stderr.write(`Error [${err.code}]: ${err.message}\n`);
      if (err.details.hint) {
        process.stderr.write(`Hint: ${err.details.hint}\n`);
      }
    }
    return err.exitCode;
  }

  const msg = err instanceof Error ? err.message : String(err);
  if (jsonMode) {
    process.stdout.write(
      `${JSON.stringify({ ok: false, error: { code: "INTERNAL_ERROR", message: msg.slice(0, 300) } }, null, 2)}\n`,
    );
  } else {
    process.stderr.write(`Error: ${msg}\n`);
  }
  return EXIT_CODES.GENERAL_ERROR;
}

async function readStdinTextIfPiped(): Promise<string> {
  if (process.stdin.isTTY) return "";
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => resolve(Buffer.concat(chunks).toString("utf8")), 300);
    process.stdin.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    process.stdin.on("end", () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    process.stdin.on("error", () => {
      clearTimeout(timer);
      resolve("");
    });
  });
}

export function buildCli(): Command {
  const program = new Command();
  program
    .name("trellis-zero")
    .description("Zero-Python, zero-embedding cross-host project context & DAG task harness (alias: tro)")
    .version(TOOL_VERSION)
    .option("--cwd <dir>", "Run against a specific project directory")
    .option("--json", "Emit structured JSON output")
    .exitOverride();

  const isJson = (cmd: Command): boolean => Boolean(cmd.optsWithGlobals().json);
  const getCwd = (cmd: Command): string => (cmd.optsWithGlobals().cwd as string | undefined) || process.cwd();

function suggestGitDeveloperName(cwd: string): string | undefined {
  try {
    const raw = execFileSync("git", ["config", "user.name"], {
      cwd,
      encoding: "utf8",
      timeout: 800,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const slug = raw
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^[^a-z0-9]+|-+$/g, "")
      .slice(0, 48);
    return DEVELOPER_NAME_REGEX.test(slug) ? slug : undefined;
  } catch {
    return undefined;
  }
}

function detectPreselectedHosts(repoRoot: string): Set<HostId> {
  const paths = buildWorkspacePaths(repoRoot);
  const selected = new Set<HostId>(loadManifest(paths)?.hosts ?? []);
  if (fs.existsSync(path.join(repoRoot, ".pi"))) selected.add("pi");
  if (fs.existsSync(path.join(repoRoot, ".codex"))) selected.add("codex");
  if (fs.existsSync(path.join(repoRoot, ".claude"))) selected.add("claude");
  if (selected.size === 0) selected.add("pi");
  return selected;
}

  // ---- init ----
  program
    .command("init")
    .description("Initialize .trellis/ workspace and zero-Python host adapters (interactive in TTY)")
    .option("-u, --user <name>", "Set local developer identity (gitignored in .trellis/.runtime/developer.json)")
    .option("--pi", "Install Pi / Oh My Pi TypeScript extension, prompts, and skills")
    .option("--codex", "Install Codex SessionStart hook, config.toml, and skills")
    .option("--claude", "Install Claude Code SessionStart hook, commands, and skills")
    .option("--all", "Install Pi, Codex, and Claude Code adapters")
    .option("--cli-only", "Initialize .trellis/ only without installing host adapters (skips prompt)")
    .option("-y, --yes", "Non-interactive mode (accept defaults without prompting)")
    .option("--name <name>", "Initial project name for .trellis/project.json")
    .option("--summary <text>", "Initial project summary for .trellis/project.json")
    .option("--focus <text>", "Initial current_focus for .trellis/project.json")
    .option("--dry-run", "Preview changes without writing files")
    .action(async function (this: Command, opts) {
      const cwd = getCwd(this);
      let hosts = parseHostsFlags(opts);
      let user: string | undefined = opts.user;
      let summary: string | undefined = opts.summary;
      const jsonMode = isJson(this);

      // Fail fast on invalid -u before any prompts
      if (user !== undefined) {
        user = validateDeveloperName(user);
      }

      const hasExplicitHostChoice = hosts.length > 0 || Boolean(opts.cliOnly);
      const interactive =
        !jsonMode &&
        !opts.dryRun &&
        !opts.yes &&
        !hasExplicitHostChoice &&
        isInteractiveTerminal();

      if (interactive) {
        const paths = buildWorkspacePaths(cwd);
        const legacy = detectLegacyArtifacts(paths);
        if (legacy.detectedKinds.length > 0 && !fs.existsSync(paths.configPath)) {
          process.stdout.write(
            `Note: Legacy ${legacy.detectedKinds.join("/")} files detected. Consider \`tro migrate --dry-run\` to import old tasks cleanly.\n\n`,
          );
        }

        if (!user && !loadDeveloperProfile(paths)) {
          const suggested = suggestGitDeveloperName(cwd);
          const entered = await promptText("Developer name (optional, Enter to skip)", {
            defaultValue: suggested,
          });
          if (entered) {
            user = validateDeveloperName(entered);
          }
        }

        const existingManifestHosts = new Set<HostId>(loadManifest(paths)?.hosts ?? []);
        const preselected = detectPreselectedHosts(cwd);
        const choices = buildHostCheckboxChoices(preselected).map((ch) =>
          existingManifestHosts.has(ch.value)
            ? { ...ch, hint: `${ch.hint} (configured)` }
            : ch,
        );
        hosts = await promptCheckbox("Select AI hosts to configure:", choices);

        if (!summary && !fs.existsSync(paths.projectPath)) {
          const enteredSummary = await promptText("One-line project summary (optional, Enter to skip)");
          if (enteredSummary) {
            summary = enteredSummary;
          }
        }
        process.stdout.write("\n");
      } else if (opts.yes && !hasExplicitHostChoice) {
        // Non-interactive -y without explicit host flags uses existing manifest hosts if any
        const paths = buildWorkspacePaths(cwd);
        hosts = loadManifest(paths)?.hosts ?? [];
      }

      const res = await initWorkspace(cwd, {
        hosts,
        user,
        name: opts.name,
        summary,
        focus: opts.focus,
        dryRun: Boolean(opts.dryRun),
      });
      emitResult(jsonMode, res, () => {
        const lines = [
          opts.dryRun ? `Dry-run init for ${res.repoRoot}` : `Initialized trellis-zero in ${res.repoRoot}`,
          res.developer ? `Developer: ${res.developer}` : "",
          res.hosts.length > 0
            ? `Hosts: ${res.hosts.join(", ")}`
            : "Hosts: (CLI-only — re-run `tro init` or pass --pi/--codex/--claude to add host adapters)",
        ].filter(Boolean);
        if (res.hostWritten.length > 0) lines.push(`Managed files: ${res.hostWritten.length}`);
        if (res.hostConfigs.length > 0) lines.push(`Updated configs: ${res.hostConfigs.join(", ")}`);
        if (res.hostConflicts.length > 0) lines.push(`Conflicts preserved: ${res.hostConflicts.join(", ")}`);
        if (!opts.dryRun) {
          lines.push("Next: run `tro doctor` to verify setup, or `tro context` to preview L0 context.");
        }
        return lines.join("\n");
      });
    });

  // ---- refresh ----
  program
    .command("refresh")
    .description("Safely refresh managed host templates while preserving local edits")
    .option("--pi", "Include Pi adapter")
    .option("--codex", "Include Codex adapter")
    .option("--claude", "Include Claude Code adapter")
    .option("--all", "Include all supported hosts")
    .option("--dry-run", "Preview changes without writing")
    .option("--force", "Overwrite conflicting managed templates")
    .action(async function (this: Command, opts) {
      const paths = requireProjectRoot(getCwd(this));
      const hosts = parseHostsFlags(opts);
      const res = refreshWorkspace(paths, {
        hosts: hosts.length > 0 ? hosts : undefined,
        dryRun: Boolean(opts.dryRun),
        force: Boolean(opts.force),
      });
      emitResult(isJson(this), res, () =>
        [
          opts.dryRun ? "Refresh preview:" : "Refresh complete:",
          `  Hosts: ${res.hosts.join(", ") || "(none)"}`,
          `  Written: ${res.written.length}`,
          `  Unchanged: ${res.unchanged.length}`,
          `  Conflicts: ${res.conflicts.length}${res.conflicts.length ? ` (${res.conflicts.join(", ")})` : ""}`,
        ].join("\n"),
      );
    });

  // ---- uninstall ----
  program
    .command("uninstall")
    .description("Remove trellis-zero host integrations (and optionally .trellis/)")
    .option("--dry-run", "Preview removals without modifying files")
    .option("--keep-data", "Remove host integrations only; keep .trellis/ knowledge and tasks")
    .action(async function (this: Command, opts) {
      const paths = requireProjectRoot(getCwd(this));
      const res = uninstallWorkspace(paths, {
        dryRun: Boolean(opts.dryRun),
        keepData: Boolean(opts.keepData),
      });
      emitResult(isJson(this), res, () =>
        [
          res.dryRun ? "Uninstall preview:" : "Uninstall complete:",
          `  Removed managed files: ${res.removedHostFiles.length}`,
          `  Preserved modified files: ${res.skippedModifiedHostFiles.length}`,
          `  Updated configs: ${res.updatedConfigs.join(", ") || "(none)"}`,
          `  .trellis/ directory: ${res.removedTrellisDir ? (res.dryRun ? "would remove" : "removed") : "kept"}`,
        ].join("\n"),
      );
    });

  // ---- doctor ----
  program
    .command("doctor")
    .description("Verify schemas, DAG integrity, host hooks, legacy artifacts, and deja-vu bridge")
    .action(async function (this: Command) {
      const paths = requireProjectRoot(getCwd(this));
      const report = await runDoctor(paths);
      emitResult(isJson(this), report, () => {
        const sym = { ok: "✓", warn: "!", error: "✗", unknown: "?" };
        return [
          `trellis-zero doctor (${report.repoRoot}) — ${report.ok ? "OK" : "ISSUES FOUND"}`,
          ...report.checks.map((c) => `  [${sym[c.level]}] ${c.name}: ${c.detail}`),
        ].join("\n");
      });
      if (!report.ok) {
        process.exitCode = EXIT_CODES.GENERAL_ERROR;
      }
    });

  // ---- context ----
  program
    .command("context")
    .description("Build bounded L0 project context (project brief, unfinished tasks, knowledge catalog)")
    .option("--session <key>", "Session key to include bound active task")
    .option("--max-chars <n>", "Override max character budget (clamped to hard ceiling)")
    .action(async function (this: Command, opts) {
      const paths = requireProjectRoot(getCwd(this));
      const built = await getProjectContext(paths, {
        sessionKey: opts.session,
        maxChars: parseOptionalInt(opts.maxChars, "max-chars"),
      });
      emitResult(isJson(this), built, () => built.text);
    });

  // ---- project ----
  const projectCmd = program.command("project").description("View or update .trellis/project.json");

  projectCmd
    .command("show")
    .description("Show structured project brief")
    .action(async function (this: Command) {
      const paths = requireProjectRoot(getCwd(this));
      const res = showProject(paths);
      emitResult(isJson(this), res, () => {
        if (res.corruptError) return `[!] Corrupt project.json: ${res.corruptError}`;
        if (!res.project) return "No .trellis/project.json configured yet.";
        const p = res.project;
        return [
          `${p.name} (rev ${p.rev})`,
          `Summary: ${p.summary}`,
          p.current_focus ? `Focus: ${p.current_focus}` : "",
          p.architecture.length ? `Architecture:\n${p.architecture.map((a) => `  - ${a}`).join("\n")}` : "",
        ]
          .filter(Boolean)
          .join("\n");
      });
    });

  projectCmd
    .command("set")
    .description("Update .trellis/project.json through the validated write pipeline")
    .option("--name <name>", "Project name (<= 60 cp)")
    .option("--summary <text>", "Concise project summary (<= 240 cp)")
    .option("--focus <text>", "Current focus or milestone (<= 200 cp)")
    .option("--add-arch <item>", "Add architecture bullet (repeatable)", collectValues, [])
    .option("--clear-arch", "Clear existing architecture bullets")
    .option("--add-doc <path:note>", "Add key doc entry as path:note (repeatable)", collectValues, [])
    .option("--clear-docs", "Clear existing key_docs")
    .option("--expected-rev <n>", "Optimistic concurrency rev check")
    .action(async function (this: Command, opts) {
      const paths = requireProjectRoot(getCwd(this));
      const addKeyDoc = (opts.addDoc as string[]).map((raw) => {
        const idx = raw.indexOf(":");
        if (idx <= 0) {
          throw new ValidationError('Use "--add-doc <path>:<note>" format.', { field: "add-doc" });
        }
        return { path: raw.slice(0, idx).trim(), note: raw.slice(idx + 1).trim() };
      });

      const res = await setProject(paths, {
        name: opts.name,
        summary: opts.summary,
        focus: opts.focus,
        addArchitecture: opts.addArch,
        clearArchitecture: Boolean(opts.clearArch),
        addKeyDoc,
        clearKeyDocs: Boolean(opts.clearDocs),
        expectedRev: parseOptionalInt(opts.expectedRev, "expected-rev"),
      });
      emitResult(
        isJson(this),
        res.project,
        () => `Updated .trellis/project.json (${res.project.name}, rev ${res.project.rev}).`,
        res.warnings,
      );
    });

  // ---- task ----
  const taskCmd = program.command("task")
    .description("Structured DAG task management")
    .allowExcessArguments(false);

  taskCmd
    .command("create [title]")
    .description("Create a new structured task and initial plan.md")
    .option("--title <title>", "Concise single-line task title (<= 80 cp)")
    .option("--summary <text>", "Alias for --description")
    .option("--description <text>", "Concise goal summary (<= 300 cp)")
    .option("--slug <slug>", "Optional directory slug")
    .option("--priority <P0-P4>", "Task priority", "P2")
    .option("--parent <id>", "Parent task ID (grouping only)")
    .option("--depends-on <id>", "Upstream blocker task ID (repeatable)", collectValues, [])
    .option("--tag <tag>", "Tag (repeatable)", collectValues, [])
    .option("--doc <path>", "Additional doc path (repeatable)", collectValues, [])
    .option("--next <text>", "Initial next_action (<= 150 cp)")
    .option("--hold <reason>", "Initial external hold_reason (<= 150 cp)")
    .option("--owner <owner>", "Initial owner (marks in_progress)")
    .option("--bind <session>", "Bind new task to session key")
    .action(async function (this: Command, positional: string | undefined, opts) {
      const paths = requireProjectRoot(getCwd(this));
      const title = oneOf("[title], --title", positional, opts.title);
      if (!title?.trim()) {
        throw new ValidationError("Provide a task title as [title] or --title <title>.", { field: "title" });
      }
      const res = await createTask(paths, {
        title,
        description: oneOf("--description, --summary", opts.description, opts.summary),
        slug: opts.slug,
        priority: opts.priority as TaskPriority,
        parent: opts.parent,
        dependsOn: opts.dependsOn,
        tags: opts.tag,
        docs: opts.doc,
        nextAction: opts.next,
        holdReason: opts.hold,
        owner: opts.owner,
        bindSession: opts.bind ? { sessionKey: opts.bind, host: "cli" } : undefined,
      });
      emitResult(
        isJson(this),
        res.data,
        () => `Created task ${res.data.task.id} (${res.data.dir_rel}): ${res.data.task.title}`,
        res.warnings,
      );
    });

  taskCmd
    .command("update <id>")
    .description("Update fields of task.json through strict validation and concurrency control")
    .option("--title <title>", "New title (<= 80 cp)")
    .option("--description <text>", "New description (<= 300 cp)")
    .option("--status <status>", "New status (pending|in_progress|pending_review)")
    .option("--priority <P0-P4>", "New priority")
    .option("--parent <id>", "New parent task ID (or 'none' to clear)")
    .option("--summary <text>", "Progress summary (<= 280 cp)")
    .option("--progress <text>", "Alias for --summary")
    .option("--next-action <text>", "Alias for --next")
    .option("--next <text>", "Next action (<= 150 cp)")
    .option("--hold <reason>", "Set external hold_reason (<= 150 cp)")
    .option("--clear-hold", "Clear external hold_reason")
    .option("--verification-state <state>", "unverified|partial|verified|waived")
    .option("--verification-summary <text>", "Observed verification summary (<= 280 cp)")
    .option("--set-evidence <ref>", "Replace evidence references (repeatable)", collectValues)
    .option("--clear-evidence", "Clear evidence references")
    .option("--set-docs <path>", "Replace linked document paths (repeatable)", collectValues)
    .option("--clear-docs", "Clear document links without deleting files")
    .option("--add-evidence <ref>", "Append evidence path/receipt (repeatable)", collectValues, [])
    .option("--add-doc <path>", "Append linked doc path (repeatable)", collectValues, [])
    .option("--add-tag <tag>", "Append tag (repeatable)", collectValues, [])
    .option("--rm-tag <tag>", "Remove tag (repeatable)", collectValues, [])
    .option("--expected-rev <n>", "Optimistic concurrency rev check")
    .action(async function (this: Command, id: string, opts) {
      const paths = requireProjectRoot(getCwd(this));
      const holdReason = opts.clearHold ? null : opts.hold !== undefined ? String(opts.hold) : undefined;
      const parent = opts.parent === undefined ? undefined : opts.parent === "none" ? null : String(opts.parent);

      const res = await updateTask(paths, id, {
        title: opts.title,
        description: opts.description,
        status: opts.status as TaskStatus | undefined,
        priority: opts.priority as TaskPriority | undefined,
        parent,
        progressSummary: oneOf("--summary, --progress", opts.summary, opts.progress),
        nextAction: oneOf("--next, --next-action", opts.next, opts.nextAction),
        holdReason,
        verificationState: opts.verificationState as VerificationState | undefined,
        verificationSummary: opts.verificationSummary,
        addEvidence: opts.addEvidence,
        setEvidence: oneOf("--set-evidence, --clear-evidence", opts.setEvidence, opts.clearEvidence ? [] : undefined),
        addDocs: opts.addDoc,
        setDocs: oneOf("--set-docs, --clear-docs", opts.setDocs, opts.clearDocs ? [] : undefined),
        addTags: opts.addTag,
        removeTags: opts.rmTag,
        expectedRev: parseOptionalInt(opts.expectedRev, "expected-rev"),
      });
      emitResult(
        isJson(this),
        res.data,
        () => `Updated ${res.data.task.id} (rev ${res.data.task.rev}, status=${res.data.task.status}).`,
        res.warnings,
      );
    });

  taskCmd
    .command("claim <id>")
    .description("Atomically claim a ready task for an agent/owner")
    .option("--owner <owner>", "Claiming agent or developer (defaults to configured -u / TRELLIS_ZERO_USER)")
    .option("--expected-rev <n>", "Optimistic concurrency rev check")
    .option("--bind <session>", "Bind claimed task to session key")
    .action(async function (this: Command, id: string, opts) {
      const paths = requireProjectRoot(getCwd(this));
      const owner = resolveDefaultOwner(paths, opts.owner);
      if (!owner) {
        throw new ValidationError('Missing "--owner <owner>" (or run `trellis-zero init -u <name>` once).', {
          field: "owner",
        });
      }
      const res = await claimTask(paths, id, {
        owner,
        expectedRev: parseOptionalInt(opts.expectedRev, "expected-rev"),
        bindSession: opts.bind ? { sessionKey: opts.bind, host: "cli" } : undefined,
      });
      emitResult(
        isJson(this),
        { ...res.data, changed: res.changed },
        () =>
          res.changed
            ? `Claimed ${res.data.task.id} as @${res.data.task.owner} (rev ${res.data.task.rev}).`
            : `Task ${res.data.task.id} already claimed by @${res.data.task.owner}.`,
        res.warnings,
      );
    });

  taskCmd
    .command("release <id>")
    .description("Release ownership of a task and return it to pending")
    .option("--owner <owner>", "Verify current owner matches before releasing")
    .option("--force", "Override ownership mismatch")
    .option("--expected-rev <n>", "Optimistic concurrency rev check")
    .action(async function (this: Command, id: string, opts) {
      const paths = requireProjectRoot(getCwd(this));
      const res = await releaseTask(paths, id, {
        owner: opts.owner,
        force: Boolean(opts.force),
        expectedRev: parseOptionalInt(opts.expectedRev, "expected-rev"),
      });
      emitResult(
        isJson(this),
        res.data,
        () => `Released ${res.data.task.id} (status=${res.data.task.status}, rev ${res.data.task.rev}).`,
        res.warnings,
      );
    });

  taskCmd
    .command("done <id>")
    .description("Mark a task completed (requires verification evidence or explicit waiver)")
    .option("--evidence <ref>", "Verification evidence path or receipt (repeatable)", collectValues, [])
    .option("--verification-summary <text>", "Observed verification summary (<= 280 cp)")
    .option("--summary <text>", "Alias for --verification-summary")
    .option("--verification <text>", "Alias for --verification-summary")
    .option("--waive-verification <reason>", "Explicitly waive verification with reason")
    .option("--ignore-deps", "Allow completion even with uncompleted dependencies")
    .option("--expected-rev <n>", "Optimistic concurrency rev check")
    .action(async function (this: Command, id: string, opts) {
      const paths = requireProjectRoot(getCwd(this));
      const res = await completeTask(paths, id, {
        evidence: opts.evidence,
        verificationSummary: oneOf(
          "--verification-summary, --summary, --verification",
          opts.verificationSummary, opts.summary, opts.verification,
        ),
        waiveVerification: opts.waiveVerification,
        ignoreDeps: Boolean(opts.ignoreDeps),
        expectedRev: parseOptionalInt(opts.expectedRev, "expected-rev"),
      });
      emitResult(
        isJson(this),
        res.data,
        () => `Completed ${res.data.task.id} (${res.data.task.verification.state}, rev ${res.data.task.rev}).`,
        res.warnings,
      );
    });

  taskCmd
    .command("cancel <id>")
    .description("Cancel a task with a recorded reason")
    .requiredOption("--reason <text>", "Cancellation reason (<= 280 cp)")
    .option("--expected-rev <n>", "Optimistic concurrency rev check")
    .action(async function (this: Command, id: string, opts) {
      const paths = requireProjectRoot(getCwd(this));
      const res = await cancelTask(paths, id, {
        reason: opts.reason,
        expectedRev: parseOptionalInt(opts.expectedRev, "expected-rev"),
      });
      emitResult(
        isJson(this),
        res.data,
        () => `Cancelled ${res.data.task.id} (rev ${res.data.task.rev}).`,
        res.warnings,
      );
    });

  taskCmd
    .command("reopen <id>")
    .description("Reopen a completed or cancelled task")
    .requiredOption("--reason <text>", "Reason for reopening (<= 280 cp)")
    .option("--expected-rev <n>", "Optimistic concurrency rev check")
    .action(async function (this: Command, id: string, opts) {
      const paths = requireProjectRoot(getCwd(this));
      const res = await reopenTask(paths, id, {
        reason: opts.reason,
        expectedRev: parseOptionalInt(opts.expectedRev, "expected-rev"),
      });
      emitResult(
        isJson(this),
        res.data,
        () => `Reopened ${res.data.task.id} (status=pending, rev ${res.data.task.rev}).`,
        res.warnings,
      );
    });

  taskCmd
    .command("archive <id>")
    .description("Archive a completed or cancelled task into .trellis/tasks/archive/YYYY-MM/")
    .option("--force", "Allow archiving a non-terminal task")
    .action(async function (this: Command, id: string, opts) {
      const paths = requireProjectRoot(getCwd(this));
      const res = await archiveTask(paths, id, { force: Boolean(opts.force) });
      emitResult(
        isJson(this),
        res.data,
        () => `Archived ${res.data.task.id} -> ${res.data.dir_rel}`,
        res.warnings,
      );
    });

  taskCmd
    .command("list")
    .description("List unfinished tasks by default; --status selects any persisted or derived state")
    .option("--all", "Include completed and cancelled tasks (excluding archives)")
    .option("--status <state>", "Filter by persisted status or derived effective_state")
    .option("--owner <owner>", "Filter by owner")
    .option("--mine", "Filter by local developer identity (-u / TRELLIS_ZERO_USER)")
    .option("--tag <tag>", "Filter by tag")
    .option("--include-archived", "Include all tasks, even archived ones")
    .action(async function (this: Command, opts) {
      const paths = requireProjectRoot(getCwd(this));
      let ownerFilter: string | undefined = opts.owner;
      if (opts.mine) {
        const me = resolveDefaultOwner(paths);
        if (!me) {
          throw new ValidationError('Cannot use "--mine" without a configured developer identity.', {
            field: "user",
            hint: "Run `trellis-zero init -u <name>` or set TRELLIS_ZERO_USER.",
          });
        }
        ownerFilter = me;
      }
      const res = listTasks(paths, {
        status: opts.status,
        owner: ownerFilter,
        tag: opts.tag,
        includeArchived: Boolean(opts.includeArchived),
        unfinishedOnly: !opts.all && !opts.includeArchived,
      });
      emitResult(isJson(this), res, () => {
        const lines = res.items.map((n) => {
          const t = n.task;
          const extra =
            n.effective_state === "blocked"
              ? ` [blocked: ${[...n.blocked_by_deps, ...(t.hold_reason ? [`hold:${t.hold_reason}`] : [])].join(", ")}]`
              : t.owner
                ? ` @${t.owner}`
                : "";
          return `${t.id} [${t.priority}] (${n.effective_state}) ${t.title}${extra}`;
        });
        if (!lines.length) lines.push("(no matching tasks)");
        if (res.corrupt.length > 0) {
          lines.push(`[!] ${res.corrupt.length} corrupt task file(s); run \`trellis-zero doctor\`.`);
        }
        return lines.join("\n");
      });
    });

  taskCmd
    .command("show <id>")
    .description("Show full structured summary, DAG relations, and linked docs for one task")
    .action(async function (this: Command, id: string) {
      const paths = requireProjectRoot(getCwd(this));
      const res = showTask(paths, id);
      emitResult(isJson(this), res, () => {
        const n = res.node;
        const t = n.task;
        return [
          `${t.id} [${t.priority}] ${t.title}`,
          `Status: ${t.status} (effective: ${n.effective_state}) | Rev: ${t.rev} | Owner: ${t.owner ?? "(unclaimed)"}`,
          t.description ? `Description: ${t.description}` : "",
          t.parent ? `Parent: ${t.parent}` : "",
          t.depends_on.length ? `Depends on: ${t.depends_on.join(", ")}` : "",
          n.blocked_by_deps.length ? `Blocked by deps: ${n.blocked_by_deps.join(", ")}` : "",
          t.hold_reason ? `Hold reason: ${t.hold_reason}` : "",
          n.unblocks.length ? `Unblocks on completion: ${n.unblocks.join(", ")}` : "",
          t.progress.summary ? `Progress: ${t.progress.summary}` : "",
          t.progress.next_action ? `Next action: ${t.progress.next_action}` : "",
          `Verification (${t.verification.state}): ${t.verification.summary || "(none)"}`,
          t.verification.evidence.length ? `Evidence: ${t.verification.evidence.join(", ")}` : "",
          t.docs.length ? `Docs: ${t.docs.join(", ")}` : "",
        ]
          .filter(Boolean)
          .join("\n");
      });
    });

  taskCmd
    .command("ready")
    .description("List ready tasks with no open blockers, or atomically claim the top one")
    .option("--priority <P0-P4>", "Filter by priority")
    .option("--limit <n>", "Max items to return")
    .option("--claim", "Atomically claim the top matching ready task")
    .option("--owner <owner>", "Owner identifier (defaults to configured -u / TRELLIS_ZERO_USER)")
    .option("--bind <session>", "Bind claimed task to session key")
    .action(async function (this: Command, opts) {
      const paths = requireProjectRoot(getCwd(this));
      if (opts.claim) {
        const owner = resolveDefaultOwner(paths, opts.owner);
        if (!owner) {
          throw new ValidationError(
            '"--owner <owner>" is required with "--claim" (or run `trellis-zero init -u <name>` once).',
            { field: "owner" },
          );
        }
        const res = await claimNextReadyTask(paths, {
          owner,
          priority: opts.priority as TaskPriority | undefined,
          bindSession: opts.bind ? { sessionKey: opts.bind, host: "cli" } : undefined,
        });
        emitResult(
          isJson(this),
          res.data,
          () => `Claimed ${res.data.task.id} [${res.data.task.priority}] ${res.data.task.title} as @${res.data.task.owner}.`,
          res.warnings,
        );
        return;
      }

      const res = listReadyTasks(paths, {
        priority: opts.priority as TaskPriority | undefined,
        limit: parseOptionalInt(opts.limit, "limit"),
      });
      emitResult(isJson(this), res, () => {
        if (res.items.length === 0) return "(no ready tasks)";
        return res.items
          .map((n) => `${n.task.id} [${n.task.priority}] ${n.task.title}${n.unblocks.length ? ` (unblocks: ${n.unblocks.join(",")})` : ""}`)
          .join("\n");
      });
    });

  taskCmd
    .command("blocked")
    .description("List tasks blocked by dependencies or external hold_reason")
    .action(async function (this: Command) {
      const paths = requireProjectRoot(getCwd(this));
      const res = listBlockedTasks(paths);
      emitResult(isJson(this), res, () => {
        if (res.items.length === 0) return "(no blocked tasks)";
        return res.items
          .map((n) => {
            const reasons: string[] = [];
            if (n.blocked_by_deps.length) reasons.push(`deps: ${n.blocked_by_deps.join(", ")}`);
            if (n.task.hold_reason) reasons.push(`hold: ${n.task.hold_reason}`);
            return `${n.task.id} [${n.task.priority}] ${n.task.title} <- ${reasons.join("; ")}`;
          })
          .join("\n");
      });
    });

  taskCmd
    .command("graph")
    .description("Show task dependency DAG")
    .option("--id <id>", "Focus graph around one task ID")
    .action(async function (this: Command, opts) {
      const paths = requireProjectRoot(getCwd(this));
      const res = getDependencyGraphSummary(paths, opts.id);
      emitResult(isJson(this), res, () => {
        if (res.nodes.length === 0) return "(empty task graph)";
        return res.nodes
          .map(
            (n) =>
              `${n.id} [${n.priority}] (${n.effective_state}) ${n.title}` +
              (n.depends_on.length ? `  <- depends_on: [${n.depends_on.join(", ")}]` : "") +
              (n.unblocks.length ? `  -> unblocks: [${n.unblocks.join(", ")}]` : ""),
          )
          .join("\n");
      });
    });

  const depCmd = taskCmd.command("dep").description("Manage task-level dependencies");
  depCmd
    .command("add <taskId> <blockerId>")
    .description("Make <taskId> depend on <blockerId> (with locked cycle detection)")
    .option("--expected-rev <n>", "Optimistic concurrency rev check")
    .action(async function (this: Command, taskId: string, blockerId: string, opts) {
      const paths = requireProjectRoot(getCwd(this));
      const res = await addTaskDependency(paths, taskId, blockerId, {
        expectedRev: parseOptionalInt(opts.expectedRev, "expected-rev"),
      });
      emitResult(
        isJson(this),
        res.data,
        () => `${res.data.task.id} now depends on ${blockerId} (rev ${res.data.task.rev}).`,
        res.warnings,
      );
    });

  depCmd
    .command("rm <taskId> <blockerId>")
    .description("Remove dependency edge from <taskId> to <blockerId>")
    .option("--expected-rev <n>", "Optimistic concurrency rev check")
    .action(async function (this: Command, taskId: string, blockerId: string, opts) {
      const paths = requireProjectRoot(getCwd(this));
      const res = await removeTaskDependency(paths, taskId, blockerId, {
        expectedRev: parseOptionalInt(opts.expectedRev, "expected-rev"),
      });
      emitResult(
        isJson(this),
        res.data,
        () => `Removed dependency ${blockerId} from ${res.data.task.id} (rev ${res.data.task.rev}).`,
        res.warnings,
      );
    });

  taskCmd
    .command("bind <id>")
    .description("Bind a task to a session key")
    .requiredOption("--session <key>", "Session key")
    .option("--host <host>", "Host identifier (pi|codex|claude|cli)", "cli")
    .action(async function (this: Command, id: string, opts) {
      const paths = requireProjectRoot(getCwd(this));
      const res = bindSessionTask(paths, id, opts.session, opts.host);
      emitResult(isJson(this), res, () => `Bound session ${res.session_key} -> ${res.active_task}`);
    });

  taskCmd
    .command("unbind")
    .description("Clear the bound task for a session key")
    .requiredOption("--session <key>", "Session key")
    .action(async function (this: Command, opts) {
      const paths = requireProjectRoot(getCwd(this));
      unbindSessionTask(paths, opts.session);
      emitResult(isJson(this), { session_key: opts.session, active_task: null }, () => `Unbound session ${opts.session}`);
    });

  // ---- recall / read ----
  program
    .command("recall <query>")
    .description("Lexical BM25 search over repository Markdown knowledge (zero embeddings)")
    .option("--limit <n>", "Maximum hits (default 3)")
    .option("--max-chars <n>", "Output character budget (default 3000)")
    .action(async function (this: Command, query: string, opts) {
      const paths = requireProjectRoot(getCwd(this));
      const res = recallKnowledge(paths, query, {
        limit: parseOptionalInt(opts.limit, "limit"),
        maxChars: parseOptionalInt(opts.maxChars, "max-chars"),
      });
      emitResult(
        isJson(this),
        res,
        () => {
          if (res.hits.length === 0) return `No repository document matches for "${res.query}".`;
          return res.hits
            .map((h) => {
              const tags = [
                h.strength,
                h.archived ? "archived" : "",
                h.superseded ? `superseded_by:${h.superseded_by ?? "?"}` : "",
              ]
                .filter(Boolean)
                .join(", ");
              return `[${h.source_class}] ${h.path}:${h.start_line}  § ${h.heading}  (${tags})\n  ref: ${h.ref}\n  ${h.excerpt.replace(/\n/g, "\n  ")}`;
            })
            .join("\n\n");
        },
        res.warnings,
      );
    });

  program
    .command("read <refs...>")
    .description("Expand verifiable document refs returned by `recall`")
    .option("--max-chars <n>", "Output character budget (default 4000)")
    .action(async function (this: Command, refs: string[], opts) {
      const paths = requireProjectRoot(getCwd(this));
      const res = readKnowledgeRefs(paths, refs, {
        maxChars: parseOptionalInt(opts.maxChars, "max-chars"),
      });
      emitResult(
        isJson(this),
        res,
        () =>
          res.items
            .map(
              (item) =>
                `=== ${item.path}:${item.start_line}-${item.end_line}${item.drifted ? " [DRIFTED]" : ""}${item.superseded ? ` [SUPERSEDED BY ${item.superseded_by}]` : ""} ===\n${item.content}`,
            )
            .join("\n\n"),
        res.warnings,
      );
    });

  // ---- history (deja-vu bridge) ----
  const historyCmd = program
    .command("history")
    .description("Optional local conversation lookup via external deja-vu (--no-embed)");

  historyCmd
    .command("search <query>")
    .description("Search local agent sessions via deja-vu (pure lexical, zero embeddings)")
    .option("--harness <name>", "Filter by agent harness (pi, codex, claude, ...)")
    .option("--limit <n>", "Max hits (default 5)")
    .option("--since <date>", "Filter sessions since date")
    .action(async function (this: Command, query: string, opts) {
      const paths = requireProjectRoot(getCwd(this));
      const res = await searchHistory(paths, query, {
        harness: opts.harness,
        limit: parseOptionalInt(opts.limit, "limit"),
        since: opts.since,
      });
      emitResult(isJson(this), res, () => {
        if (!res.available) return `[history unavailable] ${res.reason ?? ""}\n${res.hint ?? ""}`.trim();
        if (res.reason) return `[history error] ${res.reason}`;
        return JSON.stringify(res.data, null, 2);
      });
    });

  historyCmd
    .command("show <id>")
    .description("Read a past session via deja-vu")
    .option("--harness <name>", "Disambiguate session prefix by harness")
    .option("--offset <n>", "Message offset")
    .option("--limit <n>", "Max messages (default 50)")
    .action(async function (this: Command, id: string, opts) {
      const paths = requireProjectRoot(getCwd(this));
      const res = await showHistorySession(paths, id, {
        harness: opts.harness,
        offset: parseOptionalInt(opts.offset, "offset"),
        limit: parseOptionalInt(opts.limit, "limit"),
      });
      emitResult(isJson(this), res, () => {
        if (!res.available) return `[history unavailable] ${res.reason ?? ""}`;
        if (res.reason) return `[history error] ${res.reason}`;
        return JSON.stringify(res.data, null, 2);
      });
    });

  historyCmd
    .command("last [n]")
    .description("List recent sessions for this project via deja-vu")
    .option("--harness <name>", "Filter by harness")
    .action(async function (this: Command, n: string | undefined, opts) {
      const paths = requireProjectRoot(getCwd(this));
      const res = await listRecentHistory(paths, parseOptionalInt(n, "n") ?? 10, opts.harness);
      emitResult(isJson(this), res, () => {
        if (!res.available) return `[history unavailable] ${res.reason ?? ""}`;
        if (res.reason) return `[history error] ${res.reason}`;
        return JSON.stringify(res.data, null, 2);
      });
    });

  // ---- hook ----
  const hookCmd = program.command("hook").description("Zero-Python host lifecycle hook entrypoints");
  hookCmd
    .command("session-start")
    .description("Emit SessionStart context for Pi, Codex, or Claude Code")
    .requiredOption("--host <host>", "Host identifier (pi|codex|claude)")
    .option("--format <fmt>", "Output format (hook-json|prompt)", "hook-json")
    .option("--session <id>", "Explicit session ID")
    .option("--source <src>", "SessionStart trigger source (startup|resume|clear|compact)")
    .option("--max-chars <n>", "Override max characters")
    .action(async function (this: Command, opts) {
      const host = opts.host as "pi" | "codex" | "claude";
      if (host !== "pi" && host !== "codex" && host !== "claude") {
        throw new ValidationError(`Unsupported hook host "${opts.host}".`, { field: "host" });
      }
      const format = opts.format === "prompt" ? "prompt" : "hook-json";

      // Read optional JSON hook payload from stdin (Claude Code / Codex)
      let stdinObj: Record<string, unknown> = {};
      if (format === "hook-json") {
        const rawStdin = await readStdinTextIfPiped();
        if (rawStdin.trim()) {
          try {
            const parsed = JSON.parse(rawStdin);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              stdinObj = parsed as Record<string, unknown>;
            }
          } catch {
            // Non-fatal: proceed with cwd fallback
          }
        }
      }

      const startDir =
        (typeof stdinObj.cwd === "string" && stdinObj.cwd) ||
        process.env.CLAUDE_PROJECT_DIR ||
        process.env.CODEX_PROJECT_DIR ||
        getCwd(this);

      const root = findProjectRoot(startDir);
      if (!root) {
        // Never break a host session in an uninitialized directory
        if (format === "hook-json") process.stdout.write("{}\n");
        return;
      }

      const sessionId =
        opts.session ||
        (typeof stdinObj.session_id === "string" ? stdinObj.session_id : undefined) ||
        (typeof stdinObj.sessionId === "string" ? stdinObj.sessionId : undefined);
      const source =
        opts.source ||
        (typeof stdinObj.source === "string" ? stdinObj.source : undefined) ||
        "startup";

      const paths = requireProjectRoot(root);
      const out = await handleSessionStartHook(paths, {
        host,
        format,
        sessionId,
        source,
        maxChars: parseOptionalInt(opts.maxChars, "max-chars"),
      });
      if (out.stdout) {
        process.stdout.write(`${out.stdout}\n`);
      }
    });

  // ---- migrate ----
  program
    .command("migrate")
    .description("Unidirectional import from legacy Trellis or mini-trellis into trellis-zero")
    .option("--dry-run", "Preview full migration plan without modifying any files")
    .option("--yes", "Execute migration without interactive prompt")
    .option("--hosts <list>", "Comma-separated hosts to install (pi,codex,claude)")
    .action(async function (this: Command, opts) {
      const dryRun = Boolean(opts.dryRun) || !opts.yes;
      const hosts = parseHostsFlags({ hosts: opts.hosts });
      const res = await runMigrate(getCwd(this), {
        dryRun,
        hosts: hosts.length > 0 ? hosts : undefined,
      });
      emitResult(isJson(this), res, () => {
        const lines = [
          res.dryRun
            ? `Migration preview (pass --yes to apply) for ${res.repoRoot}`
            : `Migration complete for ${res.repoRoot}`,
          `  Detected sources: ${res.detectedKinds.join(", ") || "(none)"}`,
          `  Target hosts: ${res.targetHosts.join(", ") || "(none)"}`,
          `  Tasks to convert: ${res.tasksToConvert.length}`,
          ...res.tasksToConvert.map(
            (t) =>
              `    - ${t.from} -> ${t.to} (${t.newId}, ${t.status})${t.overflowNotes.length ? ` [${t.overflowNotes.length} overflow note(s)]` : ""}`,
          ),
          `  Legacy paths to remove: ${res.legacyPathsToRemove.length}`,
          `  Preserved knowledge dirs: ${res.preservedKnowledgeDirs.join(", ") || "(none)"}`,
        ];
        if (res.dryRun && !opts.dryRun) {
          lines.push("\nBack up .trellis/ and host configs first, then re-run with `--yes` to apply.");
        }
        return lines.join("\n");
      });
    });

  return program;
}

export async function runCli(argv: string[] = process.argv): Promise<number> {
  const jsonFlag = argv.includes("--json");
  const program = buildCli();
  try {
    await program.parseAsync(argv);
    return typeof process.exitCode === "number" ? process.exitCode : EXIT_CODES.OK;
  } catch (err: unknown) {
    if (err instanceof PromptCancelledError) {
      process.stderr.write("Init cancelled.\n");
      return EXIT_CODES.OK;
    }
    // Commander throws structured CommanderError on --help / --version / parse error
    const cmdErr = err as { code?: string; exitCode?: number; message?: string };
    if (cmdErr?.code === "commander.helpDisplayed" || cmdErr?.code === "commander.version") {
      return EXIT_CODES.OK;
    }
    if (cmdErr?.code?.startsWith("commander.")) {
      return emitError(
        jsonFlag,
        new ValidationError(cmdErr.message ?? "Invalid CLI arguments.", { field: "cli" }),
      );
    }
    return emitError(jsonFlag, err);
  }
}
