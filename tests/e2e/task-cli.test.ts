import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { initWorkspace } from "../../src/application/init.js";

let root: string;
beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "tz-task-cli-"));
  await initWorkspace(root);
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function task(status: number, ...args: string[]) {
  const result = spawnSync(process.execPath, ["dist/bin/trellis-zero.js", "--cwd", root, "--json", "task", ...args], {
    encoding: "utf8",
  });
  expect(result.status, result.stderr || result.stdout).toBe(status);
  const json = JSON.parse(result.stdout);
  expect(json.ok).toBe(status === 0);
  return json.ok ? json.data : json.error;
}

describe("task CLI", () => {
  it("accepts shorthand without silently choosing between conflicting inputs", () => {
    task(2, "create");
    task(2, "create", "Unquoted", "title");
    task(2, "create", "A", "--title", "B");
    const { task: created } = task(0, "create", "Export", "--summary", "Monthly totals");
    expect(created).toMatchObject({ title: "Export", description: "Monthly totals" });
    const id = created.id;
    task(2, "update", id, "--summary", "one", "--progress", "two");
    const max = "🧪".repeat(280);
    expect(task(0, "update", id, "--progress", max, "--next-action", "Test").task.progress)
      .toEqual({ summary: max, next_action: "Test" });
    task(2, "update", id, "--summary", max + "x");
    task(2, "done", id, "--summary", max + "x");
    task(2, "done", id, "--summary", "   ");
    task(2, "done", id, "--verification", "one", "--summary", "two");
    expect(task(0, "done", id, "--verification", max).task.verification.summary).toBe(max);
    const other = task(0, "create", "--title", "Test").task;
    expect(task(0, "done", other.id, "--summary", "Pass").task.verification.summary).toBe("Pass");
  });

  it("filters terminal tasks at display time without archiving or losing records", () => {
    const open = task(0, "create", "Open").task.id;
    const done = task(0, "create", "Done").task.id;
    const cancelled = task(0, "create", "Cancelled").task.id;
    task(0, "done", done, "--evidence", "receipt");
    task(0, "cancel", cancelled, "--reason", "Obsolete");
    const ids = (...args: string[]) => task(0, "list", ...args).items
      .map((item: { task: { id: string } }) => item.task.id).sort();
    expect(ids()).toEqual([open]);
    expect(ids("--status", "completed")).toEqual([done]);
    expect(ids("--all")).toEqual([open, done, cancelled].sort());
    task(0, "archive", cancelled);
    expect(ids("--all")).toEqual([open, done].sort());
    expect(ids("--include-archived")).toEqual([open, done, cancelled].sort());
    expect(ids("--include-archived", "--status", "cancelled")).toEqual([cancelled]);
  });

  it("replaces full lists atomically, preserves evidence gates and never deletes linked files", () => {
    const { task: created, dir_rel } = task(0, "create", "Audit");
    const { id } = created;
    const refs = Array.from({ length: 8 }, (_, i) => ["--add-evidence", `test-${i}`]);
    const { rev } = task(0, "update", id, ...refs.flat()).task;
    expect(task(2, "update", id, "--add-evidence", "ninth").hint).toContain("--set-evidence");
    task(3, "update", id, "--clear-evidence", "--expected-rev", "1");
    task(2, "update", id, "--clear-evidence", "--set-evidence", "ref");
    task(2, "update", id, "--set-evidence", "one", "two");
    task(2, "update", id, "--clear-docs", "--add-doc", "notes.md");
    task(2, "update", id, "--clear-evidence", "--set-docs", "../outside.md");
    expect(task(0, "show", id).node.task.verification.evidence).toHaveLength(8);
    const { task: replaced } = task(0, "update", id, "--expected-rev", String(rev),
      "--set-evidence", "receipt", "--set-evidence", "logs", "--set-evidence", "logs",
      "--set-docs", "one.md", "--set-docs", "two.md", "--verification-state", "verified");
    expect(replaced.verification.evidence).toEqual(["receipt", "logs"]);
    expect(replaced.docs).toEqual(["one.md", "two.md"]);
    task(2, "update", id, "--clear-evidence");
    const { task: cleared } = task(0, "update", id, "--clear-docs", "--clear-evidence", "--verification-state", "unverified");
    expect(cleared.verification.evidence).toEqual([]);
    expect(cleared.docs).toEqual([]);
    expect(fs.existsSync(path.join(root, dir_rel, "plan.md"))).toBe(true);
    task(2, "done", id);
    task(0, "done", id, "--evidence", "final");
    task(2, "update", id, "--clear-evidence");
  });
});
