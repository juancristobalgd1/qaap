# Blue-Green deployment readiness

## Current status

Blue-Green is **blocked**. The production updater accepts the default `serial`
strategy and rejects `QAAP_DEPLOY_STRATEGY=blue-green` before it invokes Docker
or Git, requests a drain, or pulls an image. This is deliberate: this release
cannot safely run two control-plane instances against the same production state.

Run the local gate regression with:

```bash
bash scripts/qaap-vps-deploy-strategy.test.sh
```

Do not set the flag in the VPS environment. There is no activation procedure
until the blockers below are closed and the isolated orchestration tests pass.

## Coexistence assessment at `8cc93399710d`

| Area | Observed architecture | Blue-Green consequence |
| --- | --- | --- |
| Writable state | Compose mounts `/workspace`, `/home/theia/.qaap`, `/home/theia/.theia`, worktrees, parallel worktrees, and tenant homes read/write into the only `theia` service. Several Node stores use SQLite WAL; schema/data migrations run on first access. | A candidate would share databases and mutable worktrees with the active version. SQLite serializes individual writes, but it does not make old/new application migrations or stale in-memory snapshots safe. Never mount these paths read/write in a second backend until migrations are compatible and ownership is explicit. |
| Control-plane work | Turn/job/task registries and dispatch state live in persistent runtime state, while queues, schedulers, leases, and running-task accounting are process-owned. On boot, auto-resume can reclaim interrupted turns. Tenant backends are separate containers reached through the control plane. | Two schedulers could claim or resume the same persisted work, run duplicate turns, or race tenant lifecycle decisions. A shared filesystem alone is not a distributed lock. |
| Network / ports | Compose exposes only `127.0.0.1:${THEIA_PORT:-4873}` for `theia`; Caddy's upstream is the Compose service. | There is no second candidate port or explicit upstream identity/version to probe and switch. Recreating the current service remains a serial cutover. |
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

Until these are implemented and reviewed, serial deployment remains the only
supported strategy. The existing serial path's agent-turn drain and outage
metrics are useful foundations but do not establish Blue-Green safety.
