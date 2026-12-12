# Blue-Green deployment readiness

## Current status

Production Blue-Green remains **blocked**. The updater still accepts `serial`
and rejects `QAAP_DEPLOY_STRATEGY=blue-green` before Docker, Git, draining, or
image pulls. The production `theia` service has writable live-state mounts,
starts control-plane recovery/scheduling, and receives the Docker socket. This
release cannot safely run a second instance against that state.

An isolated reusable runner now exists at `scripts/qaap-blue-green.py`. It is
deliberately not called by `qaap-vps-update.sh`. It prepares an image with no
mounts, no published host ports, a read-only root, dropped capabilities, and
an internal Docker network. That network has no gateway/egress; Caddy joins it
to reach the candidate. A short-lived curl probe on that same network checks
`GET /qaap/api/deploy/readiness`, whose JSON must be `{"ready":true,"version":"<expected>"}`.
The build identity must be baked into the image response; the runner does not
inject the expected identity. The app listens on `QAAP_BG_CONTAINER_PORT`
(default 4874), separately from the current 4873 listener.

The runner writes a durable atomic journal, reloads Caddy using `caddy reload`
(no container restart), verifies the identity through the proxy, and restores
the previous upstream on failure. A nonterminal journal is recovered on the
next invocation. Candidate image/container is retained after successful
commit; failed candidates are removed after rollback. Configure
`QAAP_BG_CADDYFILE` as a dedicated Caddyfile with a mounted path at
`/etc/caddy/Caddyfile`, and use a Caddy instance dedicated to this isolated
test. The runner rewrites that whole file to a minimal reverse proxy; it is
not wired to or safe for the production site's multi-site Caddyfile.

### Local isolated rehearsal

Run the end-to-end harness (requires Docker and pulls `curlimages/curl:8.12.1`
and `caddy:2` if absent):

```bash
bash scripts/qaap-blue-green-smoke-test.sh
```

The harness builds old/new HTTP upstream images, runs a real Caddy container,
and checks candidate startup failure, wrong identity before switch, failed proxy verification after switch,
automatic rollback, an in-flight request across graceful reload, journal
recovery after a simulated interruption, and candidate mount/socket/port
protection. It also runs `scripts/qaap-vps-deploy-strategy.test.sh` to verify
the production gate remains closed.

The rehearsal does not prove a Qaap backend can start without its runtime
volumes, nor test real OAuth/API behavior, WebSocket survival, a production
hostname/TLS path, container resource/load behavior, or a Linux/VPS copy of
production-shaped data. Those are prerequisites before any production
integration. In particular, a readiness endpoint that reports immutable build
identity and required-store readiness does not yet exist in the Qaap backend.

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
