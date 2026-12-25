import path from "node:path";
import { ValidationError } from "../core/errors.js";
import type { ProjectRecord } from "../core/schema/project.js";
import { assertExpectedRev } from "../core/task/lifecycle.js";
import { executeProjectWrite } from "../core/task/pipeline.js";
import { loadWorkspaceConfig, loadWorkspaceProject } from "../core/task/store.js";
import type { WorkspacePaths } from "../infrastructure/fs/root.js";

export interface SetProjectInput {
  name?: string;
  summary?: string;
  focus?: string;
  architecture?: string[];
  addArchitecture?: string[];
  clearArchitecture?: boolean;
  addKeyDoc?: Array<{ path: string; note: string }>;
  clearKeyDocs?: boolean;
  expectedRev?: number;
  lockTimeoutMs?: number;
}

export function showProject(paths: WorkspacePaths): {
  project: ProjectRecord | null;
  corruptError: string | null;
} {
  const { limits } = loadWorkspaceConfig(paths);
  return loadWorkspaceProject(paths, limits);
}

export async function setProject(
  paths: WorkspacePaths,
  input: SetProjectInput,
): Promise<{ project: ProjectRecord; stateRev: string; warnings: string[] }> {
  const res = await executeProjectWrite(
    paths,
    ({ current, nowIso }) => {
      if (current) {
        assertExpectedRev(current.rev, input.expectedRev);
      } else if (input.expectedRev !== undefined && input.expectedRev !== 0) {
        assertExpectedRev(0, input.expectedRev);
      }

      const name = input.name ?? current?.name ?? path.basename(paths.repoRoot);
      const summary = input.summary ?? current?.summary;
      if (!summary) {
        throw new ValidationError(
          'Initial project.json requires "--summary <text>".',
          { field: "summary", hint: 'Pass --summary "Concise description of what this project does."' },
        );
      }

      let architecture = current?.architecture ?? [];
      if (input.clearArchitecture) architecture = [];
      if (input.architecture !== undefined) architecture = input.architecture;
      if (input.addArchitecture && input.addArchitecture.length > 0) {
        architecture = Array.from(new Set([...architecture, ...input.addArchitecture]));
      }

      let keyDocs = current?.key_docs ?? [];
      if (input.clearKeyDocs) keyDocs = [];
      if (input.addKeyDoc && input.addKeyDoc.length > 0) {
        const byPath = new Map(keyDocs.map((d) => [d.path, d]));
        for (const doc of input.addKeyDoc) {
          byPath.set(doc.path, doc);
        }
        keyDocs = [...byPath.values()];
      }

      return {
        schema_version: 1,
        rev: (current?.rev ?? 0) + 1,
        name,
        summary,
        current_focus: input.focus ?? current?.current_focus ?? "",
        architecture,
        key_docs: keyDocs,
        updated_at: nowIso,
      };
    },
    input.lockTimeoutMs !== undefined ? { timeoutMs: input.lockTimeoutMs } : undefined,
  );

  return { project: res.data, stateRev: res.stateRev, warnings: res.warnings };
}
