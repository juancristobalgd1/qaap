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

## Task families

- A family is the root conversation plus every conversation whose `parentConversationId` chain leads to it. Side chats (`sideChatParent…`) are not members.
- **All or nothing.** Every move first runs the eligibility checks on every member (GitHub remote, secrets, size limits). If one fails, nothing moves and the error names the member.
- Running members are cancelled at the source and continued at the destination. Finished members travel as history.
- One request id and one epoch bump per member. A partial failure mid-transfer rolls back the members already moved, so a family is never split across sides.
- Applies to: manual Move to cloud, the automatic sleep handoff (mirror, arm and promote the whole family), bring back (manual and automatic), and Move to device.

## UI

- Web/phone: the "Move to <device>" pill in the composer rail; in Settings → **Cloud & devices**, the list of linked devices with online/offline state and Unlink.
- Desktop: Settings → **Cloud & devices** (link, automatic handoff toggle, this device's name); a discreet toast "Moved here from the cloud" when a conversation arrives.
