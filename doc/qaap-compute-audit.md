# Qaap Agent Compute Audit & Parallel-Work Optimization Plan

Date: 2026-12-26  
Host audited: Apple Silicon Mac (12 CPU cores, 18 GiB RAM, 460 GiB SSD — 99 % full / ~8.2 GiB free at audit time)  
VPS reference: 8 CPU cores, 23 GiB RAM, 581 GiB disk (`RAM` saturates before disk)

## 1. Evidence from agent history

Data sources audited:
- **T3 Code local store (`statev2.sqlite`):** 1,066 threads, 4,581 runs (**peak 12 simultaneous runs**; 1,397 runs started while 2–12 agents were already active), **58,337 `command_execution` items**, 2,987 failed/error items.
- **Claude Code sessions (`~/.claude/projects/*qaap*/*.jsonl`):** 257 session logs, **28,895 Bash invocations** across the 200 newest sessions, and 100+ project memory notes.
- **Local filesystem & worktrees:** **~41 GiB** trapped in 22 duplicated `node_modules` worktrees (`.claude/worktrees` 20 GiB, `~/.t3/worktrees` 16 GiB, `qaap-wt` 2.4 GiB, `qaap.worktrees` 2.5 GiB).

### Top compute time sinks (T3 `command_execution`, 58,337 runs)

| Command family | Count | Failures | Total wall time | Avg | Max | Root bottleneck |
|---|---:|---:|---:|---:|---:|---|
| TypeScript compile (`direct tsc` + `npm run compile` + `lerna/qaap compile`) | 4,044 | 207 | **1,394.6 min (23.2 h)** | 18.6–59.7 s | 927.6 s | 113 parallel `lerna` `tsc` heaps (4–8 GiB RAM), cold worktrees recompiling 75+ upstream Theia packages, Nx root escape in nested worktrees |
| Unit tests (`direct mocha` + `npm/lerna test (nyc mocha)`) | 2,202 | 101 | **1,116.9 min (18.6 h)** | 21.6 s vs **73.5 s** | 1,097.3 s | Default Istanbul (`nyc`) `all: true` + HTML/LCOV reports on every `qaap-*` test run (3.4× slower avg than plain Mocha); serial 550-spec `qaap-cloud-workspace` local runs |
| ESLint (`eslint` / `lerna run lint`) | 1,184 | 18 | **470.3 min (7.8 h)** | 23.8 s | 3,600.0 s | Full-package `@typescript-eslint/parser` programs (~1.5–2.5 GiB RAM each) even when 1–3 files changed; swap thrashing under 2–4 concurrent agents |
| Browser bundle (`build:browser` / `bundle`) | 582 | 11 | **224.1 min (3.7 h)** | 23.1 s | 600.9 s | Unbounded `Promise.allSettled` gzip across 550–1,600 files + Brotli pre-compression in dev builds; workflow rule forcing `build:browser` even on backend/test-only tasks |
| Desktop build (`build:electron` / `qaap-desktop-build-mac-local.sh`) | 304 | 15 | **117.8 min (2.0 h)** | 23.2 s | 2,336.5 s | Fresh `npm ci` (~1.5–2 GiB) + `lerna run compile --concurrency 3` (113 `tsc` heaps causing swap) + 10 GiB free-disk gate |
| Dependency installs & worktrees (`npm ci` + `git worktree`) | 485 | 45 | **115.6 min (1.9 h)** | 12.6–16.2 s | 400.6 s | Duplicating 1.4–2.0 GiB `node_modules` per worktree caused **21+ `ENOSPC` / `SQLITE_FULL` freezes** blocking all parallel agents |
| Compute availability / quota / runners | 358 | 358 | — | — | — | Provider `429` / `RESOURCE_EXHAUSTED` during parallel runs + chronic GitHub `macos-15` runner cancellations forcing local Node 22+24 re-runs |

## 2. Ranked Compute Wins PR Catalog

| Rank | PR | Impact | Risk | Primary Resource Saved |
|---:|---|---|---|---|
| 1 | `compute/worktree-cow-bootstrap-and-prune` | **Very High** | **Low** | Disk (~97 % per worktree), CPU, RAM, eliminates `ENOSPC`/`SQLITE_FULL` |
| 2 | `compute/single-process-incremental-compile` | **Very High** | **Medium** | RAM (-60–75 %), CPU (-50–70 %), fixes nested worktree Nx escape |
| 3 | `compute/drop-default-nyc-from-qaap-tests` | **Very High** | **Medium** | CPU, RAM, disk I/O across local & CI unit tests of all 23 `qaap-*` packages |
| 4 | `compute/dev-skip-frontend-precompression` | **High** | **Low** | CPU, RAM/FD spikes, ~39 MB disk per worktree on every dev `build:browser` |
| 5 | `compute/changed-files-lint-and-parallel-preflight` | **High** | **Low** | RAM (~700 MB vs 2–4 GB/agent), CPU on ESLint and local `qaap:preflight` |
| 6 | `compute/mac-local-build-and-macos-ci-runner` | **High** | **Low** | Disk (~2 GB), RAM/swap & wall time on local Mac desktop builds and macOS CI legs |
| 7 | `compute/qaap-worktree-cow-node-modules` | **High** | **High** | Disk, CPU & RAM inside Qaap's own `QaapConversationWorktreeService` (local mode) |
| 8 | `compute/parallel-agent-compute-workflow-docs` | **High** | **Low** | Prevents unnecessary bundles, port `:3000` collisions, and unbounded parallel installs |

## 3. Parallel-agent operational checklist (local 18 GiB Mac)

1. **Bootstrap worktrees with CoW instead of `npm ci`:** `npm run qaap:worktree:setup` (~17 s, ~45 MB metadata delta vs 1.5–2 GiB + 2–5 min; also seeds unchanged precompiled `lib/` + `.tsbuildinfo`).
2. **Reclaim stale worktree disk before big batches:** `npm run qaap:worktree:prune` (dry-run), then `npm run qaap:worktree:prune -- --clean-deps`.
3. **Always pin Nx/Lerna in nested worktrees:** `export NX_WORKSPACE_ROOT_PATH="$PWD" NX_DAEMON=false`.
4. **Compile incrementally in one process:** `npm run qaap:compile:changed` or `npx tsc -b packages/<pkg>` (never `lerna run compile` across 100+ packages in parallel agents).
5. **Lint only touched files:** `npm run qaap:lint:changed` (~700 MB heap cap) instead of whole-package ESLint.
6. **Test only affected packages without `nyc`:** `npm run qaap:test:changed` or `(cd packages/<pkg> && npm test)`.
7. **Bundle browser only for UI/frontend changes:** skip `npm run build:browser` and `:3000` restarts on backend-only, script-only, test-only, or docs-only tasks.
8. **Run cancelled macOS CI legs efficiently:** `npm run qaap:ci:macos-local -- --workers 2`.
