---
name: qaap-dev
description: Build, test, and verify changes in the QAAP Theia monorepo. Use when making code changes, before reporting a task complete, when unsure which build command to run, or when a shell command related to compilation or testing fails.
version: 1.0.0
---

# QAAP Development Workflow

## Critical rules

- **Never run `.ts` source files directly** with `npx tsx`, `ts-node`, or `node`. Packages import each other's compiled `lib/` output — running source fails with module-not-found errors.
- **`npm run compile` ≠ UI updated.** Compile only produces `.js` in `lib/`. To see changes in the running browser app you must also run `npm run build:browser`.
- **Editing an upstream Theia package?** That's a drift violation. Extract the behaviour to `packages/qaap-*` instead. Check with `node scripts/qaap-drift-check.js`.

## Build commands (low-compute / parallel-agent friendly)

```bash
# Bootstrap a fresh worktree via CoW (~17s, ~0 extra disk blocks) instead of `npm ci`:
npm run qaap:worktree:setup

# Reclaim disk space from stale worktree node_modules (dry-run by default):
npm run qaap:worktree:prune

# Single-process incremental TypeScript compile (preferred over `lerna run compile`):
npx tsc -b packages/<package-name>     # Targeted package + references
npm run qaap:compile:changed           # Changed packages + dependents
npm run compile                        # Full monorepo in one tsc -b process

# Bundle frontend ONLY when UI/browser files changed:
npm run build:browser
```

## Lint & test commands (low-RAM)

```bash
npm run qaap:lint:changed                                 # Changed TS/TSX files only (~700 MB heap)
npm run qaap:test:changed                                 # Affected qaap-* packages (sharded, no nyc)
(cd packages/<package-name> && npm test)                  # One package (loads package.json#mocha)
(cd packages/<package-name> && npx mocha ./lib/...spec.js)# Single compiled spec file
```

## Worktree & parallel-agent safety

- Always set `export NX_WORKSPACE_ROOT_PATH="$PWD" NX_DAEMON=false` before invoking `lerna` inside nested worktrees (`.claude/worktrees/*`) so Nx never escapes to the main checkout.
- Check `df -h` before running `npm ci`; never run more than 2 full installs concurrently.
- Skip `npm run build:browser` and `:3000` restarts on backend-only, script-only, test-only, or docs-only tasks.

## Verify sequence after a code change

1. `npx tsc -b packages/<pkg>` (or `npm run qaap:compile:changed`) — catch TypeScript errors
2. `npm run qaap:lint:changed` — low-RAM ESLint on touched files
3. `node scripts/qaap-drift-check.js` — ensure no unauthorized upstream edits
4. Targeted package tests (`(cd packages/<pkg> && npm test)` or `npm run qaap:test:changed`)
5. `npm run build:browser` — **only** when UI/frontend/browser-bundle files changed

## Common failure causes

| Symptom | Root cause | Fix |
|---|---|---|
| `Cannot find module '@theia/...'` when running a file | Running `.ts` source directly | Compile first: `npm run compile` |
| UI unchanged after compile | Webpack bundle not rebuilt | Run `npm run build:browser` |
| `drift check failed` | Edited an upstream file | Revert or extract to `qaap-*` package |
| TypeScript error on new file | File not in tsconfig | Check `tsconfig.json` in the package |
| `Exit code 1` on bash command | Read the full error output before retrying | Check stderr for the real cause |
