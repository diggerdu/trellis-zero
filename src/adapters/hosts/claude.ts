import fs from "node:fs";
import path from "node:path";
import { atomicWriteFileSync } from "../../infrastructure/fs/atomic.js";
import { assertWithinRepo } from "../../infrastructure/fs/root.js";
import {
  getCommandPromptTemplates,
  getSkillTemplates,
  renderClaudeMdBlock,
} from "../../templates/index.js";
import {
  isTrellisZeroHookCommand,
  mergeManagedMarkdownBlock,
  readHostJsonObject,
  removeManagedMarkdownBlock,
} from "./shared.js";

export const CLAUDE_SETTINGS_REL = ".claude/settings.json";
export const CLAUDE_MD_REL = "CLAUDE.md";
export const CLAUDE_HOOK_CMD = "trellis-zero hook session-start --host claude";

const LEGACY_CLAUDE_SCRIPT_RE =
  /(?:\.claude\/hooks\/(?:session-start|inject-workflow-state|inject-subagent-context|statusline)\.py)/;

interface ClaudeHookGroup {
  matcher?: string;
  hooks?: Array<{ type?: string; command?: string; timeout?: number }>;
}

export function collectClaudeManagedTemplates(): Map<string, string> {
  const files = new Map<string, string>();
  for (const skill of getSkillTemplates()) {
    files.set(`.claude/skills/${skill.name}/SKILL.md`, skill.content);
  }
  for (const cmd of getCommandPromptTemplates()) {
    files.set(`.claude/commands/trellis-zero/${cmd.name}.md`, `${cmd.content.trimEnd()}\n`);
  }
  return files;
}

function isLegacyClaudeCommand(cmd: unknown): boolean {
  return typeof cmd === "string" && LEGACY_CLAUDE_SCRIPT_RE.test(cmd);
}

export function mergeClaudeSettings(
  repoRoot: string,
  options: { removeLegacy?: boolean; dryRun?: boolean } = {},
): { changed: boolean; path: string } {
  const abs = assertWithinRepo(repoRoot, CLAUDE_SETTINGS_REL);
  const existing = readHostJsonObject(abs, CLAUDE_SETTINGS_REL);
  const next: Record<string, unknown> = { ...existing };

  const hooksObj: Record<string, unknown> =
    next.hooks && typeof next.hooks === "object" && !Array.isArray(next.hooks)
      ? { ...(next.hooks as Record<string, unknown>) }
      : {};

  if (options.removeLegacy) {
    for (const eventName of Object.keys(hooksObj)) {
      const list = hooksObj[eventName];
      if (!Array.isArray(list)) continue;
      const cleaned = (list as ClaudeHookGroup[])
        .map((group) => {
          if (!group || typeof group !== "object" || !Array.isArray(group.hooks)) return group;
          const remaining = group.hooks.filter((h) => !isLegacyClaudeCommand(h?.command));
          return remaining.length > 0 ? { ...group, hooks: remaining } : null;
        })
        .filter((g): g is ClaudeHookGroup => g !== null);
      if (cleaned.length === 0) {
        delete hooksObj[eventName];
      } else {
        hooksObj[eventName] = cleaned;
      }
    }
  }

  const sessionStart = Array.isArray(hooksObj.SessionStart)
    ? ([...hooksObj.SessionStart] as ClaudeHookGroup[])
    : [];

  const alreadyRegistered = sessionStart.some(
    (g) => Array.isArray(g?.hooks) && g.hooks.some((h) => isTrellisZeroHookCommand(h?.command)),
  );

  if (!alreadyRegistered) {
    sessionStart.push({
      matcher: "startup|resume|clear|compact",
      hooks: [
        {
          type: "command",
          command: CLAUDE_HOOK_CMD,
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
  return { changed, path: CLAUDE_SETTINGS_REL };
}

export function mergeClaudeMd(
  repoRoot: string,
  options: { replaceLegacy?: boolean; dryRun?: boolean } = {},
): { changed: boolean; path: string } {
  const abs = assertWithinRepo(repoRoot, CLAUDE_MD_REL);
  const existing = fs.existsSync(abs) ? fs.readFileSync(abs, "utf8") : null;
  const merged = mergeManagedMarkdownBlock(existing, renderClaudeMdBlock(), {
    replaceLegacyTrellis: options.replaceLegacy,
  });
  const changed = merged !== (existing ?? "");
  if (changed && !options.dryRun) {
    atomicWriteFileSync(abs, merged);
  }
  return { changed, path: CLAUDE_MD_REL };
}

export function removeClaudeRegistrations(
  repoRoot: string,
  dryRun = false,
): { changedPaths: string[] } {
  const changedPaths: string[] = [];

  const settingsAbs = assertWithinRepo(repoRoot, CLAUDE_SETTINGS_REL);
  if (fs.existsSync(settingsAbs)) {
    const existing = readHostJsonObject(settingsAbs, CLAUDE_SETTINGS_REL);
    const hooksObj =
      existing.hooks && typeof existing.hooks === "object" && !Array.isArray(existing.hooks)
        ? { ...(existing.hooks as Record<string, unknown>) }
        : null;
    if (hooksObj && Array.isArray(hooksObj.SessionStart)) {
      let removed = false;
      const cleaned = (hooksObj.SessionStart as ClaudeHookGroup[])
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
        .filter((g): g is ClaudeHookGroup => g !== null);

      if (removed) {
        if (cleaned.length === 0) delete hooksObj.SessionStart;
        else hooksObj.SessionStart = cleaned;
        if (!dryRun) {
          atomicWriteFileSync(settingsAbs, `${JSON.stringify({ ...existing, hooks: hooksObj }, null, 2)}\n`);
        }
        changedPaths.push(CLAUDE_SETTINGS_REL);
      }
    }
  }

  const claudeMdAbs = assertWithinRepo(repoRoot, CLAUDE_MD_REL);
  if (fs.existsSync(claudeMdAbs)) {
    const cur = fs.readFileSync(claudeMdAbs, "utf8");
    const stripped = removeManagedMarkdownBlock(cur);
    if (stripped !== cur) {
      if (!dryRun) {
        if (stripped === null) {
          fs.unlinkSync(claudeMdAbs);
        } else {
          atomicWriteFileSync(claudeMdAbs, stripped);
        }
      }
      changedPaths.push(CLAUDE_MD_REL);
    }
  }

  return { changedPaths };
}

export function checkClaudeHostStatus(repoRoot: string): {
  configured: boolean;
  registered: boolean;
  issues: string[];
} {
  const issues: string[] = [];
  const settingsAbs = path.join(repoRoot, CLAUDE_SETTINGS_REL);
  let registered = false;

  if (fs.existsSync(settingsAbs)) {
    try {
      const obj = readHostJsonObject(settingsAbs, CLAUDE_SETTINGS_REL);
      const ss =
        obj.hooks && typeof obj.hooks === "object" && !Array.isArray(obj.hooks)
          ? (obj.hooks as Record<string, unknown>).SessionStart
          : null;
      if (Array.isArray(ss)) {
        registered = (ss as ClaudeHookGroup[]).some(
          (g) => Array.isArray(g?.hooks) && g.hooks.some((h) => isTrellisZeroHookCommand(h?.command)),
        );
      }
      if (!registered && fs.existsSync(path.join(repoRoot, ".claude/skills/trellis-zero-task"))) {
        issues.push(`${CLAUDE_SETTINGS_REL} does not register "${CLAUDE_HOOK_CMD}".`);
      }
    } catch (err) {
      issues.push((err as Error).message);
    }
  }

  return {
    configured: registered || fs.existsSync(path.join(repoRoot, ".claude/skills/trellis-zero-task")),
    registered,
    issues,
  };
}
