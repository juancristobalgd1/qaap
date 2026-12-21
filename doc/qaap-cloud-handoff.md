# Desktop ↔ cloud handoff

Goal of the feature: move a conversation from the Qaap desktop app to Qaaq cloud (`https://qaaq.dev`) and back.
This document covers **step 1: linking the desktop app to the user's Qaaq account**, and **steps 2–3: moving a
conversation and its working tree** ([Moving a conversation](#moving-a-conversation-steps-23)), and **step 4: the Work
Hub UI** ([Using it](#using-it-step-4)).

On top of it, the opt-in **automatic handoff on sleep / wake** (a running task keeps going in the cloud when the laptop
sleeps and comes back when it wakes) is described in [`qaap-auto-cloud-handoff.md`](qaap-auto-cloud-handoff.md). Moving a cloud conversation to a linked desktop from the phone, and moving
task families (a root plus its fanned-out children) as one unit, is described in
[`qaap-move-to-device-handoff.md`](qaap-move-to-device-handoff.md).

Everything is behind the flag `QAAP_CLOUD_HANDOFF=1`. Since 2026-12-08 it is on in production (qaaq.dev `.env`, forwarded
by `docker-compose.yml`) and on by default in the desktop app (installed builds and `start:electron`; `QAAP_CLOUD_HANDOFF=0`
turns it off). Anywhere else it is off unless set.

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
| `QAAP_CLOUD_HANDOFF=1` | desktop (Electron main env) | Shows the Profile card and enables the main-process service. Default on (`resolveQaapPackagedRuntimeEnvironment`, `qaap-start-electron.mjs`); `0` turns it off. |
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

## Moving a conversation (steps 2–3)

MVP scope: a **manual** move, only at a **turn boundary** (no turn running), for repositories whose branch has a
**GitHub remote**. The unit of a handoff is:

1. a git snapshot of the working tree (`packages/qaap-shared-core/src/node/qaap-handoff-snapshot.ts`);
2. the conversation document under the **same id** (messages, queued messages, compaction summary, title, agent and
   model, composer settings); machine-local fields (task ids, run flags, checkpoints, worktrees, PR watches) stay behind;
3. a **lease** `handoff: { state: 'local' | 'moving' | 'cloud' | 'returning', epoch, baseSha, uploadedSha, lastSyncAt }`
   on the conversation: only the side named by `state` starts turns (`assertQaapConversationWritableHere` in
   `postUserMessage` and `retry`; the other side answers `handoff_elsewhere`). Every move bumps the epoch, and a
   request carrying an older epoch is refused (`stale_epoch`). Messages get `executionLocation: 'local' | 'cloud'`
   once they travel. Both fields are optional; conversations that never moved are unchanged.

### Snapshot and bundle (step 2)

- **S** = a commit whose parent is HEAD and whose tree is the working tree (tracked and untracked, `.gitignore`
  honoured), built through throwaway indexes (`snapshotWorktreeTree`); the real index is never touched. The
  snapshot is kept under `refs/qaap/handoff/<id>/out`.
- **Deny-list** (changed paths put back to their HEAD version, or dropped when HEAD lacks them): `.env*`, `*.pem`,
  `*.key`, `*.p12`, `*.pfx`, `*.ppk`, `*.jks`, `*.keystore`, `id_*`, `secring.gpg`, `.npmrc`, `.netrc`,
  `.git-credentials`, `.pypirc`, `.yarnrc.yml`, `.pgpass`, `credentials*`, `*.tfvars(.json)`, `*.tfstate(.backup)`,
  `.aws/**`, `.docker/config.json`, `.kube/config`, `.qaap-attachments/**` → `manifest.excluded`. A tracked
  `.env.example` edited locally travels at its committed version.
- **Unpushed commits** travel as they are (history cannot be filtered without rewriting it): if any blob they introduce
  (`rev-list --objects HEAD ^P`, so also a secret added and removed again) has a denied path, the move is refused with
  `secrets_in_unpushed_commits`, listing the paths.
- **Caps**: a changed file above **5 MB** is left out (`manifest.skipped`); a file above 5 MB in an unpushed commit,
  more than **500 MB** of inflated objects, or a bundle above **100 MB** refuses the move (`bundle_too_large`). The
  receiver checks the same per-file and total caps on the objects the pack brought (`cat-file --batch-check`) before
  anything is checked out, in both directions. The cloud also runs the receiver's checks when it **builds** the return
  bundle, before the export hands the lease back: a cloud commit over the caps answers `return_too_large` (413) and the
  conversation stays in the cloud, where the user removes the file. `bundle create` and `index-pack` run with memory bounds (one thread,
  `pack.windowMemory=128m`, `core.deltaBaseCacheLimit=64m`, `core.bigFileThreshold=1m`), so a hostile pack cannot
  make git hold many large inflated bases at once.
- **P** = the newest ancestor of HEAD on the remote: `merge-base HEAD @{upstream}`, else the remote's default branch
  (`origin/HEAD`, `main`, `master`). None → `no_remote_base`; a remote that is not `github.com` → `not_github_remote`.
- **Bundle** = `git bundle create - S --not P` (only unpushed commits plus the snapshot), written to **stdout**. The
  receiver checks the header (exactly one ref, the expected snapshot, every prerequisite present) and feeds the pack to
  `git index-pack --stdin --fix-thin --strict` (objects checked like `transfer.fsckObjects`, no hooks), then writes only
  `refs/qaap/handoff/<id>/{in,return}`. No bundle file is ever written: a tenant backend is root without
  `CAP_DAC_OVERRIDE` and cannot write into a git directory that belongs to the tenant uid. Works with git 2.39 (no
  `merge-tree --merge-base`).
- **Apply** (cloud): fetch P from the remote when missing (hosted: `fetchHostedTaskBase`), create a task worktree of the
  project at the manifest's HEAD (`QaapConversationWorktreeService.create`, branch renamed to `qaap/handoff/<id>`), then
  `read-tree -u --reset S^{tree}` + `reset`: the changes are uncommitted, as on the desktop.
- **Return**: snapshot **C** of the cloud worktree, bundle `C --not S` (empty when nothing changed). Locally, the **fast
  path** applies when HEAD is still S's parent, the filtered working tree still equals S's tree and the cloud HEAD
  descends from ours: a two-tree `read-tree -m -u S C` switches only the changed paths (git refuses up front rather than
  lose a local edit), the branch fast-forwards to the cloud's commits, and C's changes stay uncommitted. Otherwise the
  local tree is **not touched**: C is materialized in a new local task worktree (`qaap/handoff/<id>`), the conversation
  moves to it with `parallelBaseCwd` = the project (one sidebar card), and the result is `conflict`, so the existing
  worktree review / merge flow applies.

### Framing

Import requests and export answers use `Content-Type: application/x-qaap-handoff`:

```
"QHO1" | uint32 BE header length | UTF-8 JSON header | raw git bundle (to the end, may be empty)
```

Header ≤ 16 MB, bundle ≤ 100 MB; bodies are read with a hard cap (`readQaapHandoffBody`, refused early on a larger
`Content-Length`), never with `json()`.

### Endpoints

Transfer routes (`QAAP_HANDOFF_TRANSFER_ROUTES`, added to `QAAP_HANDOFF_LINK_TOKEN_ROUTES`: a link token reaches exactly
these, `whoami` and unlink):

| Method | Path | Body → answer |
|---|---|---|
| POST | `/qaap/api/handoff/conversations/import` | framed `{ clientRequestId, epoch, manifest, conversation, localPath?, start? }` + bundle → 201 `{ conversationId, lease, cloudPath, started? }` (200 + `replayed` for the same `clientRequestId`) |
| POST | `/qaap/api/handoff/conversations/:id/export` | `{ clientRequestId, epoch, haveSha, force? }` → framed `{ lease, returnManifest, delta, replayed? }` + return bundle |
| GET | `/qaap/api/handoff/conversations/:id/lease` | → `{ conversationId, state, epoch, baseSha?, busy, heartbeatAt? }` |
| POST | `/qaap/api/handoff/conversations/:id/heartbeat` | `{ epoch }` → lease, or 409 `stale_epoch` |

Errors are `{ error, message }` with `error` one of `bad_request` (400), `not_linked` (401), `not_found` (404, also
someone else's conversation), `stale_epoch` / `busy` / `already_in_cloud` / `cloud_sign_in_required` (409),
`bundle_too_large` / `return_too_large` (413), `bundle_invalid` / `no_remote_base` / `not_github_remote` / `repository_unavailable` (422),
`cloud_unreachable` (502). Import and export are limited to 10/min and to **2 at once** per login (429 `busy`).
Export and heartbeat take `Content-Type: application/json` only (415 otherwise).

- **Import** (tenant): idempotent by `clientRequestId`; refused while the cloud holds the lease (`already_in_cloud`) or
  with an epoch not newer than the cloud's (`stale_epoch`). Clones the repository when missing
  (`QaapMissingCloneRecovery`), applies the snapshot, stores the conversation (same id, `cwd` = the handoff worktree,
  `parallelBaseCwd` = the project, owner = the caller) with a `contextPreamble` telling the agent that earlier turns ran
  on the user's computer at `<path>` and the repository is now at `<cloud path>`, the lease `{ state: 'cloud', epoch }`
  and a notice row "Moved to cloud · n files · size · k excluded". `start: { message }` starts a turn right away.
- **Export** (tenant): only at a turn boundary (409 `busy`), unless `force: true`, which cancels the turn and waits up to
  30 s. Answers the return bundle and the **delta** (messages after the imported ones, marked `executionLocation:
  'cloud'`, plus title, agent, model, queue, compaction) and hands the lease back (`state: 'local'`, epoch + 1). The
  cloud copy becomes read-only. A lost answer is fetched again with the same `clientRequestId` (rebuilt from
  `refs/qaap/handoff/<id>/return`).
- **Sweeper** (tenant, hourly): 7 days after a return (`QAAP_HANDOFF_RETENTION_MS`) it removes the handoff worktree, its
  `qaap/handoff/*` branch and `refs/qaap/handoff/<id>/*`, marks the conversation `handoff.sweptAt`, then runs
  `git worktree prune` and `git gc --prune=now` on the clone, skipped while any turn runs in that clone (an object a
  running turn has not referenced yet must not be pruned).

### How the control plane forwards

The transfer paths are control-plane paths (`isControlPlanePath`), so the generic tenant proxy never forwards them.
`QaapHandoffConversationEndpoint` on the control plane (per-tenant backends on):

1. resolves the `Authorization: Bearer qaap_lnk_…` token (`resolveHandoffLinkToken`, exact route allowlist) → login;
   nothing else (cookies, `qaap_pat_`) is accepted;
2. picks the login's newest GitHub session (`listSessionsForLogin`); none → 409 `cloud_sign_in_required` (no tenant
   assertion can be minted without a GitHub token);
3. ensures **that login's** tenant backend (the tenant is chosen by the token only, never by the request) and streams the
   request to it with a fresh `createQaapTenantBackendAssertion` carrying the signed claim `purpose: 'handoff'`; the
   tenant's handoff routes refuse (403) any assertion without it, so a browser session proxied to the tenant never
   reaches them. The link token, cookies and every other header are
   dropped; only `content-type`, `content-length`, `retry-after` come back (no `Set-Cookie`). Bodies are capped both
   ways; the transfer times out after 10 minutes.

Every path check (`isControlPlanePath`, the link-token allowlist, the transfer-route matcher) lower-cases the path first,
because Express matches routes case-insensitively: `/QAAP/API/HANDOFF/…` stays on the control plane too.

In a tenant backend only the control plane's handoff assertion authenticates (a link token is never honoured there); a shared
hosted backend (no per-tenant split) accepts the link token directly. The tenant receives `QAAP_CLOUD_HANDOFF=1` from
the orchestrator (`tenantBackendCloudHandoffEnv`). The step 1 link endpoint no longer 404s the conversation paths in a
tenant.

### Desktop side

- **Token**: still only in Electron main. The desktop backend asks main to send each transfer
  (`QaapCloudLinkMainService.sendTransfer`): over the forked backend's IPC channel (`QaapCloudHandoffMainBridge`, which
  observes upstream's `fork` of the backend main to keep the child) or, with `--no-cluster`, a global function. Main
  only sends `QAAP_HANDOFF_TRANSFER_ROUTES` to the cloud the token was issued by, with `redirect: 'error'`. Bodies
  cross through files in a private exchange directory (`<tmp>/qaap-cloud-handoff-<uid>`, 0700, owner-checked; only
  `<uuid>.req|res` directly inside it), deleted after each request. Page JavaScript reaches neither.
- `QaapCloudHandoffDesktopClient` (desktop backend):
  - `moveToCloud(id, { start? })`: refuses mid-turn (`busy`) or when already moved; marks the conversation `moving`
    (epoch + 1, `transitStartedAt`), snapshots `conv.cwd`, uploads, then marks it `cloud` with `baseSha` = S and
    `headSha` = S's parent. The previous lease is restored only when the move **definitively** failed: a local snapshot
    refusal, a refusal by Electron main before anything was sent (`not_linked`, `bad_request`) or a 4xx error code
    from the cloud. Any other outcome (connection dropped, timeout, 5xx/502/504, 409 `busy` while an earlier attempt is
    landing) is `transfer_interrupted`: the conversation stays `moving` (no turns on either side) with the same epoch and
    request id. The next move first reads the cloud lease: when the cloud holds the conversation under that epoch it is
    recorded as moved (no second upload); otherwise the same import is replayed. An `already_in_cloud` answer adopts the
    cloud lease. A leftover attempt restores the lease on a local failure only once it is older than any transfer can
    take (30 minutes).
  - `bringBack(id, { force? })`: marks it `returning` with an export request id, kept until the conversation is back,
    applies the return bundle (fast path or conflict worktree), merges the delta by message id
    (`mergeQaapHandoffDelta`) and marks it `local` with the cloud's new epoch. A gateway/server error or a dropped
    connection leaves it `returning` (`transfer_interrupted`): the next attempt sends the same request id and the cloud
    replays the export it may have completed. Definitive refusals (409 `busy` without `force`) put it back to `cloud`;
    `stale_epoch` reads the cloud lease and corrects the local epoch while the cloud still holds it.
- The cloud's delta is sanitized before it is merged (`mergeQaapHandoffDelta`): messages keep only display fields (id,
  role, content, createdAt, trace events, segments, verdict, run pairing, error, agent attribution) and are marked
  `executionLocation: 'cloud'`; messages still queued in the cloud are dropped (they never run on this computer by
  themselves); the agent is taken only if this app knows it; the model stays the local one.
- Electron main reads the cloud's answer as a stream and aborts past the cap, whatever `Content-Length` says.
- Desktop routes for the frontend (desktop runtime + flag only, 404 elsewhere; posts must be JSON; the window's
  Electron security cookie, a loopback `Host` and, when sent, `Sec-Fetch-Site: same-origin` are required, else 403):
  `POST /qaap/api/cloud-handoff/conversations/:id/move-to-cloud` (`{ start?: { message } }`),
  `POST …/:id/bring-back` (`{ force?: boolean }`), `GET …/:id/lease`, and `POST …/:id/preview` (`{}`: a dry run of a
  move for the confirmation dialog, `QaapLocalHandoffPreview`; same snapshot and refusals as a move, nothing uploaded,
  no ref or lease written). Refusals answer `{ ok: false, error, message, paths? }` (`paths` for
  `secrets_in_unpushed_commits`, `bundle_too_large`, `return_too_large`).

### Not handled yet

- Moving **mid-turn** (only at turn boundaries; `force` on export cancels the cloud turn).
- **Lid-close mirroring** (automatic handoff when the laptop sleeps) and heartbeat-driven lease expiry: the heartbeat
  only confirms the epoch today.
- **Non-GitHub** repositories and branches with nothing on the remote (`no_remote_base`: push first).
- Submodules, LFS objects and files above 5 MB do not travel (reported, not uploaded; refused in unpushed commits).
- `index-pack` inflates objects before the size check runs (it is memory-bounded, not size-checked up front).
- Edits the cloud makes to messages that were imported (only appended messages travel back).

## Next steps

1. ~~Conversation snapshot / bundle format~~ (step 2, above).
2. ~~Import/export endpoints with a lease~~ (step 3, above).
3. ~~"Move to cloud" / "Bring back" UI in the Work Hub~~ (step 4, below).
4. Lid-close mirroring (hand the running conversation to the cloud when the laptop sleeps).

## Using it (step 4)

Desktop app only, with `QAAP_CLOUD_HANDOFF=1` (the Electron main process reports the flag through
`QaapCloudLinkService.getStatus().enabled`, the same way the Profile card learns it). In the browser app, or with the
flag off, none of the pieces below render.

### Link this computer once

Settings → Profile → **Qaaq cloud account** → **Link to qaaq.dev**, approve the code in the browser (see the flow
above). Any handoff action on an unlinked desktop opens a short "Link this computer to qaaq.dev" dialog whose button
takes you to that card.

### Move a conversation to the cloud

- Click **Move to cloud** in the Work Hub header of the open conversation (one click; it turns into **Bring back** while
  the conversation is in the cloud), or open the conversation's menu (the "…" on a sidebar row, or the task options
  chevron in the header) → **Move to cloud**. It is disabled while a turn runs: moves happen at turn boundaries.
- The first move of a project shows what will be uploaded, from a dry run (`POST …/:id/preview`): repository and branch,
  changed files, commits not pushed yet, the approximate size, and what is left out (secrets; files over 5 MB).
  **Remember for this project** skips the dialog next time (kept per source repository in the desktop's local storage).
- While it moves, a banner at the top of the transcript shows a spinner. Then it reads **Running in the cloud** with
  **Continue on phone** (a QR code of the conversation's deep link, plus **Copy link** and **Open in browser**),
  **Open on qaaq.dev** (the same deep link, `https://qaaq.dev/?qaap_conversation=<id>`) and **Bring back**.
- When the move lands, the cloud sends a push notification ("Ready on your phone") to the devices where the user enabled
  notifications on qaaq.dev; tapping it opens the conversation (`route: 'conversation'`, same as other agent pushes). The local composer is read-only ("This conversation is running in the cloud.
  Bring it back to continue here."), and the sidebar row shows a cloud badge. The conversation stays on its project's
  card: a handoff never creates a card.
- **New task in the cloud**: under the Work Hub welcome line, open the **Run in** menu and pick **Cloud** (listed by
  priority after **Current workspace** and **New Worktree**). The task is created on this computer without a message and
  moved right away with the first message, which starts its first turn in the cloud. No local turn starts (no "Starting
  the agent…" row): a "Moving to the cloud…" toast shows until the move answers, then the conversation opens in its
  cloud state. Such a conversation gets no "Moved to cloud" row ahead of its first message. Cancelling the confirmation
  (or a failed move) removes the empty conversation and gives the draft back.
- Empty agent rows (no text, error, trace or segments: optimistic placeholders) never travel in either direction.

### Bring it back

- **Bring back** in the banner or the conversation menu. If a turn is running in the cloud, Qaap asks: **Bring back now
  (stops the cloud turn)** sends the export with `force`.
- When the local tree is as you left it, the cloud's changes land in it (uncommitted, as in the cloud). When it changed
  meanwhile, they land in a separate task worktree of the same project to review and merge.
- On qaaq.dev (web/mobile) the cloud copy then shows **Back on your computer — continue in the Qaap desktop app, or move
  it back to the cloud from there.** and its composer is read-only, so a message typed on the phone is never refused
  with `handoff_elsewhere`. Moving it to the cloud again unlocks it.
- The transcript shows the trip as muted cloud rows ("Moved to cloud · n files · size · k excluded", "Back on this
  computer · n turns ran in the cloud · m files changed", with singular forms for one), and turns that ran in the cloud carry a small cloud badge right
  after their agent's name.

### Never uploaded

`.env*`, private keys and certificates (`*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.ppk`, `*.jks`, `*.keystore`, `id_*`,
`secring.gpg`), credential files (`.npmrc`, `.netrc`, `.git-credentials`, `.pypirc`, `.yarnrc.yml`, `.pgpass`,
`credentials*`, `.aws/**`, `.docker/config.json`, `.kube/config`), Terraform variables and state, and Qaap's pasted
attachments. A commit that is not pushed yet and contains one of them blocks the move (`secrets_in_unpushed_commits`,
with the paths): remove the file from those commits (or push the branch first if it belongs in the repository).

### Errors

Each refusal shows a sentence per code (`describeQaapCloudHandoffFailure`): no GitHub remote / nothing pushed, secrets in
unpushed commits, too large (with the paths), sign in on qaaq.dev, not linked, busy, interrupted (`transfer_interrupted`:
the banner offers **Try again**, which settles or replays the same transfer), unreachable, repository not accessible.

### Code

| Piece | Where |
|---|---|
| State, flows, dialogs (link first, preview + remember, stop the cloud turn) | `qaap-shared-core/src/browser/qaap-cloud-handoff-service.ts`, `qaap-cloud-handoff-dialogs.ts`, `src/common/qaap-cloud-handoff-ui-model.ts` |
| Transcript banner, read-only composer (desktop and the web "Back on your computer") | `qaap-composer/src/browser/qaap-cloud-handoff-banner.ts`, synced by `syncTranscriptCloudHandoffExtracted` |
| Continue on phone (QR dialog, deep link) | `QaapCloudHandoffPhoneDialog` in `qaap-cloud-handoff-dialogs.ts`, dependency-free encoder `qaap-shared-core/src/common/qaap-qr-svg.ts` |
| Header 1-click Move to cloud / Bring back | `syncHeaderCloudHandoffButton` in `qaap-work-hub/src/browser/mobile-projects-hub-header-ui.ts` |
| "Ready on your phone" push | `notifyMovedToCloud` in `qaap-cloud-workspace/src/node/qaap-handoff-conversation-service.ts` |
| Conversation menu item, sidebar badge | `qaap-work-hub/src/browser/mobile-projects-cloud-handoff-menu.ts` |
| "This Mac \| Cloud" chip, new task in the cloud | `qaap-work-hub/src/browser/mobile-projects-cloud-handoff-target-chip.ts`, `runInCloud` in `mobile-projects-background-task-ui.ts` |
| Notice rows, cloud badge on turns | `qaap-transcript/src/browser/qaap-transcript-cloud-handoff-rows.ts` |
| Dry-run preview route | `QaapLocalHandoffEndpoint` (`preview`), `QaapCloudHandoffDesktopClient.preview`, `previewQaapHandoffSnapshot` |

### Known limits

- The link status is read when a handoff action starts; a link made or revoked elsewhere shows up on the next action.
- "Remember for this project" lives in this desktop's local storage; there is no UI to forget it yet.
- The deep link needs a signed-in qaaq.dev session on the phone: signing in from the link lands on the Work Hub, not on
  the conversation.
- The push notification reaches only devices subscribed to qaaq.dev notifications (and needs the control plane's VAPID
  keys).
- The rest of [Not handled yet](#not-handled-yet) applies (turn boundaries only, GitHub only, 5 MB per file, no lid-close
  mirroring).
