import crypto from "node:crypto";
import path from "node:path";
import { buildProjectContext, type BuiltContext } from "../core/context/builder.js";
import {
  loadSessionState,
  loadTaskGraph,
  loadWorkspaceConfig,
  loadWorkspaceProject,
  saveSessionState,
} from "../core/task/store.js";
import { atomicWriteTrellisFileSync } from "../infrastructure/fs/atomic.js";
import type { WorkspacePaths } from "../infrastructure/fs/root.js";
import { collectGitSnapshot } from "../infrastructure/git/snapshot.js";
import { DejaVuHistoryProvider } from "../infrastructure/history/deja-vu.js";

export interface ContextOptions {
  sessionKey?: string;
  maxChars?: number;
}

export async function getProjectContext(
  paths: WorkspacePaths,
  options: ContextOptions = {},
): Promise<BuiltContext> {
  const { config, limits } = loadWorkspaceConfig(paths);
  const { project, corruptError } = loadWorkspaceProject(paths, limits);
  const graph = loadTaskGraph(paths, limits);
  const git = config.context.include_git ? collectGitSnapshot(paths.repoRoot) : null;

  let activeTaskId: string | null = null;
  if (options.sessionKey) {
    const sess = loadSessionState(paths, options.sessionKey);
    activeTaskId = sess?.active_task ?? null;
  }

  const historyProvider = new DejaVuHistoryProvider(config.history_bridge);
  const dejaStatus = await historyProvider.isAvailable();

  return buildProjectContext({
    paths,
    config,
    project,
    projectCorruptError: corruptError,
    git,
    graph,
    activeTaskId,
    dejaAvailable: dejaStatus.available,
    maxCharsOverride: options.maxChars,
  });
}

export interface SessionStartHookInput {
  host: "pi" | "codex" | "claude";
  format: "hook-json" | "prompt";
  sessionId?: string;
  source?: string;
  maxChars?: number;
}

export interface SessionStartHookOutput {
  deduped: boolean;
  stdout: string;
  chars: number;
  contentHash: string;
}

function recordHookStatus(
  paths: WorkspacePaths,
  host: "pi" | "codex" | "claude",
  payload: Record<string, unknown>,
): void {
  try {
    const target = path.join(paths.hooksStatusDir, `${host}.json`);
    atomicWriteTrellisFileSync(
      paths.trellisDir,
      target,
      `${JSON.stringify({ ...payload, recorded_at: new Date().toISOString() }, null, 2)}\n`,
    );
  } catch {
    // Non-fatal diagnostics write
  }
}

export async function handleSessionStartHook(
  paths: WorkspacePaths,
  input: SessionStartHookInput,
): Promise<SessionStartHookOutput> {
  const sessionKey = input.sessionId
    ? input.sessionId.startsWith(`${input.host}_`)
      ? input.sessionId
      : `${input.host}_${input.sessionId}`
    : undefined;
  const effectiveSessionKey =
    sessionKey && loadSessionState(paths, sessionKey)
      ? sessionKey
      : input.sessionId && loadSessionState(paths, input.sessionId)
        ? input.sessionId
        : sessionKey;
  const built = await getProjectContext(paths, {
    sessionKey: effectiveSessionKey,
    maxChars: input.maxChars,
  });

  const source = input.source || "startup";
  let body = built.text;
  if (source === "compact") {
    body = `${body}\n\n[Note: Context was compacted. Re-read your bound task's plan.md or run \`trellis-zero recall <query>\` for exact constraints.]`;
  }

  const contentHash = crypto.createHash("sha256").update(body, "utf8").digest("hex").slice(0, 24);

  if (sessionKey && input.format === "hook-json" && source === "startup") {
    const prev = loadSessionState(paths, sessionKey);
    if (prev && prev.last_source === "startup" && prev.last_context_hash === contentHash) {
      recordHookStatus(paths, input.host, {
        status: "deduped",
        source,
        output_chars: 0,
        content_hash: contentHash,
      });
      return { deduped: true, stdout: "{}", chars: 0, contentHash };
    }
    saveSessionState(paths, {
      schema_version: 1,
      session_key: sessionKey,
      host: input.host,
      active_task: prev?.active_task ?? null,
      last_context_hash: contentHash,
      last_source: source,
      updated_at: new Date().toISOString(),
    });
  }

  recordHookStatus(paths, input.host, {
    status: "ok",
    source,
    output_chars: body.length,
    content_hash: contentHash,
  });

  if (input.format === "prompt") {
    return { deduped: false, stdout: body, chars: body.length, contentHash };
  }

  const envelope: Record<string, unknown> = {
    hookSpecificOutput: {
      hookEventName: "SessionStart",
      additionalContext: body,
    },
  };

  return {
    deduped: false,
    stdout: JSON.stringify(envelope),
    chars: body.length,
    contentHash,
  };
}
