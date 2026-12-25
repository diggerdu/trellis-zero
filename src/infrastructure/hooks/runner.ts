import { execFile } from "node:child_process";
import { HookRejectedError } from "../../core/errors.js";
import type { HookDef, WriteEvent } from "../../core/schema/config.js";
import { IN_HOOK_ENV, LOCK_NONCE_ENV } from "../fs/lock.js";

export interface HookPayload {
  event: WriteEvent;
  target_path: string;
  before: unknown;
  after: unknown;
}

export interface HookRunResult {
  hook: string;
  ok: boolean;
  exitCode: number | null;
  stderr: string;
  timedOut: boolean;
}

function runSingleHook(
  hook: HookDef,
  cwd: string,
  payload: HookPayload,
  extraEnv: Record<string, string>,
): Promise<HookRunResult> {
  return new Promise((resolve) => {
    const child = execFile(
      hook.command,
      hook.args ?? [],
      {
        cwd,
        timeout: hook.timeout_ms,
        maxBuffer: 64 * 1024,
        windowsHide: true,
        env: {
          ...process.env,
          ...extraEnv,
          TRELLIS_ZERO_EVENT: payload.event,
          TRELLIS_ZERO_TARGET_PATH: payload.target_path,
        },
      },
      (err, _stdout, stderr) => {
        if (!err) {
          resolve({ hook: hook.name, ok: true, exitCode: 0, stderr: stderr.trim().slice(0, 300), timedOut: false });
          return;
        }
        const execErr = err as NodeJS.ErrnoException & {
          killed?: boolean;
          code?: number | string;
          signal?: NodeJS.Signals | null;
        };
        const timedOut = Boolean(execErr.killed) && (execErr.signal === "SIGTERM" || execErr.signal === "SIGKILL");
        const exitCode = typeof execErr.code === "number" ? execErr.code : null;
        const msg = (stderr || execErr.message || "hook failed").trim().slice(0, 300);
        resolve({ hook: hook.name, ok: false, exitCode, stderr: msg, timedOut });
      },
    );

    if (child.stdin) {
      child.stdin.on("error", () => {
        // Ignore EPIPE when hook exits without reading stdin
      });
      child.stdin.end(JSON.stringify(payload));
    }
  });
}

function matchingHooks(hooks: HookDef[], event: WriteEvent): HookDef[] {
  return hooks.filter((h) => !h.events || h.events.length === 0 || h.events.includes(event));
}

export async function runPreWriteHooks(
  hooks: HookDef[],
  cwd: string,
  payload: HookPayload,
  lockNonce: string,
): Promise<void> {
  const active = matchingHooks(hooks, payload.event);
  for (const hook of active) {
    const res = await runSingleHook(hook, cwd, payload, {
      [IN_HOOK_ENV]: "1",
      [LOCK_NONCE_ENV]: lockNonce,
    });
    if (!res.ok) {
      const reason = res.timedOut
        ? `Pre-write hook "${hook.name}" timed out after ${hook.timeout_ms}ms.`
        : `Pre-write hook "${hook.name}" rejected ${payload.event}${res.stderr ? `: ${res.stderr}` : "."}`;
      throw new HookRejectedError(hook.name, reason, {
        exit_code: res.exitCode,
        timed_out: res.timedOut,
      });
    }
  }
}

export async function runPostWriteHooks(
  hooks: HookDef[],
  cwd: string,
  payload: HookPayload,
): Promise<string[]> {
  const warnings: string[] = [];
  const active = matchingHooks(hooks, payload.event);
  for (const hook of active) {
    const res = await runSingleHook(hook, cwd, payload, {});
    if (!res.ok) {
      warnings.push(
        res.timedOut
          ? `post-write hook "${hook.name}" timed out (${hook.timeout_ms}ms)`
          : `post-write hook "${hook.name}" failed: ${res.stderr || "non-zero exit"}`,
      );
    }
  }
  return warnings;
}
