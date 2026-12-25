import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { initWorkspace } from "../../src/application/init.js";
import { createTask, getTaskGraphSnapshot } from "../../src/application/task.js";
import { EXIT_CODES } from "../../src/core/errors.js";
import { buildWorkspacePaths } from "../../src/infrastructure/fs/root.js";

const tmpDirs: string[] = [];
const CLI_BIN = path.resolve("dist/bin/trellis-zero.js");

function makeTempWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tz-conc-test-"));
  tmpDirs.push(dir);
  return dir;
}

function runCliProc(
  cwd: string,
  args: string[],
): Promise<{ status: number; stdout: string; stderr: string; json?: any }> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [CLI_BIN, "--cwd", cwd, "--json", ...args],
      { timeout: 15_000, encoding: "utf8" },
      (err, stdout, stderr) => {
        const status = err ? (typeof (err as any).code === "number" ? (err as any).code : 1) : 0;
        let json: any;
        try {
          json = JSON.parse(stdout);
        } catch {
          json = undefined;
        }
        resolve({ status, stdout, stderr, json });
      },
    );
  });
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Multi-process concurrency protection", () => {
  it("handles 8 parallel task creates with zero corruption and 8 unique short-hash IDs", async () => {
    const root = makeTempWorkspace();
    await initWorkspace(root);
    const paths = buildWorkspacePaths(root);

    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        runCliProc(root, ["task", "create", "--title", `Concurrent task ${i}`]),
      ),
    );

    for (const r of results) {
      expect(r.status).toBe(0);
      expect(r.json?.ok).toBe(true);
    }

    const graph = getTaskGraphSnapshot(paths);
    expect(graph.corrupt).toHaveLength(0);
    expect(graph.active).toHaveLength(8);
    expect(new Set(graph.active.map((n) => n.task.id)).size).toBe(8);
  });

  it("ensures exactly 1 winner when 8 agents concurrently claim the same ready task", async () => {
    const root = makeTempWorkspace();
    await initWorkspace(root);
    const paths = buildWorkspacePaths(root);
    const task = await createTask(paths, { title: "Contested task", priority: "P0" });

    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        runCliProc(root, ["task", "claim", task.data.task.id, "--owner", `agent-${i}`]),
      ),
    );

    const winners = results.filter((r) => r.status === 0);
    const losers = results.filter((r) => r.status === EXIT_CODES.CONFLICT);

    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(7);

    const winnerOwner = winners[0]!.json.data.task.owner;
    for (const loser of losers) {
      expect(loser.json?.error?.code).toBe("ALREADY_CLAIMED");
      expect(loser.json?.error?.details?.owner).toBe(winnerOwner);
    }
  });

  it("serializes concurrent opposing dependency additions so no cycle can ever be formed", async () => {
    const root = makeTempWorkspace();
    await initWorkspace(root);
    const paths = buildWorkspacePaths(root);
    const a = await createTask(paths, { title: "Node A" });
    const b = await createTask(paths, { title: "Node B" });

    const [r1, r2] = await Promise.all([
      runCliProc(root, ["task", "dep", "add", a.data.task.id, b.data.task.id]),
      runCliProc(root, ["task", "dep", "add", b.data.task.id, a.data.task.id]),
    ]);

    const okCount = [r1, r2].filter((r) => r.status === 0).length;
    const rejected = [r1, r2].filter((r) => r.status !== 0);

    expect(okCount).toBe(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.status).toBe(EXIT_CODES.VALIDATION_ERROR);
    expect(rejected[0]!.json?.error?.code).toBe("DEPENDENCY_CYCLE");

    const graph = getTaskGraphSnapshot(paths);
    expect(graph.cycles).toHaveLength(0);
    expect(graph.corrupt).toHaveLength(0);
  });

  it("rejects stale --expected-rev updates and recovers from dead-PID stale locks", async () => {
    const root = makeTempWorkspace();
    await initWorkspace(root);
    const paths = buildWorkspacePaths(root);
    const task = await createTask(paths, { title: "Shared task" });

    // First update advances rev 1 -> 2
    const u1 = await runCliProc(root, [
      "task",
      "update",
      task.data.task.id,
      "--summary",
      "First update",
      "--expected-rev",
      "1",
    ]);
    expect(u1.status).toBe(0);
    expect(u1.json.data.task.rev).toBe(2);

    // Stale writer using expected-rev=1 must fail with exit 3 (REV_CONFLICT)
    const u2 = await runCliProc(root, [
      "task",
      "update",
      task.data.task.id,
      "--summary",
      "Stale overwrite attempt",
      "--expected-rev",
      "1",
    ]);
    expect(u2.status).toBe(EXIT_CODES.CONFLICT);
    expect(u2.json?.error?.code).toBe("REV_CONFLICT");

    // Plant a stale lock with a dead PID and expired timestamp -> writer must recover cleanly
    fs.mkdirSync(paths.locksDir, { recursive: true });
    fs.writeFileSync(
      paths.lockPath,
      JSON.stringify({
        pid: 999999,
        hostname: os.hostname(),
        nonce: "deadbeef",
        op: "crashed",
        acquired_at: Date.now() - 120_000,
        ttl_ms: 30_000,
      }),
      "utf8",
    );

    const u3 = await runCliProc(root, [
      "task",
      "update",
      task.data.task.id,
      "--summary",
      "Recovered after stale lock",
      "--expected-rev",
      "2",
    ]);
    expect(u3.status).toBe(0);
    expect(u3.json.data.task.rev).toBe(3);
  });

  it("distributes 3 ready tasks across 6 concurrent `task ready --claim` workers with zero duplicate assignments", async () => {
    const root = makeTempWorkspace();
    await initWorkspace(root);
    const paths = buildWorkspacePaths(root);
    await createTask(paths, { title: "Ready 1", priority: "P0" });
    await createTask(paths, { title: "Ready 2", priority: "P1" });
    await createTask(paths, { title: "Ready 3", priority: "P2" });

    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        runCliProc(root, ["task", "ready", "--claim", "--owner", `worker-${i}`]),
      ),
    );

    const claimed = results.filter((r) => r.status === 0);
    const empty = results.filter((r) => r.status !== 0);

    expect(claimed).toHaveLength(3);
    expect(empty).toHaveLength(3);
    const claimedIds = new Set(claimed.map((r) => r.json.data.task.id));
    expect(claimedIds.size).toBe(3);
    for (const e of empty) {
      expect(e.json?.error?.code).toBe("NO_READY_TASK");
    }
  });
});
