import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { renderDefaultIndexMd } from "../core/context/catalog.js";
import { ValidationError } from "../core/errors.js";
import { createDefaultConfig, validateConfigRecord } from "../core/schema/config.js";
import { validateDeveloperName } from "../core/schema/session.js";
import { executeProjectWrite } from "../core/task/pipeline.js";
import {
  loadDeveloperProfile,
  loadWorkspaceConfig,
  saveDeveloperProfile,
} from "../core/task/store.js";
import {
  installOrRefreshHosts,
  uninstallManagedHosts,
} from "../adapters/hosts/index.js";
import { type HostId, loadManifest } from "../adapters/hosts/shared.js";
import {
  atomicWriteTrellisFileSync,
  bumpStateRevSync,
} from "../infrastructure/fs/atomic.js";
import {
  assertWithinTrellis,
  buildWorkspacePaths,
  type WorkspacePaths,
} from "../infrastructure/fs/root.js";
import { renderTrellisGitignore } from "../templates/index.js";

export interface InitOptions {
  hosts?: HostId[];
  user?: string;
  name?: string;
  summary?: string;
  focus?: string;
  dryRun?: boolean;
}

export interface InitResult {
  repoRoot: string;
  trellisDir: string;
  developer: string | null;
  createdDirs: string[];
  writtenFiles: string[];
  hosts: HostId[];
  hostWritten: string[];
  hostConflicts: string[];
  hostConfigs: string[];
  projectInitialized: boolean;
}

function assertSafeInitRoot(repoRoot: string): void {
  const resolved = path.resolve(repoRoot);
  const home = path.resolve(os.homedir());
  if (resolved === home) {
    throw new ValidationError(
      "Refusing to initialize trellis-zero directly in the user's home directory.",
      { hint: "Run `trellis-zero init` inside a specific project directory." },
    );
  }
  if (path.dirname(resolved) === resolved) {
    throw new ValidationError("Refusing to initialize trellis-zero at the filesystem root.");
  }
}

export async function initWorkspace(
  repoRoot: string,
  options: InitOptions = {},
): Promise<InitResult> {
  assertSafeInitRoot(repoRoot);
  // Validate developer name BEFORE touching any files on disk
  const validatedUser = options.user !== undefined ? validateDeveloperName(options.user) : null;
  const paths = buildWorkspacePaths(repoRoot);
  const hosts = options.hosts ?? [];
  const createdDirs: string[] = [];
  const writtenFiles: string[] = [];

  const requiredDirs = [
    paths.trellisDir,
    paths.specDir,
    paths.researchDir,
    paths.tasksDir,
    paths.workspaceDir,
    paths.runtimeDir,
    paths.locksDir,
    paths.sessionsDir,
    paths.hooksStatusDir,
  ];

  if (!options.dryRun) {
    for (const dir of requiredDirs) {
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
        createdDirs.push(path.relative(paths.repoRoot, dir) || ".trellis");
      }
    }

    // Ensure .trellis/.gitignore ignores .runtime/ without clobbering user rules
    if (!fs.existsSync(paths.gitignorePath)) {
      atomicWriteTrellisFileSync(paths.trellisDir, paths.gitignorePath, renderTrellisGitignore());
      writtenFiles.push(".trellis/.gitignore");
    } else {
      const cur = fs.readFileSync(paths.gitignorePath, "utf8");
      if (!/^\s*\.runtime\/?\s*$/m.test(cur)) {
        const next = `${cur.trimEnd()}\n.runtime/\n`;
        atomicWriteTrellisFileSync(paths.trellisDir, paths.gitignorePath, next);
        writtenFiles.push(".trellis/.gitignore");
      }
    }

    // Write default config.json only if absent; validate if already present
    if (!fs.existsSync(paths.configPath)) {
      const { serialized } = validateConfigRecord(createDefaultConfig());
      atomicWriteTrellisFileSync(paths.trellisDir, paths.configPath, serialized);
      writtenFiles.push(".trellis/config.json");
    } else {
      loadWorkspaceConfig(paths);
    }

    // Write default index.md only if absent
    if (!fs.existsSync(paths.indexPath)) {
      atomicWriteTrellisFileSync(paths.trellisDir, paths.indexPath, renderDefaultIndexMd(paths.repoRoot));
      writtenFiles.push(".trellis/index.md");
    }

    // Store machine-local developer identity in gitignored .runtime/developer.json + workspace/<user>/
    if (validatedUser) {
      saveDeveloperProfile(paths, validatedUser);
      writtenFiles.push(".trellis/.runtime/developer.json");
      const userWorkspaceDir = assertWithinTrellis(
        paths.trellisDir,
        path.join(paths.workspaceDir, validatedUser),
      );
      if (!fs.existsSync(userWorkspaceDir)) {
        fs.mkdirSync(userWorkspaceDir, { recursive: true });
        createdDirs.push(path.relative(paths.repoRoot, userWorkspaceDir));
      }
    }
  }

  const developer = validatedUser ?? loadDeveloperProfile(paths)?.name ?? null;

  let projectInitialized = fs.existsSync(paths.projectPath);
  if ((options.name || options.summary || options.focus) && !options.dryRun) {
    const projectName = options.name?.trim() || path.basename(paths.repoRoot);
    const projectSummary =
      options.summary?.trim() || `${projectName} project managed with trellis-zero.`;
    await executeProjectWrite(paths, ({ current, nowIso }) => ({
      schema_version: 1,
      rev: (current?.rev ?? 0) + 1,
      name: options.name?.trim() || current?.name || projectName,
      summary: options.summary?.trim() || current?.summary || projectSummary,
      current_focus: options.focus?.trim() ?? current?.current_focus ?? "",
      architecture: current?.architecture ?? [],
      key_docs: current?.key_docs ?? [],
      updated_at: nowIso,
    }));
    writtenFiles.push(".trellis/project.json");
    projectInitialized = true;
  }

  let hostRes = {
    hosts: [] as HostId[],
    written: [] as string[],
    conflicts: [] as string[],
    unchanged: [] as string[],
    configUpdates: [] as string[],
  };

  if (hosts.length > 0 || fs.existsSync(paths.manifestPath)) {
    hostRes = installOrRefreshHosts(paths, hosts, { dryRun: options.dryRun });
  }

  if (!options.dryRun) {
    bumpStateRevSync(paths.repoRoot);
  }

  return {
    repoRoot: paths.repoRoot,
    trellisDir: paths.trellisDir,
    developer,
    createdDirs,
    writtenFiles,
    hosts: hostRes.hosts,
    hostWritten: hostRes.written,
    hostConflicts: hostRes.conflicts,
    hostConfigs: hostRes.configUpdates,
    projectInitialized,
  };
}

export function refreshWorkspace(
  paths: WorkspacePaths,
  options: { hosts?: HostId[]; dryRun?: boolean; force?: boolean } = {},
) {
  loadWorkspaceConfig(paths);
  const manifest = loadManifest(paths);
  const targetHosts = options.hosts && options.hosts.length > 0
    ? options.hosts
    : (manifest?.hosts ?? []);

  const res = installOrRefreshHosts(paths, targetHosts, {
    dryRun: options.dryRun,
    force: options.force,
  });

  if (!options.dryRun) {
    // Ensure .trellis/.gitignore still protects .runtime/
    if (!fs.existsSync(paths.gitignorePath)) {
      atomicWriteTrellisFileSync(paths.trellisDir, paths.gitignorePath, renderTrellisGitignore());
    }
    bumpStateRevSync(paths.repoRoot);
  }

  return res;
}

export function uninstallWorkspace(
  paths: WorkspacePaths,
  options: { dryRun?: boolean; keepData?: boolean } = {},
): {
  dryRun: boolean;
  keepData: boolean;
  removedHostFiles: string[];
  skippedModifiedHostFiles: string[];
  updatedConfigs: string[];
  removedTrellisDir: boolean;
} {
  const hostRes = uninstallManagedHosts(paths, { dryRun: options.dryRun });
  const keepData = Boolean(options.keepData);
  let removedTrellisDir = false;

  if (!keepData && fs.existsSync(paths.trellisDir)) {
    const safeTrellis = assertWithinTrellis(paths.trellisDir, paths.trellisDir);
    if (!options.dryRun) {
      fs.rmSync(safeTrellis, { recursive: true, force: true });
    }
    removedTrellisDir = true;
  } else if (keepData && !options.dryRun && fs.existsSync(paths.manifestPath)) {
    fs.unlinkSync(paths.manifestPath);
  }

  return {
    dryRun: Boolean(options.dryRun),
    keepData,
    removedHostFiles: hostRes.removedFiles,
    skippedModifiedHostFiles: hostRes.skippedModified,
    updatedConfigs: hostRes.updatedConfigs,
    removedTrellisDir,
  };
}
