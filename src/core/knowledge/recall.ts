import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { CONTEXT_LIMITS } from "../schema/limits.js";
import { ValidationError } from "../errors.js";
import { assertWithinRepo, type WorkspacePaths } from "../../infrastructure/fs/root.js";
import { type DocLineage, resolveDocLineage } from "./lineage.js";
import { type ScannedDoc, scanRepositoryKnowledge } from "./scanner.js";
import { tokenizeText } from "./tokenizer.js";

export interface DocChunk {
  doc: ScannedDoc;
  headingPath: string;
  startLine: number;
  endLine: number;
  text: string;
  bodyText: string;
  tokens: string[];
  identifiers: Set<string>;
}

export interface RecallHit {
  ref: string;
  path: string;
  heading: string;
  start_line: number;
  end_line: number;
  score: number;
  strength: "strong" | "medium" | "weak";
  source_class: ScannedDoc["sourceClass"];
  archived: boolean;
  superseded: boolean;
  superseded_by: string | null;
  lineage_fault: DocLineage["lineageFault"];
  excerpt: string;
}

export interface RecallResult {
  query: string;
  hits: RecallHit[];
  incomplete: boolean;
  warnings: string[];
  truncated: boolean;
}

export interface ReadRefItem {
  ref: string;
  path: string;
  start_line: number;
  end_line: number;
  drifted: boolean;
  archived: boolean;
  superseded: boolean;
  superseded_by: string | null;
  lineage_fault: DocLineage["lineageFault"];
  content: string;
  truncated: boolean;
}

export interface ReadRefsResult {
  items: ReadRefItem[];
  warnings: string[];
}

function splitMarkdownIntoChunks(doc: ScannedDoc): DocChunk[] {
  const lines = doc.content.split(/\r?\n/);
  const chunks: DocChunk[] = [];
  const headingStack: Array<{ level: number; text: string }> = [];

  let startLine = 1;
  let currentHeading = path.basename(doc.relPath);
  let buf: string[] = [];

  const flush = (endLine: number): void => {
    const text = buf.join("\n").trim();
    if (!text) return;
    const bodyLines = buf.filter((l) => !/^#{1,6}\s+/.test(l.trim()));
    const bodyText = bodyLines.join("\n").trim();
    const tokenized = tokenizeText(text);
    chunks.push({
      doc,
      headingPath: currentHeading,
      startLine,
      endLine,
      text,
      bodyText,
      tokens: tokenized.terms,
      identifiers: tokenized.identifiers,
    });
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const h = /^(#{1,4})\s+(.+?)\s*#*\s*$/.exec(line);
    if (h) {
      if (buf.length > 0) {
        flush(i);
      }
      const level = h[1]!.length;
      const title = h[2]!.trim();
      while (headingStack.length > 0 && headingStack[headingStack.length - 1]!.level >= level) {
        headingStack.pop();
      }
      headingStack.push({ level, text: title });
      currentHeading = headingStack.map((x) => x.text).join(" > ");
      startLine = i + 1;
      buf = [line];
    } else {
      buf.push(line);
    }
  }
  if (buf.length > 0) {
    flush(lines.length);
  }

  return chunks;
}

function hashText(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex").slice(0, 8);
}

function makeRef(relPath: string, startLine: number, endLine: number, contentHash: string): string {
  return `doc:${relPath}:${startLine}-${endLine}:${contentHash}`;
}

export function parseDocRef(ref: string): {
  relPath: string;
  startLine: number;
  endLine: number;
  expectedHash: string;
} {
  const m = /^doc:(.+):(\d+)-(\d+):([0-9a-f]{8})$/.exec(ref.trim());
  if (!m) {
    throw new ValidationError(`Invalid document ref "${ref}".`, {
      field: "ref",
      hint: "Pass an exact ref returned by `trellis-zero recall`.",
    });
  }
  const startLine = Number(m[2]);
  const endLine = Number(m[3]);
  if (!Number.isInteger(startLine) || !Number.isInteger(endLine) || startLine < 1 || endLine < startLine) {
    throw new ValidationError(`Invalid line range in ref "${ref}".`, { field: "ref" });
  }
  return {
    relPath: m[1]!,
    startLine,
    endLine,
    expectedHash: m[4]!,
  };
}

function isLinkOnlyBody(bodyText: string): boolean {
  const nonEmpty = bodyText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (nonEmpty.length === 0) return true;
  return nonEmpty.every((l) => /^[-*+]\s+\[[^\]]+\]\([^)]+\)/.test(l));
}

export function recallRepositoryKnowledge(
  paths: WorkspacePaths,
  query: string,
  options: { limit?: number; maxChars?: number } = {},
): RecallResult {
  const cleanQuery = query.trim();
  if (!cleanQuery) {
    throw new ValidationError("Recall query cannot be empty.", { field: "query" });
  }

  const limit = Math.max(1, Math.min(options.limit ?? 3, 20));
  const maxChars = Math.max(400, Math.min(options.maxChars ?? CONTEXT_LIMITS.defaultRecallMaxChars, 12_000));

  const scan = scanRepositoryKnowledge(paths);
  const contentMap = new Map<string, string>(scan.docs.map((d) => [d.relPath, d.content]));
  const lineageMap = new Map<string, DocLineage>();
  for (const doc of scan.docs) {
    lineageMap.set(doc.relPath, resolveDocLineage(paths.repoRoot, doc.relPath, doc.content, contentMap));
  }

  const qTok = tokenizeText(cleanQuery);
  const uniqueQueryTerms = Array.from(new Set(qTok.terms));
  if (uniqueQueryTerms.length === 0) {
    return { query: cleanQuery, hits: [], incomplete: scan.incomplete, warnings: scan.warnings, truncated: false };
  }

  const chunks: DocChunk[] = [];
  for (const doc of scan.docs) {
    chunks.push(...splitMarkdownIntoChunks(doc));
  }
  if (chunks.length === 0) {
    return { query: cleanQuery, hits: [], incomplete: scan.incomplete, warnings: scan.warnings, truncated: false };
  }

  // BM25 stats across chunks
  const N = chunks.length;
  const df = new Map<string, number>();
  let totalLen = 0;

  const chunkTermFreqs: Array<Map<string, number>> = chunks.map((ch) => {
    totalLen += ch.tokens.length;
    const tf = new Map<string, number>();
    for (const tok of ch.tokens) {
      tf.set(tok, (tf.get(tok) ?? 0) + 1);
    }
    for (const term of tf.keys()) {
      df.set(term, (df.get(term) ?? 0) + 1);
    }
    return tf;
  });

  const avgdl = Math.max(1, totalLen / N);
  const k1 = 1.5;
  const b = 0.75;

  const scored: Array<{ chunk: DocChunk; score: number; coverage: number }> = [];
  for (let i = 0; i < chunks.length; i++) {
    const ch = chunks[i]!;
    const tf = chunkTermFreqs[i]!;
    const dl = ch.tokens.length;

    let bm25 = 0;
    let matchedTerms = 0;
    for (const qt of uniqueQueryTerms) {
      const f = tf.get(qt) ?? 0;
      if (f === 0) continue;
      matchedTerms++;
      const n = df.get(qt) ?? 0;
      const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
      bm25 += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * dl) / avgdl)));
    }
    if (bm25 <= 0) continue;

    // Exact identifier bonus (e.g. P0-3 does not falsely rank P0-30 above P0-3)
    for (const qId of qTok.identifiers) {
      if (ch.identifiers.has(qId)) {
        bm25 += 4.0;
      }
    }

    // Prefer substantive body prose over index/link-only chunks
    if (isLinkOnlyBody(ch.bodyText)) {
      bm25 *= 0.6;
    }

    // Source priority & freshness adjustments
    if (ch.doc.sourceClass === "spec") bm25 *= 1.25;
    else if (ch.doc.sourceClass === "research") bm25 *= 1.15;
    else if (ch.doc.sourceClass === "workspace") bm25 *= 0.85;

    if (ch.doc.isArchived) bm25 *= 0.55;
    if (ch.doc.isLegacy) bm25 *= 0.45;

    const lineage = lineageMap.get(ch.doc.relPath);
    if (lineage?.superseded) {
      bm25 *= 0.4;
    }

    scored.push({
      chunk: ch,
      score: bm25,
      coverage: matchedTerms / uniqueQueryTerms.length,
    });
  }

  scored.sort((a, b) => b.score - a.score || a.chunk.doc.relPath.localeCompare(b.chunk.doc.relPath));

  // If top hit is superseded and has a valid successor, boost or surface the successor first
  const seenDocs = new Set<string>();
  const selected: Array<{ chunk: DocChunk; score: number; coverage: number }> = [];

  for (const item of scored) {
    if (selected.length >= limit) break;
    const rel = item.chunk.doc.relPath;
    const lineage = lineageMap.get(rel);

    if (lineage?.superseded && lineage.resolvedSuccessor && !seenDocs.has(lineage.resolvedSuccessor)) {
      const succChunk = chunks.find((c) => c.doc.relPath === lineage.resolvedSuccessor);
      if (succChunk) {
        seenDocs.add(succChunk.doc.relPath);
        selected.push({ chunk: succChunk, score: item.score * 1.1, coverage: item.coverage });
        if (selected.length >= limit) break;
      }
    }

    if (seenDocs.has(rel)) continue;
    seenDocs.add(rel);
    selected.push(item);
  }

  const hits: RecallHit[] = [];
  let usedChars = 0;
  let truncated = false;
  const perHitBudget = Math.max(240, Math.floor((maxChars - selected.length * 140) / Math.max(1, selected.length)));

  for (const item of selected) {
    const ch = item.chunk;
    const lineage = lineageMap.get(ch.doc.relPath);
    const ref = makeRef(ch.doc.relPath, ch.startLine, ch.endLine, hashText(ch.doc.content));

    let excerpt = ch.text;
    const remaining = maxChars - usedChars - 140;
    const budget = Math.min(perHitBudget, Math.max(120, remaining));
    if (excerpt.length > budget) {
      excerpt = `${excerpt.slice(0, budget - 1).trimEnd()}…`;
      truncated = true;
    }

    const strength: RecallHit["strength"] =
      item.coverage >= 0.75 && item.score >= 3.0 ? "strong" : item.coverage >= 0.4 ? "medium" : "weak";

    hits.push({
      ref,
      path: ch.doc.relPath,
      heading: ch.headingPath,
      start_line: ch.startLine,
      end_line: ch.endLine,
      score: Math.round(item.score * 100) / 100,
      strength,
      source_class: ch.doc.sourceClass,
      archived: ch.doc.isArchived,
      superseded: Boolean(lineage?.superseded),
      superseded_by: lineage?.resolvedSuccessor ?? lineage?.supersededBy ?? null,
      lineage_fault: lineage?.lineageFault ?? null,
      excerpt,
    });

    usedChars += excerpt.length + 140;
    if (usedChars >= maxChars) {
      truncated = true;
      break;
    }
  }

  return {
    query: cleanQuery,
    hits,
    incomplete: scan.incomplete,
    warnings: scan.warnings,
    truncated,
  };
}

export function readDocumentRefs(
  paths: WorkspacePaths,
  refs: readonly string[],
  options: { maxChars?: number } = {},
): ReadRefsResult {
  if (refs.length === 0) {
    throw new ValidationError("Provide at least one ref from `trellis-zero recall`.", { field: "ref" });
  }
  const maxChars = Math.max(400, Math.min(options.maxChars ?? CONTEXT_LIMITS.defaultReadMaxChars, 16_000));
  const warnings: string[] = [];
  const items: ReadRefItem[] = [];
  let remaining = maxChars;

  for (const rawRef of refs) {
    const parsed = parseDocRef(rawRef);
    const safeAbs = assertWithinRepo(paths.repoRoot, parsed.relPath);
    if (!fs.existsSync(safeAbs) || !fs.lstatSync(safeAbs).isFile()) {
      warnings.push(`missing-source: ${parsed.relPath}`);
      continue;
    }
    const fullContent = fs.readFileSync(safeAbs, "utf8");
    const drifted = hashText(fullContent) !== parsed.expectedHash;
    if (drifted) {
      warnings.push(`source-drifted: ${parsed.relPath} changed since recall`);
    }

    const lineage = resolveDocLineage(
      paths.repoRoot,
      parsed.relPath,
      fullContent,
      new Map([[parsed.relPath, fullContent]]),
    );

    const lines = fullContent.split(/\r?\n/);
    const slice = lines.slice(parsed.startLine - 1, parsed.endLine).join("\n");
    let content = slice;
    let truncated = false;

    if (remaining <= 0) {
      content = "";
      truncated = true;
    } else if (content.length > remaining) {
      content = `${content.slice(0, Math.max(0, remaining - 1))}…`;
      truncated = true;
    }
    remaining = Math.max(0, remaining - content.length);

    items.push({
      ref: rawRef,
      path: parsed.relPath,
      start_line: parsed.startLine,
      end_line: Math.min(parsed.endLine, lines.length),
      drifted,
      archived: parsed.relPath.toLowerCase().includes("/archive/"),
      superseded: lineage.superseded,
      superseded_by: lineage.resolvedSuccessor ?? lineage.supersededBy,
      lineage_fault: lineage.lineageFault,
      content,
      truncated,
    });
  }

  return { items, warnings };
}
