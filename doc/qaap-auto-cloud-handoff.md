# Automatic cloud handoff on sleep / wake

Builds on the manual handoff in [`qaap-cloud-handoff.md`](qaap-cloud-handoff.md). Opt-in, desktop only.

Status: implemented (cloud side, desktop backend, Electron main bridge and Settings/banner UI). Section "Implementation notes" at the end lists where the code differs from or adds to the design below.

## Goal

- Laptop lid closes / system suspends while a local conversation has a **running turn** → the conversation continues in the Qaaq cloud and the user can follow it from the phone (`qaaq.dev`).
- Laptop wakes → conversations that moved **automatically** come back on their own once the cloud turn has finished; local changes are never lost.

## Product decisions (approved)

1. Only conversations with a turn running (or queued messages) at suspend time move. Idle conversations stay local.
2. Only conversations moved by the automatic handoff are brought back automatically. A manual "Move to cloud" is never pulled back.
3. Trigger on `suspend` (lid close / sleep) and on lease expiry. **Not** on `lock-screen`.
4. Turning the toggle on authorizes every eligible project (GitHub remote, passes the snapshot checks). No per-project "Remember" confirmation is required.

## Why we cannot just "move on suspend"

macOS fires `powerMonitor` `suspend` without holding the sleep transition: Wi-Fi drops and the process freezes within a few hundred ms. `powerSaveBlocker` does not prevent lid-close sleep. A cold handoff (snapshot + upload + tenant wake + clone) takes 5–60 s. So the work must already be in the cloud before the lid closes, and the cloud must be able to take over without hearing from the desktop.

## Design: mirror + lease with heartbeat

The model is a classic lease with fencing. The desktop holds the lease while it heartbeats; the cloud may take the lease once the TTL lapses; the desktop must stop writing **before** the TTL can lapse.

### While a local turn runs (armed)

Preconditions: toggle on, desktop is linked, handoff feature available, conversation eligible (eligibility is cached per `(cwd, HEAD)` so a failing repo is not retried in a loop; the reason is surfaced once).

1. **Mirror.** The desktop uploads a snapshot to `POST /qaap/api/handoff/conversations/mirror` (same framed format and limits as `import`, same secret deny-list). The cloud stores it **without taking the lease**: the cloud copy has `handoff.state = 'local'`, is read-only on the cloud, and records `mirrorSha`, `mirrorAt`.
2. **Re-mirror** at most every 20 s while the turn runs, only when the snapshot SHA or message count changed, and once more when a tool round settles.
3. **Heartbeat** every 15 s: `POST …/:id/heartbeat { epoch, armed: true, ttlMs: 180000 }`. The cloud stores `armedUntil = now + ttl` (clamped 30 s – 180 s).
4. **Self-fencing.** A failed heartbeat is sent again on the next tick (5 s). If no heartbeat sent in the last `ttl − 20 s` was answered while awake, the desktop asks the cloud one last time (10 s deadline). An OK keeps the turn: a late timer or a short network failure alone never stops it. Without an OK, or when the cloud says it took the lease, it cancels the local turn and marks the conversation as auto-handed-off pending reconcile (composer read-only). Timers freeze during sleep, so on `resume` the turn is stopped by wall-clock time without the question.
5. When the turn settles normally, the desktop disarms (`armed: false`). The mirror stays (cheap) but can never be promoted.

### Lid closes (`suspend`)

Electron main forwards `suspend` to the backend. The backend, in this order:

1. Cancels the local turn of every armed conversation (`store.cancel`, local and fast) so nothing mutates the tree after wake.
2. Marks the local lease `moving` with `auto: { reason: 'suspend', at }`.
3. Fires `POST …/:id/activate { epoch, clientRequestId }` (tiny, no bundle). If it lands, the cloud promotes immediately.
4. If the network is already gone, nothing else is needed: the cloud promotes when `armedUntil` passes.

### Cloud promotion (activate or lease expiry)

The cloud promotes a mirror only if it is armed (activate also accepts a disarmed mirror whose epoch matches):

- `state: 'cloud'`, `epoch = mirrorEpoch + 1`, `auto: { reason: 'suspend' | 'heartbeat_lost', at }`.
- Materializes the worktree from the mirror bundle (same path as `import`).
- Starts a continuation turn with an internal message (not shown as a user bubble when the store supports it) telling the agent the desktop went to sleep mid-task and to inspect the tree and finish the task.
- Sends the existing "Ready on your phone" push.

A periodic sweep (every 10 s) promotes expired armed mirrors; `armedUntil` is persisted so a cloud restart does not lose it. Promotion is idempotent per epoch.

### Laptop wakes (`resume`, `unlock-screen`, network back)

For every conversation with an `auto` marker, the desktop polls `GET …/:id/lease` with backoff (1, 2, 4, 8, 15 s, then every 15 s while awake):

| Cloud lease | Action |
|---|---|
| `cloud`, epoch > local, `busy: false` | Adopt the cloud lease, then `bringBack` (fast-forward, or the existing conflict worktree if the local tree changed). Toast "Updated from Qaaq cloud". |
| `cloud`, `busy: true` | Adopt the lease; banner "Finishing in the cloud — comes back automatically". Poll every 8 s; `bringBack` when `busy` turns false. "Bring back now" stays available. |
| `local` mirror, never promoted | Disarm, restore the local lease to `local`, and resume the turn locally with a continuation message that says what happened (a sleep, or lost contact with the cloud). The local resume only happens after the cloud confirmed it did not promote (no split brain). |

A cooldown after wake ignores duplicate OS events. A failed bring-back is not retried in a tight loop (backoff, surfaced once).

## Wire changes

- `QAAP_HANDOFF_TRANSFER_ROUTES` gains `POST /qaap/api/handoff/conversations/mirror` and `POST /qaap/api/handoff/conversations/:id/activate` (link-token routes, forwarded to the tenant like `import`).
- Heartbeat body gains `armed?: boolean`, `ttlMs?: number`.
- `QaapConversationHandoffState` gains optional `mirrorSha`, `mirrorAt`, `armedUntil` (cloud) and `auto?: { reason: 'suspend' | 'heartbeat_lost'; at: number }` (both sides).
- Main ↔ backend bridge gains a **main → backend** notification `{ qaapCloudHandoff: 'power', event: 'suspend' | 'resume' }` (via the retained forked child, or an in-process listener for `--no-cluster`), and a cheap `status` request answered from the token vault (linked or not, no network).
- Local endpoint gains `GET`/`PUT /qaap/api/cloud-handoff/auto-settings` (`{ enabled: boolean }`), persisted on the desktop backend.

## UI

- Settings → "Qaaq cloud account" card (linked state only): toggle "Move running tasks to the cloud when this computer sleeps", with a one-line explanation (secrets deny-list, 5 MB per-file limit, only GitHub projects).
- Banner/row badge copy for `auto` conversations: "Moved to the cloud when this computer slept", "Finishing in the cloud — comes back automatically", and a discreet toast on return.

## Implementation notes

Where the code decided something the design above left open, or differs from it:

- **Mirror storage.** A mirror has no worktree: the cloud keeps the snapshot under `refs/qaap/handoff/<id>/mirror` and the conversation document with `handoff = { state: 'local', epoch, mirrorSha, mirrorAt }` and `cwd` = the clone. `isQaapHandoffMirror()` identifies it. The store hides mirrors from the conversation lists and from events until the promotion (which then announces the conversation as `created`).
- **Promotion** creates the worktree from the stored ref (no bundle is uploaded again), sets `epoch + 1` and `auto`, appends a notice row, posts the continuation turn as a short **visible** user message (the store has no hidden-message option) and sends the push.
- **Disarm race.** `armed: false` stores `disarmedAt`. Promotion re-checks the mirror synchronously right before it commits (still a mirror, not disarmed since it started, still expired for a lease-expiry promotion), so a disarm the desktop got an OK for can never be followed by a promotion. A mirror that was explicitly disarmed is also refused by a late `activate` (`stale_epoch`); a mirror that was never armed is still accepted. Arming again clears `disarmedAt`.
- **Stale mirrors.** The hourly sweep drops unarmed mirrors with no heartbeat or new snapshot for 7 days (refs and the hidden record). Armed mirrors are never dropped: the 10 s sweep promotes them when they expire.
- **Tenant stays awake.** The control plane calls `activity.protect(login, ttl + 60 s)` when it forwards an armed heartbeat, so the tenant is running when the lease can expire.
- **Rate limits.** Mirrors have their own 10/min bucket per login (so they never starve a real move) and share the two-transfers-at-once cap with import and export.
- **Re-mirror dedupe.** Mirror snapshot commits carry a fixed date, so an unchanged tree gives the same snapshot sha; the desktop skips the upload when the sha and the message count are unchanged (at most one check every 20 s). The extra "mirror once more when a tool round settles" is not implemented: the 20 s cadence covers it.
- **Desktop state machine.** `QaapAutoCloudHandoffService` arms a streaming conversation (mirror, then `armed: true` heartbeat), heartbeats every 15 s and re-mirrors; the housekeeping tick is 5 s. Self-fencing and `suspend` both cancel the local turn and park the lease as `moving` with `auto`; on wake (`resume` / `unlock-screen`, duplicates inside 3 s count once, and after a missed `suspend` the heartbeats are judged by the wall clock) a reconciler per conversation follows the table above with backoff 1, 2, 4, 8, 15 s. The local resume happens only after the cloud confirmed the disarm; a disarm answered `stale_epoch` means the cloud promoted meanwhile and the reconciler takes the cloud branch. A failing automatic bring-back is retried every 30 s up to 5 times, surfaced once as a notice, then left to the manual "Bring back now" until the next wake.
- **A turn that already settled** (or the toggle turned off) sends `armed: false` and keeps retrying until the cloud confirms; if the cloud took the lease first, it is handled like any other automatic move (the local changes come back through the conflict worktree).
- **Not eligible.** A conversation whose first mirror fails for a reason waiting cannot fix (no GitHub remote, secrets in unpushed commits, size caps, ...) is left alone for that `(cwd, HEAD)`; one quiet notice row says why. Transient failures back off (15 s, doubling, up to 2 min).
- **Bridge.** Main → backend: `{ qaapCloudHandoff: 'power', event }` over the retained child, and through `qaapCloudHandoffInProcessControl().powerListeners` under `--no-cluster`. Backend → main: `status` (linked, from the token vault) and `busy` (a mirror, adopt or bring-back is running). Main holds `powerSaveBlocker('prevent-app-suspension')` only while `busy` is true; it cannot stop a lid-close sleep, which is what the mirror and the lease are for.
- **Settings** live in the desktop backend's SQLite (`~/.qaap/auto-cloud-handoff.sqlite`), exposed through `GET`/`PUT /qaap/api/cloud-handoff/auto-settings` with the same trust checks as the other local routes. Turning the toggle off disarms every mirror; conversations already moved still come back.
- **Edits after the last mirror.** At suspend, after the turn is cancelled and the cloud told, the desktop snapshots the local tree (same filters, deny-list and size cap as a move) under `refs/qaap/handoff/<id>/suspended` and records its sha in `auto.suspendedSha`. When the automatic bring-back finds the tree and `HEAD` exactly equal to that snapshot (nothing touched since waking), the cloud result replaces the post-mirror edits: the working tree is switched from the suspend snapshot to the mirror's tree with a two-tree `read-tree -m -u` (only paths the two snapshots differ on are touched, so ignored files and denied secrets such as `.env` are never read or removed; git refuses without changing anything if a path is not what the snapshot recorded), `HEAD` goes back to the mirror's head if the agent had committed meanwhile, and the usual fast-forward applies the cloud's work. A discreet row says "Local edits made after the last cloud sync were replaced by the cloud result (kept in a backup ref)". The `suspended` ref is kept (its parent chain keeps any local commit reachable) and the desktop deletes it after 7 days (hourly check, never for a conversation still settling). If the user edited after waking, or there is no suspend snapshot (the process froze before it finished), nothing is replaced and the cloud work lands in the conflict worktree as before. Manual handoffs never use this.
- **Known limits.** A turn cancelled by suspend that the cloud never took is resumed locally with a visible "continue" message. The mirror is at most 20 s old, so the cloud continues from a state slightly behind the local tree; the replaced edits are in the backup ref.

## Caffeinate and the handoff (independent wake locks)

"Caffeinate while agents are running" (`doc/qaap-desktop-release.md`) holds its own `prevent-app-suspension` blocker while a
local turn runs. It never touches the blocker `QaapCloudHandoffPowerMonitor` holds during a transfer, and the other way round.
Neither stops a lid-close suspend on macOS, so the `suspend` power event still reaches this service and moves the running turn
to the cloud as designed.
