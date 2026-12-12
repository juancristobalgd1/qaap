# Bundled backend in production

Production (the root `Dockerfile` `CMD`) and per-tenant backends (`qaap-docker-orchestrator.ts`, `tenantBackendEntry()`)
boot the **bundled** backend `examples/browser/lib/backend/main.js` (esbuild, production mode, minified, no source maps,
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
- Rollback for tenants without a rebuild: `QAAP_TENANT_BACKEND_ENTRY=src-gen` in the control-plane env (compose passes it through);
  tenant backends are recreated on the next spawn because the command is part of `tenantBackendMatches`. Control plane: revert the `CMD`.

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
