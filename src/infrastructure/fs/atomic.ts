import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { assertWithinTrellis, buildWorkspacePaths } from "./root.js";

/**
 * Atomically write a UTF-8 file via same-directory temp file + fsync + rename.
 * Ensures no reader ever observes a truncated or half-written JSON file.
 */
export function atomicWriteFileSync(targetPath: string, content: string | Buffer): void {
  const dir = path.dirname(targetPath);
  const base = path.basename(targetPath);
  fs.mkdirSync(dir, { recursive: true });

  const nonce = crypto.randomBytes(6).toString("hex");
  const tmpPath = path.join(dir, `.${base}.tmp.${process.pid}.${nonce}`);
  const data = typeof content === "string" ? Buffer.from(content, "utf8") : content;

  let fd: number | null = null;
  try {
    fd = fs.openSync(tmpPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o644);
    let offset = 0;
    while (offset < data.length) {
      offset += fs.writeSync(fd, data, offset, data.length - offset);
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;

    fs.renameSync(tmpPath, targetPath);

    // Best-effort directory fsync for crash durability (ignored on platforms that reject dir fsync)
    try {
      const dirFd = fs.openSync(dir, fs.constants.O_RDONLY);
      try {
        fs.fsyncSync(dirFd);
      } finally {
        fs.closeSync(dirFd);
      }
    } catch {
      // Non-fatal on filesystems/OSes where directory fsync is unsupported
    }
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
}

export function atomicWriteTrellisFileSync(
  trellisDir: string,
  targetPath: string,
  content: string | Buffer,
): string {
  const safePath = assertWithinTrellis(trellisDir, targetPath);
  atomicWriteFileSync(safePath, content);
  return safePath;
}

export function bumpStateRevSync(repoRoot: string): string {
  const paths = buildWorkspacePaths(repoRoot);
  const rev = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  atomicWriteTrellisFileSync(paths.trellisDir, paths.stateRevPath, `${rev}\n`);
  return rev;
}

export function readStateRevSync(repoRoot: string): string | null {
  const paths = buildWorkspacePaths(repoRoot);
  try {
    return fs.readFileSync(paths.stateRevPath, "utf8").trim() || null;
  } catch {
    return null;
  }
}
