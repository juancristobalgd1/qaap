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
