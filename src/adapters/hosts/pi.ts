import fs from "node:fs";
import path from "node:path";
import { atomicWriteFileSync } from "../../infrastructure/fs/atomic.js";
import { assertWithinRepo } from "../../infrastructure/fs/root.js";
import {
  getCommandPromptTemplates,
  getSkillTemplates,
  renderPiExtensionTemplate,
} from "../../templates/index.js";
import { readHostJsonObject } from "./shared.js";

export const PI_EXTENSION_REL = ".pi/extensions/trellis-zero/index.ts";
export const PI_EXTENSION_SETTING = "./extensions/trellis-zero/index.ts";
export const PI_SETTINGS_REL = ".pi/settings.json";

export function collectPiManagedTemplates(): Map<string, string> {
  const files = new Map<string, string>();
  files.set(PI_EXTENSION_REL, renderPiExtensionTemplate());

  for (const skill of getSkillTemplates()) {
    files.set(`.agents/skills/${skill.name}/SKILL.md`, skill.content);
  }
  for (const prompt of getCommandPromptTemplates()) {
    files.set(
      `.pi/prompts/trellis-zero-${prompt.name}.md`,
      `${prompt.content.trimEnd()}\n\n$ARGUMENTS\n`,
    );
  }
  return files;
}

export function mergePiSettings(
  repoRoot: string,
  options: { removeLegacy?: boolean; dryRun?: boolean } = {},
): { changed: boolean; path: string } {
  const abs = assertWithinRepo(repoRoot, PI_SETTINGS_REL);
  const existing = readHostJsonObject(abs, PI_SETTINGS_REL);
  const next: Record<string, unknown> = { ...existing };

  let extensions = Array.isArray(next.extensions)
    ? next.extensions.filter((x): x is string => typeof x === "string")
    : [];

  if (options.removeLegacy) {
    extensions = extensions.filter(
      (e) =>
        e !== "./extensions/trellis/index.ts" &&
        e !== "./extensions/mini-trellis/index.ts",
    );
    if (Array.isArray(next.packages)) {
      const filteredPkgs = next.packages.filter((p) => {
        if (typeof p === "string") return p !== "npm:pi-subagents";
        if (p && typeof p === "object" && "source" in p) {
          return (p as { source?: unknown }).source !== "npm:pi-subagents";
        }
        return true;
      });
      if (filteredPkgs.length === 0) {
        delete next.packages;
      } else {
        next.packages = filteredPkgs;
      }
    }
  }

  if (!extensions.includes(PI_EXTENSION_SETTING)) {
    extensions.push(PI_EXTENSION_SETTING);
  }
  next.extensions = extensions;

  const prompts = Array.isArray(next.prompts)
    ? next.prompts.filter((x): x is string => typeof x === "string")
    : [];
  if (!prompts.includes("./prompts")) {
    prompts.push("./prompts");
  }
  next.prompts = prompts;

  if (next.enableSkillCommands === undefined) {
    next.enableSkillCommands = true;
  }

  const beforeStr = fs.existsSync(abs) ? fs.readFileSync(abs, "utf8") : "";
  const afterStr = `${JSON.stringify(next, null, 2)}\n`;
  const changed = beforeStr !== afterStr;

  if (changed && !options.dryRun) {
    atomicWriteFileSync(abs, afterStr);
  }
  return { changed, path: PI_SETTINGS_REL };
}

export function removePiSettingsRegistration(
  repoRoot: string,
  dryRun = false,
): { changed: boolean; path: string } {
  const abs = assertWithinRepo(repoRoot, PI_SETTINGS_REL);
  if (!fs.existsSync(abs)) return { changed: false, path: PI_SETTINGS_REL };

  const existing = readHostJsonObject(abs, PI_SETTINGS_REL);
  const next: Record<string, unknown> = { ...existing };
  if (!Array.isArray(next.extensions)) return { changed: false, path: PI_SETTINGS_REL };

  const filtered = next.extensions.filter((e) => e !== PI_EXTENSION_SETTING);
  if (filtered.length === next.extensions.length) {
    return { changed: false, path: PI_SETTINGS_REL };
  }
  if (filtered.length === 0) {
    delete next.extensions;
  } else {
    next.extensions = filtered;
  }

  if (!dryRun) {
    atomicWriteFileSync(abs, `${JSON.stringify(next, null, 2)}\n`);
  }
  return { changed: true, path: PI_SETTINGS_REL };
}

export function checkPiHostStatus(repoRoot: string): {
  configured: boolean;
  extensionPresent: boolean;
  registered: boolean;
  issues: string[];
} {
  const issues: string[] = [];
  const extAbs = path.join(repoRoot, PI_EXTENSION_REL);
  const extensionPresent = fs.existsSync(extAbs);
  const settingsAbs = path.join(repoRoot, PI_SETTINGS_REL);
  let registered = false;

  if (fs.existsSync(settingsAbs)) {
    try {
      const obj = readHostJsonObject(settingsAbs, PI_SETTINGS_REL);
      const exts = Array.isArray(obj.extensions) ? obj.extensions : [];
      registered = exts.includes(PI_EXTENSION_SETTING);
      if (!registered && extensionPresent) {
        issues.push(`${PI_SETTINGS_REL} does not register ${PI_EXTENSION_SETTING}.`);
      }
    } catch (err) {
      issues.push((err as Error).message);
    }
  } else if (extensionPresent) {
    issues.push(`Missing ${PI_SETTINGS_REL} for Pi extension registration.`);
  }

  if (registered && !extensionPresent) {
    issues.push(`${PI_SETTINGS_REL} references missing ${PI_EXTENSION_REL}.`);
  }

  return {
    configured: extensionPresent || registered,
    extensionPresent,
    registered,
    issues,
  };
}
