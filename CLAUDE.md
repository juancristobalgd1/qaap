# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## ⚠️ AI Agent Quick Reference

**Never run `.ts` source files directly** with `npx tsx`, `ts-node`, or `node` in this repo. Packages import each other's compiled `lib/` output — running source will fail with module-not-found errors. Always compile first.

| Goal | Command |
|---|---|
| Compile TypeScript | `npm run compile` |
| Build + bundle UI (required for UI testing) | `npm run build:browser` |
| Start app | `npm run start:browser` |
| Run all tests | `npm run test` |
| Test one package | `npx lerna run test --scope @theia/package-name` |
| Wait for a background command, server or process | `node scripts/qaap-wait.mjs --file <log> --match <regex> --fail <regex>` (or `--url`, `--exit <pid>`), never a fixed `sleep` |
| Run only the specs an edit affects, no compile (edit loop, not the gate) | `npm run qaap:test:fast [-- <file.ts>] [--grep x]` |
| Compile one package | `npx lerna run compile --scope @theia/package-name` |
| Run one spec (compile its package first) | `(cd packages/<name> && npx mocha ./lib/browser/some-file.spec.js)`, never from the root: only the package directory loads its `package.json#mocha` (JSDOM, isolation), so from the root UI specs fail with a false `document is not defined` |
| Check upstream drift | `node scripts/qaap-drift-check.js` |

**Who does the work (standing order from the owner, applies from the first step of every task):** if you are the main thread on Opus or Fable, you plan, write the brief, review the diff and decide. You do not change files (`Edit`, `Write`, `sed -i`, scripts that rewrite files), compile, or run suites yourself, even when the change is small or a one-liner would do it. Before the first change call `Agent` with `subagent_type: "fast-worker"`, `model: "haiku"` and a complete brief (files, exact change, checks to run, what to report); then read the diff and, if needed, repeat one final check. Sub-agents and Haiku/Sonnet sessions do the work themselves. Details in "Selección de modelos y orquestación".

**Verify sequence after any code change:**
1. `npm run compile` — TypeScript errors
2. `node scripts/qaap-drift-check.js` — drift policy
3. `npm run build:browser` — only if UI changes need testing in browser
4. Tras cambios de UI/producto: reiniciar preview y devolver URL al usuario — ver `.cursor/rules/post-task-build-preview.mdc`.

**Scope & parallel-agent compute discipline (see `doc/qaap-compute-audit.md`):**
- Compile only changed packages via single-process `npx tsc -b packages/<name>` (or `npm run qaap:compile:changed`), lint touched files via `npm run qaap:lint:changed`, and test affected packages via `(cd packages/<name> && npm test)` or `npm run qaap:test:changed`.
- In fresh worktrees, bootstrap dependencies with `npm run qaap:worktree:setup` (Copy-on-Write, ~0 extra disk blocks) instead of `npm ci`, and always export `NX_WORKSPACE_ROOT_PATH="$PWD" NX_DAEMON=false` before invoking `lerna`. Check `df -h` before any full install; prune stale worktree artifacts with `npm run qaap:worktree:prune -- --clean-deps`.
- Run `npm run build:browser` only when frontend/UI/browser-bundle files actually changed. Leave full monorepo builds and Playwright suites to CI; run the macOS legs locally from the start with `npm run qaap:ci:macos-local`, and merge only when they pass (they are off in GitHub unless `QAAP_CI_MACOS=on`).

**Branches:** start each task on a new branch from `origin/master`, never on `master`, and never commit `.qaap/`.

**Critical — surface persists across reload:** F5 in the same tab keeps the active surface (IDE or Work Hub) via `sessionStorage` only; a fresh tab defaults to Work Hub; never `localStorage`, URL or layout restore. Canonical rule: `.cursor/rules/work-hub-reload-default.mdc`.

**Critical — a project is NEVER listed twice in the Work Hub sessions sidebar.** One repository = one card, whatever paths its conversations ran in: the desktop clone (`~/.qaap/workspaces/users/<login>/<owner>/<repo>`), the per-user/legacy prod clone, a trailing slash or casing, and **task worktrees** (`parallelBaseCwd` set) all belong to the source project's card; a worktree never gets a `<project>_<n>` card while its source has one. Cards are matched by canonical identity (`qaapProjectCloneIdentities` / `parseQaapWorkspaceRepoRoot`), never by id or literal URI. Code: `mergeConversationCwdProjects` and `mergeSessionsSidebarProjectsExtracted` in `packages/qaap-work-hub/src/browser/mobile-projects-sessions-sidebar-*`; specs in `mobile-projects-sessions-sidebar-conversation-projects.spec.ts` guard it — never weaken them to make a change pass.

**Critical CI/CD invariants:** every workflow was green on master after #125 (Sep 26, 2026), but the advisory `Build and Test (windows-2022, …)` legs regressed unnoticed (red on every master merge from ≤#297 to #327, Oct 2026) because they are not required checks — #328 fixes them (spec SQLite handle/CRLF/8.3 paths; task sandbox fails closed on win32). When a PR touches specs that write files, spawn git or use temp paths, add the **`ci:full`** label to run the windows/macOS legs before merging, and check the windows legs on master after merges. Before touching tenant spawning (`qaap-tenant-spawn-service.ts`), terminals, preview bootstrap, `examples/playwright` or `.github/workflows`, read `doc/qaap-ci-invariants.md`. Linux-only terminal failures with a 0px xterm textarea mean the spawn wrapper dropped the shell, not an xterm bug. See `.cursor/rules/ci-invariants.mdc`.

## Development Commands

**Essential commands:**
- `npm install` - Install dependencies (runs `theia-patch`, `compute-references`, and lerna `afterInstall` hooks)
- `npm run build:browser` - Builds all packages + bundles Browser example app (preferred during development)
- `npm run compile` - Compile TypeScript only (uses `tsc --build` with project references)
- `npm run lint` - Run ESLint across all packages
- `npm run lint:fix` - Run ESLint with auto-fix
- `npm run test` - Run all tests

**Important:** `npm run compile` only compiles TypeScript. Before UI testing, you must also run `npm run build:browser` to bundle the frontend — otherwise the running browser app won't include your latest changes. Bundling runs via `theia build` (in `@theia/cli` / `application-manager`) and always uses **esbuild**. The configuration files of each app (`esbuild.mjs` and the `gen-esbuild.*.mjs` it imports) are generated by `BundlerGenerator` in `dev-packages/application-manager`.

**Application commands:**
- `npm run start:browser` - Start browser example at localhost:3000
- `npm run start:electron` - Start electron application
- `npm run watch` - Watch mode for development (browser + electron concurrently)

**Package-specific:**
- `npx lerna run compile --scope @theia/package-name` - Build specific package
- `npx lerna run test --scope @theia/package-name` - Test specific package
- `npx lerna run watch --scope @theia/package-name --include-filtered-dependencies --parallel` - Watch package with dependencies

**Running a single test file (after compile):** from the package directory, `(cd packages/<name> && npx mocha ./lib/browser/some-file.spec.js)`.

**Test infrastructure:** Tests use Mocha + NYC (Istanbul) for coverage. Config at `configs/mocharc.yml` and `configs/nyc.json`. Each package's `npm test` runs via the `theiaext test` wrapper defined in `dev-packages/private-ext-scripts`, which executes `nyc mocha --config ../../configs/mocharc.yml "./lib/**/*.*spec.js"`.

**Qaap persistence:** Node-owned persistent `qaap-*-store.ts` implementations use `@theia/qaap-persistence` and the built-in `node:sqlite` runtime with WAL and `synchronous=FULL`. Legacy JSON/JSONL files are imported once and retained for rollback; see `doc/qaap-sqlite-persistence.md`. This runtime sets the repo's Node.js minimum (see Technical Requirements).

## Architecture

**Monorepo Structure:**
- Lerna-managed monorepo with ~96 packages in `packages/` (19 of them `qaap-*`)
- `/packages/` - Runtime packages (core + extensions)
- `/dev-packages/` - Development tooling (application-manager, cli, eslint-plugin, ext-scripts)
- `/examples/` - Sample applications (browser, electron, browser-only, playwright)
- `/configs/` - Shared config files (tsconfig, eslint, mocha, nyc)

**Qaap product layer (`@theia/qaap-*`, fork-specific):**
- Example apps should depend on **`@theia/qaap-product`** once; it pulls `qaap-element-inspector`, `qaap-work-hub`, and `qaap-product-theme` and exposes a minimal frontend module so the extension collector loads them transitively.
- **`@theia/mini-browser`** still lists **`@theia/qaap-element-inspector`** directly (DI and imports from that package).
- **Work Hub package layers (September 2026 split of the old `qaap-mobile-shell` monolith):** `qaap-mobile-shell` (mobile mechanics only: gestures, touch scroll, keyboard, bottom bar, narrow layout) < `qaap-shared-core` (DTOs, clients, project services, GitHub/dev-preview backends) < `qaap-diff-review` < `qaap-agents-ui` < `qaap-transcript` < `qaap-composer` < `qaap-work-hub` (Work Hub UI + the frontend composition root that binds everything and imports all product stylesheets in cascade order). Imports only point down this list; `node scripts/qaap-package-graph-check.js` enforces no cycles, no undeclared `@theia/qaap-*` imports and no relative import escaping a package. When a lower layer needs a higher UI, type the host field with a structural contract (`qaap-transcript-host-contracts.ts`, `qaap-composer-host-contracts.ts`) instead of importing the class. Mapping and tooling: `scripts/qaap-refactor/split-*.js`, `doc/qaap-mobile-shell-split-plan.md`.
- Narrow mobile viewport breakpoint for TypeScript: **`MOBILE_NARROW_VIEWPORT_MEDIA_QUERY`** and **`matchesMobileNarrowViewport()`** in `packages/core/src/browser/shell/mobile-layout-state.ts` (keep CSS using the same `767px` breakpoint in sync). Narrow-viewport rules for menus / side panel / dialogs live in **`@theia/qaap-product-theme`** (`qaap-menus-narrow-viewport.css`, `qaap-sidepanel-narrow-viewport.css`, `qaap-dialog-narrow-viewport.css`); apps without that package will not get those overrides.
- **Mobile touch scroll (critical):** nested lists inside flex overlays must use `min-height: 0` + native overflow and be listed in `qaap-mobile-touch-scroll.css` and `MOBILE_VERTICAL_SCROLL_SELECTOR` (`mobile-vertical-touch-scroll.ts`). See `.cursor/rules/mobile-touch-accessibility.mdc`.

**Platform-specific code organization (per package):**
- `src/common/` - Shared JavaScript APIs (runs everywhere)
- `src/browser/` - Browser/DOM APIs (InversifyJS DI container for frontend)
- `src/node/` - Node.js APIs (InversifyJS DI container for backend)
- `src/electron-browser/` - Electron renderer process
- `src/electron-main/` - Electron main process

**Extension entry points** are declared in each package's `package.json` under `theiaExtensions`:

```json
"theiaExtensions": [{
  "frontend": "lib/browser/editor-frontend-module",
  "backend": "lib/node/editor-backend-module"
}]
```

**Extension System:**
- Dependency Injection via InversifyJS (property injection preferred over constructor injection)
- Contribution Points pattern for extensibility (CommandContribution, MenuContribution, KeybindingContribution, FrontendApplicationContribution, etc.)
- Three extension types: Theia extensions (build-time), VS Code extensions (runtime), Theia plugins (runtime)

## Upstream-Drift Policy

**The rule:** all new Qaap product code lives under `packages/qaap-*`. Do not modify files inside upstream Theia packages (`packages/<anything not starting with qaap->`). Drift is enforced in CI by `scripts/qaap-drift-check.js`: every file that differs from the reviewed Theia revision pinned in `scripts/qaap-upstream-base.txt` must be either inside `packages/qaap-*`, matched by a regex in the `ALLOWED` list (with a comment explaining why), or listed in `scripts/qaap-drift-baseline.txt` (historical drift, currently limited to `examples/*` and `dev-packages/cli`; CI fails only on NEW drift outside both lists. Trim stale entries after each extraction: regenerate the file from the report output, keeping only paths that still differ).

### Extraction patterns by change type

When a Qaap product behaviour requires changing a Theia file, use one of these patterns instead of editing the upstream file:

| Change type | Extraction pattern |
|---|---|
| Preference default | Add a new `PreferenceContribution` in a `qaap-*` package |
| Branding string | Rebind the `Symbol`-backed messages object, or use `FrontendApplicationConfigProvider.applicationName` |
| CSS rule | Add the rule to a `qaap-product-theme` stylesheet and import it from `qaap-product-theme-frontend-module.ts` |
| Service / widget behaviour | Subclass the upstream class in `qaap-*` and `rebind(UpstreamClass).to(QaapSubclass)` in the frontend module |
| Contribution (menu / keybinding / command) | Add a new `Contribution` in `qaap-*`; never edit the upstream one |
| "Fork lag" (upstream improved a file we haven't picked up) | `git checkout upstream/master -- <file>` and re-verify build; not really product code |

### Workflow per extraction

1. Read the diff: `git diff upstream/master -- <file>`.
2. Decide: real product code → extract (next step); fork lag → revert with `git checkout upstream/master -- <file>` and skip to step 4.
3. If extracting: create or edit a `packages/qaap-*` package, add the rebind in its frontend module, then revert the upstream file (`git checkout upstream/master -- <file>`).
4. Drop the matching regex from `ALLOWED` in `scripts/qaap-drift-check.js`.
5. Verify in this order: `npm run compile`, `node scripts/qaap-drift-check.js`, `npm run build:browser`, and (for UI behaviour) `npm run start:browser` plus exercising the affected flow at the relevant viewport.
6. Commit per extraction so a regression can be bisected.

### Tracking upstream

The extraction campaign's end state was reached in July 2026: everything outside `packages/qaap-*` is byte-identical to upstream, a commented `ALLOWED` seam, or a recorded baseline entry. To adopt a newer Theia: `git fetch upstream`, repoint `refs/heads/upstream/master` to the new tip, then fast-forward every file the fork never diverged from (blob-identity criterion: HEAD blob == old-upstream blob → pure upstream-side drift) in one mechanical commit, and bring product-seam files forward with a 3-way `git merge-file` (fork / old upstream / new upstream). Advance `scripts/qaap-upstream-base.txt` to the new SHA only as part of that deliberate triage, and re-run `node scripts/qaap-drift-check.js`.

**A Theia upgrade must not change the IDE for Qaap users.** Compiling is not enough: a class Qaap extends can keep its signature and stop doing its job. An upgrade PR is ready only when:
1. `examples/playwright/src/tests/qaap-ide-contract.test.ts` passes **unedited**. It drives the IDE through Qaap's own buttons (terminal, editor, TypeScript errors, Markdown preview, side bars, AI settings, chat, IDE/ADE switch) and fails on dependency-injection errors in the console. It runs in the required Playwright check.
2. What upstream removed but Qaap uses has moved to a `packages/qaap-*` package, with its behaviour intact.
3. New upstream packages, contributions, HTTP routes and preference defaults were reviewed and left out unless Qaap wants them (1.75–1.76 hid the AI settings, downloaded a catalog on every load and offered an unauthenticated HTTP API).
4. The upgrade was used on staging with a real session before production.

When an IDE bug reaches a user, add the missing step to the contract test in the same PR as the fix. Qaap code calls Theia services through small helpers in `packages/qaap-shared-core` (e.g. `openIdeTerminal`) rather than repeating the calls in widgets.

The full campaign log — per-package extraction checklists, waves 1–4, the AI waves and server-tools adoption, formalized product policies (e.g. single-root AI functions, PR-review redesign, agent model-alias pinning), Codex session ids and superseded plans — lives in [`doc/qaap-drift-history.md`](doc/qaap-drift-history.md). Read it before re-adopting any `ai-*` file.

## Key Patterns

For more information also look at:
- @doc/coding-guidelines.md
- @doc/Testing.md
- @doc/Plugin-API.md (VS Code extension plugin API)
- @.prompts/project-info.prompttemplate (practical patterns for contributions, widgets, commands, preferences, plugin API, styling)

**Code Style:**
- 4 spaces indentation, single quotes, `undefined` over `null`
- PascalCase for types/enums, camelCase for functions/variables
- Arrow functions preferred, explicit return types required
- Property injection over constructor injection, `@postConstruct()` for initialization

**File Naming:**
- kebab-case for files (e.g., `document-provider.ts`)
- File name matches main exported type
- Platform folders follow strict dependency rules (browser cannot import node, etc.)

**Architecture Patterns:**
- Main-Ext pattern for plugin API (browser Main ↔ plugin host Ext, communicating via RPC)
- Services as classes with DI, avoid exported functions (functions can't be overridden)
- `ContributionProvider` instead of `@multiInject` for collecting multiple implementations
- Use `bindRootContributionProvider` (not `bindContributionProvider`) when binding contribution providers in top-level modules. `bindContributionProvider` retains a reference to whichever child container first resolves it, causing memory leaks. Only use `bindContributionProvider` when contributions are intentionally scoped to a child container (e.g. connection-scoped containers via `ConnectionContainerModule`).
- URI strings for cross-platform file paths, never raw paths
- Localize user-facing strings with `nls.localize()` or `nls.localizeByDefault()`

**Testing:**
- Unit tests: `*.spec.ts`
- UI tests: `*.ui-spec.ts`
- Slow tests: `*.slow-spec.ts`
- Test resources go in `test-resources/` directory

## Technical Requirements

- Node.js ≥24.15.0 (`engines` in root `package.json`; Theia 1.75 dropped Node 22); `.nvmrc` pins 24, CI tests 24.x and 26.x
- TypeScript ~5.9.3 with strict settings (target ES2022, module CommonJS)
- React 19 for UI components, compiled with the automatic JSX runtime (`jsx: react-jsx`, `jsxImportSource: @theia/core/shared/react`): JSX files only import React when they use `React.*` types or APIs
- Monaco Editor for code editing

**Key Technologies:**
- Express.js for backend HTTP server
- InversifyJS for dependency injection
- Lerna for monorepo management
- esbuild for application bundling (webpack support was removed in 1.75.0)
- Lumino 2.x for widget system (tabs, panels, dock layout)

**Key Config Files:**
- `configs/base.tsconfig.json` - TypeScript base config (all packages extend this)
- `eslint.config.mjs` - the one ESLint 10 flat config; upstream rules in `configs/*.eslint.mjs`, Qaap overrides in `scripts/qaap-eslint-ratchet.js`
- `configs/mocharc.yml` - Mocha test runner config
- `configs/nyc.json` - Test coverage config



## Selección de modelos y orquestación

Política obligatoria: usa el modelo adecuado a la complejidad real de cada tarea; reserva Opus para pensar, revisar y decidir, y usa Haiku para ejecutar trabajo rutinario. Prioriza calidad y seguridad, no el ahorro a cualquier precio.

**Opus (`claude-opus-5-5`, sesión principal o agente `deep-reasoner`):** revisiones profundas de código y auditorías de seguridad; planificación de funcionalidades complejas y arquitectura; bugs difíciles, problemas sistémicos y regresiones; decisiones con impacto transversal; revisar planes antes de cambios grandes o arriesgados; validar resultados de trabajos complejos.

**Haiku (`claude-haiku-5-5`, agente `fast-worker` o `Explore`) como primera opción para:** tareas agénticas sencillas y bien delimitadas; exploración inicial y recopilación de información; cambios mecánicos, repetitivos o de alcance reducido; documentación y configuración sencillas; ejecutar comprobaciones y clasificar errores; subagentes de tareas rutinarias y de bajo riesgo. No mantengas Opus haciendo trabajo mecánico ni leyendo archivos enteros que Haiku puede resumir.

**Escalado:** si una tarea de Haiku exige razonamiento profundo, tiene ambigüedades importantes, toca arquitectura o seguridad, o falla repetidamente, detenla y pide a `deep-reasoner` (Opus) que analice el problema o revise el plan. No escales automáticamente lo sencillo.

**Reglas de ejecución:**
- Conserva el modelo actual si la tarea ya está avanzada y cambiarlo pierde contexto útil.
- Antes de delegar, da al agente instrucciones, archivos relevantes, restricciones y criterios de aceptación claros.
- No des nada por terminado sin verificar los cambios y ejecutar las pruebas pertinentes.
- Comprueba qué modelo se usa realmente (`/model`, el selector de la app o el frontmatter `model:` de `.claude/agents/*.md`); escribir un nombre de modelo en un documento no cambia el modelo activo. Para un subagente puntual, pasa `model: "haiku"` u `model: "opus"` en la llamada a Agent.
- Registra en `docs/HANDOFF.md` las tareas pendientes, el estado de validación y las limitaciones relevantes para continuar desde otra cuenta.

**Reutiliza subagentes (caché por agente):** para iterar con el mismo deep-reasoner o Codex, continúa con `SendMessage` en lugar de lanzar un agente nuevo — respawnear re-paga todo el contexto cacheado.

Codex (/codex:rescue --background) es un ingeniero experto al nivel de deep-reasoner, desde otra perspectiva: trátalo como un par, no como un revisor. Decisiones de alto riesgo: asigna la misma tarea a deep-reasoner + Codex en paralelo y sintetiza lo mejor de ambos, sin mostrarle a ninguno la respuesta del otro.
