import { execFileSync } from "node:child_process";

export interface GitSnapshot {
  isRepo: boolean;
  branch: string | null;
  dirtyCount: number;
  recentCommits: string[];
}

function runGit(repoRoot: string, args: string[], timeoutMs = 1000): string | null {
  try {
    return execFileSync("git", args, {
      cwd: repoRoot,
      encoding: "utf8",
      timeout: timeoutMs,
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
  } catch {
    return null;
  }
}

export function collectGitSnapshot(repoRoot: string): GitSnapshot {
  const inside = runGit(repoRoot, ["rev-parse", "--is-inside-work-tree"]);
  if (!inside || inside.trim() !== "true") {
    return { isRepo: false, branch: null, dirtyCount: 0, recentCommits: [] };
  }

  let branch = runGit(repoRoot, ["branch", "--show-current"])?.trim() || null;
  if (!branch) {
    const head = runGit(repoRoot, ["rev-parse", "--short", "HEAD"])?.trim();
    branch = head ? `detached@${head}` : "unborn";
  }

  const statusOut = runGit(repoRoot, ["status", "--porcelain"]);
  const dirtyCount = statusOut
    ? statusOut
        .split(/\r?\n/)
        .map((l) => l.trimEnd())
        .filter(Boolean).length
    : 0;

  const logOut = runGit(repoRoot, ["log", "-3", "--format=%h %s"]);
  const recentCommits = logOut
    ? logOut
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => (l.length > 90 ? `${l.slice(0, 89)}…` : l))
    : [];

  return {
    isRepo: true,
    branch,
    dirtyCount,
    recentCommits,
  };
}
