import fs from "node:fs";
import path from "node:path";
import { assertWithinRepo, toPosixRel } from "../../infrastructure/fs/root.js";

export interface DocLineage {
  superseded: boolean;
  supersededBy: string | null;
  resolvedSuccessor: string | null;
  lineageFault: "missing-target" | "out-of-scope" | "self" | "cycle" | null;
}

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

export function parseSupersededFrontmatter(content: string): {
  status: string | null;
  supersededBy: string | null;
} {
  const m = FRONTMATTER_RE.exec(content);
  if (!m) return { status: null, supersededBy: null };
  const block = m[1]!;
  let status: string | null = null;
  let supersededBy: string | null = null;

  for (const rawLine of block.split(/\r?\n/)) {
    // Only top-level YAML keys (no leading indent) count as document-level metadata
    if (/^\s/.test(rawLine)) continue;
    const kv = /^([a-zA-Z0-9_-]+)\s*:\s*(.+?)\s*$/.exec(rawLine);
    if (!kv) continue;
    const key = kv[1]!.toLowerCase();
    const val = kv[2]!.replace(/^["']|["']$/g, "").trim();
    if (key === "status") status = val.toLowerCase();
    if (key === "superseded_by") supersededBy = val;
  }

  return { status, supersededBy };
}

function resolveTargetRelative(
  repoRoot: string,
  fromRelPath: string,
  rawTarget: string,
): { relPath: string | null; fault: "missing-target" | "out-of-scope" | null } {
  const cleaned = rawTarget.replaceAll("\\", "/").trim();
  if (!cleaned || path.isAbsolute(cleaned) || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(cleaned)) {
    return { relPath: null, fault: "out-of-scope" };
  }

  // Try repo-root-relative first, then relative to the document's directory
  const candidates = [
    path.resolve(repoRoot, cleaned),
    path.resolve(repoRoot, path.dirname(fromRelPath), cleaned),
  ];

  for (const cand of candidates) {
    try {
      const safe = assertWithinRepo(repoRoot, cand);
      if (fs.existsSync(safe) && fs.lstatSync(safe).isFile()) {
        return { relPath: toPosixRel(repoRoot, safe), fault: null };
      }
    } catch {
      return { relPath: null, fault: "out-of-scope" };
    }
  }
  return { relPath: null, fault: "missing-target" };
}

export function resolveDocLineage(
  repoRoot: string,
  relPath: string,
  content: string,
  contentMap: ReadonlyMap<string, string>,
): DocLineage {
  const fm = parseSupersededFrontmatter(content);
  if (fm.status !== "superseded" && !fm.supersededBy) {
    return { superseded: false, supersededBy: null, resolvedSuccessor: null, lineageFault: null };
  }

  if (!fm.supersededBy) {
    return { superseded: true, supersededBy: null, resolvedSuccessor: null, lineageFault: "missing-target" };
  }

  const visited = new Set<string>([relPath]);
  let currentPath = relPath;
  let currentTarget: string | null = fm.supersededBy;
  let finalSuccessor: string | null = null;

  for (let hop = 0; hop < 8 && currentTarget; hop++) {
    const resolved = resolveTargetRelative(repoRoot, currentPath, currentTarget);
    if (resolved.fault || !resolved.relPath) {
      return {
        superseded: true,
        supersededBy: fm.supersededBy,
        resolvedSuccessor: finalSuccessor,
        lineageFault: resolved.fault ?? "missing-target",
      };
    }

    if (resolved.relPath === currentPath) {
      return {
        superseded: true,
        supersededBy: fm.supersededBy,
        resolvedSuccessor: null,
        lineageFault: "self",
      };
    }

    if (visited.has(resolved.relPath)) {
      return {
        superseded: true,
        supersededBy: fm.supersededBy,
        resolvedSuccessor: null,
        lineageFault: "cycle",
      };
    }

    visited.add(resolved.relPath);
    finalSuccessor = resolved.relPath;
    currentPath = resolved.relPath;

    let nextContent = contentMap.get(resolved.relPath);
    if (nextContent === undefined) {
      try {
        nextContent = fs.readFileSync(path.join(repoRoot, resolved.relPath), "utf8");
      } catch {
        break;
      }
    }
    const nextFm = parseSupersededFrontmatter(nextContent);
    currentTarget = nextFm.status === "superseded" || nextFm.supersededBy ? nextFm.supersededBy : null;
  }

  return {
    superseded: true,
    supersededBy: fm.supersededBy,
    resolvedSuccessor: finalSuccessor,
    lineageFault: null,
  };
}
