import fs from "node:fs";
import path from "node:path";
import { NotFoundError, PathSecurityError } from "../../core/errors.js";

export const TRELLIS_DIR = ".trellis";
export const RUNTIME_DIR = ".runtime";

export interface WorkspacePaths {
  repoRoot: string;
  trellisDir: string;
  configPath: string;
  projectPath: string;
  indexPath: string;
  specDir: string;
  researchDir: string;
  tasksDir: string;
  archiveDir: string;
  workspaceDir: string;
  runtimeDir: string;
  locksDir: string;
  lockPath: string;
  stateRevPath: string;
  sessionsDir: string;
  hooksStatusDir: string;
  manifestPath: string;
  developerPath: string;
  gitignorePath: string;
}

export function buildWorkspacePaths(repoRoot: string): WorkspacePaths {
  const resolvedRoot = path.resolve(repoRoot);
  const trellisDir = path.join(resolvedRoot, TRELLIS_DIR);
  const tasksDir = path.join(trellisDir, "tasks");
  const runtimeDir = path.join(trellisDir, RUNTIME_DIR);
  const locksDir = path.join(runtimeDir, "locks");

  return {
    repoRoot: resolvedRoot,
    trellisDir,
    configPath: path.join(trellisDir, "config.json"),
    projectPath: path.join(trellisDir, "project.json"),
    indexPath: path.join(trellisDir, "index.md"),
    specDir: path.join(trellisDir, "spec"),
    researchDir: path.join(trellisDir, "research"),
    tasksDir,
    archiveDir: path.join(tasksDir, "archive"),
    workspaceDir: path.join(trellisDir, "workspace"),
    runtimeDir,
    locksDir,
    lockPath: path.join(locksDir, "write.lock"),
    stateRevPath: path.join(runtimeDir, "state-rev"),
    sessionsDir: path.join(runtimeDir, "sessions"),
    hooksStatusDir: path.join(runtimeDir, "hooks-status"),
    manifestPath: path.join(runtimeDir, "manifest.json"),
    developerPath: path.join(runtimeDir, "developer.json"),
    gitignorePath: path.join(trellisDir, ".gitignore"),
  };
}

function isRealDirectory(p: string): boolean {
  try {
    const st = fs.lstatSync(p);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

function hasGitBoundary(dir: string): boolean {
  try {
    fs.lstatSync(path.join(dir, ".git"));
    return true;
  } catch {
    return false;
  }
}

/**
 * Walk upward from `startDir` looking for an initialized `.trellis/` directory.
 * Stops at an independent `.git` boundary so child repos never silently write
 * into an unrelated parent workspace.
 */
export function findProjectRoot(startDir: string = process.cwd()): string | null {
  let current = path.resolve(startDir);
  while (true) {
    if (isRealDirectory(path.join(current, TRELLIS_DIR))) {
      return current;
    }
    if (hasGitBoundary(current)) {
      return null;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

export function requireProjectRoot(startDir: string = process.cwd()): WorkspacePaths {
  const root = findProjectRoot(startDir);
  if (!root) {
    throw new NotFoundError(
      "WORKSPACE_NOT_INITIALIZED",
      `No .trellis/ workspace found from ${path.resolve(startDir)}.`,
      { hint: "Run `trellis-zero init` in your project root first." },
    );
  }
  return buildWorkspacePaths(root);
}

function isPathInside(baseReal: string, candidateReal: string): boolean {
  const rel = path.relative(baseReal, candidateReal);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function resolveNearestReal(targetAbs: string): { existingReal: string; tailSegments: string[] } {
  const tail: string[] = [];
  let cursor = path.resolve(targetAbs);
  while (true) {
    try {
      const existingReal = fs.realpathSync(cursor);
      return { existingReal, tailSegments: tail.reverse() };
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        throw err;
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        throw new PathSecurityError("Unable to resolve filesystem root for target path.");
      }
      tail.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

function checkNoControlChars(raw: string): void {
  if (/[\x00-\x1f\x7f]/.test(raw)) {
    throw new PathSecurityError("Path contains forbidden control characters.");
  }
}

/**
 * Verify that every segment of `targetPath` resolves strictly inside `baseDir`
 * without path traversal (`..`) or symlink escape.
 */
export function assertWithinDirectory(baseDir: string, targetPath: string, label: string): string {
  checkNoControlChars(targetPath);

  let baseReal: string;
  try {
    const st = fs.lstatSync(baseDir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new PathSecurityError(`${label} root must be a real directory, not a symlink.`);
    }
    baseReal = fs.realpathSync(baseDir);
  } catch (err) {
    if (err instanceof PathSecurityError) throw err;
    throw new PathSecurityError(`${label} root does not exist or is unreadable.`);
  }

  const normalizedInput = targetPath.replaceAll("\\", "/");
  const segments = normalizedInput.split("/");
  if (segments.some((s) => s === "..")) {
    throw new PathSecurityError(`Path traversal ("..") is forbidden inside ${label}.`);
  }

  const candidateAbs = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(baseReal, targetPath);

  if (!isPathInside(baseReal, candidateAbs)) {
    throw new PathSecurityError(`Target path escapes ${label} boundary.`);
  }

  // Check every existing intermediate component for symlinks escaping baseReal
  const relFromBase = path.relative(baseReal, candidateAbs);
  if (relFromBase) {
    let walk = baseReal;
    for (const part of relFromBase.split(path.sep)) {
      walk = path.join(walk, part);
      try {
        const st = fs.lstatSync(walk);
        if (st.isSymbolicLink()) {
          throw new PathSecurityError(`Symlink component is forbidden inside ${label}.`);
        }
      } catch (err: unknown) {
        if (err instanceof PathSecurityError) throw err;
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ENOENT") break;
        throw err;
      }
    }
  }

  const { existingReal, tailSegments } = resolveNearestReal(candidateAbs);
  const resolvedFinal = path.join(existingReal, ...tailSegments);
  if (!isPathInside(baseReal, resolvedFinal)) {
    throw new PathSecurityError(`Resolved path escapes ${label} boundary via symlink.`);
  }

  return resolvedFinal;
}

export function assertWithinTrellis(trellisDir: string, targetPath: string): string {
  return assertWithinDirectory(trellisDir, targetPath, ".trellis/");
}

export function assertWithinRepo(repoRoot: string, targetPath: string): string {
  return assertWithinDirectory(repoRoot, targetPath, "repository");
}

export function toPosixRel(fromDir: string, targetAbs: string): string {
  return path.relative(fromDir, targetAbs).split(path.sep).join("/");
}
