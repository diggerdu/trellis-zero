# trellis-zero (`tro`)

**Zero-Python, zero-embedding cross-host project context & DAG task harness for coding agents.**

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
tro init --pi --codex --claude \
  --name "payment-service" \
  --summary "Idempotent payment webhook processor and export pipeline."

tro doctor
tro context
```

## Essential Commands

```bash
# Project brief & bounded L0 context
tro context                                      # Project brief + unfinished DAG + knowledge catalog
tro project set --focus "Complete CSV & JSON export verification"

# Structured tasks (all JSON writes validated at write time)
tro task create --title "Export CSV reports" --priority P1
tro task create --title "Export JSON reports" --priority P1 --hold "Waiting for JSON sample"
tro task create --title "Run CSV analytics" --depends-on t-a3f8c1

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

Every command supports `--json` with a consistent `{ ok, data, error, warnings }` envelope and deterministic exit codes (`0` OK, `1` general error, `2` validation/limit/cycle error, `3` concurrency/rev/claim conflict, `4` hook re-entrancy blocked, `5` pre-write hook rejected).

## Development

```bash
pnpm install
pnpm typecheck
pnpm build
pnpm test
```

## License

[0BSD](LICENSE) (BSD Zero Clause License — zero attribution required)
