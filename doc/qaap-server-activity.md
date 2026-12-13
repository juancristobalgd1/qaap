# Internal server activity snapshot

`QaapServerActivity` in `packages/qaap-cloud-workspace/src/node/qaap-server-activity.ts` observes the
actual Theia HTTP server through `BackendApplicationContribution.onStart(server)`. Its in-process
`snapshot()` reports active TCP connections (including upgraded WebSockets) and active HTTP
requests. Counters settle on socket close and response finish/close, including aborted requests.
The snapshot contains aggregate counts only; it has no route, identity, token, or other secret data,
and it is not exposed as an HTTP control endpoint.

The service also samples `QaapAgentTaskRunner.tasks` for the Qaap-owned local queue and running
tasks. `observedActiveTurns` is an observed count for the process scope in `turnScope` (`local` or
`tenant`); `turnSourceCoverage` is `unknown` when the runner is unavailable. This source does not
prove coverage of every provider, background turn, or sibling tenant process, so `turnCoverage`
remains `unknown` even when the observed count is zero. Missing values stay undefined rather than
being converted to zero.

An unattached server reports connection coverage as `unknown`. `safeToRetire` is consequently
always `false`; callers must treat unknown coverage as not safe to retire. The internal drain
status route uses these observations but reports retirement authorization as false. The bounded
blue/green drain retries incomplete or busy samples and times out conservatively. It may stop an
instance only after complete turn coverage and explicit retirement authorization are reported.
There is currently no admission-blocking mechanism to provide that authorization, so zero
counters alone cannot retire a candidate.

The isolated rehearsal has a runner admission fence at
`POST /qaap/internal/deploy/admission-fence`. Build, per-container generation, and
operation UUID are checked before the process-local admission switch changes. New
runner tasks, conversations, and user messages are refused synchronously before
mutation or persistence, including calls over already-open connections. Retries
with an already accepted idempotency key return the existing record. Existing
queued tasks remain durable and count as active, so they block drain evidence. The
owning rollback operation reopens admission and lets the normal queue resume once.
The route is disabled by default, requires a random candidate token as well as a
loopback peer, and rejects forwarded headers.
Its active-work sample includes accepted runner tasks and pending conversation
messages. It does not cover tenant daemon/backend operations or scheduler/provider work and
never changes `retirementAuthorized`; production Blue-Green remains blocked.

## Isolated Blue-Green tenant evidence

The operator-run `scripts/qaap-blue-green.py retire` path also samples the actual managed tenant
backend inventory from the selected Docker daemon (`docker ps` plus `docker inspect`), scoped by
`com.qaap.namespace` and `com.qaap.tenant-backend=true`. A successful empty listing is recorded as
a confirmed empty inventory; a Docker error, malformed inventory, duplicate/missing tenant
identity, or a changing container ID/state across the probe window is unknown coverage. Each
running backend is queried from inside its own container using a short-lived HMAC busy probe over
`127.0.0.1`; this does not add a public endpoint or give the candidate a Docker socket. Its signed
busy response reports connections and requests excluding the probe's own socket/request, plus
the process-local observed task count. Missing, timed-out, malformed, or unobserved values keep
coverage unknown. Stopped tenants need no live probe; paused backends remain unknown.

This remains conservative and incomplete by design. The runner sees only the Docker daemon
selected by its CLI, not an inventory spread across separately configured Docker nodes. The task
runner count does not prove coverage of every provider/background turn. It also cannot prove that
no new tenant or request is admitted after the final inventory/probe sample. There is no reliable
mapping from a control-plane build generation to the tenant backends it may have used, so the
snapshot conservatively includes every managed tenant backend in the selected namespace; it may
hold retirement for unrelated tenant activity. A generation-aware routing/ownership record is still
needed to attribute tenants precisely. `retirementAuthorized` therefore remains false and zero
activity never authorizes removal; an admission-blocking/fencing mechanism, generation mapping, and
complete multi-node inventory are prerequisites for enabling retirement.

The backend drain witness now includes typed conversation-store persistence state. The local
real-backend rehearsal waits for `rowsReady`, no storage failure, no failed write, no debounce
timer, no queued writes, no unsaved rows, no streaming conversation, and `pending: false` after
each successful turn before it records that turn as persisted. Retirement applies the same
backend persistence requirement to every sample and its final recheck. This is only evidence for
the sampled backend's conversation store; it does not establish tenant inventory or turn coverage,
and cannot authorize retirement on its own. Missing or malformed fields remain inconclusive.
