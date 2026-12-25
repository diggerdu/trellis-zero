import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { initWorkspace } from "../../src/application/init.js";
import { createTask, updateTask } from "../../src/application/task.js";
import { EXIT_CODES, PathSecurityError, ValidationError } from "../../src/core/errors.js";
import { createDefaultConfig, validateConfigRecord } from "../../src/core/schema/config.js";
import { codePointLength, HARD_LIMITS } from "../../src/core/schema/limits.js";
import { validateTaskRecord } from "../../src/core/schema/task.js";
import { assertWithinTrellis, buildWorkspacePaths } from "../../src/infrastructure/fs/root.js";

const tmpDirs: string[] = [];

function makeTempWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tz-schema-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Schema validation, Unicode code-point caps, byte caps, and path security", () => {
  it("enforces exact Unicode code-point limits for Chinese and emoji surrogate pairs", async () => {
    const root = makeTempWorkspace();
    await initWorkspace(root);
    const paths = buildWorkspacePaths(root);

    // 80 Chinese chars -> allowed
    const zh80 = "中".repeat(HARD_LIMITS.taskTitleCp);
    expect(codePointLength(zh80)).toBe(80);
    const r1 = await createTask(paths, { title: zh80 });
    expect(r1.data.task.title).toBe(zh80);

    // 80 emoji (each is 2 UTF-16 code units, 1 Unicode code point) -> allowed
    const emoji80 = "🚀".repeat(HARD_LIMITS.taskTitleCp);
    expect(emoji80.length).toBe(160);
    expect(codePointLength(emoji80)).toBe(80);
    const r2 = await createTask(paths, { title: emoji80 });
    expect(r2.data.task.title).toBe(emoji80);

    // 81 emoji -> rejected, error must NOT echo the oversized raw input
    const secretPayload = `${"🚀".repeat(81)}UNIQUE_OVERSIZE_SENTINEL`;
    await expect(createTask(paths, { title: secretPayload })).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(ValidationError);
      const ve = err as ValidationError;
      expect(ve.exitCode).toBe(EXIT_CODES.VALIDATION_ERROR);
      expect(ve.details.field).toBe("title");
      expect(ve.details.limit).toBe(80);
      expect(ve.details.unit).toBe("codepoints");
      expect(ve.message).not.toContain("UNIQUE_OVERSIZE_SENTINEL");
      expect(JSON.stringify(ve.toJSON())).not.toContain("UNIQUE_OVERSIZE_SENTINEL");
      return true;
    });

    // Verify no extra task directory was created on rejection
    const dirs = fs.readdirSync(paths.tasksDir).filter((d) => !d.startsWith("."));
    expect(dirs).toHaveLength(2);
  });

  it("rejects task.json when all individual fields pass but total UTF-8 bytes exceed 4 KiB", async () => {
    const root = makeTempWorkspace();
    await initWorkspace(root);
    const paths = buildWorkspacePaths(root);

    const created = await createTask(paths, { title: "Initial valid task" });
    const id = created.data.task.id;
    const taskJsonPath = path.join(root, created.data.dir_rel, "task.json");
    const beforeContent = fs.readFileSync(taskJsonPath, "utf8");

    // Fill every field to its individual Chinese limit (3 bytes/codepoint -> > 4096 bytes total)
    const evidence = Array.from({ length: 8 }, (_, i) => `e${i}-${"证".repeat(100)}`);
    const docs = Array.from({ length: 8 }, (_, i) => `docs/d${i}-${"文".repeat(100)}.md`);

    await expect(
      updateTask(paths, id, {
        title: "标".repeat(80),
        description: "描".repeat(300),
        progressSummary: "进".repeat(200),
        nextAction: "下".repeat(150),
        holdReason: "等".repeat(150),
        verificationSummary: "验".repeat(200),
        addEvidence: evidence,
        addDocs: docs,
      }),
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(ValidationError);
      const ve = err as ValidationError;
      expect(ve.details.field).toBe("task.json");
      expect(ve.details.unit).toBe("bytes");
      expect(ve.details.limit).toBe(4096);
      expect(Number(ve.details.actual)).toBeGreaterThan(4096);
      return true;
    });

    // Original file must remain byte-for-byte untouched on rejection
    expect(fs.readFileSync(taskJsonPath, "utf8")).toBe(beforeContent);
  });

  it("rejects unknown fields in strict task.json schema and rejects embed=true in config.json", () => {
    const now = new Date().toISOString();
    expect(() =>
      validateTaskRecord({
        schema_version: 1,
        rev: 1,
        id: "t-a1b2c3",
        slug: "demo",
        title: "Demo",
        description: "",
        status: "pending",
        priority: "P2",
        parent: null,
        depends_on: [],
        owner: null,
        claimed_at: null,
        progress: { summary: "", next_action: "" },
        hold_reason: null,
        verification: { state: "unverified", summary: "", evidence: [] },
        tags: [],
        docs: [],
        created_at: now,
        updated_at: now,
        completed_at: null,
        meta: { sneaky: "unbounded" },
      }),
    ).toThrow(ValidationError);

    const cfg = createDefaultConfig();
    expect(() =>
      validateConfigRecord({
        ...cfg,
        history_bridge: { ...cfg.history_bridge, embed: true },
      }),
    ).toThrow(ValidationError);

    // Tighter limit allowed; looser limit rejected
    expect(validateConfigRecord({ ...cfg, limits: { taskTitleCp: 60 } }).limits.taskTitleCp).toBe(60);
    expect(() =>
      validateConfigRecord({ ...cfg, limits: { taskTitleCp: 120 } }),
    ).toThrow(ValidationError);
  });

  it("blocks path traversal and symlink escape outside .trellis/", async () => {
    const root = makeTempWorkspace();
    await initWorkspace(root);
    const paths = buildWorkspacePaths(root);

    expect(() => assertWithinTrellis(paths.trellisDir, "../outside.json")).toThrow(PathSecurityError);
    expect(() => assertWithinTrellis(paths.trellisDir, "/etc/passwd")).toThrow(PathSecurityError);

    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "tz-outside-"));
    tmpDirs.push(outsideDir);
    const escapeLink = path.join(paths.trellisDir, "escape-link");
    fs.symlinkSync(outsideDir, escapeLink);

    expect(() =>
      assertWithinTrellis(paths.trellisDir, path.join(escapeLink, "evil.json")),
    ).toThrow(PathSecurityError);
  });
});
