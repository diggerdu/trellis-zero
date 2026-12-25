import { loadWorkspaceConfig } from "../core/task/store.js";
import type { WorkspacePaths } from "../infrastructure/fs/root.js";
import { DejaVuHistoryProvider } from "../infrastructure/history/deja-vu.js";
import type {
  HistoryResponse,
  HistorySearchOptions,
  HistoryShowOptions,
} from "../infrastructure/history/provider.js";

function getProvider(paths: WorkspacePaths): DejaVuHistoryProvider {
  const { config } = loadWorkspaceConfig(paths);
  return new DejaVuHistoryProvider(config.history_bridge);
}

export async function searchHistory(
  paths: WorkspacePaths,
  query: string,
  options?: HistorySearchOptions,
): Promise<HistoryResponse> {
  return getProvider(paths).search(paths.repoRoot, query, options);
}

export async function showHistorySession(
  paths: WorkspacePaths,
  sessionId: string,
  options?: HistoryShowOptions,
): Promise<HistoryResponse> {
  return getProvider(paths).show(paths.repoRoot, sessionId, options);
}

export async function listRecentHistory(
  paths: WorkspacePaths,
  limit?: number,
  harness?: string,
): Promise<HistoryResponse> {
  return getProvider(paths).last(paths.repoRoot, limit, harness);
}
