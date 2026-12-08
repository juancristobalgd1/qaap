# Desktop ↔ cloud handoff

Goal of the feature: move a conversation from the Qaap desktop app to Qaaq cloud (`https://qaaq.dev`) and back.
This document covers **step 1: linking the desktop app to the user's Qaaq account**. Later steps build on it (see
[Next steps](#next-steps)).

Everything is behind the flag `QAAP_CLOUD_HANDOFF=1`, off by default on both sides.

## Why a link at all

The desktop app runs its own local backend (`QAAP_DESKTOP=1`, `QAAP_SKIP_AUTH=1`) and has no identity on qaaq.dev.
To push or pull a conversation it needs a credential that:

- the user grants explicitly from a browser where they are already signed in to Qaaq;
- is scoped to the handoff routes only (it can never call the rest of the API);
- can be revoked from either side;
- never sits in plain text on disk or in the renderer.

## Flow (RFC 8628 device authorization grant, adapted)

```
Desktop (Electron main)                      qaaq.dev (control plane)                 Browser (signed in)
  POST /qaap/api/handoff/link/start  ───────▶ pending code (SHA-256 of deviceCode)
  ◀── deviceCode, userCode XXXX-XXXX,
      verificationUriComplete, 600 s, 5 s
  shell.openExternal(verificationUriComplete) ─────────────────────────────────────▶ GET /qaap/handoff/link?code=…
                                                                                   (signed out → GitHub sign-in
                                                                                    → back to the same page;
                                                                                    code NOT prefilled)
                                              ◀──────────────────────────────────── POST …/confirm (typed code)
  POST /qaap/api/handoff/link/token  ───────▶ 400 authorization_pending              age + start address shown,
  (every `interval` s)                                                              "Only approve if you started
                                                                                    this on your own computer"
                                              ◀──────────────────────────────────── POST /qaap/handoff/link/approve
  POST /qaap/api/handoff/link/token  ───────▶ 200 { accessToken: qaap_lnk_…, login } (once; code consumed)
  safeStorage.encryptString → userData/qaap-cloud-link.bin
  GET /qaap/api/handoff/whoami (Bearer) ────▶ { login, deviceName, deviceId }
```

## Endpoints (control plane)

All answer **404** while `QAAP_CLOUD_HANDOFF` is off, in a tenant backend (`QAAP_TENANT_BACKEND_MODE=1`) and in the
local desktop runtime. They are control-plane paths (`isControlPlanePath` in `qaap-tenant-backend-proxy.ts`): the
tenant proxy never forwards them, because codes and tokens live in the auth database next to the GitHub sessions.

| Method | Path | Auth | Purpose |
|---|---|---|---|
| POST | `/qaap/api/handoff/link/start` | none | `{ deviceName }` (≤ 64 chars, sanitized) → `{ deviceCode, userCode, verificationUri, verificationUriComplete, expiresIn: 600, interval: 5 }`. 10/min per client address (IPv6: per /64); 429 while 1000 codes are pending. |
| POST | `/qaap/api/handoff/link/token` | none | `{ deviceCode }` → 400 `{ error }` with `authorization_pending`, `slow_down`, `expired_token` or `access_denied`; or 200 `{ accessToken, tokenType: 'Bearer', login, deviceName }` exactly once. |
| GET | `/qaap/handoff/link[?code=]` | browser session | Server-rendered page (no script, CSP `script-src` none): an empty code input and the "Linked devices" list. `?code=` is never prefilled nor looked up; it only shows "Enter the code shown in your Qaap app". Signed out: redirects to `/qaap/oauth/github/start?return_to=…` and comes back. |
| POST | `/qaap/handoff/link/confirm` | browser session + same origin | The typed code → the confirmation step: device name, code, how long ago the flow started, the start request's address and this browser's (a mismatch shows a prominent warning). |
| POST | `/qaap/handoff/link/approve`, `/deny` | browser session + same origin | Form posts binding the pending code to the session's login. |
| POST | `/qaap/handoff/link/devices/:id/revoke`, `/devices/revoke-all` | browser session + same origin | Unlink one device, or all of them, from the page. |
| GET | `/qaap/api/handoff/whoami` | `Bearer qaap_lnk_…` | `{ login, deviceName, deviceId }`; 401 when the token is unknown or revoked. |
| DELETE | `/qaap/api/handoff/link` | `Bearer qaap_lnk_…` | The desktop revokes its own link (Unlink). |
| GET | `/qaap/api/handoff/devices` | browser session | `{ devices: [{ id, deviceName, createdAt, lastUsedAt, scope }], max: 10 }` (no secrets). |
| DELETE | `/qaap/api/handoff/devices/:id` | browser session | Revoke one linked device. |

Code: `packages/qaap-cloud-workspace/src/node/qaap-handoff-link-endpoint.ts` (routes, CSRF, rate limits),
`packages/qaap-shared-core/src/node/qaap-handoff-link-store.ts` (state), `qaap-handoff-link-page.ts` (HTML),
`packages/qaap-adapters/src/common/qaap-cloud-handoff-protocol.ts` (paths, DTOs, helpers).

### Codes and tokens

- **Device code**: 32 random bytes, base64url. Only its SHA-256 is stored (SQLite namespace `handoff-link-pending`
  in the auth database, `resolveQaapAuthStorePath()`).
- Pending codes are keyed by user code, with a second index from the device-code hash to the user code; link tokens
  have an index by login (`handoff-link-tokens-by-login`). No request scans a whole table; the pending table is swept
  for expired rows at most once a minute and holds at most **1000** live codes.
- **User code**: 8 letters from `BCDFGHJKLMNPQRSTVWXZ` (no vowels, no look-alikes), shown as `XXXX-XXXX`; unique among
  live codes.
- A pending code expires after **10 minutes** and is **single-use**: deleted when the token is issued, after a denial
  is reported, or on expiry. Polling faster than `interval` answers `slow_down` and adds 5 s to the interval.
- **Link token**: `qaap_lnk_` + 32 random bytes, base64url. Stored as SHA-256 with
  `{ id, login, deviceName, createdAt, lastUsedAt, scope: 'handoff' }` (namespace `handoff-link-tokens`).
  `lastUsedAt` is refreshed at most once a minute.
- A link token only resolves while its login passes the beta access policy (`QAAP_BETA_ALLOWED_LOGINS`), the same
  rule that hides a GitHub session (and so a `qaap_pat_` token). Unlike a `qaap_pat_` token it does **not** need a live
  browser session: the desktop keeps working after the browser signs out.
- At most **10 active links per login**: approving an 11th is refused, and the cap is checked again when the token
  is issued (links approved in parallel).

### Token scope

`QaapGithubAuthGuard.resolveHandoffLinkToken` honours a `qaap_lnk_` bearer only on `QAAP_HANDOFF_LINK_TOKEN_ROUTES`
(`GET /qaap/api/handoff/whoami`, `DELETE /qaap/api/handoff/link`), never on a WebSocket upgrade and never in a tenant
backend. `QaapGithubAuthGuard.authenticate` does not know link tokens at all, so every other route (including the
rest of `/qaap/api/handoff/`) treats the caller as signed out. A personal API token (`qaap_pat_`) is not accepted on
handoff routes, and no bearer token of either kind can list or revoke devices. Later steps add their routes to
`QAAP_HANDOFF_LINK_TOKEN_ROUTES` explicitly.

### Security events

Logged with `logSecurityEvent` (`[qaap-security]` lines): `link_started`, `link_approved`, `link_denied`,
`link_token_issued`, `link_revoked` (`by: 'device' | 'session'`, `reason: 'revoke_all'`), `link_cross_site_refused`,
`link_start_capacity` and `oauth_state_unbound`. Approvals record the start and approving addresses. Never a code or a token.

### Revocation

- The desktop (Unlink → `DELETE /qaap/api/handoff/link`), the "Linked devices" list on `/qaap/handoff/link` (one or all)
  and `DELETE /qaap/api/handoff/devices/:id`.
- Qaap has no "sign out everywhere" or account deletion path today (sign-out ends one browser session and its
  `qaap_pat_` tokens). `QaapHandoffLinkStore.revokeAllForLogin(login)` is the hook for them when they exist; signing
  out of one browser deliberately leaves links alone, since the desktop does not depend on a browser session.

### CSRF and phishing

- The session cookie is `SameSite=Lax`, so a cross-site form post does not carry it.
- Every form post of the page (confirm, approve/deny, revoke) requires `Sec-Fetch-Site: same-origin` when the browser sends it, otherwise an `Origin` (or,
  failing that, `Referer`) equal to the public origin; a request with none of them is refused.
- Device-code phishing (someone starts a flow, names the device like the victim's computer and sends the link): the
  code in the link is never prefilled, so one click cannot approve; the user must type the code their own app shows.
  The confirmation step shows how long ago the flow started and from which address, with a prominent warning when it
  differs from the approving browser, plus "Only approve if you started this on your own computer". Keep all of it.
- Page actions (a `GET` with `?code=`, confirm, approve/deny, revoke) share a limit of 10/min per session.
- Sign-in round trip: `/qaap/oauth/github/start?return_to=` only accepts `/qaap/handoff/link` (optionally with a
  well-formed `?code=`), keeps it in a 10-minute `qaap_oauth_return` cookie scoped to `/qaap/oauth`, and re-validates
  it on the callback. It cannot redirect anywhere else.
- Login CSRF: `/qaap/oauth/github/start` binds the OAuth `state` to the browser with an HttpOnly, SameSite=Lax cookie
  holding its SHA-256 (`__Host-qaap_oauth`, Secure, `Path=/` over https; `qaap_oauth_state` scoped to `/qaap/oauth`
  over plain http). The callback compares it in constant time before consuming the state and refuses a callback
  without it or with another state's (shown as the usual `state_lost`). A sign-in started on a host other than the
  public URL is first redirected to the public host (`canonical=1` stops a loop), so the cookie lands where GitHub
  sends the browser back. Duplicate callbacks (service-worker preload) carry the same cookie and keep working.

## Desktop side

- **Electron main** (`packages/qaap-product/src/electron-main/qaap-cloud-link-main-service.ts`) is the only process that
  talks to the cloud's link endpoints and the only holder of the token. It is exposed to the renderer over Electron IPC
  RPC at `/services/qaap-cloud-link` (`QaapCloudLinkService`): status, start, poll, cancel, unlink. The renderer never
  receives the device code or the token. Requests use Node `fetch` from the main process (no CORS), with
  `redirect: 'error'` and a 15 s timeout. Remote-SSH windows do not get this channel.
- **Token at rest** (`qaap-cloud-link-token-vault.ts`): `safeStorage.encryptString` into
  `<userData>/qaap-cloud-link.bin` (mode 0600, atomic rename). If `safeStorage.isEncryptionAvailable()` is false, the
  flow does not start and nothing is stored (no plain-text fallback); if it disappears between start and issue, the
  fresh token is revoked.
- The token records which cloud issued it and is never sent to another (`QAAP_CLOUD_URL` changed → shown as not linked).
- Only a verification page on the configured cloud's origin is opened in the system browser.
- The main process enforces the polling interval whatever the renderer's pace.
- **UI**: Work Hub → Settings → Profile → "Qaaq cloud account" (`mobile-work-hub-cloud-link-section.ts`), desktop only
  and hidden while the flag is off. States: not linked → "Link to qaaq.dev" → code + spinner while polling →
  "Linked as @login · device" with Unlink. Expired/denied/error offer "Try again". Unlink clears the local token and
  revokes it on the cloud; when the cloud cannot be reached it says so (the device can still be removed on qaaq.dev).
  A link revoked on qaaq.dev is detected on the next status check (`whoami` 401) and the local copy removed.

## Flags

| Variable | Where | Effect |
|---|---|---|
| `QAAP_CLOUD_HANDOFF=1` | cloud (control plane) | Serves the endpoints above. |
| `QAAP_CLOUD_HANDOFF=1` | desktop (Electron main env) | Shows the Profile card and enables the main-process service. |
| `QAAP_CLOUD_URL` | desktop | Cloud to link to. Default `https://qaaq.dev`. Must be `https://…`, or `http://` on `localhost`/`127.0.0.1`/`[::1]`; anything else falls back to the default. |

`verificationUri` is built from the cloud's public origin (`resolveQaapPublicOrigin`, i.e. `QAAP_OAUTH_PUBLIC_URL` in
hosted mode), which must match `QAAP_CLOUD_URL` on the desktop.

## Manual test

1. Cloud: run the browser app with GitHub OAuth configured and `QAAP_CLOUD_HANDOFF=1`
   (e.g. `QAAP_OAUTH_PUBLIC_URL=http://localhost:3000`), or set the flag on staging.
2. Desktop: start the Electron app with `QAAP_CLOUD_HANDOFF=1 QAAP_CLOUD_URL=http://localhost:3000` (or the staging URL).
3. Settings → Profile → "Link to qaaq.dev": the browser opens the approval page; approve; the card shows
   "Linked as @login · <computer>". `GET /qaap/api/handoff/devices` in the browser lists it; deleting it there makes
   the desktop show "unlinked" on its next status check.

## Next steps

Later steps reuse this link (token + `whoami`) and add their own routes to the link-token allowlist:

1. Conversation snapshot / bundle format (transcript, agent session, workspace diff).
2. Import/export endpoints with a lease, so one side owns a conversation at a time.
3. "Move to cloud" / "Bring back" UI in the Work Hub.
4. Lid-close mirroring (hand the running conversation to the cloud when the laptop sleeps).
