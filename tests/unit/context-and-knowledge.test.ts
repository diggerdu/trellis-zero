import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getProjectContext } from "../../src/application/context.js";
import { initWorkspace } from "../../src/application/init.js";
import { readKnowledgeRefs, recallKnowledge } from "../../src/application/knowledge.js";
import { completeTask, createTask } from "../../src/application/task.js";
import { buildKnowledgeCatalog } from "../../src/core/context/catalog.js";
import { buildWorkspacePaths } from "../../src/infrastructure/fs/root.js";

const tmpDirs: string[] = [];

function makeTempWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tz-ctx-know-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Bounded L0 context builder and zero-embedding repository lexical recall", () => {
  it("never exceeds max_chars even with 30 valid tasks and corrupt external files, and never misreports partial lists as complete", async () => {
    const root = makeTempWorkspace();
    await initWorkspace(root, {
      name: "billing-core",
      summary: "Handles idempotent payment callbacks and ledger reconciliation.",
      focus: "Stabilize export pipeline",
    });
    const paths = buildWorkspacePaths(root);

    // Create 25 unfinished tasks + 1 completed task
    for (let i = 0; i < 25; i++) {
      await createTask(paths, {
        title: `Task item ${i}: implement billing export pipeline module ${i}`,
        priority: i < 5 ? "P0" : "P2",
        nextAction: `Complete step ${i} and run verification`,
      });
    }
    const finished = await createTask(paths, { title: "Already finished item" });
    await completeTask(paths, finished.data.task.id, {
      evidence: ["tests/done.test.ts"],
      verificationSummary: "Passed",
    });

    // Plant 2 corrupted task.json files externally
    const bad1 = path.join(paths.tasksDir, "t-bad001-corrupt");
    const bad2 = path.join(paths.tasksDir, "t-bad002-oversize");
    fs.mkdirSync(bad1, { recursive: true });
    fs.mkdirSync(bad2, { recursive: true });
    fs.writeFileSync(path.join(bad1, "task.json"), "<<<<<<< HEAD\nbroken", "utf8");
    fs.writeFileSync(path.join(bad2, "task.json"), JSON.stringify({ huge: "x".repeat(50_000) }), "utf8");

    const ctx = await getProjectContext(paths, { maxChars: 1800 });

    expect(ctx.chars).toBeLessThanOrEqual(1800);
    expect(ctx.text.length).toBeLessThanOrEqual(1800);
    expect(ctx.truncated).toBe(true);
    expect(ctx.counts.unfinished_total).toBe(25);
    expect(ctx.counts.completed_active).toBe(1);
    expect(ctx.counts.corrupt).toBe(2);
    expect(ctx.omitted_unfinished).toBeGreaterThan(0);

    // Must explicitly show total counts, omitted count, and corrupt warning; completed task omitted from list
    expect(ctx.text).toContain("billing-core");
    expect(ctx.text).toContain("ready=25");
    expect(ctx.text).toContain("corrupt=2");
    expect(ctx.text).toContain(`+${ctx.omitted_unfinished} more unfinished`);
    expect(ctx.text).not.toContain("Already finished item");
    const recovery = await getProjectContext(paths, { compact: true, maxChars: 800 });
    expect(recovery.text).toContain("Context was compacted");
    expect(recovery.chars).toBeLessThanOrEqual(800);
  });

  it("seeds only real README links and leaves old and edited catalogs untouched", async () => {
    const bare = makeTempWorkspace();
    await initWorkspace(bare);
    const paths = buildWorkspacePaths(bare);
    expect(fs.readFileSync(paths.indexPath, "utf8")).toContain("<!-- - `README.md`");
    expect(buildKnowledgeCatalog(paths)).toMatchObject({ entries: [], notices: [] });

    const repo = makeTempWorkspace();
    fs.writeFileSync(path.join(repo, "README.md"), "# Project");
    await initWorkspace(repo);
    const withReadme = buildWorkspacePaths(repo);
    expect(buildKnowledgeCatalog(withReadme).entries.map((e) => e.path)).toEqual(["README.md"]);

    const seed = fs.readFileSync(withReadme.indexPath, "utf8");
    fs.writeFileSync(paths.indexPath, seed);
    expect(buildKnowledgeCatalog(paths)).toMatchObject({ entries: [], notices: [] });
    expect(fs.readFileSync(paths.indexPath, "utf8")).toBe(seed);
    fs.appendFileSync(paths.indexPath, "\nCustom notes\n");
    await initWorkspace(bare);
    expect(buildKnowledgeCatalog(paths).notices[0]).toContain("lines 5");
    expect(fs.readFileSync(paths.indexPath, "utf8")).toContain("Custom notes");
  });

  it("ranks unspaced Chinese queries, exact identifiers, superseded_by successors, and detects ref drift", async () => {
    const root = makeTempWorkspace();
    await initWorkspace(root);
    const paths = buildWorkspacePaths(root);

    fs.mkdirSync(path.join(paths.specDir, "backend"), { recursive: true });
    fs.mkdirSync(path.join(paths.researchDir, "archive"), { recursive: true });

    // Current rule document
    const currentSpec = path.join(paths.specDir, "backend", "callbacks.md");
    fs.writeFileSync(
      currentSpec,
      `# 支付回调规则\n\n## 重试次数限制\n\n当上游保证幂等且为临时错误（P0-3）时，回调重试次数最多 4 次；永久错误仅允许 1 次。\n`,
      "utf8",
    );

    // Superseded old document pointing to currentSpec
    const oldResearch = path.join(paths.researchDir, "old-callbacks.md");
    fs.writeFileSync(
      oldResearch,
      `---\nstatus: superseded\nsuperseded_by: .trellis/spec/backend/callbacks.md\n---\n\n# 旧回调方案\n\n早期草案仅允许回调重试次数为 2 次（P0-30 备忘）。\n`,
      "utf8",
    );

    // Unspaced Chinese query
    const res = recallKnowledge(paths, "回调重试次数", { limit: 3 });
    expect(res.hits.length).toBeGreaterThan(0);
    expect(res.hits[0]!.path).toBe(".trellis/spec/backend/callbacks.md");

    // Exact identifier query (P0-3 vs P0-30)
    const idRes = recallKnowledge(paths, "P0-3", { limit: 2 });
    expect(idRes.hits[0]!.path).toBe(".trellis/spec/backend/callbacks.md");

    // Expand ref, then mutate file and verify drift detection
    const ref = res.hits[0]!.ref;
    const read1 = readKnowledgeRefs(paths, [ref]);
    expect(read1.items[0]!.drifted).toBe(false);
    expect(read1.items[0]!.content).toContain("最多 4 次");

    fs.appendFileSync(currentSpec, "\n补充：超时阈值 5 秒。\n", "utf8");
    const read2 = readKnowledgeRefs(paths, [ref]);
    expect(read2.items[0]!.drifted).toBe(true);
    expect(read2.warnings.some((w) => w.includes("source-drifted"))).toBe(true);
  });
});
