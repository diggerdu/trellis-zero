import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ConflictError, HookReentrancyError } from "../../core/errors.js";
import { assertWithinTrellis } from "./root.js";

export const IN_HOOK_ENV = "TRELLIS_ZERO_IN_HOOK";
export const LOCK_NONCE_ENV = "TRELLIS_ZERO_LOCK_NONCE";

export interface WriteLockPayload {
  pid: number;
  hostname: string;
  nonce: string;
  op: string;
  acquired_at: number;
  ttl_ms: number;
}

export interface WriteLockOptions {
  timeoutMs?: number;
  staleTtlMs?: number;
}

const DEFAULT_ACQUIRE_TIMEOUT_MS = 5_000;
const DEFAULT_STALE_TTL_MS = 30_000;
const MALFORMED_GRACE_MS = 2_000;

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException).code;
    // EPERM means the process exists, owned by another user
    return code === "EPERM";
  }
}

function tryReadLock(lockPath: string): { payload: WriteLockPayload | null; mtimeMs: number | null } {
  try {
    const stat = fs.lstatSync(lockPath);
    const raw = fs.readFileSync(lockPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<WriteLockPayload>;
    if (
      typeof parsed.pid === "number" &&
      typeof parsed.hostname === "string" &&
      typeof parsed.nonce === "string" &&
      typeof parsed.acquired_at === "number"
    ) {
      return {
        payload: {
          pid: parsed.pid,
          hostname: parsed.hostname,
          nonce: parsed.nonce,
          op: typeof parsed.op === "string" ? parsed.op : "unknown",
          acquired_at: parsed.acquired_at,
          ttl_ms: typeof parsed.ttl_ms === "number" ? parsed.ttl_ms : DEFAULT_STALE_TTL_MS,
        },
        mtimeMs: stat.mtimeMs,
      };
    }
    return { payload: null, mtimeMs: stat.mtimeMs };
  } catch {
    return { payload: null, mtimeMs: null };
  }
}

function tryRecoverStaleLock(lockPath: string, staleTtlMs: number): boolean {
  const { payload, mtimeMs } = tryReadLock(lockPath);
  const now = Date.now();
  let isStale = false;

  if (payload) {
    const effectiveTtl = Math.min(payload.ttl_ms || staleTtlMs, staleTtlMs);
    const expired = now - payload.acquired_at > effectiveTtl;
    const sameHostDeadPid = payload.hostname === os.hostname() && !isPidAlive(payload.pid);
    isStale = expired || sameHostDeadPid;
  } else if (mtimeMs !== null && now - mtimeMs > MALFORMED_GRACE_MS) {
    // Half-written or corrupted lock file left behind by a crashed writer
    isStale = true;
  }

  if (!isStale) return false;

  // Quarantine via atomic rename before unlink so we never delete a newly acquired live lock
  const quarantine = `${lockPath}.stale.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  try {
    fs.renameSync(lockPath, quarantine);
    try {
      fs.unlinkSync(quarantine);
    } catch {
      // ignore cleanup failure
    }
    return true;
  } catch {
    return false;
  }
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface LockHandle {
  nonce: string;
  lockPath: string;
  release: () => void;
}

export async function acquireWriteLock(
  trellisDir: string,
  op: string,
  options: WriteLockOptions = {},
): Promise<LockHandle> {
  if (process.env[IN_HOOK_ENV] === "1") {
    throw new HookReentrancyError(op);
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_ACQUIRE_TIMEOUT_MS;
  const staleTtlMs = options.staleTtlMs ?? DEFAULT_STALE_TTL_MS;
  const locksDir = assertWithinTrellis(trellisDir, path.join(".runtime", "locks"));
  fs.mkdirSync(locksDir, { recursive: true });
  const lockPath = assertWithinTrellis(trellisDir, path.join(".runtime", "locks", "write.lock"));

  const nonce = crypto.randomBytes(8).toString("hex");
  const deadline = Date.now() + timeoutMs;
  let delayMs = 10;

  while (true) {
    const payload: WriteLockPayload = {
      pid: process.pid,
      hostname: os.hostname(),
      nonce,
      op,
      acquired_at: Date.now(),
      ttl_ms: staleTtlMs,
    };

    try {
      const fd = fs.openSync(
        lockPath,
        fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY,
        0o600,
      );
      try {
        fs.writeFileSync(fd, JSON.stringify(payload), "utf8");
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }

      const release = (): void => {
        const current = tryReadLock(lockPath);
        if (current.payload?.nonce === nonce) {
          try {
            fs.unlinkSync(lockPath);
          } catch {
            // ignore
          }
        }
      };

      return { nonce, lockPath, release };
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") {
        throw err;
      }

      if (tryRecoverStaleLock(lockPath, staleTtlMs)) {
        continue;
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        const holder = tryReadLock(lockPath).payload;
        throw new ConflictError(
          "LOCK_TIMEOUT",
          `Timed out waiting for workspace write lock after ${timeoutMs}ms.`,
          {
            hint: "Another trellis-zero write may still be running; retry shortly.",
            holder_pid: holder?.pid,
            holder_op: holder?.op,
          },
        );
      }

      const jitter = Math.floor(Math.random() * 12);
      await sleepMs(Math.min(remaining, delayMs + jitter));
      delayMs = Math.min(100, delayMs * 2);
    }
  }
}

export async function withWriteLock<T>(
  trellisDir: string,
  op: string,
  fn: (handle: LockHandle) => Promise<T> | T,
  options: WriteLockOptions = {},
): Promise<T> {
  const handle = await acquireWriteLock(trellisDir, op, options);
  try {
    return await fn(handle);
  } finally {
    handle.release();
  }
}
