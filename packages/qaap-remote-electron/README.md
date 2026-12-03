# @theia/qaap-remote-electron

Qaap desktop **Remote-SSH, phase F1** (design: `qaap-remote-ssh-design.md` §1, §3.3, §4, §5/F1). It hardens and
enables Theia's own Remote-SSH (`@theia/remote`) in the Electron app. Nothing here runs in the browser app or on
qaaq.dev (hosted SSH is another package, `qaap-remote`).

How it works: Theia uploads Node.js and the whole backend to the server, starts the backend there and the window then
talks to that backend through an SSH tunnel (model A in the design). This package changes four things around it and
adds one UI entry (in the project picker).

| Upstream behaviour | What this package does | Where |
|---|---|---|
| Accepts **any host key** (no `hostVerifier`): a man in the middle can feed the user a rogue backend | Trust-on-first-use against `~/.ssh/known_hosts` | `qaap-remote-ssh-connection-provider.ts`, `qaap-host-key-verifier.ts`, `qaap-known-hosts.ts` |
| Starts the remote backend with `--hostname=0.0.0.0` and no authentication | `--hostname=127.0.0.1` (the SSH `direct-tcpip` tunnel only needs loopback); port regex adjusted | `qaap-remote-setup-service.ts` |
| Copies only `package.json` and `lib/{backend,frontend,webview}` | Also copies the Qaap packages' runtime files | `qaap-remote-copy-contribution.ts`, `qaap-remote-copy-registry.ts` |
| Fails late (after uploading Node) on a platform without native dependencies | Fails first, with the reason | `qaap-remote-setup-service.ts` |
| `SSH: Connect to Host…` is a command palette entry | **Open SSH server…** in the project picker's "Add" section | `qaap-remote-add-project-contribution.ts`, `qaap-remote-server-picker.ts`, `qaap-remote-ssh-dialog.ts` (a centered dialog) |

## Host key verification

`QaapRemoteSSHConnectionProvider` subclasses Theia's `RemoteSSHConnectionProviderImpl` and passes `ssh2` a `hostVerifier`.

- Known key (in `~/.ssh/known_hosts` or the system file: `/etc/ssh/ssh_known_hosts`, `%ProgramData%\ssh\ssh_known_hosts` on Windows):
  connects silently. Plain, `[host]:port`, wildcard, `!negated` and hashed (`|1|`, `HashKnownHosts`) entries are understood;
  `@revoked` blocks a key.
- Unknown host: the "Open SSH server" dialog (below) shows the `SHA256:…` fingerprint (what `ssh-keygen -lf` prints) and asks
  "Trust this server?". As in OpenSSH, nothing trusts by default: the user must **type `yes`** or paste the
  fingerprint (the "Trust and connect" button stays disabled until then); Cancel, Escape or anything else refuses. `yes` appends a line to
  `~/.ssh/known_hosts` (creating `~/.ssh` 0700 and the file 0600). The backend evaluates the typed answer itself (`qaapTrustsHostKey`), so
  the verdict never depends on how the frontend read it. Outside the dialog (Theia's own `SSH: Connect to Host…`) the same question is a quick input.
- Known host, new key type: asked again with an explicit man-in-the-middle warning (a warning box in the dialog), naming the key types already known. The handshake
  prefers the key types already recorded (only those ssh2 can negotiate: a `sk-ssh-ed25519@openssh.com` line is ignored for that purpose,
  it does not block the host), so a server offering several key types is checked against the one the user trusted.
- **Changed key: refused**, with an OpenSSH-style warning naming both fingerprints (in the dialog: a "Host key changed" view whose only button is Back;
  no field, no accept, no retry). There is no "accept anyway": remove the old line with `ssh-keygen -R <host>` and connect again. A revoked key is refused the same way.
- **Fail closed:** a `known_hosts` file that exists but cannot be read (EACCES, EISDIR, EIO…) refuses the connection with a message that
  names the file; only a missing file (ENOENT) counts as empty.
- Timing: ssh2's 20 s `readyTimeout` would also run while the user reads the question, so it is disabled and replaced by an own 20 s
  timer for the TCP/handshake/authentication phases that pauses during the question (which has its own 5-minute limit). If the
  connection closes, fails or times out while the question is open, the question is cancelled and nothing is written to `known_hosts`.
- `ssh_config` options honoured for the check: `UserKnownHostsFile` (read; the first file receives new keys; `none` records nothing),
  `GlobalKnownHostsFile`, `HostKeyAlias` and `StrictHostKeyChecking yes` (an unknown host or a new key type is refused without asking).
  Paths understand `~`, `%d` and `%%`; a directive using any other `%` token is ignored (the default file is used).
  Not implemented: `StrictHostKeyChecking accept-new`/`no` (they keep the prompt, which is never laxer than OpenSSH for a changed key),
  `CheckHostIP`, `VerifyHostKeyDNS`, `@cert-authority` lines, and `known_hosts2`.

The provider is rebound in a `ConnectionContainerModule` of this package (`qaapRemoteConnectionModule`): upstream binds
`RemoteSSHConnectionProviderImpl` per frontend connection (it needs that connection's QuickInput), and Theia's own
`ConnectionHandler` resolves `RemoteSSHConnectionProvider` lazily from that container. The package is listed after
`@theia/remote` by the extension collector (it depends on it and the collector is post-order), which the rebind needs;
`qaap-remote-electron-backend-module.spec.ts` checks the order and the resulting bindings.

## Files copied to the server

`QaapRemoteCopyContribution` adds, next to Theia's `package.json` and `lib/{backend,frontend,webview}`:

1. `node_modules/@theia/qaap-*/package.json`
2. `node_modules/@theia/qaap-*/lib/**` and `node_modules/@theia/qaap-*/resources/**`, minus specs (`*.spec.js`, `*.slow-spec.js`, `*.ui-spec.js`,
   `*.spec.cjs`), `*.d.ts`, `*.map`, a package's own `node_modules/` and the `test/` folders under `lib/` (the installer's `files:` in
   `examples/electron/electron-builder.yml` is the base; this list is a subset of it, keep them in step). Symlinks are followed, but a link
   back to a directory the walk is already inside of (including the package itself) is not, so a loop cannot hang the copy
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

## "Open SSH server…" in the project picker (desktop)

The project picker (the "Project <name>" popover of the composer, with Project / Branch / Run in tabs) has an **Add** section:
New local project, Open local project, New GitHub repository, Add repository. In the desktop app this package adds **Open SSH server…**
(codicon `remote`) there. It opens a **centered dialog** (`qaap-remote-ssh-dialog.ts`, styled like the "Add repository" dialog with the
`q-space` / `q-text` tokens; CSS in `style/qaap-remote-ssh-dialog.css`), not a Theia quick pick at the top of the window:

- **Hosts**: the hosts of the SSH config file (`remote.ssh.configFile`, `~/.ssh/config` by default; `Host *` and patterns are skipped; alias
  plus `user@hostname`), with a search box and the keyboard (arrows, Enter, Escape, Tab kept inside). A host with no `User` asks for it.
- **Other host**: host (`host`, `host:port`, `[ipv6]:port`, optionally `user@host`) and user; validated by `qaapParseSshHostInput`
  (`common/qaap-ssh-host-input.ts`) before anything is attempted. A blank user falls back to the SSH config's.
- **Connection**: connecting (spinner, Cancel), a readable error with **Retry**, and close. It connects through
  `QaapRemoteSSHContribution.connectToHost` (`sendSSHConnect` / `openRemote` of Theia's `RemoteSSHContribution`, a **new window** on success),
  never through the `remote.ssh.connect` command, which opens its own input box.
- **Host key and passphrase inside the dialog**: the backend asks the frontend through an RPC service of this package
  (`QaapRemoteSshPromptClient`, path `QAAP_REMOTE_SSH_PROMPT_PATH`, bound per connection with `bindFrontendService`; the frontend end is
  `QaapRemoteSshPromptService`). The dialog attaches to it while its connection runs. Host-key confirmation: see above. Key passphrases,
  passwords and keyboard-interactive answers: Theia's provider asks them through `quickInputService.input`; `QaapRemoteSSHConnectionProvider`
  replaces that field in `@postConstruct` so they reach the dialog as a masked field. No upstream file changed.
  With no dialog attached (Theia's own `SSH: Connect to Host…` command) the frontend service falls back to the quick input and notifications, as before.
- **Cancelling**: Cancel / closing the dialog during a connection abandons it. The backend cannot be interrupted (upstream's
  `establishConnection` takes no cancellation), so the attempt runs on until it ends, but every question it still asks is refused (the service
  stays attached until then, so nothing falls back to the quick input) and no window opens for it.
- State lives in `QaapRemoteSshDialogModel` (no DOM; it holds the TOFU and "changed key is a dead end" rules), drawn by `QaapRemoteSshDialog`;
  `QaapRemoteServerPicker` loads the config, creates both and attaches the prompt handler.

Authentication is what OpenSSH would use: the user's config, `ssh-agent` and local keys.

- Preference `qaap.remote.ssh.enabled` (default `true`); off removes the entry (it is registered and unregistered as the preference changes).
  Only loaded in Electron (`frontendElectron` / `backendElectron`), so the browser app has no entry and no extra DOM.
- Layering: `qaap-composer` and `qaap-work-hub` cannot depend on this package. The contract lives in `qaap-shared-core`
  (`QaapAddProjectAction`: id, label, optional description, `iconClass`, optional `order`, `run()`; registry `qaapAddProjectActions`).
  `QaapRemoteAddProjectContribution` registers the action on start. The registry is a module-level instance because those menus are
  plain DOM classes created outside the DI container. Every "add a project" menu reads it: the composer's project picker
  (`mobile-projects-sticky-composer-workspace-ui.ts`), the project switcher QuickPick (`qaap-project-switcher-service.ts`), the Work Hub
  sidebar `+` menu (`mobile-projects-sessions-sidebar-ui-streaming.ts`) and the footer of the "Add repository" dialog
  (`mobile-open-repository-dialog.ts`).

## How the desktop app loads it

`@theia/qaap-product` lists `@theia/qaap-remote-electron` in `dependencies` (and `tsconfig` references), and
`examples/electron` depends on `@theia/qaap-product` (and already on `@theia/remote`). The package declares
`frontendElectron` and `backendElectron` entries only, so the browser app (which also depends on `qaap-product`) loads nothing from it.
No file under upstream packages or `examples/` changed.

## Tests

```
npx tsc -b packages/qaap-remote-electron packages/qaap-composer packages/qaap-work-hub
npx mocha --config configs/mocharc.yml \
  'packages/qaap-remote-electron/lib/**/*.spec.js' \
  packages/qaap-shared-core/lib/browser/qaap-add-project-actions.spec.js \
  packages/qaap-composer/lib/browser/mobile-projects-sticky-composer-workspace-ui.spec.js \
  packages/qaap-work-hub/lib/browser/qaap-project-switcher-service.spec.js \
  packages/qaap-work-hub/lib/browser/mobile-projects-sessions-sidebar-head-popover.spec.js
```

- `qaap-remote-ssh-connection-provider.spec.ts` runs the real provider against an in-process `ssh2` server: unknown host asks with
  the fingerprint, only `yes`/the fingerprint trust and record the key, known key is silent, a changed key refuses (never offered for
  confirmation), a slow answer does not hit the handshake timeout, an unanswered or dropped connection cancels the question and records
  nothing, `ssh_config` host-key options apply.
- `qaap-known-hosts.spec.ts` / `qaap-host-key-verifier.spec.ts`: parser, matching, lookup, verdicts. The `known_hosts` lines and the
  fingerprint were also cross-checked with OpenSSH's `ssh-keygen -F/-l` (plain and `-H` hashed).
- `qaap-remote-setup-service.spec.ts`: start arguments (`--hostname=127.0.0.1`), port regex, platform check.
- `qaap-remote-copy-*.spec.ts`: file selection (installed app and source checkout) and the real `RemoteCopyService` tarball.
- `qaap-remote-electron-backend-module.spec.ts`: Theia's module plus this one in an Inversify container (rebinds, order, per-connection provider).
- `qaap-ssh-config-hosts.spec.ts`, `qaap-remote-add-project-contribution.spec.ts`: the host list and the registration (preference-gated). The menus'
  own specs check that they show a registered action and nothing when none is registered.
- `qaap-ssh-host-input.spec.ts` (host / port / user validation), `qaap-remote-ssh-prompts.spec.ts` (what trusts a host key: `yes` or the fingerprint, nothing else).
- `qaap-remote-ssh-dialog-model.spec.ts` (views, TOFU, **a changed or revoked key can never be accepted**, cancelling), `qaap-remote-ssh-dialog.spec.ts`
  (the DOM in jsdom: list, search, keyboard, form errors, spinner / error / Retry, the host-key and passphrase fields, the refusal view with only "Back"),
  `qaap-remote-server-picker.spec.ts` (opens the dialog, attaches and detaches the prompt handler), `qaap-remote-ssh-prompt-service.spec.ts` (dialog vs quick-input fallback).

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

1. Project picker → Add → **Open SSH server…** lists `qaap-e2e`; choose it → fingerprint prompt (type `yes`) → progress "Installing application on remote…" → new window.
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
