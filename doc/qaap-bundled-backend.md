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

## Round 9 (Dec 30): pure-ASCII bundle, read-only compile cache, VPS reproduction

Still disabled: `QAAP_TENANT_BACKEND_ENTRY` is unset and the image `CMD` boots `src-gen/backend/main.js`.

**Pure-ASCII pass: removed.** It rewrote non-ASCII in regex, template, identifier and comment literals from the AST (313
lines of code) and made the bundle 40 → 0 non-ASCII lines. On the VPS (owner's measurement, 3 alternated rounds, 1 CPU) the
bundle with the cache served in 4408–6101 ms with 131 MB anonymous memory, and with the pass in 4806–5066 ms with 111 MB:
no speed gain and about 20 MB, so it was not kept. `src-gen` is about 145 MB.

**Read-only compile cache (done).** `main.js` is now a stub that enables
`lib/compile-cache` only when that directory exists, then loads `main-app.js` (the whole backend). Node compiles the entry
before running it, so the stub is needed for the entry itself to be cached. The cache is enabled in code, not through
`NODE_COMPILE_CACHE`, so terminals, agents and plugin hosts do not inherit it. The runtime never creates or writes it.
`scripts/qaap-generate-backend-compile-cache.mjs` generates it: it creates the directory, runs the backend in-process,
waits for `/qaap/api/health?probe=ready` and calls `flushCompileCache()`; Node writes only on a normal exit or flush, and
SIGTERM and SIGINT write nothing (checked). The directory and files are then made 0755/0644. The Dockerfile runs it
right after `build:production`. Size measured on this Mac (arm64): 1.0 MiB, one entry file. The image itself was not built.

Macintosh, production bundle, 5 alternated rounds, medians (same method as Round 8; the cache-held-away control was checked
to create no directory):

| Entry | loaded | serving | RSS |
|---|---|---|---|
| `src-gen/backend/main.js` | 826 ms | 926 ms | 220 MB |
| `lib` bundle, no cache | 652 ms | 737 ms | 327 MB |
| `lib` bundle, cache | 423 ms | 504 ms | 250 MB |

RSS on this Mac still stays above `src-gen` with the cache (250 vs 220 MB). The VPS figure (anonymous memory) is a different
metric and was measured by the owner, not here.

Cache mechanics, on the image's own Node (v22.23.3) with a large real module (`@jspm/core` `crypto.js`), VPS disposable
containers, `--read-only`, `--cap-drop ALL`:

- Written as root in a read-write directory: 15 files. Read as root through a read-only mount: all 15 accepted, load 170 ms
  against 240–346 ms without the cache.
- Read as uid 1001 through a read-only mount: **no hit**. Node reports `Cannot create cache directory: no such file or
  directory` and loads without the cache. This is a safe fallback, but I did not explain it. The backend itself runs as uid 0
  inside the rootless tenant daemon (`getTenantContainerUser`), so the case that matters is the root one; agents drop to 1001
  and do not need the cache.
- Corrupt entry (truncated), root, read-only: 14 accepted, the bad entry rejected, Node tries to write a temporary file
  and logs `read-only file system` (debug output only), the load still completes, and the cache tree is unchanged.
- Cache directory absent: no error, no directory created.

Image reproduction on the VPS (the staging image `45cf73eab8`, digest-pinned by staging; disposable containers labelled
`10wh=r8`, `--memory 1500m --cpus 1`, `--network none`, `--read-only`, `--cap-drop ALL`, tenant-style env and synthetic
repository under a `mktemp` directory; removed afterwards; no other container, volume or file touched). Four cases:
`src-gen` and `lib` entries, each as uid 0 and as uid 1001. Every case reached `/qaap/api/health?probe=ready` 200. The git
review API, through the tenant assertion header signed by the image's own code, returned 200 for `changes`, `diff`, `stage`,
`commit-workflow` (real commits) and `history` in all four cases. `node-pty` spawned a bash session (`QAAP_TTY_OK`) for the
`src` entry; for `lib` only the bundle's `pty.node` loads (its JS loader is inside the bundle). **Not reproduced**: git
status, diff and commit fail nowhere in these cases, and the terminal through the backend's WebSocket service was not driven
(it needs Theia's RPC framing), so the reported no-prompt terminal failure is still unexplained.

The owner ran the new image check block on the real image: PASS (recorded here as reported).

Still open before re-enabling: the terminal through the backend service under the bundle (see Round 10);
the Dec 13 staging failure has no cause on this image; the uid-1001 read-only cache miss; the image build with the new
`RUN` (not built here); the RSS figure on the VPS.

## Round 10 (Dec 30): cache failure tolerated, remote build id, consumers checked

- **The cache generation never fails the image build.** Any error (missing bundle, no health answer, a backend that throws
  while loading, no cache file written) prints one `WARNING: backend compile cache not generated (...)` line, removes the
  partial `lib/compile-cache` and exits 0. `scripts/qaap-generate-backend-compile-cache.test.mjs` covers the healthy case and
  the three failure cases (partial cache left behind each time): `node --test scripts/qaap-generate-backend-compile-cache.test.mjs`.
- **The image check only reports the cache** (`INFO:` lines): present or absent, file count and size, and whether every entry
  is root-owned and not writable by group or others. It never fails.
- **Remote SSH build id.** `computeRemoteBuildId` hashes `lib/backend/main-app.js` too when it exists. Without this the stub
  stays the same across builds and a host reused the old backend folder. Builds without `main-app.js` keep the old id.
- **Consumers of `lib/backend/main.js` after the rename to `main-app.js`, checked by reading:**
  - Launch gate (`qaap-vps-launch-gate.sh`) and prewarm lock (`qaap-prewarm-lock.py`): match the command line `lib/backend/main.js`;
    the stub is that process, so unchanged.
  - Plugin host: `plugin-ext-hosted-backend-module.ts` uses `path.join(__dirname, 'plugin-host')`; `__dirname` of `main-app.js`
    is still `lib/backend`.
  - `start` script of `examples/browser`: runs `theia start` (not the bundle), so production start is unaffected.
  - Electron: `electron-builder.yml` packs `lib/**/*`, which includes `main-app.js`; the electron entry is `lib/backend/electron-main.js`.
  - Source maps: production emits none; development is not stubbed (`main.js` stays the bundle).
  - Remote copy: Theia copies the backend folder; the unit spec lists `main.js` only and was not run on a remote host.
  - Not checked: a real Electron build and a remote host run (no runs here).
  - `require.main` is read by yargs only for the usage name; with the stub it is the stub path (cosmetic).
- **The desktop SSH setup copies `lib/backend/main.js` by name in one spec only.**
- **Terminal through the real backend service: works in both entries (uid 0, disposable containers, staging image).**
  The client sends what the control plane's tenant proxy sends: the signed assertion, the tenant's connection token
  from its health response `Set-Cookie`, and `Origin` equal to the internal `Host`. Without the cookie the Socket.IO
  handshake gets 403 (`BrowserConnectionTokenBackendContribution` refuses upgrades without `theia-connection-token`).
  Results, same probe, `src-gen` and `lib` alike: prompt seen; `echo QAAP_$((40+2))` prints `QAAP_42`; after a resize to
  120x40, `stty size` prints `40 120`; `exit` closes the channel. The shell runs as `setpriv --reuid 1001`. The December 13
  staging failure is not reproduced by this probe (uid 0 only; the tenant's full secrets env and the runsc runtime were
  not used).
  A probe with `isPseudo: true` creates a PseudoPty with no process (pid -1, no output): use `isPseudo: false`.
- **Changes since December 13 in the terminal, tenant spawn, package-file and process code: none** (checked with `git log`:
  `packages/terminal/src`, `packages/process/src`, `qaap-tenant-spawn-service.ts`, `qaap-docker-orchestrator.ts`,
  `qaap-package-file.ts`, `qaap-authenticated-ws-request-validator.ts`). The bundler and the native plugin
  (`esbuild-plugin.ts`, `bundler-generator.ts`) have no commit since December 13 either, apart from this round. The December 13
  fix that keeps production on `src-gen` is `8d0074312c`.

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
