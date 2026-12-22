# Move to a device (cloud → desktop) and task families

Follow-up to [`qaap-auto-cloud-handoff.md`](qaap-auto-cloud-handoff.md) and [`qaap-cloud-handoff.md`](qaap-cloud-handoff.md).

## Goal

1. **Manual "Move to <device>"** from the web/phone (`qaaq.dev`): a conversation running in the cloud, either started there or moved there earlier, moves to one of the user's linked desktops and continues there.
2. **Task families move together**, in every direction (manual move to cloud, automatic move on sleep, bring back, move to device). A conversation that fanned out parallel child tasks (`parentConversationId`) travels with all its children.

## Product decisions (approved 2026-12-20)

1. A turn running in the cloud when the user taps "Move to <device>" is cancelled in the cloud and continued on the desktop with a continuation message (same as lid close).
2. The pill only appears when a linked desktop is **online**. Nothing is queued for an offline device.
3. A repository missing on the desktop is cloned automatically into the Qaap workspaces directory, under the canonical clone path, so it lands on the project's existing card (one repo = one card, never a duplicate).

## Presence and delivery (the cloud cannot reach the desktop)

The desktop is behind NAT, so it pulls:

- While the desktop app runs and is linked, its backend keeps a **long poll** to the cloud through the main-process bridge (link token never leaves Electron main): `GET /qaap/api/handoff/device-requests?wait=25` (link-token route, forwarded to the tenant like the other transfer routes).
- Each poll refreshes the device's `lastSeenAt` in the link store. A device is **online** if it polled in the last 60 s.
- The owner's browser session lists devices with an `online` flag (`GET /qaap/api/handoff/devices`, extended).

## Flow

1. The phone shows a pill **"Move to <deviceName>"** in the composer rail, next to the other chips, when the conversation is in the cloud and at least one linked device is online. With several devices, it shows the most recently seen one, plus a menu for the rest.
2. Tapping it calls `POST /qaap/api/handoff/conversations/:id/send-to-device { deviceId }` (browser session, owner only, CSRF-safe JSON). The cloud:
   - validates the whole **family** (see below), cancels running turns, marks each member `handoff.pendingDevice = { deviceId, requestId, requestedAt }`;
   - answers the waiting long poll of that device (or the next one) with the request.
3. The desktop pulls each member:
   - **Came from this desktop** (it has a local copy with `state: cloud`): the existing `bringBack` path (export → fast-forward or conflict worktree).
   - **Born in the cloud** (no local copy): new **pull** path. Resolve the GitHub remote; clone into the canonical workspace path if missing (`parseQaapWorkspaceRepoRoot` identity, never a second card), fetch the base from GitHub, apply the export bundle into a worktree, create the local conversation under the same id with lease `local`, `epoch + 1`.
   - Then post a continuation message when a turn was cancelled in step 2.
4. The desktop acks (`POST …/device-requests/:requestId/ack { ok | error }`); the cloud clears `pendingDevice`. The phone shows "Moved to <device>" and the composer becomes read-only, like any conversation that lives elsewhere.
5. If the desktop does not ack within 2 minutes, the cloud clears the request, restores the lease and tells the phone it failed. The cancelled turn is not resumed automatically.

## Run in a computer (new task, phase 1)

A new chat on the web / phone can run on one of the user's linked computers, not only in the cloud. The composer's "Run in" sheet lists a **Machine** section: **Cloud** (selected by default) and one row per linked computer (Online, or Offline and disabled). The choice is per project and kept in memory; without a choice the browser's **Run new tasks on** default applies (`QaapRunNewTasksOnDefault`, per browser, unset = Cloud).

Protocol (`qaap-cloud-handoff-transfer-protocol.ts`), all optional so older peers keep working:

- `QaapHandoffSendToDeviceRequest.start?: { message }`: the first message of the new task, with the composed outbound text and its context. The whole send-to-device JSON body (`deviceId` included) is at most `QAAP_HANDOFF_SEND_TO_DEVICE_MAX_BODY_BYTES` = 90,000 UTF-8 bytes, under the 100 KB global JSON parser of the backends. Checked on the phone before anything is created (`qaapHandoffSendToDeviceBodyBytes`), and by the tenant with `bad_request`. A longer message is refused on the phone with a clear message.
- `QaapHandoffDeviceRequest.firstTurn?` and `QaapHandoffPendingDevice.firstTurn?`: the desktop runs the conversation's own first message. An older desktop ignores the flag and just continues.
- `QaapHandoffPendingDevice.deviceFailure.reason` may be `'declined'`.

Cloud (`qaap-handoff-conversation-service.ts`, `sendToDevice`): `start` is accepted only for a single-member family whose conversation has no messages; anything else is `bad_request`, and so is an empty or over-long message. The message is appended as a normal user message **without starting a turn** (visible at once, carried by the pulled document, kept if the desktop never answers). The request and the pending record carry `firstTurn: true` and `continuation: true`. If anything fails after the append, the message is removed again. The control plane (`qaap-handoff-conversation-endpoint.ts`) forwards `start` to the tenant. All the existing guards stay (browser session only, same site, JSON, owner, device online, rate limit).

Desktop (`qaap-device-handoff-service.ts`, `qaap-cloud-handoff-desktop-client.ts`): `pullFromCloud` takes the last user message off the local copy for a `firstTurn` request and returns it as `firstMessage`. After the family is acknowledged, `startFirstTurn` posts it once with `postUserMessage`. The turn uses the conversation's stored agent, model, effort, approval policy and tool approval rules, which the cloud copy already holds from the phone's choices, so nothing becomes more permissive. A failed start puts the message back on the conversation, and the conversation shows the normal error from the turn. The poller (`qaap-device-request-poller.ts`) keeps `firstTurn` as a boolean.

**Accept tasks from my other devices** (desktop switch, default on) is stored in the same SQLite store as the automatic handoff switch (`QaapAutoCloudHandoffSettingsStore`, key `acceptRemoteTasks`) and set through `PUT …/auto-settings { acceptRemoteTasks }`. A failed read of the stored switches fails closed: remote tasks are refused and automatic handoff stays off, and a write after a failed read throws instead of storing that fallback. When the switch is off, `QaapDeviceHandoffService.handleRequests` acknowledges every request with `{ ok: false, declined: true, error }` before cloning or writing anything. The cloud then restores the conversation with `deviceFailure.reason = 'declined'`, and the phone shows "<device> does not accept remote tasks". A declined first-turn task stays in the cloud with its message, unanswered; the user sends it again.

Web picker (`mobile-projects-sticky-composer-workspace-ui.ts`): the Machine section shows when `QaapCloudHandoffService.areDevicesAvailable()` and the list is not empty. The sheet calls `refreshDevices` when it opens and repaints when the list changes. A chosen computer that is offline or gone reads as Cloud on the pill, and at submit the phone shows a snackbar and keeps the draft (`takeComposerWorkspaceDeviceForSubmit` returns `'lost'`); it never runs somewhere else silently. Submit with a computer (`runOnDeviceId`): the conversation is created without a message, with `isolation: 'worktree'`, then `startOnDevice` posts `start`. A failure deletes the empty conversation, keeps the draft and shows the cloud's reason. Attachments and "Until done" are refused with a clear message.

Presence recovery: `refreshDevices` treats only `404` and `501` as "not available here" (the handoff is off) and stops polling. A network error, a `5xx`, a `401` or a bad answer keeps the last list and availability, so the 20 s poll asks again. (Before, any non-OK answer set availability to `false` for good.)

Settings → **Remote** (the section keeps the id `cloud-devices`; keywords: cloud, devices, handoff, remote, computer, phone, stored as the section's `query`; the settings search does not index custom sections yet). Desktop: the link card, the automatic handoff switch, the new "Accept tasks from my other devices" switch, and an "SSH servers" link row that opens Settings → Servers when that section is available. Web: linked computers with Online/Offline and Unlink, the "Run new tasks on" select, and link steps when none is linked (open Qaaq on the computer, Settings → Remote, Link).

## Task families

- A family is the root conversation plus every conversation whose `parentConversationId` chain leads to it. Side chats (`sideChatParent…`) are not members.
- **All or nothing.** Every move first runs the eligibility checks on every member (GitHub remote, secrets, size limits). If one fails, nothing moves and the error names the member.
- Running members are cancelled at the source and continued at the destination. Finished members travel as history.
- One request id and one epoch bump per member. A partial failure mid-transfer rolls back the members already moved, so a family is never split across sides.
- Applies to: manual Move to cloud, the automatic sleep handoff (mirror, arm and promote the whole family), bring back (manual and automatic), and Move to device.

## UI

- Web/phone: the "Move to <device>" pill in the composer rail; in Settings → **Remote**, the list of linked devices with online/offline state and Unlink.
- Desktop: Settings → **Remote** (link, automatic handoff toggle, accept-remote-tasks toggle, SSH servers link); a discreet toast "Moved here from the cloud" when a conversation arrives.

## Implementation notes

What the code does where the design above left room, in the order of the stages.

**Cloud (protocol, presence, mailbox)**

- `QaapHandoffLinkRecord.lastSeenAt` is written by every long poll (`touchSeen`); the device list (`GET /qaap/api/handoff/devices`) now carries `online` and `lastSeenAt`.
- The long poll (`GET /qaap/api/handoff/device-requests?wait=N`, N at most 25) is answered by the control plane itself from an in-memory mailbox (`QaapHandoffDeviceBroker`): it never wakes the tenant, so a desktop that stays online does not keep the tenant container running. A request is delivered once; if the desktop hangs up while the poll waits, what was handed over goes back to the mailbox. The mailbox does not survive a control-plane restart: the tenant's 2 minute timeout restores those conversations.
- `POST /qaap/api/handoff/conversations/:id/send-to-device` is the owner's browser session only: a bearer token (even a link token) is refused, a cross-site request is refused, the body must be JSON, and the device must be one of the owner's own devices that is online (someone else's device reads as not found). The control plane forwards it to the tenant (assertion purpose `handoff`), which checks and marks the family, and queues the requests it returns. The desktop's link token is never allowed on this route.
- The tenant marks every family member with `handoff.pendingDevice` (read-only meanwhile). A conversation born in the cloud gets a synthetic `{ state: 'cloud', epoch: 0 }` lease for that; a failed move restores it (`cloudBorn`). `kind: 'return'` members (they came from this desktop) go back through the normal export, which also clears the request; `kind: 'pull'` members are pulled (`POST …/pull`: a snapshot of the cloud worktree with the same filters and limits as a move, plus the conversation document) and finished by `POST …/device-ack`.
- Requests and acknowledgements carry the device id the control plane resolved from the link token (a header it sets itself, never copied from a request); the tenant accepts a pull or an ack only for the device the request was made for.
- A request nobody answers in 2 minutes is restored by the tenant's 10 s sweep: every member still waiting loses `pendingDevice` and gets `deviceFailure` (the phone toasts once); the cancelled turn is not resumed. A member the desktop already acknowledged stays moved, so the desktop only acknowledges after the whole family arrived.
- The 2 minute window is renewed by the desktop: from the moment it starts a family it sends `POST …/device-claim` for every member now and every 30 s until the family is settled. The cloud treats a family as one unit: the window is measured from the newest claim of any member, and when it runs out every member still waiting is restored together.
- A pulled conversation is created on the desktop read-only (`handoff.arriving`) and becomes writable only when the cloud's acknowledgement succeeded. If an acknowledgement fails or answers `stale_epoch` (the cloud already restored the request), the members the cloud confirmed go back to the cloud, the others are discarded (record, worktree and branch; the cloned repository stays), what was returned goes back too, and nothing stays writable on both sides. A copy left by a crash is settled with the cloud after 10 minutes (kept if the cloud recorded the move, thrown away otherwise), and a new pull replaces such a leftover instead of failing with `conflict`. A copy somebody wrote to or that is running is never discarded.
- A conversation that came from one desktop and is moved to ANOTHER is a pull (a snapshot of the cloud copy), not a return: the cloud remembers the desktop an import or mirror came from (`originDeviceId`). A pending conversation can be exported only by the desktop it waits for, and only as a return.
- A family of more than 24 members is refused as a whole (`family_ineligible`), never moved as a subset. Before anything moves, a member that must come back from this computer is checked to still be here and idle.
- The repository named by a manifest cannot be `.` or `..`, and the clone target must stay inside the user's workspace directory.
- Unlinking a device (from the desktop, the API or the page, or all at once) drops its mailbox and waiting poll; queued requests that expired are purged whenever something is queued.

**Desktop**

- `QaapDeviceRequestPoller` keeps the long poll open while the app runs, is linked and the computer is awake (paused on `suspend`); failures back off 5, 10, 20, 40, 60 s; "not linked" waits a minute. Requests are handled in the background so the next poll is never held up.
- `QaapDeviceHandoffService` takes one family at a time: members in order (bring-back or pull), then the acknowledgements, then the continuation messages. A failure throws away what was pulled, sends what was already returned back to the cloud, and tells the cloud so for the rest.
- A pulled conversation joins the project's one card: the repository is found by canonical path identity (`parseQaapWorkspaceRepoRoot`, any login segment) or by `origin` among the roots of existing conversations; only if there is none is it cloned into `<workspaces>/users/<login>/<owner>/<repo>` with this computer's own git credentials. The worktree comes from the GitHub base plus the snapshot bundle.
- The Electron main process lets the long poll carry `?wait=<seconds>` and nothing else in a query.

**Families**

- A family is the root plus every conversation whose `parentConversationId` chain reaches it (`collectQaapFamilyIds`; side chats are never members; at most 24 members).
- Manual move to cloud: every member is checked first (a member that cannot move is named, nothing moves); running members are stopped here and continue in the cloud with a message; a failure brings the members already moved back.
- Manual and automatic bring-back: members that are in the cloud are checked first (a running one blocks unless forced), come back in order, and a failure sends the ones already back to the cloud again. In the automatic return the family root drives it, after every member is adopted and idle.
- Automatic handoff: arming mirrors and arms every member (all or none, an unarmable member disarms the rest); the family stays armed while any member runs; a child that appears later joins or the family is disarmed; fencing and suspend stop the whole family, including a running member that was never mirrored. On the cloud, a promotion (activate or lease expiry) prepares every member's worktree first and switches all of them in one synchronous step, or none; only members that had a turn running when mirrored continue, and one push goes out.

**UI**

- Web/phone: the "Move to <device>" chip appears in the composer's action row only when a linked desktop is online and the conversation runs in the cloud (born there, or moved earlier); with several online desktops the chip names the one seen last and its click lists them all. While a request waits the chip reads "Moving to <device>…" and the composer is read-only.
- Settings → Remote exists on the web when the cloud answers the device list (even with zero computers); it lists the linked computers with Online/Offline and Unlink. On the desktop it is the link card as before, plus the switches described above.
- Toasts: "Moved to <device>" and "your computer did not take this task" on the phone, "<device> does not accept remote tasks" for a declined request, "Moved here from the cloud" on the desktop.

## Live remote control after the move (not built yet)

Phase 1 starts a task on a computer and then the phone only watches the conversation's state (`pendingDevice`, `movedToDevice`) and the rest of the conversation after the desktop has taken it. Still missing:

- **Phone sees the live transcript** of a task running on a computer: the desktop's turn output is not pushed to the cloud copy while it runs (the cloud copy is written at the hand-off and when it comes back).
- **Follow-up messages from the phone** to a task running on a computer: the composer is read-only while the lease is elsewhere.
- **Stop** from the phone: no request reaches the desktop; the stop is only possible from the desktop.
- Where each would hook in: transcript push from the desktop's agent stream (`qaap-agent-conversation-store-render2.ts`, `applyAgUiTranscriptEvent`) into a mirror on the cloud (`qaap-handoff-conversation-service.ts`, the mirror route); follow-ups through the send-to-device mailbox (`qaap-handoff-device-broker.ts`, a new request kind) and the desktop poller (`qaap-device-request-poller.ts`, `handleRequests`); stop through the same mailbox and `store.cancel` on the desktop (`qaap-device-handoff-service.ts`).
