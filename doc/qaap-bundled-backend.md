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

## Current state (Dec 30): what is measured, what is still open

Flag off (default, same as master): `QAAP_TENANT_BACKEND_ENTRY` unset, the image `CMD` boots `src-gen/backend/main.js`,
and the build does not produce the entry stub or the compile cache (`QAAP_BACKEND_COMPILE_CACHE` defaults to 0).

Measured (macOS, production bundle, 5 alternated rounds, medians; not the VPS):

| Entry | loaded | serving | RSS |
|---|---|---|---|
| `src-gen/backend/main.js` | 826 ms | 926 ms | 220 MB |
| `lib` bundle, no cache | 652 ms | 737 ms | 327 MB |
| `lib` bundle, read-only cache | 423 ms | 504 ms | 250 MB |

VPS (owner's measurement, 1 CPU, 3 rounds): bundle with cache 4408–6101 ms, 131 MB anonymous; `src-gen` about 145 MB.
A pure-ASCII rewrite of the bundle gave no speed gain and about 20 MB, so it was dropped.

Read-only cache on the image Node (v22.23.3): read as root through a read-only mount, all entries are accepted; a corrupt
entry is rejected and the boot continues. Read as uid 1001 through a read-only mount, Node does not use it
(`Cannot create cache directory`); the tenant backend runs as uid 0, so this case does not matter for the backend.

Terminal through the real backend (disposable containers, staging image, uid 0): `src-gen` and `lib` both give the prompt,
`QAAP_42`, `40 120` after a resize, and a closed channel on `exit`. The client must send what the control plane's proxy
sends: the tenant assertion, the tenant's connection token from its health response, and `Origin` equal to `Host`.
The December 13 staging failure is not reproduced by this probe (uid 0 only; no full tenant secrets env, no runsc).

Remote SSH build id: `computeRemoteBuildId` also hashes `lib/backend/main-app.js` when it exists (only with the cache on).

Cache key mismatch (found with the CI image, Dec 30): the folder CI builds is `v22.23.3-x64-9ac5647c-0`, the folder
the VPS runtime reads is `v22.23.3-x64-9de703df-0`. Zero entries are accepted on the VPS. Ruled out: NODE_OPTIONS (a V8
flag changes the key, `--disable-warning` does not), NODE_ENV, ESM vs CJS, the build's tmpfs mounts, and the container
memory limit (1.5 to 16 GB give the same key on the VPS). Not ruled out: the CPU or the host that builds the image. The
generator now starts its worker with a clean environment and checks the built folder against a clean Node; that check
passes on the CI runner because it compares the runner with itself, so it cannot see the VPS key. The image check
reports `matches this Node: NO` on the VPS. Lib without a hit still boots and serves (probes pass); its anonymous memory
is about 240 MB against about 145 MB for src-gen.

Still open before re-enabling: the December 13 failure (uid 1001, full tenant env, runsc); the RSS on the VPS; a real image
build with `QAAP_BACKEND_COMPILE_CACHE=1` (the `RUN` is not built here); a staging run with `QAAP_TENANT_BACKEND_ENTRY=bundle`.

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
