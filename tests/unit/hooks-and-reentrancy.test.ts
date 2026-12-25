import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { initWorkspace } from "../../src/application/init.js";
import { createTask, updateTask } from "../../src/application/task.js";
import { EXIT_CODES, HookRejectedError } from "../../src/core/errors.js";
import { createDefaultConfig } from "../../src/core/schema/config.js";
import { buildWorkspacePaths } from "../../src/infrastructure/fs/root.js";

const tmpDirs: string[] = [];
const CLI_BIN = path.resolve("dist/bin/trellis-zero.js");

function makeTempWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tz-hooks-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Pre/Post write hooks, veto safety, and re-entrancy deadlock guard", () => {
  it("allows pre-write hook to veto before creating or mutating files and skips post-write hook", async () => {
    const root = makeTempWorkspace();
    await initWorkspace(root);
    const paths = buildWorkspacePaths(root);

    const markerFile = path.join(root, "post-hook-ran.txt");
    const cfg = createDefaultConfig();
    cfg.hooks.pre_write = [
      {
        name: "reject-wip-title",
        command: process.execPath,
        args: [
          "-e",
          "const fs=require('fs');const p=JSON.parse(fs.readFileSync(0,'utf8'));if(p.after.title.includes('FORBIDDEN')){console.error('forbidden title');process.exit(1);}",
        ],
        timeout_ms: 4000,
      },
    ];
    cfg.hooks.post_write = [
      {
        name: "record-post",
        command: process.execPath,
        args: ["-e", `require('fs').appendFileSync(${JSON.stringify(markerFile)}, process.env.TRELLIS_ZERO_EVENT + '\\n')`],
        timeout_ms: 4000,
      },
    ];
    fs.writeFileSync(paths.configPath, JSON.stringify(cfg, null, 2), "utf8");

    // Vetoed create -> exit 5, no task created, post-hook NOT executed
    await expect(createTask(paths, { title: "FORBIDDEN work" })).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(HookRejectedError);
      expect((err as HookRejectedError).exitCode).toBe(EXIT_CODES.HOOK_REJECTED);
      return true;
    });
    expect(fs.readdirSync(paths.tasksDir)).toHaveLength(0);
    expect(fs.existsSync(markerFile)).toBe(false);

    // Allowed create -> succeeds and runs post-hook
    const ok = await createTask(paths, { title: "Allowed task" });
    expect(fs.readFileSync(markerFile, "utf8").trim()).toBe("task.create");

    // Vetoed update -> original task untouched
    const beforeJson = fs.readFileSync(path.join(root, ok.data.dir_rel, "task.json"), "utf8");
    await expect(updateTask(paths, ok.data.task.id, { title: "FORBIDDEN edit" })).rejects.toThrow(
      HookRejectedError,
    );
    expect(fs.readFileSync(path.join(root, ok.data.dir_rel, "task.json"), "utf8")).toBe(beforeJson);
  });

  it("blocks re-entrant write CLI calls inside a pre-write hook with exit code 4 instead of deadlocking", async () => {
    const root = makeTempWorkspace();
    await initWorkspace(root);
    const paths = buildWorkspacePaths(root);

    const exitCodeFile = path.join(root, "reentrant-exit.txt");
    const hookScript = path.join(root, "reentrant-hook.cjs");
    fs.writeFileSync(
      hookScript,
      `const { spawnSync } = require("child_process");
const fs = require("fs");
const r = spawnSync(${JSON.stringify(process.execPath)}, [
  ${JSON.stringify(CLI_BIN)}, "--cwd", ${JSON.stringify(root)}, "task", "create", "--title", "Nested", "--json"
], { encoding: "utf8" });
fs.writeFileSync(${JSON.stringify(exitCodeFile)}, String(r.status));
process.exit(r.status === 4 ? 0 : 1);
`,
      "utf8",
    );

    const cfg = createDefaultConfig();
    cfg.hooks.pre_write = [
      {
        name: "reentrant-hook",
        command: process.execPath,
        args: [hookScript],
        timeout_ms: 4000,
      },
    ];
    fs.writeFileSync(paths.configPath, JSON.stringify(cfg, null, 2), "utf8");

    const res = await createTask(paths, { title: "Outer task" });
    expect(res.data.task.id).toMatch(/^t-[0-9a-f]{6}$/);
    expect(fs.readFileSync(exitCodeFile, "utf8")).toBe(String(EXIT_CODES.HOOK_REENTRANCY));
  });
});
