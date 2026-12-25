import fs from "node:fs";
import path from "node:path";
import { atomicWriteFileSync } from "../../infrastructure/fs/atomic.js";
import { assertWithinRepo } from "../../infrastructure/fs/root.js";
import { getSkillTemplates } from "../../templates/index.js";
import { isTrellisZeroHookCommand, readHostJsonObject } from "./shared.js";

export const CODEX_HOOKS_REL = ".codex/hooks.json";
export const CODEX_CONFIG_REL = ".codex/config.toml";
export const CODEX_HOOK_CMD = "trellis-zero hook session-start --host codex";

const LEGACY_CODEX_SCRIPT_RE =
  /(?:\.codex\/hooks\/(?:session-start|inject-workflow-state|inject-subagent-context|statusline)\.py)/;

export function collectCodexManagedTemplates(): Map<string, string> {
  const files = new Map<string, string>();
  for (const skill of getSkillTemplates()) {
    files.set(`.agents/skills/${skill.name}/SKILL.md`, skill.content);
  }
  return files;
}

interface HookEntry {
  matcher?: string;
  hooks?: Array<{ type?: string; command?: string; timeout?: number }>;
}

function isLegacyCodexCommand(cmd: unknown): boolean {
  return typeof cmd === "string" && LEGACY_CODEX_SCRIPT_RE.test(cmd);
}

export function mergeCodexHooks(
  repoRoot: string,
  options: { removeLegacy?: boolean; dryRun?: boolean } = {},
): { changed: boolean; path: string } {
  const abs = assertWithinRepo(repoRoot, CODEX_HOOKS_REL);
  const existing = readHostJsonObject(abs, CODEX_HOOKS_REL);
  const next: Record<string, unknown> = { ...existing };
  const hooksObj: Record<string, unknown> =
    next.hooks && typeof next.hooks === "object" && !Array.isArray(next.hooks)
      ? { ...(next.hooks as Record<string, unknown>) }
      : {};

  if (options.removeLegacy) {
    for (const eventName of Object.keys(hooksObj)) {
      const list = hooksObj[eventName];
      if (!Array.isArray(list)) continue;
      const cleaned = (list as HookEntry[])
        .map((group) => {
          if (!group || typeof group !== "object" || !Array.isArray(group.hooks)) return group;
          const remaining = group.hooks.filter((h) => !isLegacyCodexCommand(h?.command));
          return remaining.length > 0 ? { ...group, hooks: remaining } : null;
        })
        .filter((g): g is HookEntry => g !== null);
      if (cleaned.length === 0) {
        delete hooksObj[eventName];
      } else {
        hooksObj[eventName] = cleaned;
      }
    }
  }

  const sessionStart = Array.isArray(hooksObj.SessionStart)
    ? ([...hooksObj.SessionStart] as HookEntry[])
    : [];

  const alreadyRegistered = sessionStart.some(
    (g) => Array.isArray(g?.hooks) && g.hooks.some((h) => isTrellisZeroHookCommand(h?.command)),
  );

  if (!alreadyRegistered) {
    sessionStart.push({
      hooks: [
        {
          type: "command",
          command: CODEX_HOOK_CMD,
          timeout: 15,
        },
      ],
    });
  }

  hooksObj.SessionStart = sessionStart;
  next.hooks = hooksObj;

  const beforeStr = fs.existsSync(abs) ? fs.readFileSync(abs, "utf8") : "";
  const afterStr = `${JSON.stringify(next, null, 2)}\n`;
  const changed = beforeStr !== afterStr;

  if (changed && !options.dryRun) {
    atomicWriteFileSync(abs, afterStr);
  }
  return { changed, path: CODEX_HOOKS_REL };
}

export function removeCodexHooksRegistration(
  repoRoot: string,
  dryRun = false,
): { changed: boolean; path: string } {
  const abs = assertWithinRepo(repoRoot, CODEX_HOOKS_REL);
  if (!fs.existsSync(abs)) return { changed: false, path: CODEX_HOOKS_REL };

  const existing = readHostJsonObject(abs, CODEX_HOOKS_REL);
  const hooksObj =
    existing.hooks && typeof existing.hooks === "object" && !Array.isArray(existing.hooks)
      ? { ...(existing.hooks as Record<string, unknown>) }
      : null;
  if (!hooksObj || !Array.isArray(hooksObj.SessionStart)) {
    return { changed: false, path: CODEX_HOOKS_REL };
  }

  let removed = false;
  const cleaned = (hooksObj.SessionStart as HookEntry[])
    .map((group) => {
      if (!group || typeof group !== "object" || !Array.isArray(group.hooks)) return group;
      const remaining = group.hooks.filter((h) => {
        if (isTrellisZeroHookCommand(h?.command)) {
          removed = true;
          return false;
        }
        return true;
      });
      return remaining.length > 0 ? { ...group, hooks: remaining } : null;
    })
    .filter((g): g is HookEntry => g !== null);

  if (!removed) return { changed: false, path: CODEX_HOOKS_REL };

  if (cleaned.length === 0) {
    delete hooksObj.SessionStart;
  } else {
    hooksObj.SessionStart = cleaned;
  }

  const next = { ...existing, hooks: hooksObj };
  if (!dryRun) {
    atomicWriteFileSync(abs, `${JSON.stringify(next, null, 2)}\n`);
  }
  return { changed: true, path: CODEX_HOOKS_REL };
}

/**
 * Safely ensure `project_doc_fallback_filenames` includes `"AGENTS.md"` in `.codex/config.toml`
 * without touching `[features]` or unrelated user tables.
 */
export function mergeCodexConfigToml(
  repoRoot: string,
  options: { removeLegacy?: boolean; dryRun?: boolean } = {},
): { changed: boolean; path: string } {
  const abs = assertWithinRepo(repoRoot, CODEX_CONFIG_REL);
  const before = fs.existsSync(abs) ? fs.readFileSync(abs, "utf8") : "";
  let content = before;

  if (options.removeLegacy && content) {
    // Strip legacy Trellis `[agents]\nmax_depth = 1` block if present cleanly
    content = content.replace(/^\[agents\]\r?\nmax_depth\s*=\s*1\r?\n?/gm, "");
  }

  const hasFallback = /^\s*project_doc_fallback_filenames\s*=/m.test(content);
  if (!hasFallback) {
    const header = `# Managed by trellis-zero — keep AGENTS.md as project instruction entry.\nproject_doc_fallback_filenames = ["AGENTS.md"]\n`;
    content = content.trim() ? `${header}\n${content.trimStart()}` : header;
  }

  const changed = content !== before;
  if (changed && !options.dryRun) {
    atomicWriteFileSync(abs, content);
  }
  return { changed, path: CODEX_CONFIG_REL };
}

export function checkCodexHostStatus(repoRoot: string): {
  configured: boolean;
  registered: boolean;
  issues: string[];
} {
  const issues: string[] = [];
  const hooksAbs = path.join(repoRoot, CODEX_HOOKS_REL);
  let registered = false;

  if (fs.existsSync(hooksAbs)) {
    try {
      const obj = readHostJsonObject(hooksAbs, CODEX_HOOKS_REL);
      const ss =
        obj.hooks && typeof obj.hooks === "object" && !Array.isArray(obj.hooks)
          ? (obj.hooks as Record<string, unknown>).SessionStart
          : null;
      if (Array.isArray(ss)) {
        registered = (ss as HookEntry[]).some(
          (g) => Array.isArray(g?.hooks) && g.hooks.some((h) => isTrellisZeroHookCommand(h?.command)),
        );
      }
      if (!registered && fs.existsSync(path.join(repoRoot, ".codex"))) {
        issues.push(`${CODEX_HOOKS_REL} does not register "${CODEX_HOOK_CMD}".`);
      }
    } catch (err) {
      issues.push((err as Error).message);
    }
  }

  return {
    configured: registered || fs.existsSync(hooksAbs),
    registered,
    issues,
  };
}
