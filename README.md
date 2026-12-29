<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/logo-light.svg" />
    <img alt="trellis-zero logo" src="docs/assets/logo-dark.svg" width="96" />
  </picture>
</p>

<h1 align="center">trellis-zero (<code>tro</code>)</h1>

<p align="center">
  <strong>Zero-Python, zero-embedding cross-host project context &amp; DAG task harness for coding agents.</strong>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-10b981?style=flat-square" alt="MIT License" /></a>
  <img src="https://img.shields.io/badge/node-%E2%89%A520-0f172a?style=flat-square&logo=node.js&logoColor=white" alt="Node >= 20" />
  <img src="https://img.shields.io/badge/python-0%20required-10b981?style=flat-square" alt="Zero Python" />
  <img src="https://img.shields.io/badge/embeddings-0%20required-10b981?style=flat-square" alt="Zero Embeddings" />
  <img src="https://img.shields.io/badge/hosts-Pi%20%C2%B7%20Codex%20%C2%B7%20Claude%20Code-0284c7?style=flat-square" alt="Supported Hosts" />
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/hero-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/hero-light.png" />
    <img alt="How trellis-zero works — .trellis/ store, deterministic task DAG, bounded L0 context, and write-time guard" src="docs/assets/hero-dark.png" width="100%" />
  </picture>
</p>

> *"Agents are ephemeral; projects are continuous."*  
> Open a brand-new coding agent session—Pi, Codex, or Claude Code—and immediately know **what this project does**, **what tasks remain unfinished**, **what is ready vs blocked**, and **where to read exact specs and evidence**.

`trellis-zero` pays tribute to [Trellis](https://github.com/mindfold-ai/Trellis) (keeping `.trellis/` and structured task discovery), adopts [mini-trellis](https://github.com/Tiger-zzZ/mini-trellis)'s progressive context disclosure and evidence-based acceptance, incorporates [Beads](https://github.com/gastownhall/beads)'s task-level DAG scheduling, and bridges [deja-vu](https://github.com/vshulcz/deja-vu) (pure lexical mode) for optional conversation archaeology—all in **pure TypeScript** with **zero Python**, **zero embeddings**, and **zero required background daemons**.

## Why trellis-zero?

- **Pure TypeScript (Node.js ≥ 20, ESM)**: No Python runtime scripts, no embedded vector models, no required database servers.
- **Fixed `.trellis/` Workspace**: Clear separation between CLI-managed structured JSON (`project.json`, `task.json`, `config.json`) and agent/human-editable Markdown (`plan.md`, `findings.md`, `progress.md`, `spec/`, `research/`).
- **Write-Time Context Bloat Prevention**: Hard built-in Unicode code-point caps per field, UTF-8 byte caps per JSON file (`task.json ≤ 4 KiB`, `project.json ≤ 2 KiB`), strict `additionalProperties: false`, and bounded L0 context budgets.
- **Task-Level DAG & Evidence-Gated Completion**: Persist only facts (`status`, `depends_on`, `hold_reason`, `owner`, `verification`); derive `ready`, `blocked`, `unblocks`, and cycle checks deterministically. `tro task done` requires observed verification evidence or an explicit waiver.
- **Multi-Agent Concurrency Safety**: Workspace exclusive lock (`.trellis/.runtime/locks/write.lock` with stale-lock quarantine recovery), atomic temp-file + `fsync` + `rename` writes, optimistic concurrency (`--expected-rev`), atomic `claim`/`release`, collision-resistant short-hash IDs (`t-a3f8c1`), and hook re-entrancy protection.
- **Zero-Python Three-Host Integration**: Native adapters for **Pi / Oh My Pi** (with O(1) `state-rev` cache validation), **Codex**, and **Claude Code**—all calling `trellis-zero hook session-start` directly.
- **Clean Unidirectional Migration**: `tro migrate --dry-run` imports legacy Trellis or mini-trellis workspaces through Core's exact same strict validation pipeline (overflowing or legacy-only fields are preserved in `plan.md` / `legacy/` without compromising Core).

## Quick Start

```bash
npm install -g trellis-zero   # installs `trellis-zero` and short alias `tro`

cd your-project
tro init -u your-name         # interactive picker for Pi / Codex / Claude Code + optional brief
# or non-interactive:
tro init -u your-name --pi --codex --claude \
  --name "payment-service" \
  --summary "Idempotent payment webhook processor and export pipeline."

tro doctor
tro context
```

Pi keeps the initial workspace snapshot stable for the session. When a write changes the visible context, the next prompt gets a hidden conversation update instead of a rewritten system prompt. Compaction triggers a fresh snapshot even during a tool loop. Git details are opt-in for new workspaces (`context.include_git` in `.trellis/config.json`).

After upgrading the CLI, run `tro refresh --dry-run`, then `tro refresh` in each existing workspace and reload Pi to update the generated extension. Existing explicit Git settings are preserved. Upgrade all clients sharing a workspace before writing summaries over 200 code points: older versions reject those records.

## Essential Commands

```bash
# Project brief & bounded L0 context
tro context                                      # Project brief + unfinished DAG + knowledge catalog
tro project set --focus "Complete CSV & JSON export verification"

# Structured tasks (all JSON writes validated at write time)
tro task create "Export CSV reports" --summary "Export monthly totals" --priority P1
tro task create --title "Export JSON reports" --priority P1 --hold "Waiting for JSON sample"
tro task create --title "Run CSV analytics" --depends-on t-a3f8c1

# Task visibility (also applies to --json; no automatic archiving)
tro task list                                    # Unfinished tasks
tro task list --all                              # All non-archived tasks, including completed and cancelled
tro task list --status completed                 # Explicit status overrides the unfinished default
tro task list --include-archived                  # Include archived records too

# Multi-agent safe scheduling & coordination
tro task ready                                   # Unblocked, unclaimed tasks
tro task ready --claim --owner pi-worker-1       # Atomically claim highest-priority ready task
tro task blocked                                 # Dependency blockers & external holds
tro task update t-a3f8c1 --summary "Parser done" --next "Run integration suite" --expected-rev 2
tro task done t-a3f8c1 --evidence "tests/csv.test.ts" --verification-summary "12/12 passed"

# Repository lexical knowledge (zero embeddings, CJK + identifier aware)
tro recall "callback idempotency"
tro read "doc:.trellis/spec/payment.md:1-24:a1b2c3d4"

# Optional external conversation history via deja-vu (always --no-embed)
tro history search "callback retry"

# Maintenance & legacy migration
tro doctor
tro refresh --dry-run
tro migrate --dry-run
tro migrate --yes
```

Task titles also accept `--title`. On create, `--summary` means `--description`; on update, `--progress` and `--next-action` alias `--summary` and `--next`; on done, `--summary` and `--verification` alias `--verification-summary`. Progress and verification summaries allow 280 Unicode code points each, still subject to the 4 KiB record cap and stricter workspace limits.

When references fill up, consolidate receipts in `findings.md`. Use `tro task update <id> --set-evidence <ref> --expected-rev <rev>` or `--set-docs <path>`, repeating the option for **every** reference to keep. `--clear-evidence` and `--clear-docs` remove links, not files. Don't mix append, replace and clear for the same list. Reopen a completed task before removing evidence.

Every command supports `--json` with a consistent `{ ok, data, error, warnings }` envelope and deterministic exit codes (`0` OK, `1` general error, `2` validation/limit/cycle error, `3` concurrency/rev/claim conflict, `4` hook re-entrancy blocked, `5` pre-write hook rejected).

## Development

```bash
pnpm install
pnpm typecheck
pnpm build
pnpm test
```

## License

[MIT](LICENSE)
