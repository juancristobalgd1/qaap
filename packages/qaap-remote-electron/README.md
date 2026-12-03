# @theia/qaap-remote-electron

Qaap desktop **Remote-SSH, phase F1** (design: `qaap-remote-ssh-design.md` §1, §3.3, §4, §5/F1). It hardens and
enables Theia's own Remote-SSH (`@theia/remote`) in the Electron app. Nothing here runs in the browser app or on
qaaq.dev (hosted SSH is another package, `qaap-remote`).

How it works: Theia uploads Node.js and the whole backend to the server, starts the backend there and the window then
talks to that backend through an SSH tunnel (model A in the design). This package changes four things around it and
adds one UI entry.

| Upstream behaviour | What this package does | Where |
|---|---|---|
| Accepts **any host key** (no `hostVerifier`): a man in the middle can feed the user a rogue backend | Trust-on-first-use against `~/.ssh/known_hosts` | `qaap-remote-ssh-connection-provider.ts`, `qaap-host-key-verifier.ts`, `qaap-known-hosts.ts` |
| Starts the remote backend with `--hostname=0.0.0.0` and no authentication | `--hostname=127.0.0.1` (the SSH `direct-tcpip` tunnel only needs loopback); port regex adjusted | `qaap-remote-setup-service.ts` |
| Copies only `package.json` and `lib/{backend,frontend,webview}` | Also copies the Qaap packages' runtime files | `qaap-remote-copy-contribution.ts`, `qaap-remote-copy-registry.ts` |
| Fails late (after uploading Node) on a platform without native dependencies | Fails first, with the reason | `qaap-remote-setup-service.ts` |
| `SSH: Connect to Host…` is a command palette entry | "Servers" section in the Work Hub sidebar | `qaap-remote-servers-*.ts` |

## Host key verification

`QaapRemoteSSHConnectionProvider` subclasses Theia's `RemoteSSHConnectionProviderImpl` and passes `ssh2` a `hostVerifier`.

- Known key (in `~/.ssh/known_hosts` or `/etc/ssh/ssh_known_hosts`): connects silently. Plain, `[host]:port`,
  wildcard, `!negated` and hashed (`|1|`, `HashKnownHosts`) entries are understood; `@revoked` blocks a key.
- Unknown host: a QuickInput shows `SHA256:…` (what `ssh-keygen -lf` prints) and asks
  "Are you sure you want to continue connecting?". Yes appends a line to `~/.ssh/known_hosts` (creating `~/.ssh` 0700 and the
  file 0600). No (or Escape) cancels.
- Known host, new key type: asked again, naming the key types already known. The handshake prefers the key types already
  recorded, so a server offering several key types is checked against the one the user trusted.
- **Changed key: refused**, with an OpenSSH-style warning naming both fingerprints. There is no "accept anyway":
  remove the old line with `ssh-keygen -R <host>` and connect again.

The provider is rebound in a `ConnectionContainerModule` of this package (`qaapRemoteConnectionModule`): upstream binds
`RemoteSSHConnectionProviderImpl` per frontend connection (it needs that connection's QuickInput), and Theia's own
`ConnectionHandler` resolves `RemoteSSHConnectionProvider` lazily from that container. The package is listed after
`@theia/remote` by the extension collector (it depends on it and the collector is post-order), which the rebind needs;
`qaap-remote-electron-backend-module.spec.ts` checks the order and the resulting bindings.

## Files copied to the server

`QaapRemoteCopyContribution` adds, next to Theia's `package.json` and `lib/{backend,frontend,webview}`:

1. `node_modules/@theia/qaap-*/package.json`
2. `node_modules/@theia/qaap-*/lib/**` and `node_modules/@theia/qaap-*/resources/**`, minus `*.spec.js`, `*.d.ts`, `*.map` and
   a package's own `node_modules/` (the same selection as `files:` in `examples/electron/electron-builder.yml`; keep them in sync)
3. `scripts/qaap-guarded-bash.mjs` (resolved at run time by `findQaapRepositoryFile`)

These are what `findQaapPackageFile` / `findQaapRepositoryFile` look up on the backend (login page, media, system skills,
Tool Gate hooks, sandbox helpers). They sit under `~/.<app>-<version>-remote/` on the server, where the walk-up from
`lib/backend` finds them. The sources are searched in the installed app (`<app>/node_modules/@theia/qaap-*`) and, when
running from a source checkout, in the hoisted `node_modules` found by walking up from the app directory.

Theia's registry joins `target` onto `path`, so it cannot register a file outside the app directory with an exact target;
`QaapRemoteCopyRegistry` (bound for `RemoteCopyRegistryImpl`) adds `addFile(absoluteSource, target)`.

Not copied: `plugins/` (VS Code extensions: the remote backend starts without the built-in plugin set; see "Not done").

## Native dependencies: result

Theia's `AppNativeDependencyContribution` downloads
`https://github.com/eclipse-theia/theia/releases/download/v<THEIA_VERSION>/native-dependencies-<os>-<arch>.zip`
(`THEIA_VERSION` is `1.73.0` for this repo). Checked on 2026-12-03 against the release API:

| Asset (v1.73.0) | Exists |
|---|---|
| `native-dependencies-linux-x64.zip` (2.8 MB) | yes |
| `native-dependencies-darwin-arm64.zip`, `-darwin-x64.zip`, `-win32-x64.zip` | yes |
| **`native-dependencies-linux-arm64.zip`** | **no** (HTTP 404; upstream's `validatePlatform` also rejects it) |

The linux-x64 zip holds `lib/backend/native/{drivelist.node,keytar.node,rg,watcher.node}` and
`lib/prebuilds/linux-x64/pty.node` (built for plain Node, which is what the remote runs).

**Blocked: Linux arm64 servers.** Nothing was invented: `QaapRemoteSetupService` refuses the platform up front
(`assertNativeDependenciesPublished`) with an explicit message instead of uploading Node and failing later.

Proposal to unblock arm64 (and to own the asset instead of depending on Theia's release):

1. Add a job to `.github/workflows/qaap-desktop-release.yml`, matrix `ubuntu-24.04` (x64) and `ubuntu-24.04-arm` (arm64), that
   runs `npm ci`, `npm run build:browser` and `npm run zip:native:dependencies` (what Theia's
   `native-dependencies.yml` does; the script writes `scripts/native-dependencies-<platform>-<arch>.zip`) and attaches
   `native-dependencies-linux-<arch>.zip` to the `desktop-vX.Y.Z` release. Add the glibc `@parcel/watcher-linux-<arch>-glibc`
   package directory (`node_modules/@parcel/watcher-linux-<arch>-glibc`) to the zip (see the watcher note below).
2. Add a `QaapNativeDependencyContribution` (`RemoteNativeDependencyContribution`) that downloads that asset from
   `https://github.com/juancristobalgd1/qaap/releases/download/desktop-v<app version>/…` and drop the platform check.
   The app version (`applicationPackage.pck.version`) differs from `THEIA_VERSION`, so Theia's URL builder cannot be reused as is.

## "Servers" section in the Work Hub (desktop)

Lists the hosts of the SSH config file (`remote.ssh.configFile`, `~/.ssh/config` by default; `Host *` and patterns are skipped)
with a **Connect** button that runs Theia's connect flow for that host (host key check, setup, then a **new window**
through `windowService.openNewDefaultWindow`). With no hosts, a `q-empty` block offers `SSH: Connect to Host…`
(Theia's command `remote.ssh.connect`). Authentication is what OpenSSH would use: the user's config, `ssh-agent` and local keys.

- Preference `qaap.remote.ssh.enabled` (default `true`); off hides the section. Only loaded in Electron
  (`frontendElectron` / `backendElectron`).
- Why not call `remote.ssh.connect` for each row: that command always prompts for the host and takes no arguments, so rows use
  `QaapRemoteSSHContribution.connectToConfigHostEntry` (a subclass of Theia's `RemoteSSHContribution`, rebound), which calls
  the same `sendSSHConnect` / `openRemote`.
- Layering: `qaap-work-hub` cannot depend on this package. The contract lives in `qaap-shared-core`
  (`QaapWorkHubSidebarSection`, `qaapWorkHubSidebarSections` registry); the Work Hub sidebar renders whatever is registered
  below the task list (`mobile-work-hub-sidebar-sections-host.ts`), and this package registers `QaapRemoteServersSection`
  on start. The registry is a module-level instance because the sidebar is a plain DOM class created outside the DI container.
- Styling: `q-space-*` / `q-text-*` tokens, `q-empty` and `q-skeleton` primitives, `theia-mobile-tasks-inbox-section-label`
  for the heading (`style/qaap-remote-servers.css`). Strings use `nls.localize` in English.

## How the desktop app loads it

`@theia/qaap-product` lists `@theia/qaap-remote-electron` in `dependencies` (and `tsconfig` references), and
`examples/electron` depends on `@theia/qaap-product` (and already on `@theia/remote`). The package declares
`frontendElectron` and `backendElectron` entries only, so the browser app (which also depends on `qaap-product`) loads nothing from it.
No file under upstream packages or `examples/` changed.

## Tests

```
npx tsc -b packages/qaap-remote-electron packages/qaap-work-hub
npx mocha --config configs/mocharc.yml \
  packages/qaap-remote-electron/lib/*/*.spec.js \
  packages/qaap-shared-core/lib/browser/qaap-work-hub-sidebar-sections.spec.js \
  packages/qaap-work-hub/lib/browser/mobile-work-hub-sidebar-sections-host.spec.js
```

- `qaap-remote-ssh-connection-provider.spec.ts` runs the real provider against an in-process `ssh2` server: unknown host asks with
  the fingerprint, trusting records the key, known key is silent, declining and a changed key refuse (a changed key is never offered for confirmation).
- `qaap-known-hosts.spec.ts` / `qaap-host-key-verifier.spec.ts`: parser, matching, lookup, verdicts. The `known_hosts` lines and the
  fingerprint were also cross-checked with OpenSSH's `ssh-keygen -F/-l` (plain and `-H` hashed).
- `qaap-remote-setup-service.spec.ts`: start arguments (`--hostname=127.0.0.1`), port regex, platform check.
- `qaap-remote-copy-*.spec.ts`: file selection (installed app and source checkout) and the real `RemoteCopyService` tarball.
- `qaap-remote-electron-backend-module.spec.ts`: Theia's module plus this one in an Inversify container (rebinds, order, per-connection provider).
- `qaap-ssh-config-hosts.spec.ts`, `qaap-remote-servers-section.spec.ts` (jsdom): the Servers section.

## E2E recipe (not run when this was written: the Docker daemon was off)

Host-key verification against a real sshd. `linuxserver/openssh-server` is Alpine (musl), so it is good for this step
but **cannot run the Node.js that Theia uploads** (glibc build); use the Ubuntu variant below for the full flow.

```sh
mkdir -p /tmp/qaap-e2e && ssh-keygen -t ed25519 -N '' -f /tmp/qaap-e2e/id_ed25519
docker run -d --name qaap-sshd -p 2222:2222 -e PUID=1000 -e PGID=1000 -e USER_NAME=qaap \
  -e PUBLIC_KEY="$(cat /tmp/qaap-e2e/id_ed25519.pub)" -e PASSWORD_ACCESS=false lscr.io/linuxserver/openssh-server

npx tsc -b packages/qaap-remote-electron
S="node packages/qaap-remote-electron/scripts/qaap-ssh-host-key-e2e.js --host 127.0.0.1 --port 2222 --user qaap \
   --key /tmp/qaap-e2e/id_ed25519 --known-hosts /tmp/qaap-e2e/known_hosts"
$S --deny                       # prints the fingerprint, exit 2, known_hosts not created
$S --trust                      # exit 0, prints the command output, known_hosts has `[127.0.0.1]:2222 ssh-ed25519 …`
$S                              # exit 0 with no question
docker rm -f qaap-sshd && docker run … (same command)   # a new container has a new host key
$S                              # exit 2: REMOTE HOST IDENTIFICATION HAS CHANGED
```

(The script was run against a throwaway `ssh2` server instead: deny → exit 2; trust → exit 0; second run silent;
altered `known_hosts` → exit 2 with the warning.)

Full flow (setup, tunnel, window), with a glibc server:

```sh
docker run -d --name qaap-ubuntu-sshd -p 2223:22 ubuntu:24.04 bash -c '
  apt-get update && apt-get install -y openssh-server tar gzip xz-utils curl ca-certificates iproute2 &&
  useradd -m -s /bin/bash qaap && mkdir -p /home/qaap/.ssh /run/sshd &&
  echo "'"$(cat /tmp/qaap-e2e/id_ed25519.pub)"'" > /home/qaap/.ssh/authorized_keys &&
  chown -R qaap:qaap /home/qaap/.ssh && chmod 700 /home/qaap/.ssh && chmod 600 /home/qaap/.ssh/authorized_keys &&
  exec /usr/sbin/sshd -D -e'
printf 'Host qaap-e2e\n  HostName 127.0.0.1\n  Port 2223\n  User qaap\n  IdentityFile /tmp/qaap-e2e/id_ed25519\n' >> ~/.ssh/config
```

Then run the desktop app from source (`cd examples/electron && npm run start`, after `npm run build:browser`-equivalent
electron build) and check, in this order:

1. Work Hub sidebar → **Servers** lists `qaap-e2e`; Connect → fingerprint prompt → trust → progress "Installing application on remote…" → new window.
2. On the server: `docker exec qaap-ubuntu-sshd ss -ltnp | grep node` shows `127.0.0.1:<port>` and **not** `0.0.0.0:<port>`.
3. `docker exec qaap-ubuntu-sshd find /home/qaap/.*-remote/node_modules/@theia -maxdepth 1 -name 'qaap-*'` lists the Qaap packages.
4. In the remote window: open `/home/qaap`, open a terminal (node-pty), edit a file and see the explorer update (file watcher), search in files (ripgrep).
5. Connect again after `docker rm -f` + `docker run` of a new container: refused with the changed-key warning.

## Not done / not tested (F1)

- **Never run end to end** in the Electron app against a real server (no Docker daemon, and no Electron build, which the task
  forbade for disk reasons). Covered: unit specs, the in-process `ssh2` server, DI wiring in Inversify, and the OpenSSH cross-checks above.
- File watcher on the remote: the packaged Qaap app notes that its bundle loads `@parcel/watcher-<platform>` with a computed
  `require()` from `node_modules`, while Theia's native zip ships `lib/backend/native/watcher.node`. Which one the Qaap electron
  bundle uses on the remote was not verified. If watching fails on the server (symptom: "subscribe is not a function"), include
  `node_modules/@parcel/watcher-linux-x64-glibc` in the remote copy (the native-dependencies proposal above does).
- Built-in VS Code plugins are not copied, so the remote window starts without them (themes and language grammars from
  the plugin set); copying `plugins/` is a size/time decision for a later step.
- Qaap modules that assume a local desktop (Seatbelt task sandbox is macOS-only, keytar without a graphical session,
  `isQaapHarnessLaunchOverrideRuntime`) are unreviewed for the `--remote` backend (design §4 point 5).
- Work Hub in the remote window shows the server's state (projects, conversations, agents running there), as in VS Code; it is not a unified view.
- The first connection uploads Node.js plus the app: minutes, and the tar is created before the upload (Theia's `copyToRemote`
  does not wait for the archive stream to flush before starting the upload; the spec waits for it).
- Linux arm64 servers: blocked, see "Native dependencies".
