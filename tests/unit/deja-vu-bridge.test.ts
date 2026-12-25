import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runDoctor } from "../../src/application/doctor.js";
import { searchHistory } from "../../src/application/history.js";
import { initWorkspace } from "../../src/application/init.js";
import { createDefaultConfig } from "../../src/core/schema/config.js";
import { buildWorkspacePaths } from "../../src/infrastructure/fs/root.js";

const tmpDirs: string[] = [];

function makeTempWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tz-deja-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("External deja-vu history bridge (pure lexical, zero embeddings)", () => {
  it("degrades gracefully when deja binary is absent without breaking core", async () => {
    const root = makeTempWorkspace();
    await initWorkspace(root);
    const paths = buildWorkspacePaths(root);

    const cfg = createDefaultConfig();
    cfg.history_bridge.binary = "nonexistent-deja-binary-xyz";
    fs.writeFileSync(paths.configPath, JSON.stringify(cfg, null, 2), "utf8");

    const res = await searchHistory(paths, "callback");
    expect(res.available).toBe(false);
    expect(res.reason).toContain("not found");

    const doc = await runDoctor(paths);
    expect(doc.ok).toBe(true);
    expect(doc.checks.some((c) => c.name === "history.deja-vu" && c.level === "warn")).toBe(true);
  });

  it("passes --no-embed, --project, --json, and DEJA_TUI=0 to deja binary and flags double-injection hooks in doctor", async () => {
    const root = makeTempWorkspace();
    await initWorkspace(root, { hosts: ["claude"] });
    const paths = buildWorkspacePaths(root);

    // Create an executable mock `deja` binary that echoes its args & env
    const mockDeja = path.join(root, "mock-deja");
    fs.writeFileSync(
      mockDeja,
      `#!/usr/bin/env node
if (process.argv.includes('--version')) { console.log('deja 0.26.3-mock'); process.exit(0); }
console.log(JSON.stringify({ argv: process.argv.slice(2), DEJA_TUI: process.env.DEJA_TUI, DEJA_EMBED_URL: process.env.DEJA_EMBED_URL }));
`,
      { mode: 0o755 },
    );

    const cfg = createDefaultConfig();
    cfg.history_bridge.binary = mockDeja;
    fs.writeFileSync(paths.configPath, JSON.stringify(cfg, null, 2), "utf8");

    const res = await searchHistory(paths, "jwt refresh", { harness: "pi", limit: 4 });
    expect(res.available).toBe(true);
    const echoed = res.data as { argv: string[]; DEJA_TUI: string; DEJA_EMBED_URL: string };
    expect(echoed.argv).toContain("--no-embed");
    expect(echoed.argv).toContain("--json");
    expect(echoed.argv).toContain("--project");
    expect(echoed.argv).toContain(root);
    expect(echoed.argv).toContain("--harness");
    expect(echoed.argv).toContain("pi");
    expect(echoed.DEJA_TUI).toBe("0");
    expect(echoed.DEJA_EMBED_URL).toBe("");

    // Inject a conflicting `deja hook` entry into .claude/settings.json and verify doctor warns
    const claudeSettings = JSON.parse(fs.readFileSync(path.join(root, ".claude/settings.json"), "utf8"));
    claudeSettings.hooks.SessionStart.push({
      matcher: "startup",
      hooks: [{ type: "command", command: "deja hook session-start" }],
    });
    fs.writeFileSync(path.join(root, ".claude/settings.json"), JSON.stringify(claudeSettings, null, 2));

    const doc = await runDoctor(paths);
    expect(doc.checks.some((c) => c.name === "history.deja-vu.hooks" && c.level === "warn")).toBe(true);
  });
});
