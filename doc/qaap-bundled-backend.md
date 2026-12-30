# Bundled backend in production

> **Status (Dec 13): disabled by default.** The image `CMD` and per-tenant backends boot the unbundled
> `src-gen/backend/main.js` again. The bundle is opt-in only: `QAAP_TENANT_BACKEND_ENTRY=bundle` (tenant backends,
> `tenantBackendEntry()`). The bundled `lib/backend/main.js` is the same build described below.

## Status (Dec 13): disabled by default

Evidence, staging, Dec 13: tenant backends booted with the bundled `lib/backend/main.js` had a broken terminal (no shell
prompt, no output) and broken git/SCM status. Switching only the tenant entry back to `src-gen/backend/main.js` fixed both
immediately, verified live. The pre-warmed writer-lock handoff does not need the bundle: module loading happens before the
writer lock is taken, so the unbundled entry costs nothing there.

Revert: the `Dockerfile` `CMD` boots `src-gen/backend/main.js` again; `tenantBackendEntry()` returns `src-gen/backend/main.js`
unless `QAAP_TENANT_BACKEND_ENTRY=bundle`; the launch gate, the runsc probe and the prewarm lock accept either entry.
The usage-limits version fix (`resolveQaapPackageFile`) stays.

Before re-enabling the bundle, fix and prove on staging:

1. Native module resolution for node-pty: `pty.node` must load from `lib/prebuilds/linux-x64/` in the bundle (check the
   `@theia/bundle-plugin` copy and the path the bundled `node-pty` resolves at runtime, not only `require` in the build).
2. Git/SCM paths under the bundle: `git status`, diff and commit from the Work Hub and the IDE SCM view in a tenant backend
   (the git wrapper and the paths it resolves via `qaap-package-file.ts`).
3. Then the staging checklist below, items 3 and 4 included, on a tenant booted with `QAAP_TENANT_BACKEND_ENTRY=bundle`.

Boots on the VPS, for reference: warm 4.1-4.5 s vs 5.1 s, cold 5.7-10.4 s vs 11-13.5 s (not worth the breakage).

## Round 8 (Dec 30): what is proven and what is not

Still disabled. Nothing here changes the image `CMD` or `QAAP_TENANT_BACKEND_ENTRY`.

Proven, with the evidence:

1. **Native copies were not awaited (fixed).** `@theia/bundle-plugin` `onEnd` called the copies of `trash`, `ripgrep` and
   `pty` without awaiting them, so a failed copy was an unhandled rejection after esbuild had reported success. Now they are
   awaited. Probe with esbuild 0.28.1: an async `onEnd` that throws makes `build()` reject ("Build failed with 1 error").
   `dev-packages/bundle-plugin/src/esbuild-plugin.spec.ts` fails on the old code (`Missing expected rejection`) and passes on
   the fix. This does not explain the Dec 13 failure: nothing shows a copy failing there.
2. **The image check now proves the bundle's natives (`scripts/qaap-image-runtime-check.js`).** It asserts
   `lib/backend/main.js` exists, `lib/prebuilds/linux-x64/pty.node` exists and `require`s, and `lib/backend/native/rg` is
   executable and `rg --version` exits 0, each with a message that names the file. The block was run on this Mac against the
   production bundle (paths and platform adapted to darwin-arm64): PASS. With a missing bundle folder it fails with
   `The bundled backend is missing ... did not produce it`. It has NOT run in the Linux image.
3. **The path is the one node-pty uses inside the bundle.** The bundled `loadNativeModule` (node-pty 1.2.0-beta.12) tries
   `["build/Release", "build/Debug", "prebuilds/<platform>-<arch>"]` relative to `..` and `.`. From `lib/backend` that is
   `lib/prebuilds/linux-x64/pty.node`, which is where the esbuild plugin copies it.
4. **`resolveQaapLegalPagesDir` fallback was wrong in the bundle (fixed).** Its `path.resolve(__dirname, '../../resources/legal')`
   resolves to `examples/browser/resources/legal` from `lib/backend`, which does not exist. It only mattered when
   `lib/frontend/legal/terms.html` was absent (the copy is skipped without `@theia/qaap-product`). It now walks up to the
   installed package with `findQaapPackageFile`. The existing spec covers the unbundled lookup; the bundle branch is not
   tested directly. `resolveQaapProductStaticDir` has the same `__dirname` sibling fallback, reached only after the packaged
   walk-up fails. Left as is.

Not proven: the **Git/SCM** cause. Checked by reading and not reproduced:

- Tenant git goes through `QaapTenantSpawnService.spawnArgvPreparedAsync` / `wrapGitForTenant`, and the sandbox exec client and
  exec server are located with `resolveQaapPackageFile` (walk-up included). No bundle-only path was found.
- `packages/process/src/node/process.ts` uses `__dirname` only as the default terminal cwd.
- This repo has no `packages/git`; the git paths are in `qaap-diff-review` and `qaap-cloud-workspace` and call `git` from `PATH`.
- A container run was not done: the bundle needs Linux native modules, and this Mac's `node_modules` holds darwin binaries.
  Needed: on a Linux tenant (or a Linux container with its own install and the bundle), run `git status`, diff and commit through
  the Work Hub and the IDE SCM view, with the bundled and the unbundled entry, and compare the traces.

Boot timing, macOS (Apple silicon), production bundle (`npm run build:production`) vs `src-gen/backend/main.js`, same tree:
5 alternated rounds per entry, medians, isolated HOME and XDG dirs, a free port, image `CMD` flags (`--no-cluster`,
`--hostname`, `--port`, `--plugins`, `--ovsx-router-config`). "loaded" is the `modules loaded` log line; "serving" is the
first HTTP response on `/qaap/api/health`; RSS is read with `ps` at serving time.

| Entry | loaded | serving | RSS |
|---|---|---|---|
| `src-gen/backend/main.js` | 779 ms | 847 ms | 220 MB |
| `lib/backend/main.js` (bundle) | 611 ms | 688 ms | 345 MB |

The bundle boots about 0.15 s sooner here but uses about 57% more RSS. Staging checklist item 11 requires RSS not higher, so
this blocks re-enabling until it is measured on the VPS. These numbers are macOS, not the VPS (the older VPS figures above are
from a different run).

Still open before re-enabling: the Git/SCM cause or a fix for it, staging checklist items 2 to 11 on a tenant booted with
`QAAP_TENANT_BACKEND_ENTRY=bundle`, and the RSS measurement on the VPS.

## Original design (bundle, currently opt-in)

The root `Dockerfile` `CMD` and per-tenant backends (`qaap-docker-orchestrator.ts`, `tenantBackendEntry()`)
used to boot the **bundled** backend `examples/browser/lib/backend/main.js` (esbuild, production mode, minified, no source maps,
built by `npm run build:production` in the image) instead of the unbundled `src-gen/backend/main.js`.
Measured on the VPS: warm 4.1-4.5 s vs 5.1 s, cold 5.7-10.4 s vs 11-13.5 s.

## Rules

- A backend file that ships next to compiled code (helper scripts, resources, icons, `package.json`) must be located with
  `findQaapPackageFile` / `resolveQaapPackageFile` / `findQaapRepositoryFile` (`@theia/qaap-shared-core/lib/node/qaap-package-file`),
  with the unbundled `__dirname` layout as `directCandidate`. In the bundle `__dirname` is `examples/browser/lib/backend`, and
  the helper walks up to `node_modules/@theia/<package>/...` (workspace symlinks present in the image at `/app/node_modules/@theia`).
  Never use bare `path.join(__dirname, '../..', x)` or `require.resolve` for such files.
- Natives are copied next to the bundle by `@theia/bundle-plugin` (`lib/backend/native/{rg,*.node}`, `lib/prebuilds/<platform>-<arch>`).
  `lib/backend/{plugin-host,ipc-bootstrap,parcel-watcher,backend-init-theia,plugin-vscode-init}.js` are separate bundle entries.
- Process detection by command line must accept both entries: `(src-gen|lib)/backend/main.js` (`qaap-vps-launch-gate.sh`).
- Opt-in for tenants without a rebuild: `QAAP_TENANT_BACKEND_ENTRY=bundle` in the control-plane env (compose passes it through);
  tenant backends are recreated on the next spawn because the command is part of `tenantBackendMatches`. Control plane: the `CMD`
  boots `src-gen` by default.

## Staging validation checklist (cannot be proven locally)

On the staging image (Linux, uid 0 control plane, rootless tenant daemon), with the image's real `/app` tree:

1. Control plane boots; `/qaap/api/health?probe=ready` 200; log shows `Backend server: modules loaded`; build SHA matches.
2. Plugin host: open the IDE surface with a project; a VS Code extension activates (log `PLUGIN_HOST(...) starting instance`,
   a `lib/backend/plugin-host.js` child exists); per-tenant plugin host git wrapper still runs as the agent uid.
3. Terminal opens in IDE and Work Hub (node-pty needs `lib/prebuilds/linux-x64/pty.node`; 0px xterm textarea = spawn problem).
4. File watcher (edit a file externally, tree refreshes; `parcel-watcher.js` + `native/watcher.node`), search in workspace and file
   search (`native/rg` is executable by the tenant user), git status/diff/commit/worktree in the tenant.
5. Task sandbox: broker starts; exec server source is read (`qaap-task-sandbox-exec-server.js`), exec client is spawned by path
   (`resolved path` under `/app/node_modules/@theia/qaap-cloud-workspace/lib/node/`), a sandboxed task runs a command.
6. System skills: slash skills list shows the bundled skills (`QAAP_SYSTEM_SKILLS_DIR=/opt/qaap/system-skills`), log `Loaded N skills`.
7. Agent turn with each of Claude, Codex, OpenCode, Pi: the Tool Gate hook/extension resolves
   (`resources/qaap-tool-gate-*.mjs`, reached through the `node_modules/@theia/...` symlink path, not the `packages/` realpath:
   check the gate actually blocks a denied command), delegation MCP, `qaaq-git` / `qaaq-preview` / `qaaq-bg` CLIs.
8. Plugin marketplace icons and office viewers (`@theia/qaap-plugins` `src/icons`, `src/office`) render.
9. Preview of a Vite app, task -> PR, usage limits panel (Claude usage request carries the real app version, not `unknown`).
10. Launch gate (`qaap-vps-launch-gate.sh`) reports `PROBE:backend-procs` >= 1 per tenant and no LEAK.
11. Boot timing: compare `modules loaded` and `serving at ... after N ms` against the unbundled numbers above; memory (RSS) not higher.
