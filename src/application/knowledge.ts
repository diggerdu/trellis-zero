import {
  readDocumentRefs,
  type ReadRefsResult,
  recallRepositoryKnowledge,
  type RecallResult,
} from "../core/knowledge/recall.js";
import type { WorkspacePaths } from "../infrastructure/fs/root.js";

export function recallKnowledge(
  paths: WorkspacePaths,
  query: string,
  options: { limit?: number; maxChars?: number } = {},
): RecallResult {
  return recallRepositoryKnowledge(paths, query, options);
}

export function readKnowledgeRefs(
  paths: WorkspacePaths,
  refs: readonly string[],
  options: { maxChars?: number } = {},
): ReadRefsResult {
  return readDocumentRefs(paths, refs, options);
}
