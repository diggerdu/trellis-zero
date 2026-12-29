import fs from "node:fs";
import path from "node:path";
import { assertWithinRepo, toPosixRel, type WorkspacePaths } from "../../infrastructure/fs/root.js";

const MAX_INDEX_BYTES = 65_536;
const SKIP_DIRS = new Set([
  "node_modules",
  "vendor",
  "dist",
  "build",
  "coverage",
  "out",
  "venv",
  "__pycache__",
  ".git",
]);

export interface CatalogEntry {
  path: string;
  reason: string;
}

export interface KnowledgeCatalogResult {
  entries: CatalogEntry[];
  notices: string[];
  truncated: boolean;
  text: string;
}

function isValidCatalogTarget(repoRoot: string, rawTarget: string): string | null {
  const cleaned = rawTarget.trim();
  if (!cleaned || path.isAbsolute(cleaned) || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(cleaned)) {
    return null;
  }
  const normalized = cleaned.replaceAll("\\", "/");
  if (normalized.split("/").some((s) => s === "..")) return null;
  const ext = path.extname(normalized).toLowerCase();
  if (ext !== ".md" && ext !== ".mdx") return null;

  try {
    const safeAbs = assertWithinRepo(repoRoot, normalized);
    const st = fs.lstatSync(safeAbs);
    if (!st.isFile() || st.isSymbolicLink()) return null;

    const relPosix = toPosixRel(repoRoot, safeAbs);
    const parts = relPosix.split("/");
    const lowerParts = parts.map((p) => p.toLowerCase());

    if (
      lowerParts.length >= 3 &&
      lowerParts[0] === ".trellis" &&
      (lowerParts[1] === "spec" || lowerParts[1] === "research" || lowerParts[1] === "tasks")
    ) {
      return relPosix;
    }

    for (let i = 0; i < parts.length; i++) {
      const lp = lowerParts[i]!;
      if (lp === "docs" || lp === "doc" || (i === parts.length - 1 && (lp.startsWith("readme") || lp === "agents.md" || lp === "claude.md"))) {
        return relPosix;
      }
      if (parts[i]!.startsWith(".") || SKIP_DIRS.has(lp)) {
        return null;
      }
    }
    return null;
  } catch {
    return null;
  }
}

const indexHeader = `# Knowledge Catalog

Add concise links for documents that agents should discover at session start (one per line):

`;
const readmeBullet = "- `README.md` — Project overview and quick start";

export function renderDefaultIndexMd(repoRoot: string): string {
  const example = isValidCatalogTarget(repoRoot, "README.md") ? readmeBullet : `<!-- ${readmeBullet} -->`;
  return `${indexHeader}${example}\n`;
}

function parseBulletEntry(body: string): { target: string; reason: string } | null {
  const linkMatch = /^\[([^\]]+)\]\((.+)\)$/.exec(body);
  if (linkMatch) {
    const reason = linkMatch[1]!.trim();
    let target = linkMatch[2]!.trim();
    if (target.startsWith("<") && target.endsWith(">")) {
      target = target.slice(1, -1);
    }
    const rawPath = target.split(/[?#]/, 1)[0] ?? "";
    if (/%(?![0-9a-fA-F]{2})/.test(rawPath)) return null;
    try {
      target = decodeURIComponent(rawPath);
    } catch {
      return null;
    }
    return reason && target ? { target, reason } : null;
  }

  const pairMatch = /^`?(.+?\.mdx?)`?\s+[—-]\s+(.+)$/i.exec(body);
  if (pairMatch) {
    return { target: pairMatch[1]!.trim(), reason: pairMatch[2]!.trim() };
  }

  return null;
}

function discoverFallbackSpecIndexes(paths: WorkspacePaths): CatalogEntry[] {
  const results: CatalogEntry[] = [];
  if (!fs.existsSync(paths.specDir)) return results;

  const rootIndex = path.join(paths.specDir, "index.md");
  if (fs.existsSync(rootIndex)) {
    results.push({ path: ".trellis/spec/index.md", reason: "Project spec index" });
  }

  try {
    const entries = fs.readdirSync(paths.specDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const d of entries) {
      if (!d.isDirectory() || d.isSymbolicLink() || d.name.startsWith(".")) continue;
      const idx = path.join(paths.specDir, d.name, "index.md");
      if (fs.existsSync(idx)) {
        results.push({
          path: `.trellis/spec/${d.name}/index.md`,
          reason: `${d.name} guidelines index`,
        });
      }
    }
  } catch {
    // ignore
  }
  return results;
}

export function buildKnowledgeCatalog(
  paths: WorkspacePaths,
  maxChars = 600,
): KnowledgeCatalogResult {
  const entries: CatalogEntry[] = [];
  const notices: string[] = [];
  let partialIndex = false;

  if (fs.existsSync(paths.indexPath)) {
    try {
      const safeIndex = assertWithinRepo(paths.repoRoot, ".trellis/index.md");
      const fd = fs.openSync(safeIndex, "r");
      let raw = "";
      try {
        const buf = Buffer.alloc(MAX_INDEX_BYTES + 1);
        const bytesRead = fs.readSync(fd, buf, 0, MAX_INDEX_BYTES + 1, 0);
        partialIndex = bytesRead > MAX_INDEX_BYTES;
        raw = buf.subarray(0, Math.min(bytesRead, MAX_INDEX_BYTES)).toString("utf8");
        if (partialIndex) {
          const lastNl = raw.lastIndexOf("\n");
          if (lastNl > 0) raw = raw.slice(0, lastNl);
        }
      } finally {
        fs.closeSync(fd);
      }

      const legacySeed = !partialIndex && raw === indexHeader + readmeBullet + "\n";
      const invalidLines: number[] = [];
      const lines = raw.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!.trim();
        const bullet = /^[-*+]\s+(.+)$/.exec(line);
        if (!bullet) continue;
        const parsed = parseBulletEntry(bullet[1]!.trim());
        if (!parsed) {
          invalidLines.push(i + 1);
          continue;
        }
        const validPath = isValidCatalogTarget(paths.repoRoot, parsed.target);
        if (!validPath) {
          // Older workspaces seeded this exact file even without a README. Never rewrite user Markdown.
          if (legacySeed && !fs.existsSync(path.join(paths.repoRoot, "README.md"))) continue;
          invalidLines.push(i + 1);
          continue;
        }
        entries.push({ path: validPath, reason: parsed.reason });
      }
      if (invalidLines.length > 0) {
        const sample = invalidLines.slice(0, 3).join(", ");
        const suffix = invalidLines.length > 3 ? ", …" : "";
        notices.push(`Skipped ${invalidLines.length} invalid entry(ies) in .trellis/index.md (lines ${sample}${suffix}).`);
      }
    } catch {
      notices.push("Could not read .trellis/index.md.");
    }
  }

  const finalEntries = entries.length > 0 ? entries : discoverFallbackSpecIndexes(paths);
  const rows = finalEntries.map((e) => `- ${e.path} — ${e.reason}`);
  const moreLine = entries.length > 0 || partialIndex
    ? "More entries: open .trellis/index.md"
    : "More spec indexes: .trellis/spec/";

  const fullText = [...rows, ...notices].join("\n");
  if (!partialIndex && fullText.length <= maxChars) {
    return { entries: finalEntries, notices, truncated: false, text: fullText };
  }

  const footer = [...notices, moreLine];
  let used = footer.join("\n").length;
  const visible: string[] = [];
  for (const row of rows) {
    const nextUsed = used + (visible.length === 0 && used === 0 ? 0 : 1) + row.length;
    if (nextUsed > maxChars) break;
    used = nextUsed;
    visible.push(row);
  }

  return {
    entries: finalEntries.slice(0, visible.length),
    notices,
    truncated: true,
    text: [...visible, ...footer].join("\n"),
  };
}
