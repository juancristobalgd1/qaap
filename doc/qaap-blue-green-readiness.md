# Blue-Green deployment readiness

## Current status

Production Blue-Green remains **blocked**. The updater still accepts `serial`
and rejects `QAAP_DEPLOY_STRATEGY=blue-green` before Docker, Git, draining, or
image pulls. The production `theia` service has writable live-state mounts,
starts control-plane recovery/scheduling, and receives the Docker socket. This
release cannot safely run a second instance against that state.

An isolated reusable runner now exists at `scripts/qaap-blue-green.py`. It is
deliberately not called by `qaap-vps-update.sh`. It prepares an image with only
disposable tmpfs state, no published host ports, a read-only root, dropped
capabilities, and an internal Docker network. That network has no
gateway/egress; Caddy joins it to reach the candidate. A short-lived curl probe
on that same network checks `GET /qaap/api/deploy/readiness`. The endpoint keeps
`ready` and `version` for existing consumers, and adds `prepared`,
`status:"candidate-prepared"`, `servesTraffic:false`, and the immutable `build`
identity. This means the app and required stores are prepared; it does not claim
that the candidate is approved to serve real traffic. The image-baked identity
in `/etc/qaap-build-identity` takes precedence over runtime `QAAP_BUILD_SHA`.
The runner validates the stronger fields when supplied, while preserving the
older `ready/version` contract for existing isolated harness clients. The app
listens on `QAAP_BG_CONTAINER_PORT` (default 4874), separately from the current
4873 listener.

The runner writes a durable atomic journal, reloads Caddy using `caddy reload`
(no container restart), verifies the identity through the proxy, and restores
the previous upstream on failure. A nonterminal journal is recovered on the
next invocation. Candidate image/container is retained after successful
commit. Candidates removed before any route exposure are cleaned up after rollback;
once Caddy may have routed streams to a candidate, both it and its private network
are retained after rollback. The runner-created image opts into a loopback-only drain
evidence route only when `QAAP_BG_ENABLE_DRAIN_STATUS=1` is set. It reports tracked
frontend connection contexts (including disconnected contexts held for reconnect
grace), running agent tasks, aggregate HTTP activity, and the baked build identity;
it exposes no session/task identifiers or user data. The route is not registered
by default and answers 404 off loopback.

Runner-created candidates also opt into `POST /qaap/internal/deploy/admission-fence`.
It requires loopback, the candidate's baked build identity, its per-container
`QAAP_BG_GENERATION`, and a caller-supplied operation UUID. The fence calls the
runner's admission switch synchronously before the caller may sample activity.
Mutation also requires a random 256-bit per-candidate token sent in
`x-qaap-admission-token`; the endpoint consumes it from startup configuration and
removes it from `process.env` before serving requests, and comparison is constant-time. New
standalone task creates and conversation creates/messages (including calls on HTTP,
RPC or already-open task WebSocket sessions) fail before touching task indexes,
conversation messages or persistence. The client receives a recoverable rejection
that says the request was not accepted; no write is automatically replayed. A
previously accepted request with the same idempotency key returns its existing
record. Repeating the same fence operation is idempotent, a competing operation is
rejected, and the owning operation can roll back with `fenced:false`.

Accepted queued tasks and conversation follow-up messages remain durable and visible
as active work during the fence; they are not discarded or copied. Their queued count
is included in `activeTurns`, so drain evidence cannot call the old instance idle
while any remain. Rollback reopens admission and the normal queue drain resumes each
persisted task by its existing task ID. The fence does not stop new TCP/WebSocket handshakes or cover
tenant daemon/backend operations and scheduler/provider work. It is limited to the
runner and conversations on runner-created isolated candidates. The endpoint rejects
non-loopback peers and forwarded requests, states `fenceScope:
agent-task-runner-and-conversations`, and never sets `retirementAuthorized`. No production
endpoint is enabled by default, and the production strategy remains blocked.
Retirement stays disabled until complete admission exclusion, all-daemon tenant
coverage and generation ownership are proven.

Retirement is a separate, operator-invoked `retire` command and only accepts a
previous upstream whose container has the runner-owned candidate and build-version
labels. It checks the committed Caddyfile route, exact expected old build version,
and explicit old network name; waits up to `QAAP_BG_DRAIN_TIMEOUT_SECONDS` for two
empty samples and a final empty sample; then sends a graceful stop and removes only
that container and its private network. Missing evidence, a new connection/task,
timeout, route drift, or any Docker error leaves the resources in place. The journal
records `retiring` before stop so a later invocation can safely finish an interrupted
cleanup. To invoke it, set `QAAP_BG_RETIRE_CONTAINER`, `QAAP_BG_RETIRE_VERSION`,
`QAAP_BG_RETIRE_NETWORK`, and the common state/Caddy variables, then run
`python3 scripts/qaap-blue-green.py retire`. This command is not called by the
updater or deploy flow. The current backend reports its task-turn coverage as
`observed` (local runner only) and sets `retirementAuthorized:false`; therefore the
retirement command correctly times out and preserves the candidate until all turn
sources have complete coverage. Retirement also samples the actual managed tenant
backend inventory from the runner's selected Docker daemon, probes each running tenant
through its own loopback with the existing signed busy protocol, excludes the probe's
own connection/request, and checks that tenant identities and states remain stable
across each sample. A confirmed empty inventory differs from a failed inventory read.
Missing probes, timeouts, malformed measurements, or changed identities make tenant
coverage unknown. The candidate itself has no Docker socket or public drain endpoint.
This still does not claim that incomplete evidence authorizes removal:
`retirementAuthorized` remains false until admission fencing exists. See
`doc/qaap-server-activity.md` for the inventory and coverage limits.
The runner also has an explicit `RETIREMENT_ADMISSION_FENCING_AVAILABLE = False`
gate, so invoking `retire` stops before Docker inspection or mutation even if a
future/misconfigured backend were to report authorization accidentally.
The runner now changes only the upstream line immediately after the unique
`# QAAP_BLUE_GREEN_MANAGED_UPSTREAM` marker in `QAAP_BG_CADDYFILE`. It refuses
missing/duplicate markers, malformed destinations, route drift, and a current
upstream that differs from the transaction's expected destination. It writes
the edited file by same-directory atomic replace, validates the complete
Caddyfile with the running real Caddy binary, and reloads only after validation.
Rollback uses the same guarded operation, and interrupted switching journals
identify the expected candidate destination before restoring the saved previous
upstream. All other Caddyfile bytes, including headers, retry/timeouts,
WebSocket policy, and unrelated sites, are preserved. This seam is exercised
against a multisite fixture with a second witness site that must return the
same response across failed preparation, cutover, rollback, and recovery.

The checked-in multisite Caddy template carries the unique seam at Qaap's
upstream. The serial VPS updater does not invoke this runner or perform
Blue-Green routing, and the runner must not be pointed at the live
configuration. The production deployment gate remains closed. A staged
destination is accepted only as a DNS name or IPv4
literal plus port; IPv6 literals and arbitrary Caddy upstream syntax are not
supported by this runner.

### Local isolated rehearsal

Run the end-to-end harness (requires Docker; builds the full Qaap image and
pulls `curlimages/curl:8.12.1` and `caddy:2` if absent):

```bash
bash scripts/qaap-blue-green-smoke-test.sh
```

When Docker is unavailable locally, the same real-image rehearsal can be run
manually from **Actions → Blue-Green isolated rehearsal → Run workflow** on
GitHub's disposable Ubuntu runner. The workflow has read-only repository
permissions, uses no secrets, and does not invoke a deployment.

The harness builds old/new HTTP and WebSocket mock upstream images, runs a real Caddy container,
and checks candidate startup failure, wrong identity before switch, failed proxy verification after switch,
automatic rollback, an in-flight HTTP request across graceful reload, and a bidirectional persistent WebSocket
with messages before and after successful cutover and rollback. It asserts that an existing WebSocket keeps
reaching the process it connected to and that a fresh WebSocket reaches the selected route; the frame reader
handles fragmented TCP reads. It also checks journal
recovery after a simulated interruption, and candidate storage/socket/port
protection. The smoke harness cleans its retained mock resources after its WebSocket clients close. It then builds the actual Qaap image at the current commit and
routes it through the same runner. The app has isolated tmpfs storage, no
published ports, no external network, auto-resume and tenant reaper disabled,
and task fanout off. It also runs `scripts/qaap-vps-deploy-strategy.test.sh` to verify the production gate
remains closed.

The WebSocket test uses simulated upstream servers. In addition to readiness, the real Qaap candidate now
exercises the generation/operation fence through its loopback HTTP listener. It verifies missing and wrong
tokens, stale generations, idempotent close, competing-operation and non-owner rollback rejection, a request
with the valid token forwarded through real Caddy being rejected, and an owning-operation rollback. For the
conversation API check only, that isolated container runs local single-user auth (`NODE_ENV=development`,
`QAAP_CLOUD_MODE=local`, `QAAP_SKIP_AUTH=true`) with
disposable tmpfs storage and no user credentials. On one persistent HTTP connection it starts a real app turn
using the local `shell` harness as a deterministic provider double (a command that signals start, waits on a
tmpfs marker, and returns fixed text). The real runner, queue, conversation store, HTTP routes, Caddy path and
SQLite-backed persistence stay in use; the runner and queue are not simulated. The rehearsal closes admission
while that turn is running, verifies the drain counter reports exactly one active turn, rejects a second message
without persisting its client message ID, then rolls back the fence and releases the accepted turn. It verifies
that the accepted turn completes once and the rejected message can be retried after rollback, with duplicate
submission producing only one execution. It also checks the previous empty-conversation create behavior and
non-owner fence checks. No model provider, credentials, or external service is contacted. This remains an
isolated single-user rehearsal, not an authenticated production browser session.

Python fake-Docker tests cover the retirement state machine, including zero-count close,
new-session recheck, timeout, wrong target, and idempotent retry. These tests do not
exercise Docker stop/removal or the real backend counter on Linux. The count covers
Theia frontend contexts and Qaap agent tasks only; it is not evidence about every
possible long-lived HTTP stream, tenant lifecycle operation, scheduler lease, or
provider-side turn. It does not prove real Qaap browser-session survival, OAuth/API
behavior, a production hostname/TLS path, container resource/load behavior, or a
Linux/VPS copy of production-shaped data. A real Linux/Caddy/WebSocket retirement
rehearsal is still required before considering production integration. Boot-time
control and recovery contributors may inspect the empty disposable state, but no
live state is mounted and network access is blocked.

## Coexistence assessment at `8cc93399710d`

| Area | Observed architecture | Blue-Green consequence |
| --- | --- | --- |
| Writable state | Compose mounts `/workspace`, `/home/theia/.qaap`, `/home/theia/.theia`, worktrees, parallel worktrees, and tenant homes read/write into the only `theia` service. Several Node stores use SQLite WAL; schema/data migrations run on first access. | A candidate would share databases and mutable worktrees with the active version. SQLite serializes individual writes, but it does not make old/new application migrations or stale in-memory snapshots safe. Never mount these paths read/write in a second backend until migrations are compatible and ownership is explicit. |
| Control-plane work | Turn/job/task registries and dispatch state live in persistent runtime state, while queues, schedulers, leases, and running-task accounting are process-owned. On boot, auto-resume can reclaim interrupted turns. Tenant backends are separate containers reached through the control plane. | Two schedulers could claim or resume the same persisted work, run duplicate turns, or race tenant lifecycle decisions. A shared filesystem alone is not a distributed lock. |
| Network / ports | Compose exposes only `127.0.0.1:${THEIA_PORT:-4873}` for `theia`; Caddy's upstream is the Compose service. | The isolated runner proves separate candidate networking and an alternate app port locally. It is not integrated into production Compose or Caddy routing. |
| Sessions / WebSockets | OAuth sessions and user state are persisted, while browser WebSocket connections terminate at the selected backend process. The deploy drain only waits for agent turns; it does not count or drain browser sockets. | Shared session credentials may authenticate both builds, but that does not make protocol compatibility or in-flight socket handoff safe. Existing sockets need a bounded drain policy before retiring the old backend. |
| Readiness / rollback | The existing updater checks health after replacing `theia`; image history retains a prior image for a later serial rollback. | A Blue-Green candidate needs readiness and exact-build identity checked while isolated, then public HTTPS verification after a Caddy admin API upstream change. It must keep the previous process and image until that verification passes and switch back automatically on every failure path. |

## Work required before unblocking

1. **Define state ownership and compatibility.** Inventory every persistent
   database, migration, worktree mutation, session secret, task/job lease, and
   tenant lifecycle operation. Add explicit schema compatibility/version gates.
   Choose either a single-writer handoff (old backend stopped before candidate
   opens state) or an independently versioned store with proven dual-version
   access. Do not solve this by simply sharing all volumes.
2. **Make control-plane execution single-owner.** Move scheduler and turn
   claims to durable leases with owner IDs, fencing tokens, and expiry. Ensure
   boot recovery cannot claim work held by the other release. Candidate
   readiness must not run recovery, scheduled work, tenant starts, or migrations.
3. **Isolate candidate networking.** Allocate a non-conflicting loopback port
   and separate Compose identity while preserving access to only the required
   dependencies. Add a private candidate health endpoint that reports the
   immutable build SHA and readiness of its required stores without exposing
   credentials.
4. **Implement reversible routing.** Use Caddy's supported admin API to change
   the upstream without recreating Caddy. Persist the previous and candidate
   upstreams in a transaction journal. Verify the candidate build through
   loopback, switch, then verify HTTPS using the actual public hostname. On
   timeout, non-200, wrong SHA, or script interruption, restore the previous
   upstream and verify it before any candidate cleanup.
5. **Drain without killing sessions.** Stop new work on the old version, wait
   for turns and tenant lifecycle operations, then stop accepting new sockets.
   Track WebSocket connections by backend, allow a documented grace period,
   and keep the old backend alive until sockets close or the operator policy
   expires. Never destroy tenant containers as part of a control-plane switch.
6. **Keep recovery and evidence.** Retain both immutable images and the prior
   route until success is committed. Record old/new SHA, candidate health,
   public checks, routing actions, rollback outcome, outage duration, Caddy
   non-200 count, and maximum held request time. Make interrupted transactions
   recover on the next updater run.
7. **Prove the state machine locally.** Fake Docker, Caddy admin, health and
   public HTTPS responses. Cover candidate start failure, readiness timeout,
   wrong build SHA, route switch failure, public verification failure, process
   interruption at each journal step, successful commit, and automatic route
   rollback. Assert the old backend remains serving until commit and its image
   is retained after every failure. Then perform a Linux/VPS rehearsal with a
   copy of production-shaped state before enabling the strategy.

Items 1, 2, and 5 above remain open; the production adapter, public HTTPS
verification, production-shaped Linux rehearsal, and review in items 3, 4, 6,
and 7 also remain open. Serial deployment remains the only supported production
strategy. The isolated component does not establish safety for the current
writable production volumes.

### Optional single-writer rehearsal gate (Linux local filesystems)

The image entrypoint supports an explicitly opt-in writer promotion gate.
`QAAP_BG_WRITER_MODE=prepare` is the default and does not take a lock or claim
writer ownership; candidate preparation and readiness are not promotion. Set
`QAAP_BG_WRITER_MODE=promote` only in an isolated rehearsal, with
`QAAP_BG_WRITER_LOCK_PATH` on a stable shared local filesystem path,
`QAAP_BG_WRITER_SCHEMA_DB` pointing at a disposable SQLite database, and
`QAAP_BG_WRITER_SCHEMA_VERSION` matching its `PRAGMA user_version`. Promotion
fails closed if the lock is absent/unopenable, schema settings are missing, or
the version differs. The lock path must be absolute and point to a
pre-provisioned regular file, not a symlink. The entrypoint opens without
creation, checks file identity before and after acquiring Linux `flock(LOCK_EX)`,
and waits at most 30 seconds by default (configurable from 0.001 to 300 seconds
with `QAAP_BG_WRITER_LOCK_TIMEOUT_SECONDS`). The descriptor stays open across
`exec` and the lock releases on normal exit or process death. No application
recovery, migration, scheduler, or database open in that process can precede
lock acquisition.

The lock file is an inode-based mutex: every participating process must use
the same unchanged file on the same local filesystem. Do not delete or replace
it while a process may hold it. This is not a distributed lock and is not
claimed safe on NFS/SMB or arbitrary shared-volume drivers. The SQLite
`user_version` check is a rehearsal compatibility guard for the configured
database only; it does not inventory or validate every Qaap store. The gate
does not yet coordinate tenants, tenant backends, external schedulers, or
non-cooperating writers. The normal isolated blue-green preparation runner
does not enable writer promotion, production Compose/updater never opts in,
and the retirement admission-fencing constant remains false. Removal/retirement
therefore remains blocked.

The Linux image rehearsal runs `scripts/qaap-writer-gate.test.py` and
`scripts/qaap-blue-green-real-writer-rehearsal.py`. The latter starts two full
Qaap image containers through the image's actual `CMD`, with promotion opted in
only for this isolated scenario. It provisions one new, size-limited tmpfs
Docker volume (512 MiB) and a new internal-only network. The stable lock inode
is created before either backend starts. Both containers share only that
disposable volume, which holds the lock and the actual
`~/.qaap/agent-conversations/index.sqlite` conversation store; there are no host
bind mounts, production data, published ports, or Docker socket. Containers use
a read-only root, dropped capabilities, bounded memory/CPU/processes, and
inert OAuth values. The internal network has no egress, so no external service
calls can succeed during backend startup or API operations.

Writer A creates a unique conversation through the real HTTP API. The rehearsal
checks the selected SQLite file's real Qaap schema (`user_version=1`,
`qaap_kv` and `qaap_migration`). Writer B starts through the same real command
with promotion enabled. The test waits for B's lock-wait marker and checks that
its API listener is still absent while A owns the inode. After a clean stop of
A, B must acquire the lock, read the same conversation exactly once, and persist
a title update through the API. A reverse handoff starts a fresh A against the
same volume and checks that it reads B's update and can write again. The test
has bounded waits, timeouts, narrow diagnostics, and removes only its uniquely
named containers, network, and volume.

For each handoff the rehearsal prints one `METRIC` line. It uses only the
Python process's `time.monotonic()` clock and marks the last validated GET
before stop, the stop request, and the first validated GET from the new writer.
The values are observed upper bounds: they include Docker exec, readiness
polling, and API verification overhead. They are not exact outage duration or
Caddy latency. No background polling thread is used, so each interval also
includes the sequential delay between probes.

This rehearsal demonstrates cooperating full backends sharing this one local
Linux filesystem, a real store schema check, API persistence across clean
handoffs, and basic reversibility. It does not validate production-shaped
mounts, NFS/SMB or arbitrary volume-driver lock semantics, crashes or power
loss, every Qaap store, tenant backends, external schedulers, old/new schema
compatibility, live traffic, or production rollback behavior. Docker image
build dependencies may be fetched before the isolated runtime scenario; the
runtime containers themselves have no external route. It does not authorize
retirement or enable the production deployment strategy. Production remains
blocked, and no removal/retirement path is enabled.
