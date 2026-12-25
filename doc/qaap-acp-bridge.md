# ACP bridge (harness design F1)

Qaaq runs Agent Client Protocol (ACP v1) agents through a **bridge** that sits next to the agent:
`packages/qaap-cloud-workspace/resources/qaap-acp-bridge.mjs`. The task runner still starts one process per
turn. That process is the bridge, which speaks ACP to the agent over stdio, routes permission requests to the
Tool Gate and prints a stream the runner already parses.

```
runner ──spawn (host / tenant / task sandbox)──▶ node qaap-acp-bridge.mjs --flavor X -- <agent acp argv>
                                                     │  ACP v1 NDJSON (initialize, session/new, session/prompt)
                                                     ├──▶ agent (same process group)
                                                     │  session/request_permission ──▶ askGate ──HTTP──▶ Tool Gate
                                                     └──▶ stdout: Claude stream-json (OpenCode) or plain text (Copilot)
```

## Deviation from the approved design

The design (`docs/qaap-unified-harness-acp-design.md`, sections 3.1–3.2) put an ACP client in the backend
(`ClientSideConnection` from `@agentclientprotocol/sdk`), behind `QaapHarnessAdapter.startSession`. F1 runs the
client **where the agent runs** instead. An independent review approved this with conditions (listed under
Security). Reasons:

- No change to the runner's turn model (one process per turn, end of turn by exit code, SSE flush order).
- Cancel and kill work as for every other harness: the runner's group kill reaches the bridge and the agent. That
  removes the design's open `docker exec` kill problem (3.2).
- Paths are right inside the sandbox, and no SDK runs at runtime (the client is hand-written, Node built-ins only).
- F3 (persistent sessions) remains possible without a long-lived bridge: the design already recommends one process
  per turn plus `session/resume` (section 5), which a one-shot bridge can do given the session id.

## Flavors and flags

| Flavor | Flag | Default | Agent command | Who guards tool calls | Output |
|---|---|---|---|---|---|
| OpenCode | `QAAP_HARNESS_ACP_OPENCODE` | **off**: on only with `1`/`true`/`on`/`yes` | `opencode acp` | Qaap's gate plugin, pre-execution, as for native OpenCode | Claude stream-json |
| Copilot | `QAAP_HARNESS_ACP_COPILOT` | **on** | `copilot --acp` | The bridge (`session/request_permission` → gate) | Plain text |
| Grok | `QAAP_HARNESS_ACP_GROK` | **on** | `grok --permission-mode default agent stdio` | The bridge (`session/request_permission` → gate) | Plain text |
| Antigravity (and its alias `gemini`) | `QAAP_HARNESS_ACP_ANTIGRAVITY` | **on** | `agy acp` (with Qaap's own profile) | The bridge (`session/request_permission` → gate) | Claude stream-json |

**Defaults and kill switch.** The table lives in `packages/qaap-cloud-workspace/src/node/harness/acp/qaap-acp-flavor-flags.ts`,
the only place that decides a flavor's state. Copilot, Grok and Antigravity run through ACP unless their flag is
`0`, `false`, `off` or `no` (case-insensitive). OpenCode stays native unless its flag is `1`, `true`, `on` or `yes`.
A flag with any other value keeps the flavor's default. A flavor whose flag is `0` runs its native CLI exactly as
before ACP existed, and that is the rollback for each flavor.

Verified against real CLIs on 23 Nov 2026:

- **OpenCode 1.19.6:** `opencode acp` loads `OPENCODE_CONFIG_CONTENT` plugins and calls `tool.execute.before`
  for every tool. OpenCode-ACP therefore keeps the pre-execution gate, `updatedInput` and `/arm`. Without
  `ask` rules, OpenCode-ACP never sends `request_permission`. With them, it does, and a rejection prevents the
  write.
- **Copilot CLI 1.0.114:** `copilot --acp` asks before edits and shell commands by default. A gate deny stopped
  the call and nothing was written. Its tool titles describe the call ("Create note.txt and list…"), so the gate
  gets the Claude name of the ACP kind (`Bash`, `Edit`…).

With a flag on, the runner (`qaap-agent-task-runner-timeline2.ts`) replaces the native command after it has added
the gate and delegation env (`resolveQaapAcpSpawnCommand`):

- Model: read from the native command line (`--model`), set through the session's `model` config option.
- Mode: `ask` / `auto` / `readonly`, from the task.
- In a task sandbox: the bridge and its gate client (`qaap-tool-gate-pi.mjs`) are copied **fresh for every
  turn** below the sandbox's shared root, in private 0600 files released with the task. The agent shares the
  uid, so it can write to a copy, but no later turn reuses one. The gate client is loaded before the agent starts.

Readers: an OpenCode log is recognized as the bridge's by its first JSON line that carries a `type`
(`qaap-acp-bridge-stream.ts`). Claude stream-json uses `stream_event`, `assistant`, `user` and `result`; native
OpenCode never does. The bridge's init line alone is not enough: the task log readers drop `system/init` lines
and read large logs from the tail (found in the app E2E). Recognized logs are parsed with the Claude parser,
both live and on replay. Copilot stays plain
text. A structured Copilot transcript would change the native CLI's rendering too, so it is deferred to F4.

Runtime capabilities (`resolveQaapRuntimeHarnessCapabilities`): while its flavor is on, Copilot goes from
`runs-unchecked` to `gate: 'acp'`, `canAsk`, a 600 s ask and `enforcement: 'client-boundary'`. The runner then
issues the gate token and the endpoint lets it ask. Grok and Antigravity change the same way. OpenCode's entry does
not change.

## Security (the review's conditions)

- **Client capabilities:** neither `fs/*` nor `terminal/*` is announced, and every agent request other than
  `session/request_permission` gets JSON-RPC -32601.
- **Gate tool names (Copilot):** the agent's title never reaches the gate, because it describes the call and
  could pass for a harmless tool. Any kind without a read-only meaning (`edit`, `delete`, `move`, `execute`,
  `other`…) reaches the gate as a write or shell call. A `--mode readonly` turn refuses every non-read kind
  locally.
- **Input checks:** the gate judges the permission's own input. The bridge refuses locally a shell call without
  a command and a file change without a path.
- **Own delegation tools:** the bridge grants a call to this turn's delegation server without the gate. That includes
  `qaaq_child_apply`, which applies a child's diff or merges it; the child's own edits already went through its gate,
  and the backend validates the operation. Matching is strict, because titles and kinds are the agent's word:
  - kind `other` only;
  - a title that is exactly `[Run ][mcp_]<qaaq_hex><-|_|__><one of the six delegation tools>`;
  - an input with no command, path, url or content.
  A descriptive title with the marker embedded never matches. Asking the user for every `qaaq_task_wait` blocked
  delegation (seen with Antigravity on staging).
- **Granting:** only with an `allow_once` option, only after a well-formed gate `allow`. An `allow` that carries
  `updatedInput` is a deny, since ACP cannot pass a rewritten input. The bridge never chooses `allow_always`,
  which would make the agent stop asking. It chooses by kind, never by option id or label, and ambiguity or a
  missing option means `cancelled`.
- **Gate down:** if the gate is unreachable or not configured, the answer is a deny. Three transport failures in
  a row stop the run, as with Pi.
- **Sessions:** updates for another session id are dropped.
- **Protocol limits:** a line over 4 MiB, more than 2000 messages per second or non-JSON-RPC output kill the
  agent, with exit code 14.
- **Exit codes:** 0 `end_turn`, 10 cancelled, 11 refusal, 12 limit, 13 sign-in needed, 14 protocol,
  15 agent died, 16 old ACP version, 17 spawn failure. Each comes with a `[qaap]` stderr line.
- **Cancel:** SIGTERM sends `session/cancel`. From then on, no permission reaches the gate: pending and new
  ones are answered `cancelled`. If the agent
  ignores it, the bridge kills it after 3 s. The agent runs in the bridge's process group, not detached.
- **Waiting on an approval:** while a permission waits on the user, the bridge prints a heartbeat line every 15 s.
- **Unasked mutations:** when the bridge is the only checkpoint (Copilot), a mutating call (edit / delete /
  move / execute) that completes without a granted permission is reported as `unpermitted-mutation` on stderr
  and in the stream. This is the `client-boundary` case: a hostile agent can still mutate, and only the sandbox
  bounds it.
- **Agent stderr:** each line gets an `[agent] ` prefix, so it can never pass for stream-json or a
  `[qaap]` note.
- **Gate client:** the bridge loads it only if its sha256 matches the hash on its command line. A staged copy
  is writable by the agent's uid.
- **Hosted deployments:** an ACP turn outside a task sandbox is refused where `requireSandbox`
  (`isQaapHostedEnvironment()`) is true (design 3.8). That check is false in tenant backends, so there an ACP turn runs
  without a per-task sandbox. See "Security boundary and status" below.
- **Unattended turns never ask:** the mode of a turn is `readonly` when the workspace is read-only; otherwise `ask`
  only for an attended turn (`startedByPerson`, or a helper of an attended parent) with `autoApprove: false`; otherwise
  `auto`. An unattended turn the user set to approve runs `readonly`, so it holds for no approval nobody will give
  (`resolveQaapAcpSpawnCommand`, `qaap-acp-bridge-launch.ts`).
- **Credentials:** the gate token goes to a bridge-gated harness only for a turn that runs through the bridge,
  never to a native spawn or a one-shot. For Copilot, the gate env is removed from the agent's env. OpenCode keeps it because its own
  gate plugin needs it, as today. Nothing secret goes on the command line.
- **Known residual risk:** the gate token is in the bridge's env, readable through `/proc/<pid>/environ` by the
  same uid. This matches the Codex hook and the OpenCode plugin today. Passing it by descriptor or by a 0600 file
  removed after reading is still pending.

## Verified in the real app (local, 23 Nov 2026)

- **OpenCode-ACP:** the turn wrote the file and every tool passed the gate plugin. The transcript was structured
  (thinking, Grep/Edit/Bash, the reply) and the context usage was recorded.
- **Copilot-ACP in request-approval mode:** the gate's card "Edit · copilot.txt" appeared and the file did not
  exist. After approving it through the approvals API, Copilot wrote it. Copilot then ran a verification shell
  command (`cmp`) on its own, without asking, and the bridge reported it as `unpermitted-mutation`. This is the
  `client-boundary` case: the gate sees only what Copilot chooses to ask.

## Antigravity's sign-in

Qaap runs agy with its own profile (`--gemini-dir ~/.cache/qaaq/antigravity-acp --app-data-dir antigravity-cli`), so the user's
global agy plugins and hooks do not apply. agy keeps the Google sign-in in the macOS keychain, but on Linux it keeps it in
`~/.gemini/antigravity-cli/antigravity-oauth-token`. Before each turn the bridge copies that token into the profile
(`linkAgyProfileSignIn`). It is a private copy, not a link: the profile never writes through a symlink, the destination is
created exclusively and renamed into place (0600, dirs 0700). If the profile's copy is newer (agy refreshed it), that token is
copied back to the default profile first. This keeps the composer's sign-in probe (default profile) and the turn in agreement.
The copy is refused, with one `[qaap]` stderr line, when the default token or a parent under `~/.gemini` is a symlink that
resolves outside HOME, or when the profile token is a symlink. Without the copy, a signed-in user's turns failed with
"Authentication required" while the composer showed no sign-in prompt (found on staging, 23 Nov 2026).

## Turning a flag on in production

Copilot, Grok and Antigravity are on by default, so a deployment needs no change to use them. To turn one off
(the kill switch), set its flag to `0` in `/opt/qaap/.env` and run `scripts/qaap-vps-safe-restart.sh`. To opt OpenCode
in, set `QAAP_HARNESS_ACP_OPENCODE=1` the same way. `docker-compose.yml` defaults the three flavors to `1` and OpenCode to
`0`, and passes the four flags to the control plane. The control plane forwards the normalized `=0` or `=1` of each
flag that is set to the tenant backends (where agents run), and never the raw value. An unset flag forwards nothing, so
the tenant applies the same default. It recreates any backend whose forwarded flags changed
(`tenantBackendHarnessAcpEnv` and `tenantBackendHarnessAcpEnvIsCurrent` in `qaap-docker-orchestrator.ts`). Rollback: set the
flag to `0` and restart the same way. The production image ships `opencode`, `copilot` and `agy`, but not Grok, so Grok's
ACP path is only in effect where the `grok` binary is installed.

## Login with ACP on

ACP changes the process, not the account. Copilot and Grok add no profile flag to their argv, so they read the same HOME and
credentials as their native CLIs (read from the code; not yet checked on a signed-in account). Antigravity runs with its own profile (`--gemini-dir ~/.cache/qaaq/antigravity-acp`): the Google sign-in is shared
with the native profile through the link described above, and the composer's sign-in probe reads the native profile.

## Security boundary and status

**Decision:** the tenant container is the security boundary for ACP turns. The native CLIs of Copilot, Grok and
Antigravity already run in the tenant container with no gate, and ACP adds the Tool Gate on top of that. A per-task
sandbox is therefore not a precondition for ACP in tenants. ACP is on by default for these three flavors from this branch
(`QAAP_HARNESS_ACP_COPILOT`, `QAAP_HARNESS_ACP_GROK`, `QAAP_HARNESS_ACP_ANTIGRAVITY`; `0` is the kill switch).
Inside a task sandbox the sandbox still bounds the agent, as before.

**Open:**

- VPS staging E2E per flavor, with the task sandbox where one applies: a parent→child delegation, a cancel with the kill
  checked inside the container, and a read-only turn.
- `unpermitted-mutation` is reported on stderr and in the stream, but the runner does not act on it.
- The browser still shows Copilot as `runs-unchecked`: the UI reads static capabilities.
- A/B benchmark: native OpenCode vs OpenCode-ACP (OpenCode stays off by default).
- Forcing the mode before the first prompt (3.8 step 1) for flavors that expose modes. Neither OpenCode nor
  Copilot needed it: OpenCode is gated by its plugin and permission env, Copilot by the bridge.
- Conformance specs against the SDK's `AgentSideConnection` as a devDependency. Today they run against the
  hand-written fake agent in `test-resources/acp/`.

**Deploy note:** changing a forwarded flag (`QAAP_HARNESS_ACP_*`) changes the env the control plane forwards to tenant
backends. `tenantBackendHarnessAcpEnvIsCurrent` then reports those backends stale, and each one is recreated on its next
wake. Expect a cold start per active tenant after such a change.
