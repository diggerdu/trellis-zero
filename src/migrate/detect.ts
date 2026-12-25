import fs from "node:fs";
import path from "node:path";
import type { HostId } from "../adapters/hosts/shared.js";
import { TASK_ID_REGEX } from "../core/schema/task.js";
import { toPosixRel, type WorkspacePaths } from "../infrastructure/fs/root.js";

export interface LegacyTaskSource {
  kind: "trellis-task" | "mini-work-dir" | "mini-work-file";
  absPath: string;
  relPath: string;
  dirName: string;
  archived: boolean;
  archiveMonth?: string;
}

export interface LegacyDetection {
  detectedKinds: Array<"trellis" | "mini-trellis">;
  detectedHosts: HostId[];
  legacyTasks: LegacyTaskSource[];
  legacyFilesToRemove: string[];
  preservedKnowledgeDirs: string[];
}

const KNOWN_LEGACY_REMOVALS = [
  ".trellis/workflow.md",
  ".trellis/.version",
  ".trellis/.developer",
  ".trellis/config.yaml",
  ".trellis/scripts",
  ".trellis/.template-hashes.json",
  ".trellis/.mini-trellis-manifest.json",
  ".claude/hooks/session-start.py",
  ".claude/hooks/inject-workflow-state.py",
  ".claude/hooks/inject-subagent-context.py",
  ".claude/hooks/inject-shell-session-context.py",
  ".claude/hooks/statusline.py",
  ".claude/agents/trellis-research.md",
  ".claude/agents/trellis-implement.md",
  ".claude/agents/trellis-check.md",
  ".claude/commands/trellis",
  ".claude/commands/mini-trellis",
  ".codex/hooks/session-start.py",
  ".codex/hooks/inject-workflow-state.py",
  ".codex/hooks/inject-subagent-context.py",
  ".codex/hooks/inject-shell-session-context.py",
  ".codex/agents/trellis-research.toml",
  ".codex/agents/trellis-implement.toml",
  ".codex/agents/trellis-check.toml",
  ".pi/extensions/trellis",
  ".pi/extensions/mini-trellis",
  ".pi/agents/trellis-research.md",
  ".pi/agents/trellis-implement.md",
  ".pi/agents/trellis-check.md",
  ".pi/prompts/mini-trellis-remember.md",
];

const KNOWN_LEGACY_SKILL_NAMES = [
  "trellis-before-dev",
  "trellis-brainstorm",
  "trellis-break-loop",
  "trellis-channel",
  "trellis-check",
  "trellis-continue",
  "trellis-finish-work",
  "trellis-meta",
  "trellis-session-insight",
  "trellis-spec-bootstrap",
  "trellis-spec-bootstarp",
  "trellis-start",
  "trellis-update-spec",
  "mini-trellis-plan",
  "mini-trellis-remember",
  "mini-trellis-session-insight",
  "mini-trellis-task",
  "mini-trellis-update-spec",
];

function isAlreadyTrellisZeroTaskDir(dirAbs: string, dirName: string): boolean {
  const m = /^(t-[0-9a-f]{6})-/.exec(dirName);
  if (!m) return false;
  const jsonPath = path.join(dirAbs, "task.json");
  if (!fs.existsSync(jsonPath)) return false;
  try {
    const raw = JSON.parse(fs.readFileSync(jsonPath, "utf8")) as {
      schema_version?: unknown;
      id?: unknown;
    };
    return raw.schema_version === 1 && typeof raw.id === "string" && TASK_ID_REGEX.test(raw.id);
  } catch {
    return false;
  }
}

function scanLegacyTrellisTasks(
  repoRoot: string,
  dirAbs: string,
  archived: boolean,
  archiveMonth: string | undefined,
  out: LegacyTaskSource[],
): void {
  if (!fs.existsSync(dirAbs)) return;
  for (const entry of fs.readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.isSymbolicLink() || !entry.isDirectory() || entry.name.startsWith(".")) continue;
    if (!archived && entry.name === "archive") continue;
    const full = path.join(dirAbs, entry.name);
    if (isAlreadyTrellisZeroTaskDir(full, entry.name)) continue;
    if (fs.existsSync(path.join(full, "task.json")) || fs.existsSync(path.join(full, "prd.md"))) {
      out.push({
        kind: "trellis-task",
        absPath: full,
        relPath: toPosixRel(repoRoot, full),
        dirName: entry.name,
        archived,
        archiveMonth,
      });
    }
  }
}

export function detectLegacyArtifacts(paths: WorkspacePaths): LegacyDetection {
  const kinds = new Set<"trellis" | "mini-trellis">();
  const hosts = new Set<HostId>();
  const legacyTasks: LegacyTaskSource[] = [];
  const legacyFilesToRemove: string[] = [];

  if (
    fs.existsSync(path.join(paths.trellisDir, "workflow.md")) ||
    fs.existsSync(path.join(paths.trellisDir, ".version")) ||
    fs.existsSync(path.join(paths.trellisDir, "scripts", "task.py"))
  ) {
    kinds.add("trellis");
  }

  const workDir = path.join(paths.trellisDir, "work");
  if (
    fs.existsSync(workDir) ||
    fs.existsSync(path.join(paths.trellisDir, "scripts", "task_record.py")) ||
    fs.existsSync(path.join(paths.repoRoot, ".pi", "extensions", "mini-trellis"))
  ) {
    kinds.add("mini-trellis");
  }

  // Detect previously wired hosts
  if (
    fs.existsSync(path.join(paths.repoRoot, ".pi", "extensions", "trellis")) ||
    fs.existsSync(path.join(paths.repoRoot, ".pi", "extensions", "mini-trellis")) ||
    fs.existsSync(path.join(paths.repoRoot, ".pi", "settings.json"))
  ) {
    hosts.add("pi");
  }
  if (
    fs.existsSync(path.join(paths.repoRoot, ".codex", "hooks.json")) ||
    fs.existsSync(path.join(paths.repoRoot, ".codex", "config.toml"))
  ) {
    hosts.add("codex");
  }
  if (
    fs.existsSync(path.join(paths.repoRoot, ".claude", "settings.json")) ||
    fs.existsSync(path.join(paths.repoRoot, ".claude", "hooks"))
  ) {
    hosts.add("claude");
  }

  // Collect legacy Trellis active & archived tasks
  scanLegacyTrellisTasks(paths.repoRoot, paths.tasksDir, false, undefined, legacyTasks);
  if (fs.existsSync(paths.archiveDir)) {
    for (const entry of fs.readdirSync(paths.archiveDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isSymbolicLink() || !entry.isDirectory() || entry.name.startsWith(".")) continue;
      const sub = path.join(paths.archiveDir, entry.name);
      if (fs.existsSync(path.join(sub, "task.json")) || fs.existsSync(path.join(sub, "prd.md"))) {
        if (!isAlreadyTrellisZeroTaskDir(sub, entry.name)) {
          legacyTasks.push({
            kind: "trellis-task",
            absPath: sub,
            relPath: toPosixRel(paths.repoRoot, sub),
            dirName: entry.name,
            archived: true,
          });
        }
      } else {
        scanLegacyTrellisTasks(paths.repoRoot, sub, true, entry.name, legacyTasks);
      }
    }
  }

  // Collect mini-trellis .trellis/work/ tasks
  if (fs.existsSync(workDir)) {
    for (const entry of fs.readdirSync(workDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isSymbolicLink() || entry.name.startsWith(".")) continue;
      const full = path.join(workDir, entry.name);
      if (entry.isDirectory() && fs.existsSync(path.join(full, "task_plan.md"))) {
        legacyTasks.push({
          kind: "mini-work-dir",
          absPath: full,
          relPath: toPosixRel(paths.repoRoot, full),
          dirName: entry.name,
          archived: false,
        });
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
        legacyTasks.push({
          kind: "mini-work-file",
          absPath: full,
          relPath: toPosixRel(paths.repoRoot, full),
          dirName: entry.name.replace(/\.md$/i, ""),
          archived: false,
        });
      }
    }
  }

  // Collect known legacy files/dirs to remove
  for (const rel of KNOWN_LEGACY_REMOVALS) {
    if (fs.existsSync(path.join(paths.repoRoot, rel))) {
      legacyFilesToRemove.push(rel);
    }
  }
  for (const skillBase of [".agents/skills", ".claude/skills", ".pi/skills", ".codex/skills"]) {
    for (const skillName of KNOWN_LEGACY_SKILL_NAMES) {
      const rel = `${skillBase}/${skillName}`;
      if (fs.existsSync(path.join(paths.repoRoot, rel))) {
        legacyFilesToRemove.push(rel);
      }
    }
  }

  const preservedKnowledgeDirs = [".trellis/spec", ".trellis/research", ".trellis/workspace"].filter((rel) =>
    fs.existsSync(path.join(paths.repoRoot, rel)),
  );

  return {
    detectedKinds: [...kinds],
    detectedHosts: [...hosts],
    legacyTasks,
    legacyFilesToRemove: Array.from(new Set(legacyFilesToRemove)).sort(),
    preservedKnowledgeDirs,
  };
}
