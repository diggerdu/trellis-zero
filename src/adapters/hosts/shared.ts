import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parse as parseJsonc, type ParseError } from "jsonc-parser";
import { ValidationError } from "../../core/errors.js";
import { type ManagedManifest, manifestSchema } from "../../core/schema/session.js";
import { atomicWriteFileSync, atomicWriteTrellisFileSync } from "../../infrastructure/fs/atomic.js";
import { assertWithinRepo, type WorkspacePaths } from "../../infrastructure/fs/root.js";
import {
  LEGACY_TRELLIS_END,
  LEGACY_TRELLIS_START,
  MANAGED_BLOCK_END,
  MANAGED_BLOCK_START,
} from "../../templates/index.js";

export type HostId = "pi" | "codex" | "claude";
export const SUPPORTED_HOSTS: readonly HostId[] = ["pi", "codex", "claude"] as const;

export const TOOL_VERSION = "0.1.0";

export function sha256(content: string): string {
  return crypto.createHash("sha256").update(content, "utf8").digest("hex");
}

export function loadManifest(paths: WorkspacePaths): ManagedManifest | null {
  if (!fs.existsSync(paths.manifestPath)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(paths.manifestPath, "utf8"));
    const parsed = manifestSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function saveManifest(paths: WorkspacePaths, manifest: ManagedManifest): void {
  const parsed = manifestSchema.parse(manifest);
  atomicWriteTrellisFileSync(
    paths.trellisDir,
    paths.manifestPath,
    `${JSON.stringify(parsed, null, 2)}\n`,
  );
}

/**
 * Safely parse a JSON or JSONC host config file. Refuses to proceed if file
 * exists and is syntactically malformed or not a JSON object.
 */
export function readHostJsonObject(absPath: string, relLabel: string): Record<string, unknown> {
  if (!fs.existsSync(absPath)) return {};
  const raw = fs.readFileSync(absPath, "utf8");
  if (!raw.trim()) return {};
  const errors: ParseError[] = [];
  const parsed = parseJsonc(raw, errors, { allowTrailingComma: true });
  if (errors.length > 0 || !parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ValidationError(
      `Malformed JSON in ${relLabel}; refusing to modify host settings.`,
      {
        field: relLabel,
        hint: "Fix the JSON syntax manually before running trellis-zero init/refresh/migrate.",
      },
      "INVALID_HOST_CONFIG",
    );
  }
  return parsed as Record<string, unknown>;
}

export function mergeManagedMarkdownBlock(
  existing: string | null,
  block: string,
  options: { replaceLegacyTrellis?: boolean } = {},
): string {
  if (!existing || !existing.trim()) {
    return `${block}\n`;
  }

  const startIdx = existing.indexOf(MANAGED_BLOCK_START);
  const endIdx = existing.indexOf(MANAGED_BLOCK_END);
  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    const before = existing.slice(0, startIdx);
    const after = existing.slice(endIdx + MANAGED_BLOCK_END.length);
    return `${before}${block}${after}`;
  }

  if (options.replaceLegacyTrellis) {
    const lStart = existing.indexOf(LEGACY_TRELLIS_START);
    const lEnd = existing.indexOf(LEGACY_TRELLIS_END);
    if (lStart !== -1 && lEnd !== -1 && lEnd > lStart) {
      const before = existing.slice(0, lStart);
      const after = existing.slice(lEnd + LEGACY_TRELLIS_END.length);
      return `${before}${block}${after}`;
    }
  }

  return `${existing.trimEnd()}\n\n${block}\n`;
}

export function removeManagedMarkdownBlock(existing: string): string | null {
  const startIdx = existing.indexOf(MANAGED_BLOCK_START);
  const endIdx = existing.indexOf(MANAGED_BLOCK_END);
  if (startIdx === -1 || endIdx === -1 || endIdx <= startIdx) {
    return existing;
  }
  const before = existing.slice(0, startIdx).trimEnd();
  const after = existing.slice(endIdx + MANAGED_BLOCK_END.length).trimStart();
  const joined = [before, after].filter(Boolean).join("\n\n");
  return joined ? `${joined}\n` : null;
}

export interface FilePlanItem {
  relPath: string;
  action: "create" | "update" | "unchanged" | "conflict";
  content: string;
}

export function planManagedFiles(
  repoRoot: string,
  desired: ReadonlyMap<string, string>,
  manifest: ManagedManifest | null,
  force = false,
): FilePlanItem[] {
  const plan: FilePlanItem[] = [];
  for (const [relPath, content] of [...desired.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const absPath = assertWithinRepo(repoRoot, relPath);
    if (!fs.existsSync(absPath)) {
      plan.push({ relPath, action: "create", content });
      continue;
    }
    const cur = fs.readFileSync(absPath, "utf8");
    const curHash = sha256(cur);
    const desiredHash = sha256(content);
    if (curHash === desiredHash) {
      plan.push({ relPath, action: "unchanged", content });
      continue;
    }
    const trackedHash = manifest?.files[relPath];
    if (force || (trackedHash && trackedHash === curHash)) {
      plan.push({ relPath, action: "update", content });
    } else {
      plan.push({ relPath, action: "conflict", content });
    }
  }
  return plan;
}

export function applyManagedFilePlan(
  repoRoot: string,
  plan: readonly FilePlanItem[],
  manifestFiles: Record<string, string>,
): { written: string[]; conflicts: string[]; unchanged: string[] } {
  const written: string[] = [];
  const conflicts: string[] = [];
  const unchanged: string[] = [];

  for (const item of plan) {
    if (item.action === "unchanged") {
      unchanged.push(item.relPath);
      manifestFiles[item.relPath] = sha256(item.content);
      continue;
    }
    if (item.action === "conflict") {
      conflicts.push(item.relPath);
      continue;
    }
    const absPath = assertWithinRepo(repoRoot, item.relPath);
    atomicWriteFileSync(absPath, item.content);
    manifestFiles[item.relPath] = sha256(item.content);
    written.push(item.relPath);
  }
  return { written, conflicts, unchanged };
}

export function isTrellisZeroHookCommand(cmd: unknown): boolean {
  if (typeof cmd !== "string") return false;
  return /\btrellis-zero\s+hook\s+session-start\b/.test(cmd);
}

export function isDejaAutoInjectCommand(cmd: unknown): boolean {
  if (typeof cmd !== "string") return false;
  return /\bdeja\s+hook\b|\bdeja-vu\b/i.test(cmd);
}

export function detectDejaAutoInjectConflicts(repoRoot: string): string[] {
  const conflicts: string[] = [];
  const checkHooksJson = (relPath: string): void => {
    const abs = path.join(repoRoot, relPath);
    if (!fs.existsSync(abs)) return;
    try {
      const obj = readHostJsonObject(abs, relPath);
      const serialized = JSON.stringify(obj.hooks ?? {});
      if (/\bdeja\s+hook\b/i.test(serialized)) {
        conflicts.push(
          `${relPath} contains a deja-vu auto-inject hook alongside trellis-zero; disable deja auto-hooks (e.g. DEJA_HOOKS=off) to avoid duplicate startup injection.`,
        );
      }
    } catch {
      // Reported separately as config error in doctor
    }
  };

  checkHooksJson(".claude/settings.json");
  checkHooksJson(".codex/hooks.json");

  const piSettings = path.join(repoRoot, ".pi/settings.json");
  if (fs.existsSync(piSettings)) {
    try {
      const obj = readHostJsonObject(piSettings, ".pi/settings.json");
      const exts = Array.isArray(obj.extensions) ? obj.extensions : [];
      if (exts.some((e) => typeof e === "string" && /deja/i.test(e))) {
        conflicts.push(
          ".pi/settings.json loads a deja-vu extension alongside trellis-zero; keep deja in CLI-only mode to avoid duplicate context injection.",
        );
      }
    } catch {
      // ignore
    }
  }

  return conflicts;
}
