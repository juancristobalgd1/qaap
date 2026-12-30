# AGENTS.md

Guidance for AI coding agents working in this repository.

## Project overview

This is a Lerna-managed Eclipse Theia monorepo fork for Qaap.

- Runtime packages live in `packages/`.
- Development tooling lives in `dev-packages/`.
- Example applications live in `examples/`.
- Shared configuration lives in `configs/`.
- Qaap product code should live under `packages/qaap-*`.

## Non-negotiable agent rules

- Do not run `.ts` source files directly with `npx tsx`, `ts-node`, or `node`. Packages import compiled `lib/` output from each other, so source execution commonly fails with missing compiled modules.
- Compile before running compiled tests or behavior checks.
- Avoid editing upstream Theia packages unless the task explicitly requires a documented seam. Prefer extracting Qaap behavior into `packages/qaap-*`.
- Keep the upstream-drift policy green. After changes that could affect drift, run `node scripts/qaap-drift-check.js`.
- Treat existing uncommitted changes as user-owned. Do not reset, overwrite, or revert unrelated work.
- User-facing strings must be localized with `nls.localize()` or `nls.localizeByDefault()`.
- CI/CD invariants are critical: before touching tenant spawning, terminals, preview, `examples/playwright` or `.github/workflows`, read `doc/qaap-ci-invariants.md` (each rule fixed a red workflow; e.g. the rlimit fallback must `shift 2`, never add `grepInvert` to hide an unexplained failure).

## Required environment

- Node.js `^22.22.2 || ^24.15.0 || >=26.0.0` (`package.json` engines; required by node-gyp 13.2.0 and tar 8). Node 24 is the recommended default in project docs.
- npm workspaces with Lerna.
- Python 3 and native build tooling may be required by `node-gyp` dependencies.

## Common commands

| Goal | Command |
| --- | --- |
| Install dependencies | `npm install` |
| Compile TypeScript | `npm run compile` |
| Build browser app bundle | `npm run build:browser` |
| Start browser app | `npm run start:browser` |
| Run lint | `npm run lint` |
| Run all tests | `npm run test` |
| Run Theia package tests | `npm run test:theia` |
| Run browser tests | `npm run test:browser` |
| Run Playwright tests | `npm run test:playwright` |
| Check Qaap upstream drift | `node scripts/qaap-drift-check.js` |
| Generate drift report | `npm run qaap:drift-report` |

Package-scoped commands:

```sh
npx lerna run compile --scope @theia/package-name
npx lerna run test --scope @theia/package-name
npx lerna run watch --scope @theia/package-name --include-filtered-dependencies --parallel
```

Run a single test file only after compiling its package, and always from the package's directory. Mocha loads `package.json#mocha` (JSDOM setup for the UI packages, isolation hooks for `@theia/qaap-cloud-workspace`) only from there; from the root those specs fail with a false `document is not defined`:

```sh
(cd packages/qaap-work-hub && npx mocha ./lib/browser/some-file.spec.js)
```

## Shell pitfalls (macOS, zsh)

Claude Code loads `scripts/qaap-agent-shell-env.sh`, which fixes these. Other agents must avoid them:

- Quote globs: `grep -rn x --include='*.ts' packages`. Unquoted, zsh aborts with `no matches found`, and a later pipe hides it.
- `timeout` does not exist on macOS. Use your tool's own time limit, or run `. scripts/qaap-agent-shell-env.sh` first.
- `${PIPESTATUS[0]}` is empty in zsh (it is `${pipestatus[1]}`). Do not judge a test run piped into `tail` or `grep` by a blank exit code: read the pass/fail summary, or write the output to a file and check `$?`.

## Verification expectations

For most code changes (prefer low-compute incremental commands when running parallel agents; see `doc/qaap-compute-audit.md`):

1. `npx tsc -b packages/<pkg>` (or `npm run qaap:compile:changed`; reserve full `npm run compile` for cross-cutting changes)
2. `npm run qaap:lint:changed`
3. `node scripts/qaap-drift-check.js`
4. Run targeted package tests (`(cd packages/<pkg> && npm test)` or `npm run qaap:test:changed`).

For browser/UI changes only:

1. Compile affected packages (`npx tsc -b ...` or `npm run qaap:compile:changed`)
2. `npm run build:browser` (skip on backend-only, script-only, test-only, or docs-only tasks)
3. `npm run start:browser` (avoid killing `:3000` when another parallel session owns it)
4. Exercise the affected flow manually or with Playwright.

## Parallel-agent compute discipline

- **Worktree setup:** use `npm run qaap:worktree:setup` (Copy-on-Write `node_modules` + precompiled TS seeding, ~0 extra disk blocks) instead of running `npm ci` in every worktree. Reclaim stale worktree disk with `npm run qaap:worktree:prune -- --clean-deps`.
- **Nested worktrees:** always export `NX_WORKSPACE_ROOT_PATH="$PWD" NX_DAEMON=false` before running `lerna`, or invoke `tsc -b` / `mocha` directly.
- **Memory & concurrency caps:** keep `NODE_OPTIONS=--max-old-space-size=4096` (or `2048` for lint), prefer `qaap:lint:changed` over full-package ESLint, and run `npm run qaap:ci:macos-local -- --workers 2` for the macOS legs of every PR, which must pass before merging (off in GitHub unless the repository variable `QAAP_CI_MACOS` is `on`).

## Qaap product constraints

- Surface persists across reload (critical): F5 in the same tab keeps the active surface (IDE or Work Hub) via `sessionStorage` only; a fresh tab defaults to Work Hub; never `localStorage`, URL or layout restore. Canonical rule: `.cursor/rules/work-hub-reload-default.mdc`.
- Example apps should depend on `@theia/qaap-product` once so the Qaap product extensions are pulled transitively.
- Keep mobile viewport behavior synchronized between TypeScript helpers and CSS breakpoints.
- For nested scrollable mobile overlays, ensure flex children use `min-height: 0` with native overflow where needed.

## Upstream-drift workflow

When touching a non-`qaap-*` package:

1. Inspect the upstream diff:

   ```sh
   git diff upstream/master -- path/to/file
   ```

2. Decide whether the difference is:
   - Qaap product behavior: extract it into `packages/qaap-*` where possible.
   - Fork lag: re-adopt upstream.
   - A documented seam: keep it allowlisted with a clear comment.

3. Re-run:

   ```sh
   npm run compile
   node scripts/qaap-drift-check.js
   ```

## Code style

- Use 4 spaces for indentation.
- Use single quotes for strings.
- Prefer `undefined` over `null`.
- Use PascalCase for types/enums and camelCase for functions, methods, properties, and variables.
- Use kebab-case filenames named after the primary exported type.
- Prefer arrow functions.
- Declare explicit return types.
- Prefer property injection over constructor injection in InversifyJS classes.
- Use `@postConstruct()` for initialization.
- Use `ContributionProvider` rather than `@multiInject`.
- Use `bindRootContributionProvider` in top-level modules unless contributions are intentionally child-container scoped.
- Use URI strings for cross-platform file paths rather than raw filesystem paths.

## Architecture reminders

- Platform folders have strict dependency boundaries:
  - `src/common/`: shared APIs.
  - `src/browser/`: browser and DOM frontend code.
  - `src/node/`: backend Node code.
  - `src/electron-browser/`: Electron renderer code.
  - `src/electron-main/`: Electron main process code.
- Theia extension entry points are declared in each package’s `package.json` under `theiaExtensions`.
- Services should generally be classes with DI bindings. Avoid exported free functions for behavior that may need overriding.

## Useful references

- `CLAUDE.md` contains additional repo-specific handoff notes and current drift history.
- `doc/Developing.md` covers build and development setup.
- `doc/Testing.md` covers test conventions.
- `doc/coding-guidelines.md` covers Theia style rules.
- `doc/Plugin-API.md` covers plugin API patterns.
