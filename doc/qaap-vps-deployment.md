# QAAP on a VPS (Hetzner and similar)

Deploy the browser IDE with **QAIQ** (`@qaiq`) as the default background coding agent on a
single Docker host (Hetzner CX/CPX, Contabo, etc.).

## Requirements

- Ubuntu 22.04+ (or Debian bookworm) on the VPS
- Docker Engine + Docker Compose v2
- Node.js is not required on the VPS host; the update script uses the Node.js runtime bundled in
  the Theia image for its persistence preflight
- At least **4 GB RAM** for the container (`docker-compose.yml` limit); **8 GB** recommended if
  you run heavy `@qaiq` jobs on large repos
- One **provider API key** (OpenRouter, Gemini, NVIDIA NIM, OpenAI, Anthropic, or Ollama on
  the host)

## Docker address pools for tenant networks

Tenant workers and backends use a private internal bridge for each tenant. When
`QAAP_TENANT_EGRESS_PROXY_IMAGE` is not configured, each tenant also gets a third, non-internal
bridge for direct outbound traffic. Direct egress is enabled only when that proxy image setting is
unset; with the proxy configured, tenant containers use the proxy and do not join the direct
egress bridge. `QAAP_TENANT_NETWORK_MODE=none` disables tenant networking.

### Enabling the tenant egress proxy

The proxy is off by default (tenant egress is direct). To enable it:

1. Set `QAAP_TENANT_EGRESS_PROXY_IMAGE=qaap-tenant-egress:current` in the VPS env and deploy.
   `qaap-vps-update.sh` builds `deploy/qaap-tenant-egress` into the rootless tenant daemon and
   tags it with that value. Unset or empty means direct egress.
2. Idle tenant containers are recreated with the proxy env on their next use. Busy tenants keep
   direct egress until they are recreated.
3. Pre-flight checks before enabling:
   1. The host relay on `10.0.2.2:14873` (the rootless tenant path to the host loopback) is reached
      today over the direct-egress bridge. It will NOT be reachable from the internal bridge or
      through Squid, because private destinations are denied. Confirm what uses it and whether
      tenants still need it before enabling. The repo's sources reference the port only in the
      loopback guard allow-list.
   2. After enabling, from a tenant container: `curl --noproxy '*' https://example.com` must fail;
      `curl https://registry.npmjs.org/` and a model provider must succeed through the proxy;
      `curl http://169.254.169.254/` must be denied.
   3. Run one real agent task per agent CLI in use, sign-in included.
4. Rollback: unset `QAAP_TENANT_EGRESS_PROXY_IMAGE` and redeploy.

Docker assigns an address pool to each bridge, so configure enough small subnets on every daemon
that runs tenant containers. Merge a setting like this into the Docker daemon configuration:

```json
{
  "default-address-pools": [
    { "base": "10.200.0.0/16", "size": 24 }
  ]
}
```

Choose a range that does not overlap the VPS host, VPN, or private network ranges in use, then
restart Docker before starting Qaap tenant workloads. Without an expanded pool, Docker can exhaust
its defaults and reject tenant network creation with a non-overlapping IPv4 address-pool error.

The compose network shared by Caddy and theia is also allocated from this pool. The security log
rate limiter trusts `X-Forwarded-For` from the subnets of the theia container's own interfaces
(plus loopback), so this works with any pool; only set `QAAP_TRUSTED_PROXY_CIDRS` (which replaces
that default) if Caddy reaches theia from a subnet the container is not attached to.

Before deploying, check the operator `.env`, because compose now passes these variables to theia
and `QAAP_TENANT_PROXY_EARLY_ROUTING=0` makes the control plane refuse to boot unless acknowledged:

```sh
grep -E 'EARLY_ROUTING|TRUSTED_PROXY' /opt/qaap/.env
```

## Tenant idle stop and cold-start (wake) timing

In backend-per-tenant mode the reaper stops a tenant's backend and worker after a period without
activity; the next request (normally the `GET /` that loads the page) starts them again.

| Variable | Default | Meaning |
|---|---|---|
| `QAAP_TENANT_IDLE_TIMEOUT_MS` | `1800000` (30 min) in code; `21600000` (6 h) in `docker-compose.yml` | Idle time before the reaper stops a tenant runtime. An idle tenant backend holds about 350 MiB, while a cold wake costs 6-22 s of backend boot on the VPS. Clamped to 60000 (1 min) … 604800000 (7 days); a non-integer value falls back to the default. Either case logs one `[qaap-runtime]` warning. |
| `QAAP_TENANT_PAUSE_AFTER_MS` | `1800000` (30 min) | Idle time before the reaper freezes a tenant backend with `docker pause`. A frozen backend keeps its memory but gets no CPU; the next request resumes it in well under a second (wake `action=resumed`) instead of a cold boot. `0` disables freezing. A value not below the idle timeout freezes on the idle timeout when backends can be kept (next row) and otherwise disables freezing. |
| `QAAP_TENANT_PAUSED_MIN_FREE_MB` | a quarter of host memory, at least `4096`, at most half | When the control plane can read the memory of the Docker host (one local daemon whose `MemTotal` matches `/proc/meminfo`), an idle backend that reaches the idle timeout stays frozen instead of being stopped, for up to the longer of `QAAP_TENANT_DESTROY_AFTER_MS` and the idle timeout. Frozen backends are stopped, least recently used first, while free memory is below this floor (checked every 30 s) or there are more than one per GiB of host memory. A stale image (without the refresher), a lapsed plan or an unresponsive backend is stopped as before. `0` turns this off; so does an unreadable memory. |
| `QAAP_TENANT_DESTROY_AFTER_MS` | `86400000` (24 h) | Retention of stopped containers before they are removed. Tenant data is never removed. |
| `QAAP_TENANT_REAPER_INTERVAL_MS` | `300000` (5 min) | Sweep interval, so a runtime stops up to one interval after its idle timeout. |
| `QAAP_TENANT_BACKEND_REFRESH` | `0` (off) | Set to `1` to recreate stale tenant backends (older image than the serving one) in the background after each reaper sweep. Only running or frozen backends are refreshed; a busy backend is skipped, and a recreation that Docker defers because a turn started meanwhile keeps the old backend. A frozen backend is frozen again afterwards unless somebody used the tenant meanwhile. Logs `[qaap-tenant] backend refresh …`. |
| `QAAP_TENANT_BACKEND_REFRESH_CONCURRENCY` | `1` | Backends refreshed at once, 1 or 2 (other values fall back to 1). Keep 1 on a small VPS: each recreation is a CPU burst. |
| `QAAP_WORKSPACE_JOBS_MAX_RUNNING` | `8` | Repository imports (open or clone) running at once on one backend, all users together; past it a new import answers 429 `server_busy`. Each user also has at most 4 running, and an import always needs a GitHub session. |
| `QAAP_TENANT_BACKEND_REFRESH_QUIET_MS` | `1800000` (30 min) | A tenant must have had no activity for this long before its backend is refreshed. |
| `QAAP_TENANT_BACKEND_REFRESH_ACTIVE_WITHIN_MS` | `86400000` (24 h) | A tenant idle for longer than this is not refreshed. A tenant whose record is due to be destroyed within the quiet window is skipped as well. |
| `QAAP_TENANT_KEEP_SERVING_AFTER_DEPLOY` | `0` (off) | Set to `1`, together with `QAAP_TENANT_BACKEND_REFRESH=1`, to keep connected users on their running backend after a deploy. See "Tenant backends after a deploy". |
| `QAAP_TENANT_KEEP_SERVING_MAX_MS` | `7200000` (2 h) | How long a backend may serve an older image, counted from the first deploy it missed. `0` keeps none. Past it, running turns, open downloads and an unanswering `/busy` still hold the backend (see the absolute cap). |
| `QAAP_TENANT_KEEP_SERVING_ABSOLUTE_MS` | `43200000` (12 h) | The absolute cap, counted the same way. Past it the backend is replaced whatever `/busy` says: a turn still running is cut, and the log says how many. Turns cut this way follow the restart auto-resume (two per human turn). An empty value means the default (`docker compose` treats `:-` the same way). A value that is not a number of milliseconds means the default, with one warning in the log. A value below the keep limit is raised to the keep limit, with one warning: a cap below it would replace a backend before it is overdue. |
| `QAAP_TENANT_BACKEND_READY_TIMEOUT_MS` | `30000` | How long a wake waits for the tenant backend's `/qaap/api/health`. |

The production `docker-compose.yml` passes an explicit environment list to the `theia` service.
Before relying on one of these variables, add it there, for example
`QAAP_TENANT_IDLE_TIMEOUT_MS: ${QAAP_TENANT_IDLE_TIMEOUT_MS:-21600000}`. Setting it only in `.env`
has no effect.

Each wake logs one line from the control plane, with its phases (Docker preparation, container
start/create, ingress relay, health wait):

```text
[qaap-tenant] backend wake alice 5210ms action=started prepare=40ms container=900ms relay=300ms ready=3970ms
```

`action` is `resumed` (paused container), `started` (stopped container), `created` (missing or replaced container), `running` (a
container that was already running, e.g. after a control-plane restart) or `deferred` (a stale
backend kept while agent turns finish). Failures log `backend wake failed … error="…"`. The latest
wake and p50/p95/max over the last 100 successful wakes are in `backendWake` of
`GET /qaap/api/cloud/runtime/metrics` (process-local, reset on restart):

```bash
docker compose logs theia | grep 'backend wake'
```

## Quick start

On the VPS:

```bash
sudo apt-get update && sudo apt-get install -y git docker.io docker-compose-plugin
sudo usermod -aG docker "$USER"   # re-login once

git clone https://github.com/juancristobalgd1/qaap.git /opt/qaap
cd /opt/qaap
cp .env.docker.example .env
```

The repository must be checked out with Unix line endings. If this checkout was copied from a
Windows machine and Bash reports `bash\r`, repair the deployment scripts once before running them:

```bash
find scripts -type f -name '*.sh' -exec sed -i 's/\r$//' {} +
```

Edit `.env`:

| Variable | Example | Purpose |
|----------|---------|---------|
| `THEIA_PORT` | `4873` | Internal Theia port; keep it on VPS loopback behind Caddy |
| `QAAP_PUBLIC_HOST` | `161.97.69.219.sslip.io` | Public hostname served by Caddy |
| `QAAP_OAUTH_PUBLIC_URL` | `https://161.97.69.219.sslip.io` | Public HTTPS origin (OAuth + dev preview) |
| `QAAP_GITHUB_CLIENT_ID` / `SECRET` | from GitHub OAuth app | Login (or `QAAP_SKIP_AUTH=true` for private labs) |
| `OPENROUTER_API_KEY` | `sk-or-…` | Self-hosted / skip-auth only. Signed-in users never receive server provider keys: QAIQ provider keys are BYOK, each user adds their own in Settings → BYOK (production runs without this var) |
| `QAAP_DEFAULT_AGENT` | unset | Default agent; unset uses the first installed, signed-in harness |
| `QAAP_MOBILE_ENTRY` | unset (on) | Signed-in phones boot `bundle-mobile.js` (Work Hub without IDE code); a failure falls back to `bundle.js` for the tab. `0` is the kill switch: every phone loads `bundle.js` |
| `CODEX_CLI_VERSION` | `0.177.4` | Codex CLI version for a source build |
| `CLAUDE_CODE_VERSION` | `latest` | Claude Code CLI version for a source build |
| `ANTIGRAVITY_CLI_VERSION` | `latest` | Antigravity CLI version for a source build |
| `AGY_CLI_VERSION` | `1.5.9` | Google's Antigravity CLI (`agy`) pinned in the Dockerfile (`ARG`, with its URL and sha512); not a compose build arg, bump it in the Dockerfile |
| `OPENCODE_CLI_VERSION` | `latest` | OpenCode CLI (`opencode-ai`) version for a source build |

Open the firewall port (example with UFW):

```bash
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw delete allow 4873/tcp || true  # Theia is loopback-only behind Caddy
sudo ufw enable
```

Build and run:

```bash
docker compose up --build -d caddy theia
docker compose logs -f caddy theia   # wait for Caddy + "Configuration directory URI"
```

Open `https://<your-public-host>`; do not expose `:4873` directly.

## Updating an existing VPS

After new commits land on GitHub:

```bash
cd /opt/qaap
./scripts/qaap-vps-update.sh
```

Existing installations created with the legacy `/opt/qaap-runtime` bind mounts are detected and
kept automatically, including workspace, authentication, settings and task state. Deployments
that kept state only in the old container writable layer must still follow the runtime-state
migration procedure before recreating the container.

Deploy a feature branch (e.g. before merge to `master`):

```bash
./scripts/qaap-vps-update.sh --branch cursor/agent-trace-cursor-parity-ae9f
```

Force Docker to re-resolve `latest` CLI pins:

```bash
./scripts/qaap-vps-update.sh --no-cache
```

Manual equivalent:

```bash
git fetch origin
git checkout master && git pull --ff-only origin master
docker compose up --build -d
docker compose logs -f theia
```

## Automated deploy (GitHub Actions + GHCR)

One-time setup on your laptop:

```bash
./scripts/qaap-vps-setup-deploy-key.sh ~/.ssh/qaap-vps-deploy
```

Follow the printed steps:

1. **VPS** — append the generated **public** key to `~/.ssh/authorized_keys` on the server.
2. **GitHub** — add repository secrets (Settings → Secrets and variables → Actions):

| Secret | Example |
|--------|---------|
| `QAAP_VPS_HOST` | `161.97.69.219` |
| `QAAP_VPS_USER` | `root` |
| `QAAP_VPS_SSH_KEY` | contents of `~/.ssh/qaap-vps-deploy` (private key) |
| `QAAP_VPS_SSH_PORT` | `22` (optional) |
| `QAAP_VPS_REPO_DIR` | `/opt/qaap` (optional) |
| `QAAP_VPS_PUBLIC_URL` | `https://161.97.69.219.sslip.io` (health check / monitor — Caddy HTTPS, not `:4873`) |
| `QAAP_VPS_SSH_FINGERPRINT` | `SHA256:…` of the **ECDSA** host key: `ssh qaap-vps ssh-keygen -lf /etc/ssh/ssh_host_ecdsa_key.pub \| cut -d' ' -f2` (ssh-action's Go client negotiates ECDSA first; an ED25519 fingerprint fails with "host key fingerprint mismatch"; update it when the VPS moves) |
| `QAAP_SMOKE_SESSION` or `QAAP_SMOKE_COOKIE` | an active signed-in Qaap session (required by the post-deploy user smoke) |

3. **Cursor Cloud Agent** (optional) — same `QAAP_VPS_HOST` + `QAAP_VPS_SSH_KEY` as agent secrets so chat can run `./scripts/qaap-vps-remote-update.sh`.

After secrets exist:

- Every push to **`master`** (except docs-only) runs **Actions → Qaap VPS deploy**.
- The workflow runs the Rioja smoke gate, builds the production image once on GitHub's runner,
  pushes a private SHA-tagged image to GHCR, and deploys its immutable digest on the VPS.
- CI uses the version defaults committed in `Dockerfile`; VPS `.env` build arguments apply only to
  the documented source-build fallback.
- The deploy job lends its short-lived `GITHUB_TOKEN` to the SSH process only for `docker pull`,
  then logs out from GHCR. No persistent GHCR PAT is required on the VPS.
- Manual run: **Actions → Qaap VPS deploy → Run workflow** (pick branch / `--no-cache`).
- **Skip the pre-deploy smoke gate** is an emergency-only input. Use it when the
  Rioja gate is queued or blocked and a hotfix must reach the VPS. Publish still
  runs if the gate is skipped or cancelled. In-flight deploys are not cancelled
  when a newer `master` push starts.

The GHCR package is **public** today (checked Oct 16 2026: an anonymous manifest request returns
200), and the rootless tenant seed relies on that: it pulls the deployed digest anonymously
(`scripts/qaap-vps-tenant-image.sh`). The runtime image contains the built application and source
tree, which is fine while the repository is public. Before Qaap goes closed-source, make the
package private and give the tenant seed a read-only pull credential (or accept the
`docker save | docker load` fallback, ~8 min per deploy). GitHub links the package to this
repository through the `org.opencontainers.image.source` label.

Where a deploy spends its time (Oct 2026, ~25 min push → serving): image build and push ~10 min,
digest verification ~2 min, then the SSH step: host pull ~2.5 min, rootless tenant seed ~3 min,
drain + switch + health ~1.5 min. The tenant seed now starts in the background next to the host
pull (`prefetch_tenant_image_digest`) and retries a dropped registry connection before falling
back to `docker save | docker load`, which once took 8.5 min after a single IPv6 reset.
After the seed and before the switch, `warm_tenant_image` boots the new tenant image once in an isolated
throwaway container (at most 60 s, never fatal), so its files are in the page cache when the connected users
wake their backends. Set `QAAP_TENANT_IMAGE_WARM=0` in `.env` to skip it.

Remote update from your machine:

```bash
export QAAP_VPS_HOST=161.97.69.219
export QAAP_VPS_SSH_KEY_FILE=~/.ssh/qaap-vps-deploy
./scripts/qaap-vps-remote-update.sh
```

### Tenant backends after a deploy

By default the first request after a deploy recreates a stale tenant backend while the user waits (12-19 s), unless an
agent turn is running. With `QAAP_TENANT_KEEP_SERVING_AFTER_DEPLOY=1` and `QAAP_TENANT_BACKEND_REFRESH=1`:

| Backend at the next request | Only the image is older | Configuration or protocol changed too |
|---|---|---|
| Running and answering, no turn | **Kept**, update pending | Recreated at once |
| Running and answering, turn running | **Kept**, update pending | Deferred until the turn ends (as before) |
| Frozen | **Resumed and kept** (the refresher usually got there first) | Recreated at once |
| Stopped, missing or not answering | Recreated at once | Recreated at once |

A kept backend is replaced by "Update now"; by the refresher, 30 min after the last activity once no page is open; or
after `QAAP_TENANT_KEEP_SERVING_MAX_MS`, even under an open page (at the next sweep, every 5 min). That last replacement
reloads the page and ends its terminals and previews, but waits for running turns, background jobs and requests being
answered. Open sockets and event streams do not hold it. Frozen backends are refreshed from the first sweep after the
deploy, without the 30 min.

Why 2 h: with the merges of December 2026 (about 9 deploys a day), somebody connected for 8 h was interrupted 3.3 times
a day. With a limit of 60 min it would be 2.1 times, 2 h 1.3 and 4 h 0.7; sessions of up to 2 h are not interrupted at
all with 2 h. A shorter limit mostly moves the interruption instead of removing it.

Never kept: a rollback (the serving image was not created later), a backend that does not answer its health check within
2 s, and any difference in what the backend is created with. Its label `com.qaap.tenant-backend-spec` is a keyed hash of
all of it but the image (environment, secrets, limits, mounts, networks, hardening), so a setting that was removed counts
as much as one that was added or changed. The hash includes the control plane ↔ backend protocol: a fingerprint of the
compiled files listed in `qaap-tenant-backend-contract.ts`. `scripts/qaap-tenant-contract-check.js` (required,
`qaap-guards`) fails when a file that uses that channel, or a new `x-*` header, is missing from the list. It also follows
the value imports (not type-only) of the listed files through `packages/qaap-*`: a dependency that is neither listed nor
in `scripts/qaap-tenant-contract-baseline.txt` fails the check. **The baseline lists about 500 dependencies that are not
in the fingerprint yet**: a change in one of them does not recreate a kept backend. Listing them would make every change
to the backend recreate every backend, which is a product decision still open. The check cannot see a field whose meaning
changed, nor a payload built in a file that signs nothing.

**Unknown turns (with the switch off too).** When an update is pending and the backend does not answer `/busy`, "Update now"
asks for confirmation: the number of turns is unknown, not zero. Master counted zero, and did not ask. This is the one
difference from master that does not depend on `QAAP_TENANT_KEEP_SERVING_AFTER_DEPLOY`.

**Compatibility while a backend is kept.** For up to the limit, a new control plane works with the previous release in
three places:

- *Backend:* covered by the fingerprint.
- *Page:* a page of the previous build calls routes that only the control plane serves (sign-in, billing, runtime status,
  handoff, push, feedback; `isControlPlanePath`). **Those answers may only gain fields for one release**: removing or
  renaming a route or a field needs the line described below. Nothing checks this. Before this switch the page
  was reloaded seconds after a deploy, so the rule is new.
- *Task sandboxes:* the control plane starts them for a backend that builds the command lines of the agent CLIs. A kept
  backend gets sandboxes of its **own** image, so a new CLI version never meets the arguments of an older backend.

While a backend is kept, "Reload to get the latest version" runs "Update now": it asks first when agent turns run or the
backend does not say whether they do, and reloads once the new backend answers. If the update fails the page stays and says so. Unsaved editor text is kept for
the page that comes back.

**When a release must replace every backend at once**: an incompatible change for an open page, or a change in what a
backend enforces that an older backend must not keep serving. Add one line at the end of
`packages/qaap-cloud-workspace/resources/qaap-recreate-tenant-backends.txt`, in the same pull request. The file is part of
the fingerprint, so it travels with the release and needs nothing in the server's `.env`. Running turns still finish
first. Only while an older backend may still be running does the line matter: a fix that is already in production on
every backend (its image is running on all tenants) needs no line. Nothing detects a release that needed it: ask it in
the review of every fix to backend code.

Rehearsal on staging: [`qaap-keep-serving-staging.md`](qaap-keep-serving-staging.md).

### Rollback (one command)

Every healthy deploy records its image id in the deploy history
(`~/.local/state/qaap-deploy/image-history` on the VPS), and the post-deploy cleanup keeps the
serving image plus the one before it. To go back to the previous release without any build:

```bash
npm run qaap:vps:rollback
```

That runs `scripts/qaap-vps-rollback.sh` on the VPS over SSH (same `QAAP_VPS_HOST` /
`QAAP_VPS_SSH_KEY_FILE` as the remote update). It checks out the commit baked into the retained
image (`org.opencontainers.image.revision`) and redeploys that image by digest through
`qaap-vps-update.sh`, so the drain, tenant seed, health and launch-gate checks all run. Options:
`--list` shows the retained releases, `--to <commit or image id prefix>` picks one, and
`--dry-run` prints the plan without changing anything. On the VPS itself:
`./scripts/qaap-vps-rollback.sh`. A rollback does not stop the next push to master from
deploying again: revert or fix the bad commit on master.

**A rollback does not reach the backends that kept serving.** `qaap-vps-rollback.sh` redeploys the retained image, but a
kept backend is recreated only when its image is older than the serving one, and a rollback never keeps the withdrawn
build (the check is forward only). A revert that is published as a **new** image is newer than the faulty one, so the
faulty backends would keep serving it. Therefore a revert that undoes a fix to code running inside the tenant backend
needs a line at the end of `packages/qaap-cloud-workspace/resources/qaap-recreate-tenant-backends.txt` in the same pull
request, like any release that must replace every backend. A rollback to a retained image needs nothing extra.

### Lost the laptop SSH key (Hetzner Console)

The Cloud Agent cannot SSH to the VPS. If you are not on the machine that holds
`~/.ssh/qaap-vps-deploy` (for example a Windows laptop with only `known_hosts`),
do **not** try password SSH — the box is `publickey` only. Use the provider console:

1. Hetzner Cloud → the server → **Console**.
2. On the guest, as root, append a **new** public key (do not replace GitHub Actions'
   deploy key):

```bash
mkdir -p /root/.ssh
chmod 700 /root/.ssh
# paste the single line from the laptop public key file
echo 'ssh-ed25519 AAAA… comment' >> /root/.ssh/authorized_keys
chmod 600 /root/.ssh/authorized_keys
```

3. On Windows (PowerShell), generate a key if none exists, then connect:

```powershell
if (-not (Test-Path "$env:USERPROFILE\.ssh\id_ed25519")) {
  ssh-keygen -t ed25519 -f "$env:USERPROFILE\.ssh\id_ed25519" -N ""
}
Get-Content "$env:USERPROFILE\.ssh\id_ed25519.pub"
ssh -i "$env:USERPROFILE\.ssh\id_ed25519" root@161.97.69.219
```

Offsite backup (`/opt/qaap/.env.backup`) still has to run **on the VPS** after that
shell is open. Local tars in `/var/backups/qaap` do not survive disk loss.

## What the image includes

The runtime stage of `Dockerfile` installs:

- **QAIQ** → `/usr/local/bin/qaiq` (built from `github.com/juancristobalgd1/qaiq`)
- **Codex CLI** → `codex` (`@openai/codex`)
- **Claude Code** → `claude` (`@anthropic-ai/claude-code`)
- **Antigravity CLI** → `antigravity` (installed from `@sanchaymittal/antigravity-cli` with `antigravity` alias)
- **OpenCode** → `opencode` (`opencode-ai`)
- `git`, `curl`, `bun`, `pnpm`, `yarn`, `build-essential`, `ripgrep` for agent shell work

These harnesses are runtime dependencies of the task runner, not optional frontend npm
dependencies. The Dockerfile fails the build if one of the required harnesses is absent, and
`QAAP_TENANT_DOCKER_IMAGE` defaults to the same image as `QAAP_THEIA_IMAGE` so isolated tenant
workers receive them too. Do not point `QAAP_TENANT_DOCKER_IMAGE` at a bare `node:20-bookworm`
image.

At container start, the backend logs detected agents, for example:

```text
[qaap-agent-tasks] detected agents: qaiq, codex, claude, opencode, antigravity
[qaap-agent-tasks] qaiq: 0.15.0-qaap.1 (QAIQ)
```

## API keys: `.env` vs Settings → AI

Background jobs read credentials in this order:

1. **Environment variables** in `.env` / `docker-compose` (recommended on VPS)
2. **Theia user preferences** under `/home/theia/.theia` (persisted via volume `qaap-theia-user`)

On a hosted (signed-in) deployment QAIQ keys are BYOK: each user, including the post-deploy smoke
account, adds their own provider key in Settings → BYOK; operator `.env` keys are withheld
from tenants by design. Until a user has a key, QAIQ shows as not connected, is never picked as their
default agent, and a QAIQ turn is refused before spawning with "Add your OpenRouter API key in
Settings → BYOK to use QAIQ, or pick another agent from the agent chip." For self-hosted /
skip-auth runs, set at least one key in `.env` (then `docker compose up -d theia`).

OpenRouter example in `.env`:

```bash
OPENROUTER_API_KEY=sk-or-v1-...
OPENROUTER_BASE_URL=https://openrouter.ai/api/v1
```

Gemini:

```bash
GEMINI_API_KEY=...
```

Gemini model metadata probing is disabled by default. Generation and reasoning selection do not
depend on the optional `models.get` endpoint. Set `QAAP_GOOGLE_MODEL_METADATA=1` only when you need
server-reported token limits and have verified that the configured Google API supports that endpoint.

## Using `@qaiq` on the VPS

1. Open or clone a project into `/workspace` (default Docker volume).
2. In chat: `@qaiq Explain what this repo does using README and package.json only. Do not run tests.`
3. Track long jobs under **Jobs / Background tasks**.

Tips:

- Prefer **read-only prompts** for questions; avoid `npm test` unless you need it (failed tests
  trigger QAIQ’s “repeated tool failures” guard after three Bash errors).
- For Theia monorepos: run `npm run compile` before `npm test`.
- QAIQ in the container uses `--dangerously-skip-permissions` (single-tenant VPS).

## Ollama on the host

If Ollama runs on the VPS **outside** Docker, point the container at the host gateway:

```bash
# Linux (Docker 20.10+)
OLLAMA_HOST=http://host.docker.internal:11434
```

Add to `docker-compose.yml` under `theia`:

```yaml
extra_hosts:
  - "host.docker.internal:host-gateway"
```

## Verify agent CLIs inside the running container

```bash
docker compose exec theia qaiq --version
docker compose exec theia codex --version
docker compose exec theia claude --version
docker compose exec theia antigravity --version
docker compose exec theia opencode --version
docker compose exec theia which qaiq openclaude codex claude antigravity opencode
docker compose logs theia 2>&1 | grep 'qaap-agent-tasks'
```

After changing the Dockerfile or pulling a new release, recreate the service so the VPS does not
keep an old image:

```bash
docker compose build --pull theia
docker compose up -d --force-recreate theia
docker compose exec theia sh -c 'for h in qaiq openclaude codex claude opencode antigravity; do command -v "$h" || exit 1; done'
```

## Build args (optional)

Pin the QAIQ fork revision:

```bash
docker compose build --build-arg QAIQ_REF=v0.15.0-qaap.1
```

Pin agent CLI versions for reproducible source builds. Codex is deliberately pinned because a
cached Docker layer cannot detect that the npm dist-tag `latest` moved:

```bash
CODEX_CLI_VERSION=0.177.4
CLAUDE_CODE_VERSION=2.1.159
ANTIGRAVITY_CLI_VERSION=latest
```

If you are rebuilding an existing VPS image and want Docker to re-resolve `latest`, rebuild
without cache:

```bash
docker compose build --no-cache theia
docker compose up -d
```

## HTTPS (required for any external user)

`docker-compose.yml` ships a **Caddy** service on `:80`/`:443`. Theia binds only to
`127.0.0.1:4873` on the host.

Without a custom domain, use [sslip.io](https://sslip.io) for the VPS IP:

```bash
# /opt/qaap/.env
QAAP_PUBLIC_HOST=161.97.69.219.sslip.io
QAAP_OAUTH_PUBLIC_URL=https://161.97.69.219.sslip.io
```

Then:

```bash
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw delete allow 4873/tcp   # stop exposing raw Theia
docker compose up -d caddy theia
```

Update the GitHub OAuth app callback to
`https://<QAAP_PUBLIC_HOST>/qaap/oauth/github/callback`.

Caddy obtains a Let’s Encrypt certificate for the sslip.io hostname automatically.

**Access log.** Caddy records every request to the main site (IP, path, status, size) in
`/data/logs/access.log` of the `caddy_data` volume, for 30 days and at most 500 MB. Query strings,
public preview tokens and headers are removed; isolated preview hosts are not logged. To read it:
`docker compose exec caddy tail -n 200 /data/logs/access.log`.
If you later buy a real domain, point DNS at the VPS and change `QAAP_PUBLIC_HOST`.

Set the GitHub Actions secret `QAAP_VPS_PUBLIC_URL` to that same HTTPS origin
(`https://161.97.69.219.sslip.io`). Do **not** use `:4873` — that port is loopback-only
behind Caddy, so deploy health checks and the VPS monitor will fail. Workflows rewrite a
stale `:4873` secret as a safety net (`scripts/qaap-vps-normalize-public-url.sh`), but the
secret itself should still be rotated.

## Hardening the agent for multi-tenant use (non-root privilege drop)

By default the hosted backend stays root so it can allocate isolated tenant identities, while each
agent runs under a persistent **per-user non-root uid** (`QAAP_AGENT_UID_PER_USER=1`). The normal
“Approve for me” policy keeps QAIQ shell calls behind Qaap's stdio control; only an explicit
“Full access” turn uses the CLI permission bypass. This prevents one tenant from reading another
tenant's code or root-owned secrets and lets Qaap reject global process kills before execution.

The image also ships a shared fallback `qaap-agent` user (uid 1001) and locks `/root` to `0700`.
Keep per-user uid isolation enabled for hosted deployments. Only use the shared fallback on an
explicitly single-user box, and verify it before opting out:

1. Build/pull the new image and set in your VPS `.env`:
   ```
   QAAP_AGENT_UID_PER_USER=0
   QAAP_ALLOW_SHARED_AGENT_UID_IN_PRODUCTION=true
   QAAP_AGENT_UID=1001
   QAAP_AGENT_GID=1001
   ```
2. If your `/workspace` volume predates this image it is still root-owned — chown it once so the
   non-root agent can write:
   ```
   docker compose exec theia chown -R 1001:1001 /workspace
   ```
3. `docker compose up -d` and verify inside the container:
   ```
   # the agent process should run as uid 1001, not 0
   docker compose exec theia sh -c 'ps -o uid,cmd -C qaiq'
   # the agent user must NOT be able to read tenant secrets
   docker compose exec -u 1001 theia sh -c 'cat /home/theia/.qaap/* 2>&1 | head'   # expect: Permission denied
   # the agent user MUST be able to write its workspace
   docker compose exec -u 1001 theia sh -c 'touch /workspace/.__perm_test && rm /workspace/.__perm_test && echo OK'
   ```
4. Run a real agent task end-to-end (edit a file, run the dev server) to confirm nothing regressed.
   If a CLI complains it can't write its config, confirm `QAAP_AGENT_HOME=/home/qaap-agent` is set.

> The shared fallback isolates root-owned secrets but does not isolate code between users. The
> default per-user uid mode is required for a public deployment.

## Backups

The deployment's state lives in six docker volumes; **without backups a bad deploy, a destructive
agent run, or an operator mistake loses every user's repositories and sessions**:

| Volume | Mounted at | Holds |
|---|---|---|
| `theia-workspace` | `/workspace` | user repositories, `.qaap/uid-registry.json`, project sessions |
| `qaap-auth-data` | `/home/theia/.qaap` | OAuth sessions, agent-task index/logs, conversations, helper tokens |
| `qaap-theia-user` | `/home/theia/.theia` | per-user settings, incl. Settings → AI API keys |
| `theia-worktrees` | `/tmp/qaap-worktrees` | conversation worktrees, including uncommitted changes |
| `theia-parallel` | `/tmp/qaap-parallel` | parallel task worktrees |
| `qaap-tenant-homes` | `/home/qaap-tenants` | private agent configuration and state |

Persistent Node stores are SQLite databases inside the first two volumes and
inside each repository's `.qaap` directory for research ledgers. The database
files use WAL mode, so a consistent backup must include each `.sqlite` file
together with any adjacent `-wal` and `-shm` files. Stop `theia` before a manual
file-level copy, or use a filesystem/storage snapshot. The migration keeps the
old JSON/JSONL sources beside the new databases for rollback; see
[SQLite persistence](qaap-sqlite-persistence.md) for the complete inventory.

**Install the nightly backup** (the VPS launch gate does this on every deploy; one-time manual equivalent):

```bash
/opt/qaap/scripts/qaap-vps-ensure-backup-cron.sh
/opt/qaap/scripts/qaap-vps-backup.sh   # run once now and check the output
```

Archives land in `/var/backups/qaap/qaap-<UTC timestamp>.tar.gz` (`QAAP_BACKUP_DIR` to change),
keeping the newest 7 (`QAAP_BACKUP_KEEP`). `node_modules` are excluded — reinstallable, and they
dominate the size otherwise.

**Restore** (container stopped or fresh):

Before restoring live volumes, rehearse the archive in a disposable volume:

```bash
bash scripts/qaap-backup-restore-check.sh /var/backups/qaap/qaap-<STAMP>.tar.gz 'ghcr.io/juancristobalgd1/qaap@sha256:<digest>'
```

New backups include a `.tar.gz.sha256` sidecar. Preserve that sidecar alongside
the encrypted offsite archive and verify the decrypted archive against it.
The digest detects corruption; it is not a signature or proof of authenticity.
The rehearsal mounts only that archive read-only, disables networking and extracts
into a new anonymous volume which Docker removes afterward. It checks content,
archive paths, the six state roots and uid/gid/modes when running as root on Linux.
It does **not** start the restored app. The default decompressed limit is 20 GiB.

### Offsite copy (another provider)

The archives above die with the server. `scripts/qaap-vps-offsite-backup.sh` keeps an encrypted, incremental copy
elsewhere with [restic](https://restic.net): every night at 04:47, keeping 7 daily, 4 weekly and 6 monthly snapshots.
On the 1st of each month it restores the latest one into a scratch directory and checks the databases, the
repositories and the `.env`. The cron lines are installed with the others and skip until the copy is configured.

It holds the runtime state, the deployment's `.env` (its keys unseal the stored tokens; the local archives do not have
it) and a consistent copy of each SQLite database, taken with SQLite's own backup while the app runs.

Set it up once, as root:

```bash
apt-get install -y restic
umask 077; head -c 32 /dev/urandom | base64 > /root/.qaap-restic-password
install -m 600 scripts/qaap-vps-backup.env.example /opt/qaap/.env.backup   # set RESTIC_REPOSITORY
scripts/qaap-vps-offsite-backup.sh backup && scripts/qaap-vps-offsite-backup.sh drill
```

Operators get a notice in the feedback inbox and a push when the last copy is older than 36 hours or a drill did not pass.

A provider's free plan may cap daily downloads (Backblaze B2 does): a drill downloads the whole copy, and so does a real
recovery, so raise that cap.

**Keep a copy of the password outside the server.** Without it the copies cannot be read, and the server is what they
are for. Turn on the provider's own snapshots too: this host can delete its copies, so an intruder here could as well.

**Recover on a new server:** install restic, put back the password file, `.env.backup` and the access key, then:

```bash
scripts/qaap-vps-offsite-backup.sh restore /root/qaap-restored
```

It never writes over a live deployment. Below `/root/qaap-restored` are `/opt/qaap/.env` and the host directories of the
six persistent mounts (asked to Docker at backup time: bind mounts or named volumes), with their owners and modes. With
the containers stopped, move them into place, then deploy as usual.

**Existing deployments:** preserve runtime contents before activating the three new
mounts. Follow [runtime state migration](qaap-runtime-state-migration.md) before
container recreation. Old three-root backups require `--legacy-three-roots` for
rehearsal and do not cover runtime worktrees. Archives written before the control plane moved its
state from `/root` to `/home/theia` (`root/.qaap`, `root/.theia`) are still accepted; restore them to
the current mount paths. A successful archive rehearsal does
not by itself prove that an interrupted task can resume.

Backup creation now fails on any tar error (including changing source files), writes
a partial file first and only publishes a validated archive. It does not pause the
application; a live archive is not an atomic snapshot across all stores. If writes
prevent successful backups, arrange a quiet window or filesystem snapshots.

Do not extract an archive over existing application volumes: stale files would
remain, and partial extraction could mix two incompatible states. First run the
isolated restore check above. A production recovery must use new, empty volumes
on a clean instance, preserve numeric ownership and the six original mount paths,
and pass application startup and two-account checks before switching traffic.
Keep the previous volumes and image available for rollback. The automated check
currently validates the archive only; application recovery and traffic switching
still require a rehearsed operator procedure.

> **Local tars do not survive disk loss.** Pair them with the provider's snapshot feature (Hetzner
> backups ≈ 20% of the server price) **or** configure an encrypted offsite copy. After each nightly
> backup the host runs `scripts/qaap-vps-backup-offsite.sh`, which no-ops until you create
> `/opt/qaap/.env.backup` with `QAAP_BACKUP_OFFSITE_CMD`. Encrypt the archive (`gpg` / `age`) and
> copy **only** the ciphertext (rclone/restic). Never upload the plaintext `.tar.gz` — it contains
> OAuth sessions and API keys. If you cannot SSH from your usual laptop, use
> [Lost the laptop SSH key (Hetzner Console)](#lost-the-laptop-ssh-key-hetzner-console).
>
> Example `/opt/qaap/.env.backup` (chmod 600):
>
> ```bash
> QAAP_BACKUP_OFFSITE_CMD='gpg --batch --yes --symmetric --cipher-algo AES256 --passphrase-file /root/.qaap-backup-passphrase --output "${QAAP_BACKUP_ARCHIVE}.gpg" "$QAAP_BACKUP_ARCHIVE" && rclone copy "${QAAP_BACKUP_ARCHIVE}.gpg" remote:qaap-backups && rm -f "${QAAP_BACKUP_ARCHIVE}.gpg"'
> ```

## Whop billing

Settings → Billing subscribes to **Starter ($4.99 / month)** or **Pro ($12 / month)** on Whop's hosted checkout. Qaap
never pays for model usage (bring-your-own AI), so the plans only size the workspace; the limits are in
`packages/qaap-cloud-workspace/src/common/qaap-billing-plans.ts`. **The cloud needs a plan**
once Whop is configured: a new account sees the plans instead of the app, no backend is started for it, and handoffs
from the desktop app and GitHub tasks are refused. Free is only the desktop app on its own computer. On a server without
checkout, new accounts get Starter; `QAAP_BILLING_DEFAULT_PLAN` overrides both. Accounts that already exist keep their
plan and `QAAP_OPERATOR_LOGINS` always get in. The tools and download caches
the agents install for themselves do not count as used storage. The download caches of an
account are emptied after 14 days without use; projects, conversations, sign-ins and installed agents stay.

Billing lives on the **control plane**: the tenant proxy never forwards `/qaap/api/billing/*`, and the Whop key never
reaches a tenant backend. A tenant backend learns its user's plan from the signed assertion of each request.

| Variable | Value |
|----------|-------|
| `WHOP_ENV` | `sandbox` (default, no real money) or `prod`. They share no accounts, keys, prices or webhooks |
| `WHOP_API_KEY` | Key of the business (Whop → Developer) |
| `WHOP_ACCOUNT_ID` | `biz_…` |
| `WHOP_VARIANT_STARTER_MONTHLY`, `WHOP_VARIANT_PRO_MONTHLY` | `plan_…` of each monthly price |
| `WHOP_WEBHOOK_SECRET` | `ws_…`, shown once when the webhook is created |
| `QAAP_PUBLIC_URL` | HTTPS origin of the app, for the return from the checkout |

### Setup

Create the API key with these permissions and nothing else: `checkout_configuration:create`, `plan:create`,
`plan:basic:read`, `access_pass:create`, `member:basic:read`, `member:manage`, `membership:cancel`,
`payment:basic:read` and `developer:manage_webhook`. Then let the script create the product, both prices and the webhook:

```bash
WHOP_ENV=sandbox WHOP_API_KEY=… WHOP_ACCOUNT_ID=biz_… node scripts/qaap-whop-setup.mjs https://qaaq.dev >> /opt/qaap/.env
```

It prints the variables above (never the API key) and the running container takes them on the next safe restart.

### Rules

- `active` and `trialing` grant the plan of the price. `past_due` and `unresolved` keep the plan for 7 days
  while Whop retries the payment; then the cloud closes until it is paid. `canceled`, `expired` and `completed` end the cloud plan; the projects stay on disk.
- **Cancel** stops the renewal: the plan stays until the paid period ends.
- Changing plan buys the new one and ends the old membership at once. If ending it fails, it is tried again until it works.
- Every 6 hours each subscription is read again, in case a webhook was lost.
- Webhooks only say which membership changed: it is read again before anything is applied. Deliveries are verified,
  deduplicated by `webhook-id`, and only a newer purchase can replace the current subscription.
- The buyer is the login this server stamped in the checkout. A membership bought through a plain Whop link changes
  no account.

### Test in the sandbox

1. Subscribe with card `4242 4242 4242 4242`: the return page and `GET /qaap/api/billing` show the plan.
2. Cancel: Billing says until when the plan lasts.
3. `4000 0000 0000 0341` pays once and fails on renewal: the account keeps its access for 7 days.

`QAAP_BILLING_DEV_CHECKOUT` must stay unset on a public server.

## Related docs

- [qaap-background-agents.md](./qaap-background-agents.md) — agent templates, `QAAP_AGENT_COMMANDS`, custom providers
