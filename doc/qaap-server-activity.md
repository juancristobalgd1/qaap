# Internal server activity snapshot

`QaapServerActivity` in `packages/qaap-cloud-workspace/src/node/qaap-server-activity.ts` observes the
actual Theia HTTP server through `BackendApplicationContribution.onStart(server)`. Its in-process
`snapshot()` reports active TCP connections (including upgraded WebSockets) and active HTTP
requests. Counters settle on socket close and response finish/close, including aborted requests.
The snapshot contains aggregate counts only; it has no route, identity, token, or other secret data,
and it is not exposed as an HTTP control endpoint.

This is measurement groundwork only. Turn coverage remains explicitly `unknown`, because the task
runner's activity operations do not prove coverage of every provider and background turn. An
unattached server also reports connection coverage as `unknown`. `safeToRetire` is consequently
always `false`; callers must treat unknown coverage as not safe to retire. A later drain gate can
consume the service internally after turn lifecycle coverage is established, but must not infer
retirement safety from zero HTTP counters alone.
