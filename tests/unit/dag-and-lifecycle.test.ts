import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { initWorkspace } from "../../src/application/init.js";
import {
  addTaskDependency,
  completeTask,
  createTask,
  listBlockedTasks,
  listReadyTasks,
  showTask,
  updateTask,
} from "../../src/application/task.js";
import { ValidationError } from "../../src/core/errors.js";
import { buildWorkspacePaths } from "../../src/infrastructure/fs/root.js";

const tmpDirs: string[] = [];

function makeTempWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tz-dag-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Task DAG, evidence gate, and PRD CSV/JSON acceptance scenario", () => {
  it("handles CSV/JSON split deliverables, evidence-gated completion, and automatic downstream unblock", async () => {
    const root = makeTempWorkspace();
    await initWorkspace(root);
    const paths = buildWorkspacePaths(root);

    const parent = await createTask(paths, { title: "Order export pipeline", priority: "P1" });
    const csv = await createTask(paths, {
      title: "CSV export",
      parent: parent.data.task.id,
      priority: "P1",
    });
    const json = await createTask(paths, {
      title: "JSON export",
      parent: parent.data.task.id,
      priority: "P1",
      holdReason: "Waiting for operator JSON sample",
    });

    const csvAnalytics = await createTask(paths, {
      title: "CSV analytics consumer",
      dependsOn: [csv.data.task.id],
      priority: "P2",
    });
    const fullReport = await createTask(paths, {
      title: "Combined CSV+JSON report",
      dependsOn: [csv.data.task.id, json.data.task.id],
      priority: "P2",
    });

    // Reject Markdown acceptance item as dependency target
    await expect(
      addTaskDependency(paths, csvAnalytics.data.task.id, `${parent.data.task.id}#R1`),
    ).rejects.toThrow(ValidationError);

    // Initially: parent & csv are ready; json (hold), csvAnalytics (dep), fullReport (deps) are blocked
    const ready0 = listReadyTasks(paths).items.map((n) => n.task.id);
    expect(ready0).toContain(parent.data.task.id);
    expect(ready0).toContain(csv.data.task.id);
    expect(ready0).not.toContain(json.data.task.id);
    expect(ready0).not.toContain(csvAnalytics.data.task.id);
    expect(ready0).not.toContain(fullReport.data.task.id);

    // Attempting `done` without evidence or waiver must fail
    await expect(completeTask(paths, csv.data.task.id, {})).rejects.toSatisfy((e: unknown) => {
      expect(e).toBeInstanceOf(ValidationError);
      expect((e as ValidationError).code).toBe("VERIFICATION_REQUIRED");
      return true;
    });

    // Complete CSV with real evidence
    await completeTask(paths, csv.data.task.id, {
      evidence: ["tests/csv-export.test.ts"],
      verificationSummary: "12/12 CSV cases passed",
    });

    // csvAnalytics is now READY without editing csvAnalytics; fullReport still blocked ONLY by json
    const ready1 = listReadyTasks(paths).items.map((n) => n.task.id);
    expect(ready1).toContain(csvAnalytics.data.task.id);
    expect(ready1).not.toContain(fullReport.data.task.id);

    const fullView = showTask(paths, fullReport.data.task.id);
    expect(fullView.node.effective_state).toBe("blocked");
    expect(fullView.node.blocked_by_deps).toEqual([json.data.task.id]);

    // Parent shows [1/2] child progress without being blocked by children
    const parentView = showTask(paths, parent.data.task.id);
    expect(parentView.node.children_progress).toEqual({ completed: 1, total: 2 });
    expect(parentView.node.effective_state).toBe("ready");

    // Clear JSON hold and complete JSON -> fullReport unlocks automatically
    await updateTask(paths, json.data.task.id, { holdReason: null });
    await completeTask(paths, json.data.task.id, {
      evidence: ["tests/json-export.test.ts"],
      verificationSummary: "JSON sample verified",
    });

    const ready2 = listReadyTasks(paths).items.map((n) => n.task.id);
    expect(ready2).toContain(fullReport.data.task.id);
  });

  it("rejects dependency cycles and treats externally corrupted upstream task as broken_dep", async () => {
    const root = makeTempWorkspace();
    await initWorkspace(root);
    const paths = buildWorkspacePaths(root);

    const a = await createTask(paths, { title: "Task A" });
    const b = await createTask(paths, { title: "Task B", dependsOn: [a.data.task.id] });
    const c = await createTask(paths, { title: "Task C", dependsOn: [b.data.task.id] });

    // Adding A -> C creates A -> C -> B -> A cycle
    await expect(addTaskDependency(paths, a.data.task.id, c.data.task.id)).rejects.toSatisfy(
      (err: unknown) => {
        expect(err).toBeInstanceOf(ValidationError);
        expect((err as ValidationError).code).toBe("DEPENDENCY_CYCLE");
        return true;
      },
    );

    // Corrupt Task A on disk externally -> Task B must remain blocked (never silently satisfied!)
    fs.writeFileSync(path.join(root, a.data.dir_rel, "task.json"), "{ invalid json", "utf8");
    const blocked = listBlockedTasks(paths);
    expect(blocked.corrupt).toHaveLength(1);
    const bView = blocked.items.find((n) => n.task.id === b.data.task.id);
    expect(bView).toBeDefined();
    expect(bView!.dep_issues[0]).toEqual({ dep_id: a.data.task.id, kind: "broken_dep" });
  });
});
