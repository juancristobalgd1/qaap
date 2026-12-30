# Qaap CI/CD invariants (critical — do not break)

Every rule below fixed a workflow that was red, sometimes for weeks. Each entry says what must stay true, why, what you will see if it breaks, and where it lives. Before changing any of these places, read the entry. If a CI job goes red with one of the listed symptoms, check the matching invariant first.

History: #112, #113 (Sep 25, 2026), #121, #122, #124, #125 (Sep 26, 2026). All workflows were green on master after #125.

## Tenant spawn / terminals (Linux)

### Tenant container network layout and Docker address pools

- **Rule:** tenant workers and backends use a per-tenant internal bridge. When no tenant egress
  proxy is configured, Qaap also attaches a third, per-tenant non-internal bridge for direct
  outbound traffic. Direct egress is enabled only when `QAAP_TENANT_EGRESS_PROXY_IMAGE` is unset;
  when it is configured, containers stay on the internal bridge and use the proxy. Network mode
  `none` disables tenant networking. An empty or blank `QAAP_TENANT_EGRESS_PROXY_IMAGE` counts as
  unset (direct egress), since compose passes `${VAR:-}`. The proxy env includes
  `NODE_USE_ENV_PROXY=1`, because Node 22.23 native fetch ignores `HTTP(S)_PROXY` without it, and
  `NODE_OPTIONS=--disable-warning=UNDICI-EHPA`, because that flag makes every Node process print an
  experimental-feature warning on stderr (in each terminal and each agent CLI log).
- **Docker daemon requirement:** configure `default-address-pools` with enough small subnets on
  every Docker daemon that runs tenant containers. For example, `[{"base":"10.200.0.0/16","size":24}]`.
  Each per-tenant bridge consumes an address pool; without an expanded pool, Docker may exhaust
  its defaults and tenant startup fails while creating a network. Ensure the selected range does
  not overlap the host, VPN, or private network ranges already in use.
- **Symptoms if broken:** Docker reports that it could not find an available, non-overlapping IPv4
  address pool while a tenant starts. Qaap logs the `default-address-pools` setting to check.

### Per-tenant egress allowlist (extra hosts added by the owner)

- **Rule:** the only way to widen one tenant's egress beyond `deploy/qaap-tenant-egress/allowed-domains.txt` is
  `POST /qaap/api/tenant/egress/hosts` (also `GET`, `DELETE ?host=`), served by the **control plane** from the owner's
  **browser session** (not a personal API token, not the tenant-backend assertion; mutations also need same-origin or JSON).
  It is in `isControlPlanePath`, so it is never proxied to a tenant backend, and a tenant backend that runs the module
  answers 404. Hosts are exact, lower-case punycode, at most 32 per tenant; IP literals, wildcards, single-label,
  `.local`/`.internal`/`localhost`, `qaaq.dev` and `QAAP_PUBLIC_HOST` are refused.
- **Mount:** `<control-plane data root>/egress/<tenant-hash>/` (`~/.qaap/egress` by default, `QAAP_TENANT_EGRESS_DATA_ROOT`) is
  mounted **read-only as a directory** at `/etc/squid/tenant/` in that tenant's Squid container; it must stay outside every
  tenant-writable tree (the allowlist class throws otherwise). `domains.txt` is replaced by rename (never edited in place) and always
  starts with the sentinel `.invalid`, so the dstdomain file is never empty. A single-file bind mount would not see the rename.
  `QAAP_DOCKER_REMOTE_TENANT_EGRESS_ROOT` maps the directory for a Docker node; unset, it is the `egress` sibling of
  `QAAP_DOCKER_REMOTE_TENANT_CONFIG_ROOT` (`/opt/qaap-runtime/auth/egress` in production).
- **Reload:** after each write the control plane sends `SIGHUP` to the tenant's Squid (PID 1 with `-N`: reconfigure, no dropped
  connections). `tenantEgressProxyMatches` requires the mount, so every proxy created before this change is recreated once at deploy.
- **Symptoms if broken:** a host the owner added still answers 403 from Squid (`TCP_DENIED`): check the file under the egress
  directory, then the proxy's mounts (`docker inspect qaap-egress-<hash>`) and whether the HUP was sent (control-plane log
  `[qaap-tenant-egress]`). A proxy that restarts in a loop right after deploy usually has a mount source the Docker node cannot see.
- **Guard:** `qaap-tenant-egress-*.spec.ts`, the mount/HUP specs in `qaap-docker-orchestrator.spec.ts` and the image's `squid -k parse`.

### SSH listener of the tenant proxy (port 3129, remote servers)

- **Rule:** `deploy/qaap-tenant-egress/squid.conf` has a second listener, `http_port 3129 name=ssh`, that only serves `CONNECT host:22`
  to servers the owner registered (`ssh-hosts.txt` / `ssh-ips.txt` in the per-tenant directory, written by the control plane only,
  atomically), behind proxy-auth (`ssh.htpasswd`, user `qaap-ssh`; the password is derived from the tenant secret, never stored).
  `ssh-platform-ips.txt` (same directory, control plane only) holds the platform's own addresses as literals; `deny ssh_listener platform_dst`
  sits before every `allow`, so a registered name that resolves to the VPS (DNS rebinding) is a 403 even though the control plane only checks
  at registration. There is no `maxconn` on purpose (per client IP over all listeners: it would block "Test connection" while the agent installs
  packages through 3128). `private_or_special_dst` mirrors `QaapRemoteSshAddressClassifier`, documentation ranges included.
  The `ssh_listener` block must stay the FIRST `http_access` block and end in `deny ssh_listener`: nothing that arrives on 3129 may
  fall through to the 3128 rules, and no 3128 rule may name an `ssh_*` ACL (`qaap-tenant-egress-squid-conf.spec.ts`).
- **Image change:** the first deploy with this `squid.conf` recreates every tenant proxy once (the image is no longer current). The image
  must provide `/usr/lib/squid/basic_ncsa_auth`; the closed defaults (`ssh-*.default.*`, `ssh-platform-ips.default.txt` included) must stay in the `Dockerfile` or a proxy started
  without the per-tenant mount fails `squid -k parse`.
- **Symptoms if broken:** a proxy that restarts in a loop right after deploy: `docker logs qaap-egress-<hash>` (ACL file missing or
  helper not found). Connection test answers `proxy-auth` (credential not in `ssh.htpasswd` yet, or the master secret changed: save
  or remove a server to rewrite it) or `proxy-denied` (server not in `ssh-hosts.txt`).
- **Guard (real Squid):** `.github/workflows/qaap-tenant-egress-squid.yml` runs on changes to `deploy/qaap-tenant-egress/**` and to itself. It builds the
  deploy image, runs `squid -k parse` with the real `squid.conf`, then `deploy/qaap-tenant-egress/smoke-test.sh`: Squid started with the
  orchestrator's HostConfig (user `proxy`, `CapDrop ALL`, read-only root, tmpfs `/tmp`, lists as a read-only directory mount) in front of a
  real sshd on a throwaway `11.77.0.0/24` network (a public range squid.conf does not deny, because 10/8, 172.16/12, 192.168/16 and the documentation ranges, 203.0.113.0/24 included, are denied; it only exists as a local docker bridge). It
  requires: right credential reaches the sshd banner; no or wrong credential is 407; an unregistered name/address, another port or a non-CONNECT
  request is 403; private, loopback, link-local and docker-bridge addresses are 403 even when listed, and so is a registered name that resolves to a
  private address; a public address that is also in `ssh-platform-ips.txt`, and a registered name resolving to it, are 403 (and work again once removed from that file and `SIGHUP`ed); port 22 on 3128 is 403; the lists are re-read on `SIGHUP` (add, then revoke). It is NOT a required check, which is why it may
  filter by `paths` on `pull_request` (a required check must not, see 11); do not add it to the ruleset without removing the filter. Run it locally with
  `bash deploy/qaap-tenant-egress/smoke-test.sh` (needs docker). The sshd is built from the same pinned `debian` base as the proxy, so it pulls no extra image.

### Tenant host loopback guard (rootless Docker, VPS)

- **Rule:** every VPS deploy installs and verifies the tenant host-loopback guard before switching
  containers (`ensure_tenant_loopback_guard` in `scripts/qaap-vps-update.sh`). Loopback traffic
  owned by the rootless Docker UID (`QAAP_TENANT_LOOPBACK_UID`, 1000 on the VPS) to `127.0.0.0/8`
  or `::1` may only continue established flows (replies from rootlesskit port-driver listeners),
  reach the tenant relay on `127.0.0.1:14873` (`QAAP_TENANT_LOOPBACK_ALLOW_TCP`) and the host stub
  resolver on port 53. Everything else is rejected. Never add `4873` (or any control-plane port) to
  the allow-list.
- **Why:** rootless Docker runs with `--net=slirp4netns` and host loopback enabled, so a tenant's
  `http://10.0.2.2:<port>` becomes a host connection from UID 1000 to `127.0.0.1:<port>`. The main
  backend listens on `127.0.0.1:4873` with `QAAP_SKIP_AUTH=true` behind Caddy: tenants reached it
  without authentication (found in production, Oct 2026).
- **Why an allow-list and not `--disable-host-loopback`:** disabling slirp4netns host loopback
  would close the whole path, but tenants still need the relay at `10.0.2.2:14873`, which is
  provisioned on the host outside this repository and has no other address reachable from slirp4netns.
  Moving it (e.g. to a non-loopback host address) is a separate VPS change. Until then the
  allow-list fails closed for every new loopback service. If the relay moves, set
  `DOCKERD_ROOTLESS_ROOTLESSKIT_DISABLE_HOST_LOOPBACK=true` for the rootless daemon and keep this
  guard as defense in depth.
- **How:** `deploy/rootless/qaap-tenant-loopback-guard.sh` (installed as
  `/usr/local/sbin/qaap-tenant-loopback-guard`) atomically rewrites the `QAAP_TENANT_LOOPBACK`
  chain with `iptables-restore --noflush` and keeps its jump as the **first** `OUTPUT` rule, ahead
  of ufw's `-o lo -j ACCEPT`. `qaap-tenant-loopback-guard.service` applies it at boot, before
  `network-pre.target` (and therefore before the lingering rootless Docker user service).
  `qaap-tenant-loopback-guard.timer` re-applies it every minute to repair firewall reloads.
  Settings live in `/etc/default/qaap-tenant-loopback-guard`, written once and never overwritten
  by deploys. The guard is installed when `/run/user/<uid>/docker.sock` exists
  (`QAAP_TENANT_LOOPBACK_GUARD=auto`). Use `1` to force it and `0` to skip it with a warning. If a
  rootless daemon exists and the guard cannot be applied, the deploy fails.
- **Side effect:** the rootless UID is also the `ubuntu` operator account, so its own loopback
  clients (`curl 127.0.0.1:4873`, `ssh -L` as `ubuntu`) are rejected as well. Run host checks as
  root (the deploy user) or through `docker compose exec`.
- **Coexistence:** the hand-installed `qaap-tenant-host-guard` unit (single 4873 REJECT) stays;
  both rules reject 4873 and do not conflict. Rollback: `systemctl disable --now
  qaap-tenant-loopback-guard.timer`, then `qaap-tenant-loopback-guard remove`.
- **Symptoms if broken:** from inside a tenant, `curl http://10.0.2.2:4873/qaap/api/auth/config`
  answers instead of failing with "connection refused". On the host,
  `qaap-tenant-loopback-guard check` fails. If tenants lose DNS or the relay, check the allow-list in
  `/etc/default/qaap-tenant-loopback-guard` and the `journalctl -u qaap-tenant-loopback-guard`.
- **Guard:** `scripts/qaap-tenant-loopback-guard.test.sh` runs in the required `qaap-guards` job.
  It fails if the deploy workflow stops running `qaap-vps-update.sh`, if that script stops
  installing, enabling or verifying the guard before the switch, or if the allow-list changes.

### Deploy runs the CI-verified image (never a VPS source build)

- **Rule:** the root `Dockerfile` pins every base image as `name:version@sha256:<index digest>`, and
  `scripts/qaap-vps-update.sh` exports `QAAP_THEIA_IMAGE` and pulls/verifies the GHCR image
  **before** `run_runtime_state_check` or any other `docker compose run|up theia`.
- **Why:** the runtime-state check starts a temporary `theia` container. Before the fix it ran while
  `QAAP_THEIA_IMAGE` was still unset, so Compose resolved the fallback `qaap-theia:local`. The
  post-deploy prune deletes that tag, so the next deploy (3452a58d3, Oct 6 2026) silently rebuilt
  the whole image on the VPS from moving base tags, and `npm ci` failed compiling `native-keymap`;
  production stayed on the previous release. The pull happens on the image CI already booted and
  verified, so the VPS never needs a toolchain.
- **Symptoms if broken:** the "Deploy over SSH" log shows `Image qaap-theia:local Pulling` →
  `pull access denied` → `Image qaap-theia:local Building` and a Dockerfile build on the VPS.
- **Bumping a base:** resolve the new index digest (`docker buildx imagetools inspect <tag>`), keep
  the version tag next to it, and let the publish + verify jobs prove it before deploying.
- **Guard:** `scripts/qaap-dockerfile-base-pin-check.test.sh` runs in the required `qaap-guards` job.

### Deploys hold traffic instead of 502

- **Rule:** the Theia `reverse_proxy` blocks (`deploy/caddy/Caddyfile`, `previews/duckdns.caddy`) set
  `lb_try_duration 60s`, `lb_try_interval 250ms` and `stream_close_delay 5m`, so a backend restart holds
  requests, Socket.IO handshakes and WebSocket upgrades instead of answering 502. Dial errors are retried for
  every method; once a connection was established only GET is retried (no POST replay). Do **not** add active
  health checks: with a single upstream one false "down" takes the whole site offline, and
  `/qaap/api/health` without `probe=` answers 503 on any failing dependency.
- **Rule:** `refresh_caddy` in `scripts/qaap-vps-update.sh` runs after `ensure_caddy_image` and **before**
  every `drain_agent_turns`, and is hash-gated: unchanged config keeps the running Caddy, changed
  `aliases/` or `previews/` includes reload it, a changed `Caddyfile` (single-file bind mount, inode case) or
  a failed digest read force-recreates it. `caddy validate` always runs first, so a bad Caddyfile fails the
  deploy while the old release still serves.
- **Rule:** a Caddyfile change must work with the image still serving: the new file is validated by the
  currently built Caddy image and applied before the Theia switch.
- **Why:** the Dec 2026 deploy recreated Caddy (`refresh_caddy` ran after the switch) while the backend was
  not yet listening, so a user click got a 502 (run 48856173665).
- **Measure:** the deploy prints `[qaap-vps-update] switch metrics: QAAP_DEPLOY_OUTAGE_MS=... caddy_non200=...
  caddy_max_hold_s=...` (background samplers, capped at 300 s, never fatal). Public probes in the deploy and
  monitor workflows use `--max-time 70` because a held request can now take up to 60 s.
- **Guard:** `scripts/qaap-vps-caddy-refresh.test.sh` and the "Caddy config validates" step run in `qaap-guards`.

### Tenant image seed of the rootless daemon (VPS)

- **Rule:** when the deploy pins a GHCR digest (`--image name:tag@sha256:…`), the rootless tenant
  daemon pulls that exact digest and tags it with the tenant tag (`preload_tenant_image` in
  `scripts/qaap-vps-tenant-image.sh`). The GHCR package is public, so the pull is **anonymous**: an
  empty `DOCKER_CONFIG` on the host client that talks to the rootless socket (bind source of the
  Theia container's `DOCKER_HOST`), or inside Theia when the host cannot reach it. The deploy's
  `docker login` token is never sent to the rootless daemon (its uid is the uid tenant containers
  map to) nor passed into the Theia container or a tenant (#188). The pulled image must have the
  host image id and carry the pinned digest in `RepoDigests`; otherwise, or if the pull fails
  (e.g. the package became private), it falls back to `docker save | docker load`. A pinned deploy
  never pulls the mutable tag: without a host image to copy it fails with a clear error and the
  previous tenant tag stays in place. Local builds (no digest) always use `save | load`.
- **Why:** `docker save | docker exec -i <theia> docker load` streams the whole multi-GB image,
  uncompressed, on every deploy (each deploy is a new image): tens of minutes of the deploy. A
  registry pull only downloads the layers that changed.
- **Symptoms if broken:** deploy logs show `loading host build of … into rootless Docker` on every
  pinned deploy (slow but correct); or tenants fail with "No such image" if the tag is not applied.
- **Warm-up:** once seeded and before the switch, `warm_tenant_image` boots that image once in a throwaway
  container of the rootless daemon, so the first tenant boot after the deploy does not read ~3,800 files from a
  cold disk. It must stay isolated (no network, mounts, `com.qaap.*` labels or tenant environment), boot the same
  entry and plugins as `tenantBackendEntry()`, and never fail the deploy. `QAAP_TENANT_IMAGE_WARM=0` skips it.
- **Guard:** `scripts/qaap-vps-tenant-image.test.sh` (fake Docker) runs in the required
  `qaap-guards` job.

### Backend access to what the agent creates (per-tenant backend, ACL mode)

- **Rule:** a per-tenant backend is root in a rootless container with `CapDrop: ALL` (no `CAP_DAC_OVERRIDE`, no
  `CAP_FOWNER`), and agents run as `QAAP_AGENT_UID`. Access must go both ways in the tenant workspace (repos, worktrees and
  the legacy parallel root): every directory grant there is `u:<agent>:rwx,d:u:<agent>:rwx,d:u:0:rwx`
  (`agentDirectoryAcl`, sweep stamp variant `acl-backend-v1`), and `repairBackendAccessToAgentEntries` runs **as the agent
  uid** (`setpriv … find -uid <agent> … setfacl -m u:0:…`) after the startup sweep of each root and after every finished
  task. The repair is fire-and-forget: no spawn awaits it and its failures only warn. It runs with `PATH` and `LC_ALL=C`
  only (never the backend env, which holds `QAAP_TENANT_BACKEND_SECRET`) and selects changed entries with
  `-newerct @<epoch>`, never `-cnewer <stamp>` (the agent cannot read the backend's stamp directory). Agent storage and
  HOME grants keep the agent-only entries. gVisor (group mode) needs none of this.
- **Symptoms if broken:** the IDE cannot save a file the agent created (`EACCES`), "Git: Create Worktree" fails with
  `could not create directory of '.git/worktrees/<id>': Permission denied` (leaving a stray branch). `getfacl` on the host
  shows only `user:<agent host uid>` on agent-created entries and no `default:user:<rootless uid>`.
- **Guard:** the ACL and repair specs in `qaap-tenant-spawn-service.spec.ts` (including a real `find` precedence check).

### Plugin host git runs as the agent uid (per-tenant root backend)

- **Rule:** in a per-tenant backend that runs as root, the plugin host gets `QaapTenantPluginHostEnvironment`
  (`packages/qaap-product/src/node/qaap-tenant-plugin-host-environment.ts`): `/opt/qaap/plugin-host-bin` first on its
  PATH, and no backend secret or credential variable (`QAAP_TENANT_BACKEND_SECRET`, `QAAP_SECRETS_KEYS`, `*_TOKEN`,
  `*_API_KEY`, ...). That directory's `git` (`packages/qaap-product/resources/qaap-plugin-host-git.sh`, installed
  `0:0 0755` by the `Dockerfile`) runs `/usr/local/bin/git -c safe.directory=*` through
  `setpriv --reuid/--regid $QAAP_AGENT_UID/GID --clear-groups`, and exits 128 without a non-root agent uid. Never add
  `git.path` to a default, user or workspace setting, and never put a git that runs as the backend ahead of this
  directory: repository config, hooks and attributes are agent-writable, and git runs what they name
  (`core.fsmonitor` on every `git status`, filter and textconv drivers, hooks).
- **Symptoms if broken:** the backend logs `[qaap-security] plugin host git would run as the tenant backend` (missing or
  writable wrapper; the plugin host then runs git as root with hooks and fsmonitor off and without the system
  `safe.directory`, so repositories the agent owns show no Git state). The IDE's Source Control errors with
  `refusing to run git as the tenant backend` when the backend has no agent uid. An IDE push or fetch that needs a
  credential prompt fails with `terminal prompts disabled` by design (see `doc/qaap-github-token-boundary.md`). An IDE
  push to a remote is refused by the wrapper first, with a `qaap: pushing from the IDE is not available on Qaaq` message
  (not a git auth error, so vscode.git shows it as text); the spec `qaap-tenant-plugin-host-environment.spec.ts` pins it.
- **Guard:** `qaap-tenant-plugin-host-environment.spec.ts` (env, gating, wrapper fail-closed and argv) and the
  Dockerfile's build-time check of the wrapper's owner, mode and refusal.

### 1. The portable rlimit fallback must exec the real command

- **Rule:** in `packages/qaap-cloud-workspace/src/node/qaap-tenant-spawn-service.ts` (`applyResourceLimits`), the fallback script is `ulimit -v "$1" && ulimit -t "$2" && shift 2 && exec "$@"`. `$0` is the `qaap-resource-limited` label, `$1`/`$2` are the limits, `$3…` is the command. Shift exactly **2**.
- **Why:** on Linux without `systemd-run` (every GitHub runner, dev hosts), each tenant spawn goes through this fallback, including every Theia terminal shell (`wrapShellForTenant`) and every dev-server/preview command. With `shift 3` the executable was dropped: `exec` ran with no arguments (or with `-l`) and the process exited as soon as it spawned.
- **Symptoms if broken:** terminals open but never get output; the xterm `.xterm-helper-textarea` stays **0px wide** (the `xterm.css` default; `_syncTextArea` only sizes it after output/cursor movement), so Playwright's `fill`/`TheiaTerminal.write()` times out as "element is not visible"; the tab title stays "Terminal N"; the backend logs `terminal "<id>" does not exist` and `Couldn't resize terminal X, because it doesn't exist`; preview bootstrap stays in `starting`. Everything passes on Windows. This is **not** an xterm/WebGL problem; do not patch page objects or add waits.
- **Guard:** the Linux-only spec `rlimit fallback execs the wrapped executable itself, not its first argument` in `qaap-tenant-spawn-service.spec.ts` runs the real wrapper. Keep it.
- Production is unaffected: in production host mode this path throws and requires `systemd-run` or Docker.

## Upstream Playwright job (`.github/workflows/playwright.yml`)

### 2. Run the upstream suite through the Qaap config

- **Rule:** the test step runs `npx playwright test --config=./configs/playwright.qaap-upstream-ci.config.ts` (not the upstream `ui-tests-ci` script / `playwright.ci.config.ts`).
- **Why:** the Qaap config excludes `@qaap-mobile` specs (see 4) and starts the backend through `configs/qaap-upstream-ci-theia-start.js`.
- **Symptom if broken:** the job hits the 60-minute timeout and ends `cancelled` without reporting (this was the state on every run before #121).

### 3. Required env for the upstream suite

- **Rule:** the test step exports `QAAP_SKIP_AUTH: 'true'`, `QAAP_CLOUD_MODE: local`, `QAAP_PLAYWRIGHT_SURFACE: ide`.
- **Why:** without auth skip the backend rejects file-system RPCs ("Not signed in") and the login gate covers the workbench. Without `QAAP_PLAYWRIGHT_SURFACE=ide`, a new tab starts in the Work Hub, which hides the classic IDE the upstream suite drives. `examples/playwright/src/theia-app-loader.ts` turns that variable into the per-tab `sessionStorage` key `qaap.mobileProjects.preferDesktopIde` (same contract as `markPreferDesktopIde()`), and installs `QaapMenuBar`.
- **Symptom if broken:** mass 30 s timeouts × 3 retries on menus, explorer and file dialogs.

### 3b. Never start two backends of one checkout at the same time

- **Rule:** the workflows that run two backends (`playwright.yml`, `qaap-rioja-agent-e2e.yml`) start the second one once `:3000` answers.
- **Why:** every `theia start` deletes and copies `index.html` and `media/` in the shared `examples/browser/lib/frontend` before it listens.
- **Symptom if broken:** intermittent `ENOENT … lib/frontend/index.html` (or `media/…`) and `Process from config.webServer was not able to start`, while the other shard passes.

### 4. `@qaap-mobile` specs never run in the upstream job

- **Rule:** keep `/@qaap-mobile/` in `grepInvert` of `playwright.qaap-upstream-ci.config.ts`.
- **Why:** they need the fixtures, mock agent, env and longer timeouts that only `qaap-mobile-playwright.yml` provides; each one burns up to 5 min × 3 attempts elsewhere.

### 5. Qaap chrome adapters instead of editing upstream page objects

- **Rule:** do not edit upstream specs/page objects in `examples/playwright/src` (drift). Bridge Qaap chrome in Qaap-only files: `examples/playwright/src/qaap-menu-bar.ts` (menus through the top-bar "Open menu" button, since `#theia:menubar` is hidden), `configs/qaap-upstream-ci-theia-start.js` (seeds the upstream `welcomePage` startup editor; Qaap defaults to `none`).
- **Product fix to keep:** `QaapSideTabBar.renderTabs()` (`packages/qaap-shell/src/browser/qaap-tab-bars.ts`) must give the visible activity-strip tabs their real id (`shell-tab-<id>`), not the `-hidden` measurement id. Otherwise `#shell-tab-explorer-view-container` does not exist and tab lookups (context menu, drag and drop) fail.
- **Remaining exclusions are deliberate product behaviour** (Qaap expands the Explorer on startup): `Toggle Explorer View` and `open sample.txt via file menu`. Do not add new `grepInvert` entries to hide a failure; find the cause. The terminal I/O specs were excluded once for that reason and turned out to be invariant 1.

## Mobile Playwright (`qaap-mobile-playwright.yml`) and preview recovery

### 6. Vite strict-port conflicts must be recognised

- **Rule:** `PORT_IN_USE_REGEX` in `packages/qaap-shared-core/src/browser/qaap-project-bootstrap-dev-errors.ts` (single definition) matches `Port 5173 is already in use`, not only `EADDRINUSE`.
- **Why:** Vite with `--strictPort` prints only that line; without the match, automatic port recovery never runs.

### 7. A blank terminal tail must not replace the real error

- **Rule:** `readTerminalTail` skips trailing blank xterm rows and returns `''` for an all-blank buffer.
- **Why:** after a fast exit the last rows are blank viewport rows; a string of newlines is truthy and overwrote the exit diagnostic and port-conflict input (run-failed with an empty error).

### 8. Spec expectations that match current product behaviour

- `qaap-transcript-preview-flow`: the one-column Work Hub opens Preview in the execution-surface drawer (`data-surface="preview"`) and keeps the inline conversation on `data-active-surface="messages"`. The spec requires the proxied iframe inside an active Preview surface, inline or drawer. Do not loosen it further.
- `qaap-recovery-preview-resilience`: identity previews are `/qaap-preview/<id>/` and never contain the port; read the recovered port from `lastPort` on `window.__qaapBootstrap.getState()`.
- The workflow uploads `test-results/` on failure; keep it for diagnosis.

## Mock agent provider in CI

### 9. CI backends need the mock provider key

- **Rule:** `OPENROUTER_API_KEY: mock-rioja-e2e` in `qaap-mobile-playwright.yml`, `qaap-rioja-agent-e2e.yml` and `qaap-vps-deploy.yml`. The mock ignores the value.
- **Why:** since #103 the Ollama schema default (`http://localhost:11434`) no longer counts as a configured provider, so the runner refuses every QAIQ task ("QAIQ/OpenClaude needs an API key…") before spawning the mock.
- **Symptoms if broken:** agent turns never start; Rioja composer UI flow (P0) fails; **the VPS deploy gate blocks every deploy** (nothing was deployed Sep 24–25 for this reason).

## CI/CD (`Build and Test`, `Lint`)

### 10. Known traps

- `dev-packages/cli/src/theia.ts`: puppeteer ≥ 25 returns `executablePath()` as a Promise; keep `executablePath: await executablePath()` (otherwise the API tests launch `[object Promise]`).
- Lint stops at the first failing package, hiding later errors. Before declaring lint fixed, run `npx lerna run lint --no-bail`.
- Windows runners check out with CRLF: specs that compare file/CSS text must normalise line endings.
- Specs that depend on `QAAP_BETA_ALLOWED_LOGINS`, `NODE_ENV` or `QAAP_CLOUD_MODE` must set and restore them: Nx loads a developer `.env` into `lerna run`.
- Heavy jsdom suites: create one jsdom per suite, not per test (per-test setup hit the 2 s hook timeout on loaded machines).

## Required checks, PR runs and local preflight

### 11. Required checks report on every PR

- **Rule:** master's ruleset requires exactly these contexts (never rename the jobs; note the
  **double space** in the Playwright name):
  `qaap-guards`, `qaap:drift-check`, `Lint`, `Build and Test (ubuntu-22.04, node-22.x)`,
  `Build and Test (ubuntu-22.04, node-24.x)`, `Playwright Tests (ubuntu-22.04,  Node.js 24.x)`,
  `Smoke Test for Browser Example Production Build on ubuntu-22.04 with Node.js 24.x`.
- **Rule:** a workflow that produces a required check has **no `paths-ignore`/`paths` on
  `pull_request`** (`push` may keep it). A required check filtered out by paths never reports,
  so docs-only PRs stay on "Expected" forever. Never let a required check END SKIPPED. A skipped required check blocks the PR under rulesets
  (`mergeStateStatus: BLOCKED` while the rollup says SUCCESS; seen on PR #368), even though nothing
  failed. So a required job has no job-level `if:`: its steps are guarded with `if:` instead, and
  the job still finishes SUCCESS.
- **Rule:** the `Build and Test` matrix is computed inline (`fromJSON(...)` in
  `strategy.matrix.os` and `strategy.matrix.exclude` of `ci-cd.yml`):
  - Standard PRs and `master` pushes run **3 legs**: `ubuntu-22.04` (`node-22.x`, `node-24.x`) and
    `windows-2022` (`node-24.x`). PRs labeled **`ci:full`** add `windows-2022` (`node-22.x`).
  - **macOS is switched off on PRs and `master` pushes** (28 Dec 2026): GitHub rarely has a `macos-15`
    runner and cancels the job. Run those legs on a Mac for every PR, from the start:
    `npm run qaap:ci:macos-local` (Node 22 and 24, affected packages). **They must pass there, on the
    commit to merge, before the PR is merged**; write the result in the PR.
    To switch them back on, set the repository variable `QAAP_CI_MACOS` to `on`
    (`gh variable set QAAP_CI_MACOS --body on`); any other value, or deleting it, switches them off.
    It needs no commit and applies to the next run: `macos-15` on `node-24.x`, plus `node-22.x` with `ci:full`.
  - Nightly `schedule` (`15 2 * * *`) and `workflow_dispatch` run all **6 legs** whatever the switch
    says (`ubuntu-22.04`, `windows-2022`, `macos-15` × `22.x`, `24.x`).
  - `pull_request` includes the `labeled` type so adding `ci:full` starts the larger matrix.
  - Keep the job name `Build and Test (${{ matrix.os }}, node-${{ matrix.node }})` and the step name
    `Test (headless)` (never skipped on `master` or `schedule`).
  - On `schedule`, `Test (headless)` sets `QAAP_RUN_QUARANTINED=1` so quarantined mocha specs
    (`ops/flaky.md`) run nightly without blocking PRs.
- **Nightly audits & known gaps:**
  - `qaap-rioja-agent-e2e.yml` (`45 2 * * *`) and `qaap-mobile-playwright.yml` (`15 3 * * *`) run
    nightly with `mock-qaiq-rioja-agent` (zero LLM cost).
  - `qaap-nightly-audit.yml` (`30 4 * * *`) runs `npm audit --omit=dev --audit-level=high` and
    `scripts/qaap-transcript-scroll-perf.mjs` (fake agent, zero LLM cost).
  - **Gaps:** upstream `performance-tests.yml` (browser/Electron startup benchmark) is protected by
    drift check and remains `workflow_dispatch`-only; `scripts/qaap-task-sandbox-startup-bench.mjs`
    requires a Docker daemon and is manual; `qaap-agent-benchmark-nightly.yml` stays opt-in via
    `QAAP_BENCHMARK_ANTHROPIC_API_KEY` (zero LLM cost unless configured).
- **Rule:** `ci-cd`, `playwright`, `production-smoke-test`, `qaap-mobile-playwright` and
  `qaap-drift-check` use `concurrency: ${{ github.workflow }}-${{ github.event.pull_request.number || github.run_id }}`
  with `cancel-in-progress` only for `pull_request`: a new push cancels the PR's previous run;
  master pushes, schedules and manual runs get a unique group and are never cancelled or replaced.
  `ci-cd` is the exception for duplicate events. `gh pr create --label ci:full` creates the PR and
  then adds the label in a second call, so the `opened` payload usually has NO labels; `labeled`
  (ci:full) follows about 1 s later and starts the real run (#352, #355, #356). Both used to share the
  PR group, so the first run was CANCELLED and the required checks stayed blocked.
  Groups: `opened` and `labeled` with another label get a per-run group and never cancel or get
  cancelled. synchronize, reopened and labeled=ci:full keep the PR group with cancel-in-progress.
  The `gate` job (its own `permissions`: contents/pull-requests/issues read) reads the PR labels
  live through the API for `opened`; a run is redundant when ci:full is present, or when it is
  `labeled` with another label. Redundant runs do not skip `lint` and `build`: they
  keep `needs: gate`, guard every step with `if: needs.gate.outputs.redundant != 'true'`, print a
  "Redundant run" line and finish SUCCESS without work, and the build matrix is ubuntu-only so no
  windows/macOS runner is taken (the matrix reads `needs` in `jobs.<id>.strategy`, which GitHub allows).
  Race: if the gate reads before `gh pr create` adds ci:full, the `opened` run completes too. That is a
  duplicate, never a cancellation. If the API fails the gate answers redundant=false with a warning.
  The earlier design let redundant runs SKIP `lint` and `build`, which made the required checks
  SKIPPED and blocked PR #368 under the ruleset. Do not reintroduce it: a skipped required check is not
  a pass under rulesets.
  `qaap-guards` keeps its own group; `qaap-vps-deploy` keeps its single non-cancelling group.

- **Rule:** on `pull_request`, `Test (headless)` runs only the packages changed vs the PR base
  (`HEAD^1` of the merge commit, hence `fetch-depth: 2`) plus their dependents, and only when every
  changed file is under `packages/`; any other change, master pushes and manual runs run the full
  `test:theia`. A spec that only fails in another package's suite therefore surfaces on master.
  The package list comes from `scripts/qaap-affected-test-scopes.js` (also used by `qaap:preflight`):
  lerna's `--include-dependents` ignores `--scope`, so a plain `--scope ... --since ... --include-dependents`
  pulled `@theia/example-browser` (the browser api-test suite) into the headless step (756 failures, Nov 6).

### 12. Installs retry the whole `npm ci`

- **Rule:** the root `npm ci` of every required-check workflow, `qaap-mobile-playwright`, the
  deploy gate and the `Dockerfile` goes through `scripts/qaap-npm-ci-retry.sh [extra args]`: npm
  fetch-retry flags plus up to 3 full attempts (`QAAP_NPM_CI_ATTEMPTS`), `rm -rf node_modules` in
  between (root installs only; it refuses `--prefix`). Those jobs' setup-node use `cache: npm`. The Docker build adds `RUN --mount=type=cache,target=/root/.npm`
  (BuildKit's built-in frontend; no `# syntax=` line, which would pull an unpinned image).
  The deploy gate falls back to plain `npm ci` when the deployed ref predates the helper.
- **Why:** `--fetch-retries` only retries single requests; registry `ECONNRESET` after a ~6 min
  hang failed three required runs on Oct 15, 2026.
- **Deploy image cache:** the `Dockerfile` installs from the package manifests alone (`manifests`
  → `deps` stage: `npm ci` + theia-patch) before any source is copied, and the runtime takes
  `node_modules`, `/app/plugins` and the rest of `/app` as three separate layers. The publish job
  first builds `--target deps` with `cache-to: type=gha,mode=max,scope=qaap-deps`, then the image
  with `mode=min` (scope `qaap-production`; the `build` stage changes every commit, and exporting
  it with `mode=max` spent ~159 s per deploy). A source-only commit then skips `npm ci` (~97 s),
  and the VPS pulls only the build layer instead of the whole 457 MB `/app` layer, twice (host +
  rootless daemon). Keep new install-time work in `deps` only if it reads nothing but manifests;
  anything written into `node_modules` after `deps` is lost (the build stage's `node_modules` is
  not copied).

### 13. Local preflight (`npm run qaap:preflight`)

- `scripts/qaap-preflight.sh` runs the required checks' commands in fail-fast order and prints a
  timed summary. `--quick` (default): every static guard of `qaap-guards.yml` and
  `qaap-drift-check.yml`, package-graph check, `npm run compile`, then lint and tests only for
  packages changed vs `origin/master` plus dependents (`lerna --since`). `--full`: npm ci, full
  lint, `npm run build`, plugins, mobile bundle guard + required mobile E2E, `test:theia`,
  `test:browser`, production smoke; add `--with-upstream-playwright` for the upstream suite.
- When a workflow step of a required check changes, update the preflight step too.
- It cannot replace CI: one Node version (CI runs 22 and 24), Linux-only specs and bash-4/GNU guard
  tests are skipped on macOS, no windows/macOS legs, and a developer `.env` (warned about) leaks
  into `lerna run`.

## Process rules for agents

- A test that fails only on the Linux runner is a product signal until proven otherwise. Reproduce the backend path (e.g. run the produced argv with a POSIX `sh`) before excluding the test or touching upstream page objects.
- Never add a `grepInvert`/`testIgnore` entry without a comment stating the product reason, and never as a stopgap for an unexplained failure.
- master requires the 7 checks listed in "Required checks" above. To merge "when green", also verify the advisory checks (e.g. `Playwright @qaap-mobile`, the windows/macOS legs when they ran) and merge pinned to the verified head (`gh pr merge --match-head-commit <sha>`).
- The owner may merge a PR at any moment. Check `gh pr view <n> --json state` right before pushing to a PR branch; if it is merged, open a new PR from master.

### 14. Turns survive a backend kill (pre-deploy gate)

- **Rule:** the pre-deploy gate runs `node scripts/qaap-restart-resume-e2e.mjs`. It starts the built
  backend with an isolated `HOME` and a fake `qaiq`, starts a chat turn, `SIGKILL`s the backend
  process group mid-turn, restarts it, and requires the boot-time auto-resume
  (`QAAP_AUTO_RESUME_TURNS`, on by default) to finish the turn: the conversation is not `failed`, the
  user message has `restartResumeCount: 1`, and the final agent message carries the prompt's token.
- **Why:** OOM restarts and deploys used to fail every in-flight turn ("The backend restarted while
  this turn was in progress"); the in-memory restart-resume specs stub the task runner and never
  kill a process. Run it locally after `npm run build:browser`.

### 15. A task turn becomes a PR with evidence (pre-deploy gate)

- **Rule:** the pre-deploy gate runs `node scripts/qaap-task-to-pr-e2e.mjs --port 3467` right after the
  restart-resume e2e. It starts the built backend in skip-auth local mode with a fake `qaiq` that
  edits a file, a local bare repository as `origin` and a local GitHub REST stub
  (`QAAP_GITHUB_API_BASE_URL`, honoured only in that local skip-auth mode), and requires
  `refs/heads/qaap/task/<id>` on the bare remote (without the user's pre-existing dirty file) and one
  PR create whose body carries the evidence markers, checks and reviewer sections.
- **Why:** `QaapTaskPullRequestService` only runs after a real turn settles (checkpoints, quiescence,
  push, GitHub API); its specs fake the store and GitHub. Run it locally after `npm run build:browser`.

### 16. A multi-step task fans out and still ends in one PR (pre-deploy gate)

- **Rule:** the pre-deploy gate runs `node scripts/qaap-task-plan-fanout-e2e.mjs --port 3468` right after
  the task-to-PR e2e. Same recipe (fake `qaiq`, bare `origin`, GitHub stub) with `QAAP_TASK_FANOUT=auto`
  and `fanOut: true`: the plan must be shown, edited over PATCH, run as one child conversation per
  subtask in its own worktree with at least two streaming at once, integrated by a parent turn, and
  pushed as a single PR whose tree has every remaining subtask's file.
- **Why:** the fan-out crosses the store, the worktree service, the pre-turn checkpoint gate and the
  PR service; `qaap-task-plan-fanout-service.spec.ts` fakes the store. Run it locally after
  `npm run build:browser`.

### 16b. The runtime image carries git >= 2.40

- **Rule:** the runtime stage of the `Dockerfile` installs the pinned upstream git built in its `git-build` stage
  into `/usr/local` (sha256 checked) and fails the build unless `command -v git` is that binary and
  `git merge-tree -h` lists `merge-base`. Debian bookworm only has git 2.39.5 and bookworm-backports does not carry
  git. `QaapGitTreeMerger` (`qaap-git-tree-merger.ts`) also falls back to an index-based merge when the git on PATH
  is older, so a stale image degrades instead of breaking.
- **Why:** on qaaq.dev the tenant backend's git 2.39.5 answered `unknown option --merge-base`: the task PR was never
  built and the "Allow PRs" banner never showed. Specs that touch it (`qaap-git-tree-merger.spec.ts`,
  `qaap-task-*`) run git: add the `ci:full` label. To exercise the old-git path locally, build git 2.39.5 from
  source into a scratch prefix and put it first on `PATH` and `GIT_EXEC_PATH`.

## Scheduled health checks

### 17. Default free OpenRouter models (`qaap-openrouter-model-health.yml`)

- **What:** daily at 06:17 UTC (plus `workflow_dispatch`) it runs `node scripts/qaap-openrouter-free-model-health.mjs --policy launch`
  against `OPENROUTER_DEFAULT_FREE_MODELS` (read from `packages/qaap-ai-openrouter/src/common/openrouter-models.ts`; public API, no key, no `npm ci`).
  A model is healthy when one of its `/endpoints` has `status: 0` and supports `tools`.
- **Policy:** the job **fails** when the head of the list (the env-fallback default) is unhealthy, or fewer than 3 of the
  first 4 (`MAX_AGENT_MODEL_FALLBACK_ATTEMPTS`) are healthy. Any other unhealthy entry is a `::warning::` annotation. One retry on
  network errors/5xx/429; an unreachable API is *inconclusive* (warning), never "model dead". The job summary has the per-model table.
- **Transient states:** an endpoint at status `-1`/`-2` (degraded/recovering) with tools counts as *degraded*: warning, counted as possibly
  healthy. Only status `<= -3` (e.g. `-5`) with no healthy endpoint, zero endpoints, 404/not in catalog or no tools-capable endpoint fails.
- **Blind spot:** a persistent "all inconclusive" run (e.g. OpenRouter blocking runner IPs) stays green and is visible only in the job
  summary and as warnings. If in doubt, trigger a manual `workflow_dispatch` and check the summary table.
- **Alert channel:** Issues are disabled, so the failed scheduled run (GitHub emails the owner) is the alert, as in `qaap-vps-monitor.yml`.
- **When it fails:** run the script locally (`node scripts/qaap-openrouter-free-model-health.mjs`; `--all` lists every healthy `:free` model),
  then replace the dead head (or the dead entries thinning the first 4) in `OPENROUTER_DEFAULT_FREE_MODELS` with healthy tool-capable models,
  keeping the first four on different providers. Update `scripts/qaap-openrouter-free-model-health.test.mjs` if it pins the head.
  Tests: `node --test scripts/qaap-openrouter-free-model-health.test.mjs`.

## Deploy: pre-warmed backend handoff

### 18. Blue/green handoff (`QAAP_PREWARM_HANDOFF`, `qaap-writer-lock-prewarm.yml`)

- **Rule:** the control plane has two Compose colors (`theia`, `theia-green`) and one writer lock. A plain `compose up -d`
  must never run while green serves; `qaap-vps-update.sh` (serial path: drain, stop green, start blue) and
  `qaap-vps-safe-restart.sh` (green converges to blue) are the only supported restarts, and a serial deploy or rollback
  always ends on blue. The `unchanged` plan still applies `.env` changes to the other services.
- **Guards:** `qaap-prewarm-*.test.py`, `qaap-theia-service.test.sh`, `qaap-vps-update-prewarm.test.sh`,
  `qaap-vps-prewarm.test.sh` and `qaap-vps-safe-restart.test.sh` run in `qaap-guards`. The workflow
  `qaap-writer-lock-prewarm.yml` (PRs touching the deploy scripts, Dockerfile, compose or the writer-lock package, and
  master) builds the real image once and runs the two-backend test and `qaap-prewarm-integrated.test.sh`
  (blue to green to blue, wrong-SHA rollback, zero observer failures, hold of at most 5 s).
- **Symptoms if broken:** Caddy 502 after a deploy or restart (green without the `theia` alias), a backend that never
  becomes ready (waiting on a lock held by a stale color), or `more than one Theia color is running` from
  `qaap-theia-service.sh`.
- **Operator guide:** `doc/qaap-prewarm-handoff-runbook.md` (enable, disable, success criteria, recovery, what not to do).

## Staging (`qaap-staging-deploy.yml`)

### Production requires Linux Node 22/24 CI unit tests and pre-prod staging validation

- **Rule:** `qaap-vps-deploy.yml` gates production `deploy` on:
  1. `ci_tests` (`scripts/qaap-verify-ci-unit-tests.mjs`): `CI/CD` (`ci-cd.yml`) must have completed with real `success` on both `Build and Test (ubuntu-22.04, node-22.x)` and `Build and Test (ubuntu-22.04, node-24.x)` for the exact `source_sha` (`push` or `workflow_dispatch` only — `pull_request` runs only test affected packages, and `skipped`/`failure`/`Redundant run` or foreign-repo runs are rejected), without duplicating `build`/`test:theia` inside `qaap-vps-deploy.yml`.
  2. `stage_and_verify` (`scripts/qaap-staging-update.sh`): deploys the exact immutable GHCR digest (`@sha256:...`) to staging (`copy_operator_data=false`, `environment: Preview`), verifies `https://staging.<host>` with `qaap-verify-launch-readiness.sh` (`QAAP_EXPECTED_BUILD_SHA`), `qaap-verify-auth-api-gate.sh`, `/qaap/api/auth/config` build match (and `qaap-vps-post-deploy-user-smoke.sh` when `QAAP_STAGING_SMOKE_SESSION`/`COOKIE` is set).
- **Failure & sync guarantees:**
  - If `stage_and_verify` fails, production `deploy` does not run and `stage_and_verify` rolls staging back to its recorded `.previous-state` (or stops staging if none existed).
  - If production `deploy` fails or is cancelled after `stage_and_verify` succeeded, `reconcile_staging` re-deploys the active production container's immutable digest (`resolve-prod-image`) to staging so staging stays in sync with production without triggering workflow loops.
- **Concurrency & manual flows:** `stage_and_verify`, `reconcile_staging`, and manual `qaap-staging-deploy.yml` share `concurrency: group: qaap-staging-deploy` (`cancel-in-progress: false`) and a VPS `flock` on `/opt/qaap-staging/.deploy.lock`, while preserving manual `qaap-staging-deploy.yml` (`deploy`, `build`, `stop`, `copy_operator_data`) and `qaap-vps-rollback.sh`.
- **Guards:** `qaap-verify-ci-unit-tests.test.mjs`, `qaap-staging-update.test.sh`, and `qaap-promotion-workflows.test.mjs` run in `qaap-guards`.

### Staging keeps file owners

- **Rule:** the staging deploy never runs a blanket `chown -R` over the staging data. The operator-data copy keeps each file's
  production owner (`os.lchown` to the source uid/gid), and only entries owned by the host's real root (created by the deploy
  script itself) are handed to the production owner (`find … -uid 0 -exec chown -h`).
- **Symptom if broken:** agent CLIs fail on staging but not in production, e.g. Codex `failed to initialize in-process app-server
  client: Operation not permitted (os error 1)`: the agent's CLI home (`.qaap-agent-storage/home/.codex`) became root-owned, and
  the CLI cannot chmod/rename its own `auth.json`/sqlite files.

### Staging mirrors prod feature flags (allowlist), never secrets/self-repair

- **Rule:** staging mirrors prod feature flags (allowlist), never secrets/self-repair. On every staging deploy the VPS copies the allowlisted
  behaviour flags from the environment of the running production theia container (`docker inspect`, so compose interpolation defaults are
  included) into the generated `/opt/qaap-staging/staging.env` (`scripts/qaap-staging-mirror-prod-flags.sh`), after the operator overrides in
  `staging.extra.env` are appended, so a value staging sets itself wins. If docker inspect fails, it falls back to `/opt/qaap/.env` with a warning.
- **Never copied:** secrets and credentials (SECRET, TOKEN, KEY, PASSWORD, PRIVATE, CLIENT, WEBHOOK, DSN), `QAAP_SELF_REPAIR_*` (staging never
  files issues in the real repo), `QAAP_VAPID_*`, `QAAP_EXTERNAL_TASKS_*`, `QAAP_DOCKER_*` (paths, roots, hosts, URLs, images, SHAs, logins,
  allowlists), billing, `QAAP_PREWARM_*` and `QAAP_WRITER_LOCK_*`.
- **Test:** `scripts/qaap-staging-mirror-prod-flags.test.sh` (required in `qaap-guards`). Flags are read as data, never sourced; only names are logged.

### Staging previews have their own hosts

- **Rule:** staging serves previews on `*.staging.<QAAP_PREVIEW_BASE_DOMAIN>` (`deploy/staging/compose.staging.yml`), never on the production preview hosts. `scripts/qaap-staging-update.sh` publishes `deploy/caddy/staging-previews.caddy` next to `staging.caddy` only when the production Caddy has `QAAP_PREVIEW_CADDY_SITE=duckdns`, and removes both when staging is unpublished.
- **Why:** until Dec 14 2026 staging used `QAAP_PREVIEW_BASE_DOMAIN=qaaq-preview.duckdns.org`, whose wildcard Caddy site proxies to the production backend. Every staging preview opened "Preview not found" while staging reported "Dev server reachable", so no preview flow could be checked on staging.
- **Guard:** `scripts/qaap-staging-update.test.sh` (publish only with preview hosts, removed on unpublish).
- **Rule:** the staging deploy ships staging's own config from the release (`QAAP_STAGING_CONFIG_B64`: a tar of `deploy/staging/compose.staging.yml`, `deploy/caddy/staging.caddy`, `deploy/caddy/staging-previews.caddy`, encoded next to the updater in `qaap-vps-deploy.yml` and `qaap-staging-deploy.yml`). Staging is deployed before the VPS checkout moves to the new release, so the checkout's copies are the previous release's: without the bundle, the #754 preview-host change reached staging only after a manual redeploy. Rollback and reconcile steps do not send it (they restore an older image with the checkout's config).
