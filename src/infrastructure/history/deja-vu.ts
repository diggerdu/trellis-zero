import { execFile } from "node:child_process";
import type {
  HistoryProvider,
  HistoryResponse,
  HistorySearchOptions,
  HistoryShowOptions,
} from "./provider.js";

export interface DejaVuBridgeConfig {
  provider: "deja-vu" | "none";
  binary: string;
  timeout_ms: number;
  embed: false;
}

const MAX_OUTPUT_BYTES = 128 * 1024;

function execDeja(
  binary: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
): Promise<{ ok: boolean; stdout: string; stderr: string; notFound: boolean; timedOut: boolean }> {
  return new Promise((resolve) => {
    execFile(
      binary,
      args,
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: MAX_OUTPUT_BYTES,
        windowsHide: true,
        env: {
          ...process.env,
          DEJA_TUI: "0",
          // Enforce zero-embedding guarantee at the environment boundary as well
          DEJA_EMBED_URL: "",
          DEJA_NO_UPDATE_NOTICE: "1",
        },
      },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ ok: true, stdout, stderr, notFound: false, timedOut: false });
          return;
        }
        const e = err as NodeJS.ErrnoException & { killed?: boolean };
        const notFound = e.code === "ENOENT";
        const timedOut = Boolean(e.killed);
        resolve({
          ok: false,
          stdout: stdout ?? "",
          stderr: (stderr || e.message || "").trim(),
          notFound,
          timedOut,
        });
      },
    );
  });
}

function parseJsonOrText(stdout: string): unknown {
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  try {
    return JSON.parse(trimmed);
  } catch {
    return { raw: trimmed.slice(0, 6000) };
  }
}

export class DejaVuHistoryProvider implements HistoryProvider {
  readonly name = "deja-vu";
  private readonly cfg: DejaVuBridgeConfig;

  constructor(cfg: DejaVuBridgeConfig) {
    this.cfg = cfg;
  }

  private disabledResponse(): HistoryResponse {
    return {
      available: false,
      provider: this.cfg.provider,
      reason: "History bridge is disabled in .trellis/config.json (history_bridge.provider = 'none').",
      hint: "Use `trellis-zero recall <query>` for repository Markdown knowledge.",
    };
  }

  private missingResponse(): HistoryResponse {
    return {
      available: false,
      provider: this.name,
      reason: `External binary "${this.cfg.binary}" was not found on PATH.`,
      hint: "Install deja-vu (https://github.com/vshulcz/deja-vu) for local session lookup, or rely on `trellis-zero recall <query>`.",
    };
  }

  async isAvailable(): Promise<{ available: boolean; version?: string; reason?: string }> {
    if (this.cfg.provider === "none") {
      return { available: false, reason: "disabled in config" };
    }
    const res = await execDeja(this.cfg.binary, ["--version"], process.cwd(), Math.min(2000, this.cfg.timeout_ms));
    if (res.notFound) {
      return { available: false, reason: `"${this.cfg.binary}" not found on PATH` };
    }
    if (!res.ok) {
      return { available: false, reason: res.stderr || "deja invocation failed" };
    }
    return { available: true, version: res.stdout.trim().split(/\r?\n/)[0] };
  }

  async search(
    repoRoot: string,
    query: string,
    options: HistorySearchOptions = {},
  ): Promise<HistoryResponse> {
    if (this.cfg.provider === "none") return this.disabledResponse();

    const args = ["search", query, "--project", repoRoot, "--no-embed", "--json"];
    const limit = Math.max(1, Math.min(options.limit ?? 5, 25));
    args.push("--limit", String(limit));
    if (options.harness) args.push("--harness", options.harness);
    if (options.since) args.push("--since", options.since);

    const res = await execDeja(this.cfg.binary, args, repoRoot, this.cfg.timeout_ms);
    if (res.notFound) return this.missingResponse();
    if (!res.ok) {
      return {
        available: true,
        provider: this.name,
        reason: res.timedOut ? `deja search timed out after ${this.cfg.timeout_ms}ms` : res.stderr || "deja search failed",
        hint: "Verify `deja doctor` or run `deja index`.",
      };
    }

    return {
      available: true,
      provider: this.name,
      data: parseJsonOrText(res.stdout),
    };
  }

  async show(
    repoRoot: string,
    sessionId: string,
    options: HistoryShowOptions = {},
  ): Promise<HistoryResponse> {
    if (this.cfg.provider === "none") return this.disabledResponse();

    const args = ["show", sessionId, "--json"];
    if (options.harness) args.push("--harness", options.harness);
    if (options.offset !== undefined) args.push("--offset", String(Math.max(0, options.offset)));
    args.push("--limit", String(Math.max(1, Math.min(options.limit ?? 50, 200))));

    const res = await execDeja(this.cfg.binary, args, repoRoot, this.cfg.timeout_ms);
    if (res.notFound) return this.missingResponse();
    if (!res.ok) {
      return {
        available: true,
        provider: this.name,
        reason: res.timedOut ? `deja show timed out after ${this.cfg.timeout_ms}ms` : res.stderr || "deja show failed",
      };
    }

    return {
      available: true,
      provider: this.name,
      data: parseJsonOrText(res.stdout),
    };
  }

  async last(repoRoot: string, limit = 10, harness?: string): Promise<HistoryResponse> {
    if (this.cfg.provider === "none") return this.disabledResponse();

    const args = ["last", String(Math.max(1, Math.min(limit, 50))), "--project", repoRoot, "--json"];
    if (harness) args.push("--harness", harness);

    const res = await execDeja(this.cfg.binary, args, repoRoot, this.cfg.timeout_ms);
    if (res.notFound) return this.missingResponse();
    if (!res.ok) {
      return {
        available: true,
        provider: this.name,
        reason: res.timedOut ? `deja last timed out after ${this.cfg.timeout_ms}ms` : res.stderr || "deja last failed",
      };
    }

    return {
      available: true,
      provider: this.name,
      data: parseJsonOrText(res.stdout),
    };
  }
}
