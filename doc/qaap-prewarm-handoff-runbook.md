# Pre-warmed handoff runbook (blue/green control-plane deploys)

Operator guide for `QAAP_PREWARM_HANDOFF`. With the flag on, `scripts/qaap-vps-update.sh` starts the new control-plane
backend next to the serving one, lets it load its modules while it waits for the writer lock, and only then stops the
old one. Measured on the real image: stop to ready in about 0.3 s, against 16.6 s for the serial `compose up -d`. The flag
is OFF by default; with it off, deploys behave as before (one color, `docker compose up -d`).

Design and rationale: `doc/qaap-ci-invariants.md` (pointer section), `docker-compose.yml` (anchor comment on `x-theia`),
and the header of `scripts/qaap-prewarm-switch.py`.

## How it works, in four lines

- Two Compose services share one definition: `theia` (blue, default) and `theia-green` (profile `green`).
- Only the container that holds the writer lock (`QAAP_WRITER_LOCK_FILE`, a `flock` on the shared volume) listens.
- The waiting color sits on its own internal prewarm network, so it is never routable. Caddy dials `theia:4873`; blue owns
  that alias through its service name, green receives it by `docker network connect --alias theia` only after blue
  has stopped (`scripts/qaap-prewarm-route.py`).
- Every handoff is journaled (`~/.local/state/qaap-deploy/prewarm/<project>.recovery.json`). The switch itself runs
  detached, so a dropped SSH session cannot interrupt it half-way.

## Enable

In `/opt/qaap/.env` (the Compose env file):

```
QAAP_PREWARM_HANDOFF=1
QAAP_WRITER_LOCK_FILE=/home/theia/.qaap/deploy/writer.lock
```

- `QAAP_WRITER_LOCK_FILE` must be that exact path (the coordinator refuses anything else). It lives on the shared
  `qaap-auth-data` volume so both colors see the same inode. Having it in `.env` means EVERY recreate of EITHER color
  carries the lock, not only the updater's.
- `QAAP_WRITER_LOCK_TIMEOUT_SEC` is optional (default 1200). It must exceed `QAAP_DEPLOY_DRAIN_TIMEOUT_SECONDS` (default 900)
  by at least 60 s.
- The flag only works with an immutable image: `--image repo:tag@sha256:...`, which the deploy workflow already passes.

## Disable

Set `QAAP_PREWARM_HANDOFF=0` (or remove the line). The next deploy is a serial deploy. It works even while green is
serving: the updater drains green, stops it, runs `docker compose up -d` (blue) and removes the stopped green, so it
always ends on blue. `QAAP_WRITER_LOCK_FILE` may stay in `.env`: a lock with a single backend is harmless.

## What the first deploy does (bootstrap)

The running backend predates the lock (no `QAAP_WRITER_LOCK_FILE`), so the first deploy with the flag is a serial
deploy of blue with the lock enabled (about 16 s of outage, like any serial deploy). Log: `prewarm plan: bootstrap`. Afterwards
`/proc/<pid>/locks` of the backend shows a `FLOCK ... WRITE` entry. Deploys after that are handoffs.

## Success criteria for an attended handoff (blue to green)

- `QAAP_DEPLOY_PHASES mode=switch stop_to_ready_ms=<n>` with n at most 1000.
- The public sampler line: `caddy_non200=0` and `caddy_max_hold_s` at most 5.
- `RestartCount=0` on the new container, and the launch gate passes (the deploy script exits 0).
- Exactly one color running, and exactly one container owns the `theia` alias:
  `docker compose --profile green ps` and `docker network inspect <project>_default`.
- No `<project>.recovery.json` left; `<project>.last-operation.json` shows `"phase": "committed"`.
- Queued agent turns resume.

Then do green to blue, then five clean deploys before relying on it.

## CI rehearsal observer budget

The Linux integrated rehearsal measures readiness through trusted local HTTPS and Caddy. Its observer allows each
ordinary request 2 seconds. Only during `negative-rollback-green-only`, where the rehearsal confirms that an expected-SHA
failure rolled back to green, the observer waits up to 5 seconds for that same request, matching the documented Caddy
readiness budget. It does not retry, discard, or replace a request. Responses over 2 seconds are counted in
`slow_over_2s`; request timeouts, HTTP errors, transport errors, maximum request latency, and maximum successful-read
gap are reported per phase in the CI log. Approval requires zero failures and errors, the green identity throughout
rollback, the blue identity in the final return phase, no redirects, and unrounded request latency and successful-read
gap each at or below 5000 ms. This observer exception applies only to the negative rollback phase of this isolated
rehearsal; it does not change production timeouts or health-check behavior.

## Log lines to read

| Line | Meaning |
|---|---|
| `[qaap-vps-update] prewarm plan: <bootstrap|switch|unchanged> (active: <service>)` / `prewarm image is unchanged` | which path the deploy took (bootstrap, switch, unchanged, serial) |
| `QAAP_DEPLOY_PHASES mode=serial stop_ms=... recreate_ms=... boot_ms=... ready_ms=...` | serial and bootstrap outage phases |
| `QAAP_DEPLOY_PHASES mode=switch stop_to_ready_ms=...` | the handoff outage, measured by the switch (old color stop to new color ready) |
| `switch metrics: QAAP_DEPLOY_OUTAGE_MS=... caddy_non200=... caddy_max_hold_s=...` | what users saw through Caddy |
| `[qaap-writer-lock] waiting` / `acquired <ms>` (container logs) | the new backend is warm and queued / took the lock |
| `[qaap-prewarm-recover] ...` (journalctl -u qaap-prewarm-recover) | the recovery unit acted or deferred |

## Recovery

An interrupted handoff leaves `<project>.recovery.json` in `~/.local/state/qaap-deploy/prewarm/`. It is reconciled
automatically: at boot and every minute by `qaap-prewarm-recover.timer` (installed by the updater), and at the start of the
next deploy. It does nothing while a deployment holds the host lock. By hand:

```bash
STATE=~/.local/state/qaap-deploy/prewarm
ls "$STATE"                                   # <project>.recovery.json = an unfinished handoff
journalctl -u qaap-prewarm-recover -n 50      # what the recovery unit did
bash scripts/qaap-prewarm-recover.sh          # reconcile now (exit 75 = a deployment is running; leave it)
python3 scripts/qaap-prewarm-switch.py recover --journal "$STATE/<project>.recovery.json"
python3 scripts/qaap-prewarm-switch.py abort   --journal "$STATE/<project>.recovery.json"   # roll back to the old color
```

Manual exit to blue, when anything looks wrong (drain, stop, and start blue with Compose, which gives it the alias and
restart policy by construction):

```bash
cd /opt/qaap
QAAP_PREWARM_HANDOFF=0 ./scripts/qaap-vps-update.sh --revision <serving commit> --image <serving image@sha256:...>
# or, for a plain restart that converges to blue without changing the image:
./scripts/qaap-vps-safe-restart.sh
```

`qaap-vps-safe-restart.sh` never recreates green in place: with green serving it stops green and recreates blue (the
lock settings of the serving container carry over), and puts green back if blue cannot start. Rollback
(`qaap-vps-rollback.sh`) works from either color and ends on blue; if the target commit predates the green-aware
updater it prints the exact command above to run first.

## What NOT to do

- Do not run a plain `docker compose up -d`, `up --force-recreate theia-green` or `docker compose restart` while green is
  serving: it would start blue next to green (blue then blocks on the lock) or recreate green without the `theia` alias
  and its restart policy, and Caddy returns 502 after 60 s. Use the updater or safe restart.
- Do not deploy during the nightly backup (03:17): the backup quiesces the same volumes and the handoff's drain
  and stop windows must not overlap it.
- Do not delete or recreate `writer.lock`: its inode is the lock. It is only ever opened `O_CREAT`, never unlinked.
- Do not `docker rm` the stopped color by hand during a handoff; the coordinator removes it after commit.
- Do not remove a `recovery.json` by hand: run `recover` or `abort`, which also undo the drain.
- Do not set `QAAP_PREWARM_HANDOFF=1` on staging (single fixed `container_name`, a different Caddy project): it needs a
  throwaway Compose project; CI rehearses it with the real image (`.github/workflows/qaap-writer-lock-prewarm.yml`).
