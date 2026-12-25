import fs from "node:fs";
import path from "node:path";
import { inspectAllHosts } from "../adapters/hosts/index.js";
import { detectDejaAutoInjectConflicts, loadManifest } from "../adapters/hosts/shared.js";
import { loadTaskGraph, loadWorkspaceConfig, loadWorkspaceProject } from "../core/task/store.js";
import { DejaVuHistoryProvider } from "../infrastructure/history/deja-vu.js";
import type { WorkspacePaths } from "../infrastructure/fs/root.js";

export type CheckLevel = "ok" | "warn" | "error" | "unknown";

export interface DoctorCheck {
  name: string;
  level: CheckLevel;
  detail: string;
}

export interface DoctorReport {
  ok: boolean;
  repoRoot: string;
  hosts: string[];
  checks: DoctorCheck[];
}

function readObservedHookStatus(paths: WorkspacePaths, host: string): string | null {
  const file = path.join(paths.hooksStatusDir, `${host}.json`);
  if (!fs.existsSync(file)) return null;
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8")) as {
      status?: string;
      recorded_at?: string;
      output_chars?: number;
    };
    return `last ${data.status ?? "unknown"} at ${data.recorded_at ?? "?"} (${data.output_chars ?? 0} chars)`;
  } catch {
    return "unreadable hook status file";
  }
}

export async function runDoctor(paths: WorkspacePaths): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];

  // 1. Workspace & .gitignore
  if (!fs.existsSync(paths.trellisDir)) {
    checks.push({ name: "workspace", level: "error", detail: "Missing .trellis/ directory." });
    return { ok: false, repoRoot: paths.repoRoot, hosts: [], checks };
  }
  checks.push({ name: "workspace", level: "ok", detail: ".trellis/ directory exists." });

  if (!fs.existsSync(paths.gitignorePath)) {
    checks.push({
      name: "gitignore",
      level: "warn",
      detail: "Missing .trellis/.gitignore (.runtime/ should be ignored).",
    });
  } else {
    const content = fs.readFileSync(paths.gitignorePath, "utf8");
    if (/^\s*\.runtime\/?\s*$/m.test(content)) {
      checks.push({ name: "gitignore", level: "ok", detail: ".trellis/.gitignore ignores .runtime/." });
    } else {
      checks.push({
        name: "gitignore",
        level: "warn",
        detail: ".trellis/.gitignore does not ignore .runtime/.",
      });
    }
  }

  // 2. Config validation
  let loadedCfg: ReturnType<typeof loadWorkspaceConfig> | null = null;
  try {
    loadedCfg = loadWorkspaceConfig(paths);
    checks.push({
      name: "config",
      level: "ok",
      detail: `config.json valid (max_chars=${loadedCfg.config.context.max_chars}, embed=false).`,
    });
  } catch (err) {
    checks.push({ name: "config", level: "error", detail: (err as Error).message });
  }

  if (loadedCfg) {
    // 3. Project brief
    const proj = loadWorkspaceProject(paths, loadedCfg.limits);
    if (proj.corruptError) {
      checks.push({ name: "project", level: "error", detail: `project.json invalid: ${proj.corruptError}` });
    } else if (!proj.project) {
      checks.push({
        name: "project",
        level: "warn",
        detail: "project.json not configured yet (run `trellis-zero project set --summary ...`).",
      });
    } else {
      checks.push({
        name: "project",
        level: "ok",
        detail: `project.json valid ("${proj.project.name}", rev=${proj.project.rev}).`,
      });
    }

    // 4. Task graph, schema compliance, cycles, broken deps
    const graph = loadTaskGraph(paths, loadedCfg.limits);
    if (graph.corrupt.length > 0) {
      checks.push({
        name: "tasks.schema",
        level: "error",
        detail: `${graph.corrupt.length} corrupt task.json file(s): ${graph.corrupt.map((c) => `${c.file_rel} (${c.error})`).join("; ")}`,
      });
    } else {
      checks.push({
        name: "tasks.schema",
        level: "ok",
        detail: `${graph.active.length} active, ${graph.archived.length} archived task(s) valid.`,
      });
    }

    if (graph.cycles.length > 0) {
      checks.push({
        name: "tasks.dag",
        level: "error",
        detail: `Dependency cycle detected: ${graph.cycles[0]!.join(" -> ")}.`,
      });
    } else {
      const brokenDeps: string[] = [];
      for (const n of graph.active) {
        for (const issue of n.dep_issues) {
          if (issue.kind === "broken_dep" || issue.kind === "cancelled_dep") {
            brokenDeps.push(`${n.task.id} -> ${issue.dep_id} (${issue.kind})`);
          }
        }
      }
      if (brokenDeps.length > 0) {
        checks.push({
          name: "tasks.dag",
          level: "warn",
          detail: `Broken/cancelled dependencies: ${brokenDeps.join(", ")}.`,
        });
      } else {
        checks.push({ name: "tasks.dag", level: "ok", detail: "Task dependency graph is acyclic and consistent." });
      }
    }

    // 5. deja-vu bridge & anti-double-injection check
    const deja = new DejaVuHistoryProvider(loadedCfg.config.history_bridge);
    const avail = await deja.isAvailable();
    checks.push({
      name: "history.deja-vu",
      level: avail.available ? "ok" : loadedCfg.config.history_bridge.provider === "none" ? "ok" : "warn",
      detail: avail.available
        ? `deja-vu available (${avail.version ?? "ok"}), zero-embedding lexical mode.`
        : `deja-vu unavailable (${avail.reason ?? "missing"}); core Markdown recall unaffected.`,
    });

    const dejaConflicts = detectDejaAutoInjectConflicts(paths.repoRoot);
    if (dejaConflicts.length > 0) {
      checks.push({
        name: "history.deja-vu.hooks",
        level: "warn",
        detail: dejaConflicts.join(" | "),
      });
    }
  }

  // 6. Legacy Trellis / mini-trellis leftovers
  const legacyMarkers = [
    ".trellis/workflow.md",
    ".trellis/.version",
    ".trellis/scripts/task.py",
    ".trellis/scripts/task_record.py",
    ".claude/hooks/inject-workflow-state.py",
    ".codex/hooks/inject-workflow-state.py",
    ".pi/extensions/trellis/index.ts",
    ".pi/extensions/mini-trellis/index.ts",
  ].filter((rel) => fs.existsSync(path.join(paths.repoRoot, rel)));

  if (legacyMarkers.length > 0) {
    checks.push({
      name: "legacy",
      level: "warn",
      detail: `Legacy Trellis/mini-trellis artifacts found (${legacyMarkers.join(", ")}). Run \`trellis-zero migrate --dry-run\`.`,
    });
  }

  // 7. Host integrations & runtime observation
  const hostStatus = inspectAllHosts(paths.repoRoot);
  const manifest = loadManifest(paths);
  const activeHosts: string[] = [];

  for (const host of ["pi", "codex", "claude"] as const) {
    const st = hostStatus[host];
    if (!st.configured) continue;
    activeHosts.push(host);
    if (st.issues.length > 0) {
      checks.push({ name: `host.${host}`, level: "error", detail: st.issues.join("; ") });
    } else {
      checks.push({ name: `host.${host}`, level: "ok", detail: `${host} zero-Python integration registered.` });
    }
    const obs = readObservedHookStatus(paths, host);
    checks.push({
      name: `host.${host}.runtime`,
      level: obs ? "ok" : "unknown",
      detail: obs ?? "No SessionStart execution observed yet (start a real host session to verify).",
    });
  }

  if (activeHosts.length === 0) {
    checks.push({
      name: "hosts",
      level: "warn",
      detail: "No host adapters installed yet (CLI-only mode). Run `trellis-zero init --pi|--codex|--claude` to add hosts.",
    });
  } else if (!manifest) {
    checks.push({
      name: "manifest",
      level: "warn",
      detail: "Missing .trellis/.runtime/manifest.json; run `trellis-zero refresh --dry-run`.",
    });
  }

  const ok = checks.every((c) => c.level !== "error");
  return { ok, repoRoot: paths.repoRoot, hosts: activeHosts, checks };
}
