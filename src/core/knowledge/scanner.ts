import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { assertWithinRepo, toPosixRel, type WorkspacePaths } from "../../infrastructure/fs/root.js";

export interface ScanLimits {
  maxFiles: number;
  maxFileBytes: number;
  maxDepth: number;
  timeoutMs: number;
}

export const DEFAULT_SCAN_LIMITS: Readonly<ScanLimits> = Object.freeze({
  maxFiles: 1000,
  maxFileBytes: 256 * 1024,
  maxDepth: 8,
  timeoutMs: 2000,
});

export interface ScannedDoc {
  relPath: string;
  absPath: string;
  content: string;
  sizeBytes: number;
  sourceClass: "spec" | "research" | "workspace" | "task_doc" | "repo_doc";
  isArchived: boolean;
  isLegacy: boolean;
}

export interface ScanResult {
  docs: ScannedDoc[];
  incomplete: boolean;
  warnings: string[];
}

const SKIP_DIRS = new Set([
  ".git",
  ".runtime",
  "node_modules",
  "dist",
  "build",
  "coverage",
  "out",
  "vendor",
  "venv",
  ".venv",
  "__pycache__",
  "target",
]);

function checkGitIgnoredBatch(repoRoot: string, relPaths: string[]): Set<string> {
  if (relPaths.length === 0) return new Set();
  try {
    const out = execFileSync("git", ["check-ignore", "--stdin", "-z"], {
      cwd: repoRoot,
      input: `${relPaths.join("\0")}\0`,
      encoding: "utf8",
      timeout: 1000,
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
    });
    return new Set(out.split("\0").filter(Boolean));
  } catch (err: unknown) {
    // git check-ignore exits 1 when no files are ignored, or 128 outside a git repo
    const execErr = err as { status?: number; stdout?: string | Buffer };
    if (execErr.status === 1) return new Set();
    if (execErr.stdout) {
      return new Set(execErr.stdout.toString("utf8").split("\0").filter(Boolean));
    }
    return new Set();
  }
}

function classifyDoc(relPath: string): Pick<ScannedDoc, "sourceClass" | "isArchived" | "isLegacy"> {
  const lower = relPath.toLowerCase();
  const isArchived = lower.includes("/archive/");
  const isLegacy = lower.includes("/legacy/");
  if (lower.startsWith(".trellis/spec/")) return { sourceClass: "spec", isArchived, isLegacy };
  if (lower.startsWith(".trellis/research/")) return { sourceClass: "research", isArchived, isLegacy };
  if (lower.startsWith(".trellis/workspace/")) return { sourceClass: "workspace", isArchived, isLegacy };
  if (lower.startsWith(".trellis/tasks/")) return { sourceClass: "task_doc", isArchived, isLegacy };
  return { sourceClass: "repo_doc", isArchived, isLegacy };
}

export function scanRepositoryKnowledge(
  paths: WorkspacePaths,
  limits: Partial<ScanLimits> = {},
): ScanResult {
  const eff: ScanLimits = { ...DEFAULT_SCAN_LIMITS, ...limits };
  const deadline = Date.now() + eff.timeoutMs;
  const warnings: string[] = [];
  let incomplete = false;

  const candidatePaths: Array<{ relPath: string; absPath: string; honorGitignore: boolean }> = [];
  const seen = new Set<string>();

  const addCandidate = (absPath: string, honorGitignore: boolean): void => {
    try {
      const safeAbs = assertWithinRepo(paths.repoRoot, absPath);
      const rel = toPosixRel(paths.repoRoot, safeAbs);
      if (seen.has(rel)) return;
      seen.add(rel);
      candidatePaths.push({ relPath: rel, absPath: safeAbs, honorGitignore });
    } catch {
      // Skip symlinks or out-of-repo files safely
    }
  };

  const walkDir = (dirAbs: string, depth: number, honorGitignore: boolean): void => {
    if (Date.now() > deadline) {
      incomplete = true;
      return;
    }
    if (candidatePaths.length >= eff.maxFiles) {
      incomplete = true;
      return;
    }
    if (depth > eff.maxDepth) {
      incomplete = true;
      return;
    }
    if (!fs.existsSync(dirAbs)) return;

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
      );
    } catch {
      return;
    }

    for (const entry of entries) {
      if (Date.now() > deadline || candidatePaths.length >= eff.maxFiles) {
        incomplete = true;
        return;
      }
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dirAbs, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name) || entry.name.startsWith(".")) continue;
        walkDir(full, depth + 1, honorGitignore);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (ext === ".md" || ext === ".mdx") {
          addCandidate(full, honorGitignore);
        }
      }
    }
  };

  // 1. .trellis knowledge roots (not excluded by .gitignore)
  walkDir(paths.specDir, 0, false);
  walkDir(paths.researchDir, 0, false);
  walkDir(paths.workspaceDir, 0, false);
  walkDir(paths.tasksDir, 0, false);

  // 2. Repo root docs (README*.md, AGENTS.md, CLAUDE.md)
  try {
    for (const entry of fs.readdirSync(paths.repoRoot, { withFileTypes: true })) {
      if (!entry.isFile() || entry.isSymbolicLink()) continue;
      const lower = entry.name.toLowerCase();
      if (
        (lower.startsWith("readme") && (lower.endsWith(".md") || lower.endsWith(".mdx"))) ||
        lower === "agents.md" ||
        lower === "claude.md"
      ) {
        addCandidate(path.join(paths.repoRoot, entry.name), true);
      }
    }
  } catch {
    // ignore
  }

  // 3. docs/ and doc/ directories (honor .gitignore)
  walkDir(path.join(paths.repoRoot, "docs"), 0, true);
  walkDir(path.join(paths.repoRoot, "doc"), 0, true);

  if (incomplete) {
    warnings.push("doc-search-incomplete: repository scan hit file, depth, or time limit.");
  }

  // Batch gitignore check for non-.trellis files
  const gitCheckTargets = candidatePaths
    .filter((c) => c.honorGitignore)
    .map((c) => c.relPath);
  const ignored = checkGitIgnoredBatch(paths.repoRoot, gitCheckTargets);

  const docs: ScannedDoc[] = [];
  for (const c of candidatePaths) {
    if (c.honorGitignore && ignored.has(c.relPath)) continue;
    try {
      const st = fs.lstatSync(c.absPath);
      if (!st.isFile() || st.isSymbolicLink()) continue;
      if (st.size > eff.maxFileBytes) {
        incomplete = true;
        warnings.push(`skipped-large-doc: ${c.relPath} (${st.size} bytes > ${eff.maxFileBytes})`);
        continue;
      }
      const content = fs.readFileSync(c.absPath, "utf8");
      const meta = classifyDoc(c.relPath);
      docs.push({
        relPath: c.relPath,
        absPath: c.absPath,
        content,
        sizeBytes: st.size,
        ...meta,
      });
    } catch {
      incomplete = true;
      warnings.push(`unreadable-doc: ${c.relPath}`);
    }
  }

  return { docs, incomplete, warnings };
}
