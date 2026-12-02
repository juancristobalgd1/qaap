# User MCP gateway

Status: PR D (gateway, hosted OAuth, egress guard, browser API) is implemented on `feat/user-mcp-gateway`
(commits `22ad47bc6`, `c201555af`, `0e9caa460`). Agents do **not** use these servers yet: that is PR E.
Related: [`qaap-github-token-boundary.md`](qaap-github-token-boundary.md) (credential boundary and the
harness rule), [`qaap-sqlite-persistence.md`](qaap-sqlite-persistence.md) (SQLite runtime used by the registry).

## Goal

Users of qaaq.dev connect remote MCP servers (for example `https://mcp.api.wajo.ai/fo`, OAuth 2.1), and Qaap
agents use their tools in turns, including background turns with no browser tab open.

**Rule: agents receive tools through the gateway, never credentials.** No harness CLI, no `.mcp.json`, no
environment variable and no prompt ever carries a token, a client secret or a header value of a user server.
Tool calls travel through Qaap's own endpoints, where policy is decided.

## Architecture

The gateway lives in `packages/qaap-cloud-workspace/src/node/user-mcp/`. The shared wire types live in
`packages/qaap-shared-core/src/common/qaap-user-mcp-protocol.ts`.

| Piece | File | Role |
|---|---|---|
| Registry | `qaap-user-mcp-registry.ts` | SQLite table `user_mcp_servers` per owner. Headers, env and OAuth client secret are sealed with `QaapSecretCipher` and bound by AAD `mcp:<login>:<serverId>:<field>`, so a sealed value copied to another row or owner does not open. |
| Key store | `qaap-user-mcp-key-store.ts` | Implements upstream `KeyStoreService` over table `user_mcp_oauth`. Everything upstream stores through that interface (tokens, client registration, discovery state) is sealed with the same AAD scheme. Nothing is kept only in memory, so a restart does not lose them. |
| Gateway | `qaap-user-mcp-gateway.ts` | Root singleton (one per backend, one backend per tenant in production). One upstream `MCPServer` per enabled remote server. Owns the status model, start mutex, single-flight refresh, idle disconnect and status events. |
| OAuth | `qaap-user-mcp-oauth.ts` | Extends upstream `MCPOAuthClientProviderFactory`. Redirect URI is the public callback. The frontend delegate **captures** the authorization URL instead of opening it. |
| Egress guard | `qaap-user-mcp-egress-guard.ts` | Wraps every gateway request (MCP, discovery, registration, token). |
| Connection | `qaap-user-mcp-connection.ts` | Wraps one upstream `MCPServer` for the gateway. |
| HTTP API | `qaap-user-mcp-endpoint.ts` | Browser door at `/qaap/api/user-mcp`. |
| Egress (tenant) | `deploy/qaap-tenant-egress/`, `packages/qaap-shared-core/src/common/qaap-tenant-egress-client.ts` | Per-tenant Squid proxy; see "Egress" below. |

### Registry

- Fields per server: `alias` (`^[a-z0-9]{1,8}$`, unique per owner), `name` (max 100), `transport` (`http` or
  `stdio`), `target`, `headers`, `env`, `oauth`, `policy` (`ask` | `allow`), `attachMode` (`conversation` |
  `always`), `enabled`, `secretsUnreadable`.
- Limit: 64 entries per owner.
- Changing `target` clears the stored OAuth credentials and **does not** silently keep `headers` or the client
  secret: the change is refused with `confirmation-required` until the caller confirms or replaces them.
- `oauth.authorizationServer` and `oauth.resource` must be `https` without embedded credentials. The gateway
  validates them again at start, because rows written by an older build skip the registry checks.
- A corrupt sealed value or corrupt OAuth JSON does not break `list()`: the row is flagged
  `secretsUnreadable` and the server is shown as `needs-attention`, never started with missing credentials.

### Gateway

- **One manager per server.** The gateway replaces the upstream per-connection `MCPServerManager` for user
  entries. It is not created per frontend connection, so background turns can use the sessions.
- **Interactive versus silent starts.** `connect` (the user's click) is the only interactive start. It may
  return an authorization URL. Every other start (restore after restart, agent turns, idle reconnect) is
  non-interactive: the capture refuses to produce a URL, so a background start can never ask for a sign-in.
- **Captured URL.** The gateway never opens a window. `connect` returns `{ kind: 'authorization',
  authorizationUrl, expiresAt }` and the browser opens it inside the click handler.
- **Start mutex.** A start is published synchronously (`launching`) before its first `await`; concurrent callers
  join it. Two callers cannot each create a connection and refresh one rotating token twice.
- **Attempt generation.** Disconnect, sign-out and removal bump a counter. A queued start re-checks it after each
  `await` and gives up before it creates a connection, so it cannot resurrect a session after sign-out.
- **Single-flight refresh.** Concurrent refreshes of one refresh token share one network call.
- **Idle disconnect.** A live session is closed after 15 minutes without use (`QAAP_USER_MCP_IDLE_MS`). The
  tokens are kept, so the next use reconnects silently.
- **Restore.** On boot, a tenant backend reconnects its stored servers in the background (concurrency 4).
  `QAAP_USER_MCP_AUTOSTART=0` turns this off.
- **Failure backoff.** After a failed non-interactive start, the gateway does not retry that server for 30 s,
  so every turn does not retry.

### Hosted OAuth and callback

1. The user clicks Connect; the gateway runs the OAuth flow (dynamic client registration, PKCE S256, token
   exchange, RFC 8707 `resource`) against the remote server's authorization server.
2. The authorization URL is returned to the caller and opened by the browser.
3. The provider redirects to `<QAAP_OAUTH_PUBLIC_URL>/mcp/oauth/callback`. On hosted and tenant backends this must
   be a public `https` URL (see Security). If the variable is absent, the code falls back to `QAAP_PUBLIC_HOST`
   (only the control plane has it), and only in local development to a loopback URL.
4. The callback is upstream's route `/mcp/oauth/callback`. It is bound to the `state` value. The session cookie is
   `SameSite=Lax`, so it travels on the top-level GET; the route does **not** require `theia-connection-token`,
   which is `SameSite=Strict` and would not arrive from the provider.
5. Tokens are stored in the owner's sealed key store. A restart reconnects silently.

Note: the `state` table is upstream's in-memory `MCPOAuthCallbackService`. Each tenant backend has its own table;
a hosted process that is not a per-tenant backend refuses every owner because the table would be shared
(see Security).

### Egress

- The tenant backend and its agents reach the network only through the tenant's Squid container
  (`qaap-egress-<hash>`). Its allowlist is `deploy/qaap-tenant-egress/allowed-domains.txt`, baked into the image.
  `mcp.api.wajo.ai` (exact host, no leading dot) is on it since #629.
- **Dynamic, per tenant, decided by the control plane.** `tenant_egress_hosts` (max 32 per tenant) is managed
  through `POST` / `GET` / `DELETE /api/qaap/tenant/egress/hosts`. It is authenticated by the **user's browser
  session plus CSRF** and is never accepted from the tenant backend. The control plane writes the host list to
  a read-only directory mount at `/etc/squid/tenant/` (outside the tenant data root) and reloads Squid. The
  squid rule `acl tenant_domains dstdomain "/etc/squid/tenant/domains.txt"` is applied after the private-address
  denies and before `deny all`. The file always contains the sentinel line `.invalid`, so it is never empty.
- Validation of a host: lower-case, IDNA to punycode, exact host name, no IP literal, not `qaaq.dev`, not a
  single-label or internal name, at most 253 characters.
- A reload that fails is reported (`reloadFailed`): the running proxy keeps the previous list until it restarts.

### Status model

`QaapUserMcpConnectionState` (what the gateway reports per server):

| State | Meaning |
|---|---|
| `connected` | Live session; tools listed by the last successful start. |
| `connecting` | A start is in flight, including the wait for the user to finish sign-in. |
| `needs-sign-in` | No usable tokens, revoked, or the sign-in expired. Only an explicit Connect fixes it. |
| `disconnected` | Ready but not running (never started, idle, or disconnected). |
| `error` | Unreachable or a failure answer. `detail` is a short, secret-free reason. |
| `egress-blocked` | The tenant proxy refused a host the server needs. `detail` = `egress-blocked:<host>`. |
| `needs-attention` | Cannot start as stored. |
| `disabled` | Switched off by the user. |

Stable `detail` codes (`QaapUserMcpStatusDetail`, localized by the browser):

- `secrets-unreadable`: a sealed field does not open; the server is not started.
- `qaap-mcp/local-unsupported`: a stdio server on a hosted or tenant backend.
- `invalid-config`: a client secret without an explicit authorization server, or an invalid OAuth URL.
- `sign-in-expired`: the user did not finish sign-in in time (5 min, upstream `MCP_OAUTH_CALLBACK_TIMEOUT`).
- `awaiting-sign-in`: the sign-in page was handed out and the callback is pending.
- `callback-not-public`: no public `https` callback is configured, so a sign-in cannot complete.
- `egress-proxy-missing`: a hosted backend has no egress proxy configured; the gateway does not reach out.
- `idle`: closed by the idle timer.
- `egress-blocked:<host>`: see above. `blockedHostAdvertised` is set when the host is neither the server's own
  address nor its configured authorization server: the remote server named it.

### Error codes

HTTP API (`/qaap/api/user-mcp`). Every refusal carries a stable `code` and a localized message
(`theia/qaap-cloud-workspace/userMcp/*`). Registry and gateway messages are never sent to the browser.

| HTTP | `code` | When |
|---|---|---|
| 401 | `user-mcp-unauthorized` | No signed-in session. |
| 401 | `user-mcp-invalid-owner` | Registry: no authenticated owner. |
| 403 | `user-mcp-api-token` | A personal API token was used; agents never manage servers. |
| 403 | `user-mcp-cross-site` | A mutation that fails the CSRF bar (`Sec-Fetch-Site`, or a non-JSON content type). |
| 403 | `user-mcp-forbidden` | Gateway: a non-tenant owner, or a hosted process that is not a per-tenant backend. |
| 404 | `user-mcp-not-found` | Unknown server id (endpoint or registry row). |
| 409 | `user-mcp-not-connected` | Gateway: the operation needs a live session. |
| 400 | `user-mcp-alias-taken` | Alias already used by another server of the owner. |
| 400 | `user-mcp-invalid-alias`, `user-mcp-invalid-input` | Validation failures. |
| 400 | `user-mcp-confirmation-required` | Target changed; headers or client secret must be confirmed or replaced. |

Registry errors map to 401 (`invalid-owner`), 404 (`not-found`) and 400 (everything else). Gateway errors map to
403 (`forbidden`) and 409 (everything else).
| 415 | `user-mcp-json-required` | Mutation without a JSON body. |

Connect results (`QaapUserMcpConnectResult`): `connected`, `authorization` (URL, `expiresAt`), or
`unavailable` (with the status that explains it).

Egress error classification: a `403` answer to the proxy's `CONNECT` becomes `egress-blocked:<host>`. The
guard matches Node's `Proxy response (403)` / `ERR_ACCESS_DENIED` message and carries only the host, never the URL.

## Security model

Decisions taken in the security review (`c201555af`, `0e9caa460`):

- **No stdio on hosted or tenant backends.** A stdio server would run the command with the backend's whole
  environment (including `QAAP_SECRETS_KEYS` and the tenant secret) and log it. Stdio entries are stored but
  reported `needs-attention` / `qaap-mcp/local-unsupported` and never spawned. Stdio via the gateway is
  pending (PR H).
- **Callback must be public `https` on hosted backends.** A hosted gateway refuses to start a sign-in whose
  callback is loopback or not `https`; a loopback callback would hand the authorization code to whatever listens
  on the user's machine.
- **Authorization URL is checked before the browser sees it.** `https` only (`http` is allowed only outside
  strict mode), no embedded credentials, at most 8 KB. `javascript:`, `data:` and `file:` are refused.
- **`state` table is per tenant.** The upstream callback table is in memory and shared by every owner of one
  process. Each tenant has its own backend, so the table holds one owner. A hosted process that is not a
  per-tenant backend refuses all owners (`user-mcp-forbidden`), and the gateway refuses any owner that is not the
  tenant login.
- **Sign-out is durable.** `disconnect` with `signOut` deletes the stored OAuth credentials. Each connection has
  its own key store, revoked before the connection closes, so a token request already in flight cannot write its
  answer back after sign-out. Queued starts are cancelled by the attempt generation.
- **Egress guard on every request.** `https` and a public host on hosted and tenant backends; each redirect is
  re-validated; `Authorization` and `Cookie` are dropped on a cross-origin hop; redirects carry no body; concurrent
  Connect calls share one flow.
- **Owner comes from the session.** The HTTP API never reads the owner from a parameter. Personal API tokens are
  refused. The authorization URL is returned only to the caller that clicked Connect, never in a list or an event.
- **Secrets never reach the browser.** Browser views are `QaapUserMcpServerSummary`: header and env names and
  a presence flag for the client secret. Statuses carry codes and URL-query-free text.
- **At rest.** Every sealed field uses AAD `mcp:<login>:<serverId>:<field>`. The SQLite rows contain only `qaapenc:`
  values for these fields.
- **The agent path is not built yet.** Until PR E, no harness receives a user server's tools, so no agent can
  reach them through the gateway.

## Known limitations

- **The upstream `MCPServer` logs the server URL.** `packages/ai-mcp/src/node/mcp-server.ts` writes
  `this.description.serverUrl` to the console on connect, on successful Streamable HTTP connect and on SSE
  fallback (lines ~190, ~217, ~228). The URL may carry a query. It is not changed here because `ai-mcp` is upstream
  drift; the fix belongs in an extraction (`qaap-*` subclass). Until then, do not put secrets in a query string.
- **A 403 from Squid is reported as `egress-blocked`, even when it is a private-address denial.** The squid rule
  `http_access deny private_or_special_dst` also answers `403`. The gateway cannot tell the two apart, so a remote
  server that points at a private address is shown as "blocked host" with that host. The message is accurate about
  the refusal, not about the reason.
- **Sign-in needs the public host.** Without `QAAP_OAUTH_PUBLIC_URL` on a tenant backend, sign-in is
  `callback-not-public` by design.
- **Failure backoff is per process.** A restart clears the 30 s backoff.
- **Interactive Connect is not yet in the UI.** The browser API exists; the Settings → MCP UI (PR F) does not, so
  today a server can be connected only through the API.
- **Registry has no create/edit endpoint.** Servers are added by the UI in PR F.
- **Local development callback.** Without either public variable, the callback is loopback and an interactive
  sign-in works only on the developer's own machine.

## Pending

Order from the plan: `A ∥ B ∥ G → C → D → E → F → I → H`.

- **E: expose to agents** (not started). Toolset `user` (`QaapAgentMcpToolset`), token scope `mcp`, a shim with
  dynamic `tools/list` and `tools/call` against `/api/qaap/agent-mcp/user/{tools,call}`. Tool names
  `u_<alias>__<tool>` truncated to 64 characters with a hash on overflow. Default policy: tools without
  `readOnlyHint` ask for approval, even in full access. Only servers attached to the conversation (or marked
  `always`) are exposed. Audit logs server, tool, decision and byte counts, never arguments.
- **F: UI** (not started). Settings → MCP backed by the gateway (states, Connect, policy). Add a remote server with
  OAuth detection by a 401 probe. Connect opens `about:blank` synchronously in the click handler, then sets the
  location (iOS popup blocking). Composer attaches per conversation. One-time migration of
  `ai-features.mcp.mcpServers` out of `settings.json`, with secrets removed.
- **H: stdio through the gateway** (later). Launcher runs as the agent identity with a scrubbed environment; user
  environment in a sealed 0600 file; pid and memory limits. Only then may A be relaxed for gateway-managed stdio.
- **Staging checks** (from the plan): Fo end to end; SQLite holds only `qaapenc:` for sealed fields; a restart
  through the safe script keeps the server `connected`; the unauthenticated probe through the egress proxy gets
  the server's `401`, not a Squid `403`.

## PR chain

| PR | Content | State |
|---|---|---|
| #629 | Egress allowlist: `mcp.api.wajo.ai` (plan PR B) | merged to master |
| #630 | PR A: refuse stdio on hosted and tenant backends | merged to master |
| #631 | PR C: sealed registry and OAuth key store | merged to master |
| #632 | PR G: dynamic per-tenant egress from the control plane | merged to master |
| #635 | PR D: gateway, hosted OAuth, egress guard, browser API (this document's implementation) | open, base for this docs PR |
| — | PR E: agent exposure | pending |
| — | PR F: UI | pending |
| — | PR H: stdio through the gateway | pending |
