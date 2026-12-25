import fs from "node:fs";
import path from "node:path";
import type { ManagedManifest } from "../../core/schema/session.js";
import { atomicWriteFileSync } from "../../infrastructure/fs/atomic.js";
import { assertWithinRepo, type WorkspacePaths } from "../../infrastructure/fs/root.js";
import { renderAgentsManagedBlock } from "../../templates/index.js";
import {
  checkClaudeHostStatus,
  collectClaudeManagedTemplates,
  mergeClaudeMd,
  mergeClaudeSettings,
  removeClaudeRegistrations,
} from "./claude.js";
import {
  checkCodexHostStatus,
  collectCodexManagedTemplates,
  mergeCodexConfigToml,
  mergeCodexHooks,
  removeCodexHooksRegistration,
} from "./codex.js";
import {
  checkPiHostStatus,
  collectPiManagedTemplates,
  mergePiSettings,
  removePiSettingsRegistration,
} from "./pi.js";
import {
  applyManagedFilePlan,
  type HostId,
  loadManifest,
  mergeManagedMarkdownBlock,
  planManagedFiles,
  removeManagedMarkdownBlock,
  saveManifest,
  sha256,
  TOOL_VERSION,
} from "./shared.js";

export interface HostInstallResult {
  hosts: HostId[];
  written: string[];
  conflicts: string[];
  unchanged: string[];
  configUpdates: string[];
}

export function collectTemplatesForHosts(hosts: readonly HostId[]): Map<string, string> {
  const combined = new Map<string, string>();
  for (const host of hosts) {
    const map =
      host === "pi"
        ? collectPiManagedTemplates()
        : host === "codex"
          ? collectCodexManagedTemplates()
          : collectClaudeManagedTemplates();
    for (const [k, v] of map) {
      combined.set(k, v);
    }
  }
  return combined;
}

export function installOrRefreshHosts(
  paths: WorkspacePaths,
  hosts: readonly HostId[],
  options: {
    dryRun?: boolean;
    force?: boolean;
    removeLegacy?: boolean;
  } = {},
): HostInstallResult {
  const existingManifest = loadManifest(paths);
  const mergedHosts = Array.from(new Set([...(existingManifest?.hosts ?? []), ...hosts])) as HostId[];
  const desired = collectTemplatesForHosts(mergedHosts);
  const plan = planManagedFiles(paths.repoRoot, desired, existingManifest, Boolean(options.force));

  // Validate all host settings JSON before writing a single file
  const configUpdates: string[] = [];
  if (mergedHosts.includes("pi")) {
    const r = mergePiSettings(paths.repoRoot, {
      removeLegacy: options.removeLegacy,
      dryRun: true,
    });
    if (r.changed) configUpdates.push(r.path);
  }
  if (mergedHosts.includes("codex")) {
    const r1 = mergeCodexHooks(paths.repoRoot, {
      removeLegacy: options.removeLegacy,
      dryRun: true,
    });
    const r2 = mergeCodexConfigToml(paths.repoRoot, {
      removeLegacy: options.removeLegacy,
      dryRun: true,
    });
    if (r1.changed) configUpdates.push(r1.path);
    if (r2.changed) configUpdates.push(r2.path);
  }
  if (mergedHosts.includes("claude")) {
    const r1 = mergeClaudeSettings(paths.repoRoot, {
      removeLegacy: options.removeLegacy,
      dryRun: true,
    });
    const r2 = mergeClaudeMd(paths.repoRoot, {
      replaceLegacy: options.removeLegacy,
      dryRun: true,
    });
    if (r1.changed) configUpdates.push(r1.path);
    if (r2.changed) configUpdates.push(r2.path);
  }

  // Plan AGENTS.md managed block merge
  const agentsAbs = assertWithinRepo(paths.repoRoot, "AGENTS.md");
  const agentsBefore = fs.existsSync(agentsAbs) ? fs.readFileSync(agentsAbs, "utf8") : null;
  const agentsAfter = mergeManagedMarkdownBlock(agentsBefore, renderAgentsManagedBlock(), {
    replaceLegacyTrellis: options.removeLegacy,
  });
  if (agentsAfter !== (agentsBefore ?? "")) {
    configUpdates.push("AGENTS.md");
  }

  if (options.dryRun) {
    return {
      hosts: mergedHosts,
      written: plan.filter((p) => p.action === "create" || p.action === "update").map((p) => p.relPath),
      conflicts: plan.filter((p) => p.action === "conflict").map((p) => p.relPath),
      unchanged: plan.filter((p) => p.action === "unchanged").map((p) => p.relPath),
      configUpdates,
    };
  }

  // Apply files & host configs
  const manifestFiles: Record<string, string> = { ...(existingManifest?.files ?? {}) };
  const applied = applyManagedFilePlan(paths.repoRoot, plan, manifestFiles);

  if (mergedHosts.includes("pi")) {
    mergePiSettings(paths.repoRoot, { removeLegacy: options.removeLegacy, dryRun: false });
  }
  if (mergedHosts.includes("codex")) {
    mergeCodexHooks(paths.repoRoot, { removeLegacy: options.removeLegacy, dryRun: false });
    mergeCodexConfigToml(paths.repoRoot, { removeLegacy: options.removeLegacy, dryRun: false });
  }
  if (mergedHosts.includes("claude")) {
    mergeClaudeSettings(paths.repoRoot, { removeLegacy: options.removeLegacy, dryRun: false });
    mergeClaudeMd(paths.repoRoot, { replaceLegacy: options.removeLegacy, dryRun: false });
  }
  if (agentsAfter !== (agentsBefore ?? "")) {
    atomicWriteFileSync(agentsAbs, agentsAfter);
  }

  const nextManifest: ManagedManifest = {
    schema_version: 1,
    tool_version: TOOL_VERSION,
    hosts: mergedHosts,
    files: manifestFiles,
    updated_at: new Date().toISOString(),
  };
  saveManifest(paths, nextManifest);

  return {
    hosts: mergedHosts,
    written: applied.written,
    conflicts: applied.conflicts,
    unchanged: applied.unchanged,
    configUpdates,
  };
}

export function uninstallManagedHosts(
  paths: WorkspacePaths,
  options: { dryRun?: boolean } = {},
): { removedFiles: string[]; skippedModified: string[]; updatedConfigs: string[] } {
  const manifest = loadManifest(paths);
  const removedFiles: string[] = [];
  const skippedModified: string[] = [];
  const updatedConfigs: string[] = [];

  if (manifest) {
    for (const [relPath, expectedHash] of Object.entries(manifest.files)) {
      let absPath: string;
      try {
        absPath = assertWithinRepo(paths.repoRoot, relPath);
      } catch {
        continue;
      }
      if (!fs.existsSync(absPath)) continue;
      const curHash = sha256(fs.readFileSync(absPath, "utf8"));
      if (curHash !== expectedHash) {
        skippedModified.push(relPath);
        continue;
      }
      if (!options.dryRun) {
        fs.unlinkSync(absPath);
        // Prune now-empty managed subdirectories without ever touching repoRoot
        let dir = path.dirname(absPath);
        const rootResolved = path.resolve(paths.repoRoot);
        while (dir !== rootResolved && dir.startsWith(rootResolved + path.sep)) {
          try {
            if (fs.readdirSync(dir).length === 0) {
              fs.rmdirSync(dir);
              dir = path.dirname(dir);
            } else {
              break;
            }
          } catch {
            break;
          }
        }
      }
      removedFiles.push(relPath);
    }
  }

  const piRes = removePiSettingsRegistration(paths.repoRoot, Boolean(options.dryRun));
  if (piRes.changed) updatedConfigs.push(piRes.path);

  const codexRes = removeCodexHooksRegistration(paths.repoRoot, Boolean(options.dryRun));
  if (codexRes.changed) updatedConfigs.push(codexRes.path);

  const claudeRes = removeClaudeRegistrations(paths.repoRoot, Boolean(options.dryRun));
  updatedConfigs.push(...claudeRes.changedPaths);

  const agentsAbs = assertWithinRepo(paths.repoRoot, "AGENTS.md");
  if (fs.existsSync(agentsAbs)) {
    const cur = fs.readFileSync(agentsAbs, "utf8");
    const stripped = removeManagedMarkdownBlock(cur);
    if (stripped !== cur) {
      if (!options.dryRun) {
        if (stripped === null) fs.unlinkSync(agentsAbs);
        else atomicWriteFileSync(agentsAbs, stripped);
      }
      updatedConfigs.push("AGENTS.md");
    }
  }

  return { removedFiles, skippedModified, updatedConfigs };
}

export function inspectAllHosts(repoRoot: string): {
  pi: ReturnType<typeof checkPiHostStatus>;
  codex: ReturnType<typeof checkCodexHostStatus>;
  claude: ReturnType<typeof checkClaudeHostStatus>;
} {
  return {
    pi: checkPiHostStatus(repoRoot),
    codex: checkCodexHostStatus(repoRoot),
    claude: checkClaudeHostStatus(repoRoot),
  };
}
