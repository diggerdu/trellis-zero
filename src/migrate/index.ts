import fs from "node:fs";
import path from "node:path";
import { installOrRefreshHosts } from "../adapters/hosts/index.js";
import type { HostId } from "../adapters/hosts/shared.js";
import { renderDefaultIndexMd } from "../core/context/catalog.js";
import { createDefaultConfig, validateConfigRecord } from "../core/schema/config.js";
import { HARD_LIMITS } from "../core/schema/limits.js";
import { validateTaskRecord } from "../core/schema/task.js";
import { loadTaskGraph, saveDeveloperProfile } from "../core/task/store.js";
import {
  atomicWriteTrellisFileSync,
  bumpStateRevSync,
} from "../infrastructure/fs/atomic.js";
import { withWriteLock } from "../infrastructure/fs/lock.js";
import {
  assertWithinRepo,
  assertWithinTrellis,
  buildWorkspacePaths,
} from "../infrastructure/fs/root.js";
import { renderTrellisGitignore } from "../templates/index.js";
import { type ConvertedTaskPlan, convertLegacyTasks } from "./converters.js";
import { detectLegacyArtifacts, type LegacyDetection } from "./detect.js";

export interface MigrateOptions {
  dryRun?: boolean;
  hosts?: HostId[];
}

export interface MigratePlanSummary {
  dryRun: boolean;
  repoRoot: string;
  detectedKinds: LegacyDetection["detectedKinds"];
  targetHosts: HostId[];
  tasksToConvert: Array<{
    from: string;
    to: string;
    newId: string;
    status: string;
    overflowNotes: string[];
  }>;
  legacyPathsToRemove: string[];
  preservedKnowledgeDirs: string[];
  hostConfigUpdates: string[];
  hostFilesWritten: string[];
  hostConflicts: string[];
}

function copyRecursiveSafe(srcAbs: string, destAbs: string, trellisDir: string): void {
  const safeDest = assertWithinTrellis(trellisDir, destAbs);
  const st = fs.lstatSync(srcAbs);
  if (st.isSymbolicLink()) return;
  if (st.isDirectory()) {
    fs.mkdirSync(safeDest, { recursive: true });
    for (const entry of fs.readdirSync(srcAbs)) {
      copyRecursiveSafe(path.join(srcAbs, entry), path.join(safeDest, entry), trellisDir);
    }
  } else if (st.isFile()) {
    fs.mkdirSync(path.dirname(safeDest), { recursive: true });
    fs.copyFileSync(srcAbs, safeDest);
  }
}

export async function runMigrate(
  repoRoot: string,
  options: MigrateOptions = {},
): Promise<MigratePlanSummary> {
  const paths = buildWorkspacePaths(repoRoot);
  const detection = detectLegacyArtifacts(paths);
  const targetHosts: HostId[] =
    options.hosts && options.hosts.length > 0 ? options.hosts : detection.detectedHosts;

  // Gather any existing trellis-zero IDs so migrated IDs never collide
  const existingIds = new Set<string>();
  if (fs.existsSync(paths.tasksDir)) {
    const existingGraph = loadTaskGraph(paths, HARD_LIMITS);
    for (const id of existingGraph.nodes.keys()) existingIds.add(id);
  }

  const nowIso = new Date().toISOString();
  const convertedPlans: ConvertedTaskPlan[] = convertLegacyTasks(
    detection.legacyTasks,
    existingIds,
    nowIso,
  );

  // Preview host integration updates (this also validates existing host JSON before any writes!)
  const hostPreview = installOrRefreshHosts(paths, targetHosts, {
    dryRun: true,
    removeLegacy: true,
  });

  if (options.dryRun) {
    return {
      dryRun: true,
      repoRoot: paths.repoRoot,
      detectedKinds: detection.detectedKinds,
      targetHosts,
      tasksToConvert: convertedPlans.map((p) => ({
        from: p.source.relPath,
        to: p.newDirRel,
        newId: p.newId,
        status: p.record.status,
        overflowNotes: p.overflowNotes,
      })),
      legacyPathsToRemove: detection.legacyFilesToRemove,
      preservedKnowledgeDirs: detection.preservedKnowledgeDirs,
      hostConfigUpdates: hostPreview.configUpdates,
      hostFilesWritten: hostPreview.written,
      hostConflicts: hostPreview.conflicts,
    };
  }

  // Ensure .trellis/ and .runtime/locks exist before acquiring lock
  for (const dir of [
    paths.trellisDir,
    paths.specDir,
    paths.researchDir,
    paths.tasksDir,
    paths.workspaceDir,
    paths.runtimeDir,
    paths.locksDir,
    paths.sessionsDir,
    paths.hooksStatusDir,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  await withWriteLock(paths.trellisDir, "migrate", () => {
    // 1. Ensure config.json, .gitignore, index.md (never clobbering user spec/research/workspace)
    if (!fs.existsSync(paths.configPath)) {
      const { serialized } = validateConfigRecord(createDefaultConfig());
      atomicWriteTrellisFileSync(paths.trellisDir, paths.configPath, serialized);
    }
    if (!fs.existsSync(paths.gitignorePath)) {
      atomicWriteTrellisFileSync(paths.trellisDir, paths.gitignorePath, renderTrellisGitignore());
    } else {
      const cur = fs.readFileSync(paths.gitignorePath, "utf8");
      if (!/^\s*\.runtime\/?\s*$/m.test(cur)) {
        atomicWriteTrellisFileSync(paths.trellisDir, paths.gitignorePath, `${cur.trimEnd()}\n.runtime/\n`);
      }
    }
    if (!fs.existsSync(paths.indexPath)) {
      atomicWriteTrellisFileSync(paths.trellisDir, paths.indexPath, renderDefaultIndexMd(paths.repoRoot));
    }

    // Import legacy .trellis/.developer (name=xxx) into .runtime/developer.json if valid
    const legacyDevPath = path.join(paths.trellisDir, ".developer");
    if (!fs.existsSync(paths.developerPath) && fs.existsSync(legacyDevPath)) {
      try {
        const rawDev = fs.readFileSync(legacyDevPath, "utf8");
        const nameLine = rawDev
          .split(/\r?\n/)
          .find((l) => l.startsWith("name="))
          ?.slice("name=".length)
          .trim();
        if (nameLine) {
          saveDeveloperProfile(paths, nameLine);
        }
      } catch {
        // Ignore invalid legacy developer name; never compromise Core schema
      }
    }

    // 2. Write every converted task through Core's exact strict validator
    for (const plan of convertedPlans) {
      const { serialized } = validateTaskRecord(plan.record, HARD_LIMITS);
      const destDirAbs = assertWithinTrellis(
        paths.trellisDir,
        path.resolve(paths.repoRoot, plan.newDirRel),
      );
      fs.mkdirSync(destDirAbs, { recursive: true });

      atomicWriteTrellisFileSync(
        paths.trellisDir,
        path.join(destDirAbs, "task.json"),
        serialized,
      );
      atomicWriteTrellisFileSync(
        paths.trellisDir,
        path.join(destDirAbs, "plan.md"),
        plan.planMdContent,
      );
      if (plan.legacyRawJson !== null) {
        atomicWriteTrellisFileSync(
          paths.trellisDir,
          path.join(destDirAbs, "legacy", "trellis-v0-task.json"),
          plan.legacyRawJson,
        );
      }
      for (const extra of plan.extraFilesToCopy) {
        copyRecursiveSafe(
          extra.fromAbs,
          path.join(destDirAbs, extra.relDestInsideNewDir),
          paths.trellisDir,
        );
      }
    }

    // 3. Remove converted legacy source directories/files after new copies succeeded
    for (const plan of convertedPlans) {
      const srcSafe = assertWithinTrellis(paths.trellisDir, plan.source.absPath);
      fs.rmSync(srcSafe, { recursive: true, force: true });
    }

    // Remove empty .trellis/work/ if all items were migrated
    const workDir = path.join(paths.trellisDir, "work");
    if (fs.existsSync(workDir)) {
      try {
        if (fs.readdirSync(workDir).length === 0) {
          fs.rmdirSync(workDir);
        }
      } catch {
        // leave non-empty work dir untouched
      }
    }

    // 4. Remove known legacy Trellis/mini-trellis framework scripts, hooks, agents, skills
    for (const rel of detection.legacyFilesToRemove) {
      try {
        const abs = assertWithinRepo(paths.repoRoot, rel);
        fs.rmSync(abs, { recursive: true, force: true });
      } catch {
        // skip out-of-repo or already removed
      }
    }

    // Clear stale legacy session pointers under .trellis/.runtime/sessions/
    if (fs.existsSync(paths.sessionsDir)) {
      for (const entry of fs.readdirSync(paths.sessionsDir)) {
        if (!entry.endsWith(".json")) continue;
        const p = path.join(paths.sessionsDir, entry);
        try {
          const parsed = JSON.parse(fs.readFileSync(p, "utf8")) as { current_task?: unknown };
          if ("current_task" in parsed) {
            fs.unlinkSync(p);
          }
        } catch {
          // ignore
        }
      }
    }

    // 5. Install trellis-zero host integrations & clean legacy hook entries in settings
    const hostApplied = installOrRefreshHosts(paths, targetHosts, {
      dryRun: false,
      removeLegacy: true,
    });

    bumpStateRevSync(paths.repoRoot);

    hostPreview.written = hostApplied.written;
    hostPreview.conflicts = hostApplied.conflicts;
    hostPreview.configUpdates = hostApplied.configUpdates;
  });

  return {
    dryRun: false,
    repoRoot: paths.repoRoot,
    detectedKinds: detection.detectedKinds,
    targetHosts,
    tasksToConvert: convertedPlans.map((p) => ({
      from: p.source.relPath,
      to: p.newDirRel,
      newId: p.newId,
      status: p.record.status,
      overflowNotes: p.overflowNotes,
    })),
    legacyPathsToRemove: detection.legacyFilesToRemove,
    preservedKnowledgeDirs: detection.preservedKnowledgeDirs,
    hostConfigUpdates: hostPreview.configUpdates,
    hostFilesWritten: hostPreview.written,
    hostConflicts: hostPreview.conflicts,
  };
}
