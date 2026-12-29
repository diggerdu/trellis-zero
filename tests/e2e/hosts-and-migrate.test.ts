import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { handleSessionStartHook } from "../../src/application/context.js";
import { runDoctor } from "../../src/application/doctor.js";
import { initWorkspace, refreshWorkspace, uninstallWorkspace } from "../../src/application/init.js";
import { bindSessionTask, createTask, getTaskGraphSnapshot, unbindSessionTask } from "../../src/application/task.js";
import { HARD_LIMITS } from "../../src/core/schema/limits.js";
import { validateTaskRecord } from "../../src/core/schema/task.js";
import { buildWorkspacePaths } from "../../src/infrastructure/fs/root.js";
import { runMigrate } from "../../src/migrate/index.js";

const tmpDirs: string[] = [];

function makeTempWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tz-e2e-test-"));
  tmpDirs.push(dir);
  return dir;
}

function findPyFiles(dir: string): string[] {
  const found: string[] = [];
  const walk = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.name === "node_modules" || e.name === ".git") continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".py")) found.push(p);
    }
  };
  walk(dir);
  return found;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Three-host zero-Python adapters and isolated migrate layer (E2E)", () => {
  it("installs Pi, Codex, and Claude Code with zero Python files, preserves user settings, and supports hook dedup + refresh + uninstall", async () => {
    const root = makeTempWorkspace();

    // Seed pre-existing user settings & custom hooks across all 3 hosts + AGENTS.md
    fs.mkdirSync(path.join(root, ".claude"), { recursive: true });
    fs.mkdirSync(path.join(root, ".codex"), { recursive: true });
    fs.mkdirSync(path.join(root, ".pi"), { recursive: true });

    fs.writeFileSync(
      path.join(root, ".claude/settings.json"),
      JSON.stringify({
        env: { MY_CUSTOM_ENV: "keep-me" },
        hooks: {
          SessionStart: [{ matcher: "startup", hooks: [{ type: "command", command: "echo user-hook" }] }],
        },
      }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(root, ".codex/hooks.json"),
      JSON.stringify({
        hooks: {
          SessionStart: [{ hooks: [{ type: "command", command: "echo codex-user-hook" }] }],
        },
      }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(root, ".codex/config.toml"),
      `model = "o3"\n`,
      "utf8",
    );
    fs.writeFileSync(
      path.join(root, ".pi/settings.json"),
      JSON.stringify({ extensions: ["./extensions/my-custom.ts"] }),
      "utf8",
    );
    fs.writeFileSync(path.join(root, "AGENTS.md"), "# User Rules\n\nKeep this section.\n", "utf8");

    await initWorkspace(root, {
      hosts: ["pi", "codex", "claude"],
      name: "demo-app",
      summary: "E2E zero-Python verification app.",
    });
    const paths = buildWorkspacePaths(root);

    // Zero Python files created anywhere!
    expect(findPyFiles(root)).toHaveLength(0);

    // User settings & custom hooks preserved alongside trellis-zero registrations
    const claudeCfg = JSON.parse(fs.readFileSync(path.join(root, ".claude/settings.json"), "utf8"));
    expect(claudeCfg.env.MY_CUSTOM_ENV).toBe("keep-me");
    expect(JSON.stringify(claudeCfg.hooks.SessionStart)).toContain("echo user-hook");
    expect(JSON.stringify(claudeCfg.hooks.SessionStart)).toContain("trellis-zero hook session-start --host claude");

    const codexHooks = JSON.parse(fs.readFileSync(path.join(root, ".codex/hooks.json"), "utf8"));
    expect(JSON.stringify(codexHooks.hooks.SessionStart)).toContain("echo codex-user-hook");
    expect(JSON.stringify(codexHooks.hooks.SessionStart)).toContain("trellis-zero hook session-start --host codex");

    const codexToml = fs.readFileSync(path.join(root, ".codex/config.toml"), "utf8");
    expect(codexToml).toContain('model = "o3"');
    expect(codexToml).toContain('project_doc_fallback_filenames = ["AGENTS.md"]');
    expect(codexToml).not.toContain("[features");

    const piCfg = JSON.parse(fs.readFileSync(path.join(root, ".pi/settings.json"), "utf8"));
    expect(piCfg.extensions).toContain("./extensions/my-custom.ts");
    expect(piCfg.extensions).toContain("./extensions/trellis-zero/index.ts");

    const agentsMd = fs.readFileSync(path.join(root, "AGENTS.md"), "utf8");
    expect(agentsMd).toContain("Keep this section.");
    expect(agentsMd).toContain("<!-- TRELLIS-ZERO:START -->");

    // SessionStart hook JSON envelope + startup deduplication
    const h1 = await handleSessionStartHook(paths, {
      host: "claude",
      format: "hook-json",
      sessionId: "sess-1",
      source: "startup",
    });
    expect(h1.deduped).toBe(false);
    const parsedH1 = JSON.parse(h1.stdout);
    expect(parsedH1.hookSpecificOutput.hookEventName).toBe("SessionStart");
    expect(parsedH1.hookSpecificOutput.additionalContext).toContain("demo-app");

    const h2 = await handleSessionStartHook(paths, {
      host: "claude",
      format: "hook-json",
      sessionId: "sess-1",
      source: "startup",
    });
    expect(h2.deduped).toBe(true);
    expect(h2.stdout).toBe("{}");

    // After a task is created, startup context hash changes -> delivers updated context
    await createTask(paths, { title: "New unblocked task", priority: "P1" });
    const h3 = await handleSessionStartHook(paths, {
      host: "claude",
      format: "hook-json",
      sessionId: "sess-1",
      source: "startup",
    });
    expect(h3.deduped).toBe(false);
    expect(JSON.parse(h3.stdout).hookSpecificOutput.additionalContext).toContain("New unblocked task");

    // Refresh protects user-modified managed skill as conflict
    const skillPath = path.join(root, ".agents/skills/trellis-zero-task/SKILL.md");
    fs.appendFileSync(skillPath, "\n# Custom local edit\n", "utf8");
    const ref = refreshWorkspace(paths, { dryRun: true });
    expect(ref.conflicts).toContain(".agents/skills/trellis-zero-task/SKILL.md");

    // Uninstall with --keep-data removes host hooks/files while preserving .trellis/ and user edits
    const un = uninstallWorkspace(paths, { keepData: true });
    expect(un.removedTrellisDir).toBe(false);
    expect(fs.existsSync(paths.trellisDir)).toBe(true);
    expect(un.skippedModifiedHostFiles).toContain(".agents/skills/trellis-zero-task/SKILL.md");
    const piAfter = JSON.parse(fs.readFileSync(path.join(root, ".pi/settings.json"), "utf8"));
    expect(piAfter.extensions).toEqual(["./extensions/my-custom.ts"]);
    expect(fs.readFileSync(path.join(root, "AGENTS.md"), "utf8")).not.toContain("TRELLIS-ZERO:START");
    expect(fs.readFileSync(path.join(root, "AGENTS.md"), "utf8")).toContain("Keep this section.");
  });

  it("migrates legacy Trellis and mini-trellis workspaces strictly through Core validation without losing data or user hooks", async () => {
    const root = makeTempWorkspace();
    const paths = buildWorkspacePaths(root);

    // Seed legacy Trellis structure with oversized title/description + extra legacy fields + spec
    fs.mkdirSync(path.join(root, ".trellis/spec/backend"), { recursive: true });
    fs.mkdirSync(path.join(root, ".trellis/research"), { recursive: true });
    fs.mkdirSync(path.join(root, ".trellis/scripts"), { recursive: true });
    fs.mkdirSync(path.join(root, ".trellis/tasks/12-01-huge-legacy"), { recursive: true });
    fs.mkdirSync(path.join(root, ".trellis/tasks/archive/2026-11/11-20-old-done"), { recursive: true });
    fs.mkdirSync(path.join(root, ".trellis/work/12-10-mini-export"), { recursive: true });
    fs.mkdirSync(path.join(root, ".claude/hooks"), { recursive: true });
    fs.mkdirSync(path.join(root, ".codex/hooks"), { recursive: true });
    fs.mkdirSync(path.join(root, ".pi/extensions/trellis"), { recursive: true });

    const specContent = "# Backend Spec\n\nNever retry permanent failures.\n";
    fs.writeFileSync(path.join(root, ".trellis/spec/backend/rules.md"), specContent, "utf8");
    fs.writeFileSync(path.join(root, ".trellis/workflow.md"), "# Legacy workflow", "utf8");
    fs.writeFileSync(path.join(root, ".trellis/.version"), "0.5.19\n", "utf8");
    fs.writeFileSync(path.join(root, ".trellis/.developer"), "name=diggerdu\n", "utf8");
    fs.writeFileSync(path.join(root, ".trellis/scripts/task.py"), "# legacy py", "utf8");

    const hugeTitle = "超长历史标题".repeat(25); // 150 cp > 80 cp
    const hugeDesc = "详细历史描述内容".repeat(60); // 480 cp > 300 cp
    fs.writeFileSync(
      path.join(root, ".trellis/tasks/12-01-huge-legacy/task.json"),
      JSON.stringify({
        id: "huge-legacy",
        name: "huge-legacy",
        title: hugeTitle,
        description: hugeDesc,
        status: "in_progress",
        priority: "P1",
        assignee: "alex",
        branch: "feat/old",
        pr_url: "https://example.com/pr/1",
        notes: "Legacy note that must move to plan.md",
        meta: { legacyFlag: true },
        createdAt: "2026-12-01",
      }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(root, ".trellis/tasks/12-01-huge-legacy/prd.md"),
      "# Legacy PRD\n\nOriginal requirements stay intact.\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(root, ".trellis/tasks/12-01-huge-legacy/implement.jsonl"),
      '{"file":".trellis/spec/backend/rules.md","reason":"spec"}\n',
      "utf8",
    );

    fs.writeFileSync(
      path.join(root, ".trellis/tasks/archive/2026-11/11-20-old-done/task.json"),
      JSON.stringify({
        id: "old-done",
        title: "Old archived task",
        status: "completed",
        priority: "P2",
        createdAt: "2026-11-20",
        completedAt: "2026-11-22",
      }),
      "utf8",
    );

    fs.writeFileSync(
      path.join(root, ".trellis/work/12-10-mini-export/task_plan.md"),
      "# Mini-trellis export plan\n\nKeep CSV receipt.\n",
      "utf8",
    );

    // Legacy host files + user custom hooks
    fs.writeFileSync(path.join(root, ".claude/hooks/inject-workflow-state.py"), "# py", "utf8");
    fs.writeFileSync(
      path.join(root, ".claude/settings.json"),
      JSON.stringify({
        hooks: {
          SessionStart: [
            { matcher: "startup", hooks: [{ type: "command", command: "python3 .claude/hooks/session-start.py" }] },
            { matcher: "startup", hooks: [{ type: "command", command: "echo keep-claude-user-hook" }] },
          ],
          UserPromptSubmit: [
            { hooks: [{ type: "command", command: "python3 .claude/hooks/inject-workflow-state.py" }] },
          ],
        },
      }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(root, ".pi/settings.json"),
      JSON.stringify({
        extensions: ["./extensions/trellis/index.ts", "./extensions/user-ext.ts"],
        packages: ["npm:pi-subagents", "npm:my-pkg"],
      }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(root, "AGENTS.md"),
      "Header\n<!-- TRELLIS:START -->\nOld trellis\n<!-- TRELLIS:END -->\nFooter\n",
      "utf8",
    );

    // 1. Dry run must not mutate anything
    const dry = await runMigrate(root, { dryRun: true });
    expect(dry.dryRun).toBe(true);
    expect(dry.tasksToConvert).toHaveLength(3);
    expect(fs.existsSync(path.join(root, ".trellis/workflow.md"))).toBe(true);
    expect(fs.existsSync(path.join(root, ".trellis/tasks/12-01-huge-legacy/task.json"))).toBe(true);

    // 2. Apply migration
    const applied = await runMigrate(root, { dryRun: false });
    expect(applied.dryRun).toBe(false);
    expect(applied.tasksToConvert).toHaveLength(3);

    // Legacy scripts, workflow.md, .version, .developer, Python hooks removed; zero .py left!
    expect(fs.existsSync(path.join(root, ".trellis/workflow.md"))).toBe(false);
    expect(fs.existsSync(path.join(root, ".trellis/.version"))).toBe(false);
    expect(fs.existsSync(path.join(root, ".trellis/.developer"))).toBe(false);
    expect(JSON.parse(fs.readFileSync(path.join(root, ".trellis/.runtime/developer.json"), "utf8")).name).toBe("diggerdu");
    expect(fs.existsSync(path.join(root, ".trellis/scripts"))).toBe(false);
    expect(fs.existsSync(path.join(root, ".trellis/work"))).toBe(false);
    expect(findPyFiles(root)).toHaveLength(0);

    // Spec preserved byte-for-byte
    expect(fs.readFileSync(path.join(root, ".trellis/spec/backend/rules.md"), "utf8")).toBe(specContent);

    // Every migrated task passes strict Core validation (zero relaxation!)
    const graph = getTaskGraphSnapshot(paths);
    expect(graph.corrupt).toHaveLength(0);
    expect(graph.active).toHaveLength(2);
    expect(graph.archived).toHaveLength(1);
    for (const node of [...graph.active, ...graph.archived]) {
      expect(() => validateTaskRecord(node.task, HARD_LIMITS)).not.toThrow();
    }

    // Overflow title/description/notes & legacy JSON/implement.jsonl preserved in plan.md & legacy/
    const hugeMigrated = graph.active.find((n) => n.task.status === "in_progress")!;
    const migratedPlan = fs.readFileSync(path.join(root, hugeMigrated.dir_rel, "plan.md"), "utf8");
    expect(migratedPlan).toContain("Original requirements stay intact.");
    expect(migratedPlan).toContain(hugeTitle);
    expect(migratedPlan).toContain("Legacy note that must move to plan.md");
    expect(
      fs.existsSync(path.join(root, hugeMigrated.dir_rel, "legacy/trellis-v0-task.json")),
    ).toBe(true);
    expect(
      fs.existsSync(path.join(root, hugeMigrated.dir_rel, "legacy/implement.jsonl")),
    ).toBe(true);

    // Host configs cleaned of legacy Trellis while keeping user hooks & packages
    const claudeCfg = JSON.parse(fs.readFileSync(path.join(root, ".claude/settings.json"), "utf8"));
    expect(JSON.stringify(claudeCfg.hooks)).not.toContain("inject-workflow-state.py");
    expect(JSON.stringify(claudeCfg.hooks)).not.toContain("session-start.py");
    expect(JSON.stringify(claudeCfg.hooks)).toContain("echo keep-claude-user-hook");
    expect(JSON.stringify(claudeCfg.hooks)).toContain("trellis-zero hook session-start --host claude");

    const piCfg = JSON.parse(fs.readFileSync(path.join(root, ".pi/settings.json"), "utf8"));
    expect(piCfg.extensions).toEqual(["./extensions/user-ext.ts", "./extensions/trellis-zero/index.ts"]);
    expect(piCfg.packages).toEqual(["npm:my-pkg"]);

    const agents = fs.readFileSync(path.join(root, "AGENTS.md"), "utf8");
    expect(agents).toContain("Header");
    expect(agents).toContain("Footer");
    expect(agents).toContain("<!-- TRELLIS-ZERO:START -->");
    expect(agents).not.toContain("<!-- TRELLIS:START -->");

    // Doctor must report healthy post-migration!
    const doctor = await runDoctor(paths);
    expect(doctor.ok).toBe(true);

    // Also verify CLI works standalone via binary
    const cliCtx = execFileSync(
      process.execPath,
      [path.resolve("dist/bin/trellis-zero.js"), "--cwd", root, "context"],
      { encoding: "utf8" },
    );
    expect(cliCtx).toContain("Mini-trellis export plan");
  });

  it("refuses init/migrate before writing when host settings JSON is malformed and runs the generated Pi extension with O(1) state-rev cache invalidation", async () => {
    // Part 1: malformed host settings must abort before touching files
    const badRoot = makeTempWorkspace();
    fs.mkdirSync(path.join(badRoot, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(badRoot, ".claude/settings.json"), "{ invalid json", "utf8");
    await expect(initWorkspace(badRoot, { hosts: ["claude"] })).rejects.toThrow(/Malformed JSON/);
    expect(fs.existsSync(path.join(badRoot, "AGENTS.md"))).toBe(false);

    // Part 2: real Pi extension execution + state-rev cache hit + instant refresh after task write
    const root = makeTempWorkspace();
    await initWorkspace(root, {
      hosts: ["pi"],
      name: "pi-ext-demo",
      summary: "Verifies generated Pi extension state-rev cache.",
    });
    const paths = buildWorkspacePaths(root);

    // Shim `trellis-zero` on PATH that counts invocations and delegates to dist/bin/trellis-zero.js
    const binDir = path.join(root, "fake-bin");
    const countFile = path.join(root, "spawn-count.txt");
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(countFile, "", "utf8");
    const shimPath = path.join(binDir, "trellis-zero");
    fs.writeFileSync(
      shimPath,
      `#!/usr/bin/env node
const fs = require("fs");
const { execFileSync } = require("child_process");
fs.appendFileSync(${JSON.stringify(countFile)}, "1\\n");
const out = execFileSync(${JSON.stringify(process.execPath)}, [${JSON.stringify(path.resolve("dist/bin/trellis-zero.js"))}, ...process.argv.slice(2)], { encoding: "utf8" });
process.stdout.write(out);
`,
      { mode: 0o755 },
    );

    const prevPath = process.env.PATH ?? "";
    process.env.PATH = `${binDir}${path.delimiter}${prevPath}`;
    try {
      const extMod = await import(path.join(root, ".pi/extensions/trellis-zero/index.ts"));
      const handlers = new Map<string, (ev: unknown, ctx?: unknown) => unknown>();
      const sent: { content: string; display: boolean }[] = [];
      extMod.default({
        sendMessage: (msg: typeof sent[number]) => sent.push(msg),
        on: (ev: string, fn: (ev: unknown, ctx?: unknown) => unknown) => handlers.set(ev, fn),
      });

      const beforeStart = handlers.get("before_agent_start")!;
      expect(beforeStart).toBeTypeOf("function");

      // Turn 1: cache miss -> spawns trellis-zero once, sets sections.trellis_zero
      const sections1: Record<string, string> = {};
      beforeStart({ systemPromptOptions: { cwd: root, sections: sections1 } }, { cwd: root });
      expect(sections1.trellis_zero).toContain("pi-ext-demo");
      expect(fs.readFileSync(countFile, "utf8").trim().split("\n").filter(Boolean)).toHaveLength(1);

      // Turn 2: unchanged state-rev -> cache hit (0 additional spawns!), OMP array block also works
      const ompRes = beforeStart({ systemPrompt: ["base block"] }, { cwd: root }) as {
        systemPrompt: string[];
      };
      expect(ompRes.systemPrompt).toHaveLength(2);
      expect(ompRes.systemPrompt[1]).toContain("pi-ext-demo");
      expect(fs.readFileSync(countFile, "utf8").trim().split("\n").filter(Boolean)).toHaveLength(1);

      // Changed tasks append a hidden message, never a replacement system prefix.
      await createTask(paths, { title: "Fresh task after turn 2", priority: "P0" });
      const sections3: Record<string, string> = {};
      const run = () => beforeStart({ systemPromptOptions: { sections: sections3 } }, { cwd: root });
      expect(run()).toMatchObject({
        message: { customType: "trellis-zero-context", display: false, content: expect.stringContaining("Fresh task after turn 2") },
      });
      expect(sections3).toEqual(sections1);
      expect(run()).toBeUndefined();
      expect(fs.readFileSync(countFile, "utf8").trim().split("\n")).toHaveLength(2);

      // A new stamp without a visible change should not add another message.
      refreshWorkspace(paths);
      expect(run()).toBeUndefined();
      expect(beforeStart({ systemPrompt: ompRes.systemPrompt }, { cwd: root })).toEqual(ompRes);

      // No intervening user prompt: recovery must arrive in the tool loop itself.
      const task = await createTask(paths, { title: "New during compaction" });
      handlers.get("session_compact")!({}, { cwd: root });
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ display: false, content: expect.stringContaining("Context was compacted") });
      expect(sent[0]!.content).toContain("New during compaction");
      expect(run()).toBeUndefined();
      expect(sections3).toEqual(sections1);

      handlers.get("session_tree")!({});
      expect(run()).toBeUndefined();
      expect(sections3.trellis_zero).toContain("New during compaction");
      expect(sections3.trellis_zero).not.toContain("Context was compacted");

      const session = { cwd: root, sessionManager: { getSessionId: () => "another" } };
      const prompt = () => beforeStart({ systemPrompt: "base" }, session) as {
        systemPrompt: string; message?: { content: string };
      };
      const prefix = prompt().systemPrompt;
      bindSessionTask(paths, task.data.task.id, "pi_another", "pi");
      expect(prompt()).toMatchObject({ systemPrompt: prefix, message: { content: expect.stringContaining("## Session Task") } });
      unbindSessionTask(paths, "pi_another");
      expect(prompt().message!.content).not.toContain("## Session Task");
    } finally {
      process.env.PATH = prevPath;
    }
  });

  it("supports `init -u <user>` for local developer identity, defaults claim/mine owner, and rejects invalid user names before writing", () => {
    const cliBin = path.resolve("dist/bin/trellis-zero.js");

    // 1. Invalid user name must fail before creating .trellis/
    const badRoot = makeTempWorkspace();
    expect(() =>
      execFileSync(process.execPath, [cliBin, "--cwd", badRoot, "init", "-u", "../escape"], {
        encoding: "utf8",
        stdio: "pipe",
      }),
    ).toThrow();
    expect(fs.existsSync(path.join(badRoot, ".trellis"))).toBe(false);

    // 2. Valid `init -u diggerdu` stores developer.json in gitignored .runtime/ and enables ownerless claim & --mine
    const root = makeTempWorkspace();
    const initOut = JSON.parse(
      execFileSync(process.execPath, [cliBin, "--cwd", root, "init", "-u", "diggerdu", "--json"], {
        encoding: "utf8",
      }),
    );
    expect(initOut.ok).toBe(true);
    expect(initOut.data.developer).toBe("diggerdu");
    expect(fs.existsSync(path.join(root, ".trellis/.runtime/developer.json"))).toBe(true);
    expect(fs.existsSync(path.join(root, ".trellis/workspace/diggerdu"))).toBe(true);

    const created = JSON.parse(
      execFileSync(
        process.execPath,
        [cliBin, "--cwd", root, "task", "create", "--title", "Blog task", "--json"],
        { encoding: "utf8" },
      ),
    );
    const taskId = created.data.task.id;

    // Claim without explicit --owner uses local developer identity
    const claimed = JSON.parse(
      execFileSync(process.execPath, [cliBin, "--cwd", root, "task", "claim", taskId, "--json"], {
        encoding: "utf8",
      }),
    );
    expect(claimed.ok).toBe(true);
    expect(claimed.data.task.owner).toBe("diggerdu");

    // `task list --mine` returns tasks owned by diggerdu
    const mine = JSON.parse(
      execFileSync(process.execPath, [cliBin, "--cwd", root, "task", "list", "--mine", "--json"], {
        encoding: "utf8",
      }),
    );
    expect(mine.data.items).toHaveLength(1);
    expect(mine.data.items[0].task.id).toBe(taskId);

    // `task ready --claim` also defaults to diggerdu
    execFileSync(
      process.execPath,
      [cliBin, "--cwd", root, "task", "create", "--title", "Second ready task", "--json"],
      { encoding: "utf8" },
    );
    const readyClaim = JSON.parse(
      execFileSync(process.execPath, [cliBin, "--cwd", root, "task", "ready", "--claim", "--json"], {
        encoding: "utf8",
      }),
    );
    expect(readyClaim.ok).toBe(true);
    expect(readyClaim.data.task.owner).toBe("diggerdu");
  });
});
