# Remote live control: phone → computer (phase 2)

Status: built; the staging run of section 7 is pending. Follow-up to [`qaap-move-to-device-handoff.md`](qaap-move-to-device-handoff.md) (phase 1: a task started or moved from the phone runs on a linked computer) and [`qaap-auto-cloud-handoff.md`](qaap-auto-cloud-handoff.md).

Goal: from the phone, for a task the phone sent to a computer, **see its progress, send follow-ups, stop it**. Words used below: **CP** = control plane, **tenant** = the user's backend container, **PC** = the linked desktop app.

## 0. Decisions in one table

| Topic | Decision |
|---|---|
| Lease | Unchanged. The PC stays the only writer (`state: 'local'`); the cloud copy is a **view**. The phone never writes to the cloud copy, it sends commands to the PC. |
| Which conversations | Only those the phone sent to this computer. Both sides must agree: cloud `handoff.movedToDevice` and PC `remoteControl` marker. No other local conversation is ever uploaded or controllable. |
| PC → cloud | One new route, `POST …/:id/device-live`: **changed messages whole, by id**, trimmed and redacted, plus an ordered `[id, revision]` list so the tenant can say what it misses. No event deltas, no git snapshot. |
| Rate | 1.5 s while the phone is watching; otherwise only when a turn starts, waits for an answer, or ends. |
| Phone → PC | `POST …/:id/remote-command`, a request that the CP **holds open up to 20 s** until the PC answers. The composer clears only on a confirmed answer. No outbox, nothing stored, so a stale follow-up cannot run later. |
| Commands | `message`, `stop`. Plus `watch`, a TTL flag and not a command. |
| Approvals / agent questions | **Out** of this PR. The phone shows "waiting for an answer on <PC>". Stop still works. |
| Switch | No new switch. "Accept tasks from my other devices" (default on) also governs messages, stop and live view. Its text says so. |
| Kill switch | `QAAP_REMOTE_CONTROL=0` on the CP. Default on when the handoff is on. |

Rejected: re-uploading the mirror (git snapshot + whole document every time, creates a worktree lifecycle, hides the conversation); forwarding AG-UI events (needs gap recovery and exact ordering, and the cloud would need the run bookkeeping); storing commands in the tenant (an expiry and a cleanup problem, and tenant code could forge them).

## 1. PC → cloud live transcript

### 1.1 Wire

`POST /qaap/api/handoff/conversations/:id/device-live` (link token). Framed body (`application/x-qaap-handoff`, `encodeQaapHandoffFrame(header, Buffer.alloc(0))`), **not** `application/json`: a global `express.json()` with a 100 KB limit runs before our routes and answers 413. At most `QAAP_REMOTE_LIVE_MAX_BYTES` = 2 MiB.

```ts
export interface QaapRemoteLiveHeader {
    readonly epoch: number;
    /** Strictly increasing per conversation: max(Date.now(), last + 1). */
    readonly seq: number;
    /** Every message id in order (newest 5000) with an 8-hex revision of what the PC would send. */
    readonly order: ReadonlyArray<readonly [id: string, revision: string]>;
    /** Changed messages only. */
    readonly messages: readonly QaapHandoffMessageDocument[];
    readonly state: QaapRemoteLiveState;
}
export interface QaapRemoteLiveState {
    readonly running: boolean;
    /** The turn is parked on a person: an approval, a question or a secret. */
    readonly waiting?: boolean;
    readonly title: string;
    readonly updatedAt: number;
    readonly turnStartedAt?: number;
    readonly activityLabel?: string;       // at most 200 characters
    readonly queuedCount?: number;
    /** The PC switch was turned off: the view stops here. */
    readonly off?: boolean;
}
export interface QaapRemoteLiveResponse { readonly ok: true; readonly missing: readonly string[] }
```

### 1.2 Publisher (PC)

- Subscribes to `store.onDidChange`. For a conversation that passes `isControllableHere` (§3.3) it schedules a push. One push in flight per conversation; changes during it coalesce into the next one.
- **Watched** (a `watch` that has not expired): at most one push every 1.5 s, first one immediate, plus a state re-check every 5 s (an approval prompt may not fire a store event).
- **Not watched**: push only when `running`, `waiting` or `off` changes. A turn end is always pushed, and retried until it succeeds.
- After a command is applied: push at once.
- Keeps `acked: Map<messageId, revision>` in memory. Sends messages whose revision differs, in order, until 1 MiB of JSON; the rest go in the next push, straight away. Only a 200 records revisions as acked. Ids in `missing` are removed from `acked`, and another push follows. A restart therefore needs no saved state: it sends `order`, and the tenant asks for the gaps.
- `epoch` and eligibility are read from the store right before sending.
- Failures: network or 5xx → 5, 10, 20, 40, 60 s. `404` or `stale_epoch` → stop for this conversation until its handoff changes. `401` → stop until linked again.
- On start: one push per controllable conversation with `updatedAt > remoteControl.lastPushedAt`.

### 1.3 Size and secrets

What travels **today** with a manual move, a mirror, a pull and an export: whole messages, including tool arguments and tool output. Only `taskId`, `runActive`, `attachments` are dropped (`MACHINE_LOCAL_MESSAGE_FIELDS`). The deny-list (`.env*`, keys…) filters **files in the git snapshot, not text in the transcript**. So `cat .env` output already reaches the cloud in those flows. Live view must not make that worse by being continuous, so it filters more than they do.

`toQaapRemoteLiveMessage(message)`:

1. Keep only `id, role, content, createdAt, clientMessageId, traceEvents, segments, turnVerdict, runUserMessageId, runFinishedAt, error, turnAgentId, turnAgentModel, executionLocation`. **Never `contextPreamble`.**
2. For every tool `args` / `result` and thought / thinking text: take the first 16 KB, redact, cut to 8 KB, append `\n[… cut; the full text is on your computer]` if anything was cut. `content` and `assistant_text`: the same with 128 KB in, 64 KB out.
3. Redaction is `redactQaapSecrets` (`src/common/qaap-secret-redaction.ts`), plus one local rule: a `-----BEGIN … PRIVATE KEY-----` with no END is redacted to the end of the text (the cut can remove the END).
4. If the message is still over 256 KB, empty the `result` of the oldest tool events, one by one, until it fits.
5. Revision = first 8 hex of the SHA-256 of the resulting JSON.

Redaction is best effort (a `.env` line `STRIPE=abc` is not a known shape). The Settings text says that what the agent prints is shown on the user's other devices.

### 1.4 Tenant

`receiveLive(caller, id, header, deviceId)` in `QaapHandoffConversationService`:

- `requireOwned`; then all of: `handoff.state === 'local'`, `!pendingDevice`, `movedToDevice.deviceId === deviceId`, `epoch === handoff.epoch`, `seq > handoff.live?.seq`. Otherwise `stale_epoch`.
- Validates each message with the checks of `parseDocument`, through `toStoredMessage(message, 'local')`, then **again** keeps only the field list of §1.3 (the tenant does not trust the PC either).
- New list = `order.map(id => incoming ?? existing)`, unknown ids skipped. Ids absent from `order` disappear (a rewind on the PC). An empty `order` is `bad_request` when the copy has messages.
- `missing` = ids it has no message for, plus ids among the last 30 of `order` whose revision differs from the one it holds. Revisions live in an in-memory `Map<conversationId, Map<id, revision>>`; a mirror upload for the conversation deletes its entry, so a late mirror cannot leave an old last message in place.
- Writes `handoff.live = { ...state, seq, at }`. **`conversation.status` stays `idle`.** Writing `streaming` would make `isBusy` true, block a mirror, and make a tenant restart *resume the turn in the cloud*: two agents on one task.
- Store method `applyRemoteLive(id, next, changedMessages)`: sets the row, `void persist()` (debounced, not `flushPersist`), fires one `message` event per changed message and one new `remote_live` event. It never fires `updated`, so the services that react to `updated` (task PR, visual capture, PR watch) do not run on a view. Same reasoning as `secret_pending`.

```ts
| { readonly type: 'remote_live'; readonly conversationId: string; readonly cwd: string;
    readonly live: QaapRemoteLiveView; readonly title: string; readonly updatedAt: number; readonly messageCount: number;
    readonly lastMessagePreview?: string; readonly lastMessageRole?: QaapAgentMessageRole }
```

`QaapRemoteLiveView` = `QaapRemoteLiveState & { seq; at }`. `toConversationSummary` copies `handoff.live`, and `buildConversationSummaryStamp` includes `handoff.live.seq`.

### 1.5 How the phone shows it

Existing WebSocket / SSE and thread store. `message` events already replace by id. The client derives the status in one helper, `applyQaapRemoteLiveStatus(value)`: when `handoff.state === 'local' && handoff.movedToDevice && handoff.live?.running`, `status` becomes `'streaming'`, else the value is returned as is. Called in `QaapThreadStore.upsertSummary` and in `getConversation` (and its paginated variant). The rest of the UI then draws a running task as usual.

`watch`: while the transcript is open, the page visible and the PC online, the phone posts `kind: 'watch'` at once and every 20 s. TTL 75 s.

### 1.6 PC offline

Presence is the existing `online` flag (60 s). When the phone's 20 s device poll sees the PC go offline it sets `live.running = false` on those summaries locally (the spinner stops) and the status line says "offline, last update <time>". The transcript stays readable. When the PC is back, its next push repairs everything. The cloud never takes the task over because of this; only the automatic handoff can, with its own rules.

### 1.7 With the automatic handoff


- a mirror of a conversation that has `movedToDevice` keeps `movedToDevice` and `live`, stays visible, and fires `updated`;
- a promotion keeps `movedToDevice` and drops `live`. The phone then sees an ordinary cloud conversation and writes to it directly;
- the automatic return exports with `...withoutPending`, so `movedToDevice` survives and control resumes. The PC marker is a top-level field, not part of `handoff`, because `markInCloud`, `resumeLocally` and `bringBackOne` rebuild `handoff`.

A manual "Move to cloud" from the PC creates a fresh cloud lease with no `movedToDevice`; a later manual "Bring back" does not grant control again.

## 2. Phone → PC commands

### 2.1 Flow

```
phone                      CP                                   tenant                    PC
 POST remote-command ───▶  session + same-origin + JSON
                           owner, device online, capability
                           POST …/remote-authorize ───────────▶ owner? lease? → { deviceId, epoch }
                           builds the command ITSELF from the browser body
                           mailbox ◀──────────────── long poll ─────────────────────────── waiting
                           commands ─────────────────────────────────────────────────────▶ own checks, run
                           settle   ◀── POST /handoff/device-results { results } ───────── outcome
 ◀── 200 { outcome }                                            ◀── device-live (the new message, running)
```

The tenant answers only "may this login control this conversation, on which device, at which epoch". It never supplies command content. The user's text reaches the tenant only when the PC publishes it back.

### 2.2 Wire

Phone (browser session): `POST /qaap/api/handoff/conversations/:id/remote-command`, JSON
`{ commandId: uuid, kind: 'message' | 'stop' | 'watch', message?: string }`. `message`: 1–32,000 characters and at most 90,000 bytes of JSON body (the 100 KB parser). Checked on the phone with a clear message.

Tenant (assertion purpose `handoff`, only the CP calls it): `POST …/:id/remote-authorize` `{}` → `{ deviceId, epoch }`, or `not_found` / `stale_epoch`.

Poll: `GET /qaap/api/handoff/device-requests?wait=25&remote=1` →
`{ requests, remote?: 1, commands?: QaapRemoteCommand[], watch?: { conversationId, epoch, ttlMs }[] }`.

```ts
export interface QaapRemoteCommand {
    readonly id: string;              // the phone's commandId
    readonly seq: number;             // per device, increasing, set by the CP
    readonly conversationId: string;
    readonly epoch: number;
    readonly kind: 'message' | 'stop';
    readonly message?: string;
    readonly expiresInMs: number;     // remaining life when this answer was written
}
```

Results (link token, served by the CP, never forwarded): `POST /qaap/api/handoff/device-results`
`{ results: { id, outcome: 'accepted' | 'stopped' | 'refused', reason? }[] }` → 204. `reason`: `declined`, `not_here`, `stale_epoch`, `moving`, `expired`, `not_controllable`, `rate_limited`, `failed`.

Answer to the phone:

| HTTP | Meaning | Phone |
|---|---|---|
| 200 `{ outcome: 'accepted' \| 'stopped' }` | done on the PC | clear the draft |
| 200 `{ outcome: 'refused', reason }` | the PC said no | keep the draft, say why |
| 202 `{ outcome: 'unconfirmed' }` | delivered, no answer in 20 s | keep the draft and its `commandId`; "Sent, not confirmed yet"; if a user message with that `clientMessageId` appears, clear the draft |
| 409 `device_offline` | never delivered, withdrawn | keep the draft |
| 409 `device_outdated` | no `remote=1` | keep the draft, "Update Qaaq on <PC>" |
| 409 `stale_epoch` / 404 | moved or gone | refresh the conversation |
| 429 `busy` | 5 unsettled commands on the device, or the rate limit | keep the draft |

### 2.3 Mailbox rules (`QaapHandoffDeviceBroker`)

- `submit(login, deviceId, command) → Promise<settled | 'undelivered' | 'unconfirmed'>`. Life 30 s; the caller waits 20 s. At 20 s, or when the phone disconnects: a command never delivered is removed; a delivered one stays until it is settled or 30 s old.
- **Idempotent by `commandId`** (scoped to login + device). In flight: same promise. Settled: same answer for 5 minutes. Same id with other content: `bad_request`.
- **At least once.** `take` returns every unsettled command never delivered, or delivered more than 5 s ago, sorted by `seq`. (A lost answer makes the PC's poll fail, back off 5 s, and poll again.) The PC removes duplicates.
- `watch` is a map, not a queue. It wakes the waiting poll only when the conversation was not watched; a renewal rides on the next answer.
- `requests` keep today's behaviour (delivered once, put back on hang-up).
- Capability per device in memory, refreshed by each poll. A CP restart loses at most 30 s of commands (the phone gets a network error and keeps its draft) and learns the capability again on the next poll.
- `forget` / `forgetAll` settle everything as `undelivered` and clear watches and capability.

### 2.4 The PC runs a command

`QaapRemoteControlService.handleCommands(commands, pollStartedAt)`:

1. If `Date.now() - pollStartedAt > 45_000`, the answer sat through a sleep: ignore the batch and report nothing. A poll never legitimately takes that long. Deadline = now + `expiresInMs`.
2. One promise chain per conversation, in `seq` order. A bounded map (200) of `id → result` answers duplicates without running them.
3. Right before running: deadline, then the checks of §3.3.
4. `message` → `store.postUserMessage(id, text, …no overrides…, { clientMessageId: 'remote-' + commandId, ignoreMentionRouting: true })` with the default `queue` delivery. `clientMessageId` is saved with the message, so a duplicate after a restart is still dropped. No agent, model, effort, approval, attachment, plugin or mode from the phone. `interactiveQuestions` stays unset: nobody is at the PC to answer a dialog, so the agent asks in text.
5. `stop` → `store.cancel(id)`: session-wide, cascades to delegated helpers, pauses the queue, no-op when idle. It means "stop whatever runs now".
6. Report results at once (3 tries: 0, 1, 3 s), then publish live.

### 2.5 Races

| Race | Result |
|---|---|
| Move to cloud or bring back in progress | lease not `local` → `moving` |
| Moved and returned meanwhile | epoch differs → `stale_epoch` |
| Lid closes after delivery | the 45 s check or the deadline drops it; the phone gets 202, then the promoted cloud conversation, which is writable |
| Unlink | link token dead, mailbox dropped, phone shows "no longer linked" |
| Turn ends while a message travels | posted as a new turn: what the user wants |
| Two phones | order is the CP's `seq` |
| Stop, then message | same chain, in order; a message after a Stop starts a turn |

## 3. Threat model

### 3.1 Threats

| Threat | What stops it | What is left |
|---|---|---|
| **Stolen browser session** | session cookie only; rate limits; security log; toast on the PC; the PC switch | The thief can steer tasks already sent to the PC, and with phase 1 can start new ones. Same power as today, now interactive. |
| **CSRF** | `Sec-Fetch-Site: same-origin`, or an `Origin` equal to the public origin when absent; neither → refused. JSON only. Any bearer refused. | — |
| **Malicious tenant code** | the CP takes text and kind from the browser only; `remote-authorize` returns just an id and an epoch, and the CP checks the id against the login's devices; the PC needs its own marker and epoch. Tenant code has no session cookie (`forwardHttp` strips Qaap cookies) and no link token | It can show the user a false transcript. It can alter a conversation document **before** it is pulled (phase 1), including its approval policy: §3.4. |
| **Another user's device** | mailbox key = login + device id from the link token; the tenant checks `movedToDevice.deviceId` | — |
| **Replay** | `commandId` saved as `clientMessageId`, result cache, epoch, 30 s life, 45 s poll check | — |
| **Prompt injection in a repo** | cannot produce a command; can only influence the running turn, as today | Injected output may trick the person into sending a message. |
| **Malicious PC** | ownership, device, epoch, size, field list; the transcript renderer already sanitizes | Garbage in the user's own view. |

### 3.2 The CP checks by itself

Handoff enabled and `QAAP_REMOTE_CONTROL` not `0`; no bearer; same origin; JSON; session; limits per login (messages and stops 20/min, watch 30/min); id patterns; message size; device in `links.list(login)`, online, capable. It logs `handoff_remote_command { userLogin, deviceId, conversationId, kind, commandId }`, never the text.

### 3.3 The PC checks by itself, without trusting the cloud

`isControllableHere(conv, epoch?)`: "Accept tasks from my other devices" read fresh from the store (a failed read means off); the conversation exists here; `remoteControl` is set; `handoff.state === 'local'` and not `arriving`; the epoch is equal when given.
For a message also: a string of 1–32,000 characters after trim; at most 10 per minute per conversation; the conversation's agent is not `shell` (its messages are commands for a shell); mention routing off, so `@shell …` is plain text.

### 3.4 Permissions of remote turns

A remote message runs with the settings the conversation already has on the PC. Those came from the cloud document when it was pulled (phase 1), and a conversation without `autoApprove: false` runs tools without asking. This PR adds no new permission and cannot raise one. The owner decided (2026-12-22) that these tasks keep the permission chosen on the phone; the PC does not cap them.

### 3.5 The switch

One switch. Remote control only reaches tasks that arrived through this same switch, and two switches would allow a confusing state (a task arrives and cannot be stopped). Off means: new requests declined; messages and stops refused with `declined`; one last push with `state.off = true`. The task keeps running on the PC. New text: "Accept tasks from my other devices. They can start tasks here, follow what those tasks print, send them messages and stop them."

## 4. Compatibility

| PC | Cloud | Behaviour |
|---|---|---|
| old | new | The poll has no `remote=1`: the device lists `remoteControl: false`; the phone keeps the read-only view, "Update Qaaq on <PC>…". No command is ever queued. |
| new | old | The extra query is ignored; the answer has no `remote: 1`, so the PC never calls the two new routes. |
| new | `QAAP_REMOTE_CONTROL=0` | Same as an old cloud. |
| new | new, open tab with old JavaScript | The tab ignores `remote_live`; still gets `message` events; composer read-only. |

Tasks moved before the update have no PC marker: `not_controllable`, "Continue it on <PC>".

## 5. UI

### Phone

`resolveQaapRemoteControlUiState(handoff, devices)` → `undefined` (not such a conversation) or `{ mode, deviceName?, lastUpdateAt?, waiting? }`:

| mode | Status line (existing banner slot) | Composer |
|---|---|---|
| `live` | "Running on {PC}" or "On {PC}"; when `waiting`: "Waiting for an answer on {PC}. Open Qaaq there." | writable. Placeholder "Message {PC}…". Agent, model, approvals and attachments inert. Send and Stop active. |
| `offline` | "{PC} is offline. Last update {time}." | read-only, draft kept |
| `outdated` | "Update Qaaq on {PC} to control this task from here." | read-only |
| `off` | "{PC} does not accept remote control." | read-only |
| `unlinked` | "This computer is no longer linked." | read-only |

- Send: text stays in the box, disabled, with a spinner on Send, until the answer. `accepted` → clear. Anything else → enabled again with the text, and one snackbar.
- Stop: the existing Stop button, through the remote command and the existing `qaapStopAck` ("Stopping…").
- Attachments present: refused with "Files cannot be sent to a computer yet."
- No Queue / Parallel / Interrupt menu: a remote message is always queued.

### PC

Toast "Message from your other device" once per message (`remoteControl.lastMessageAt`, the `noteDeviceOutcome` pattern). The message then shows as a normal user message. Settings → Remote carries the new text.

## 7. Staging E2E

Setup: the branch image on staging, `QAAP_CLOUD_HANDOFF=1`; a desktop build of the branch with its own user-data folder and `QAAP_CLOUD_URL` = staging, linked; a phone-width browser signed in as the same user; a sandbox GitHub repository.

1. **Start and watch.** Phone: "Run in <PC>", "count to 20 with `sleep 2` between lines, then write notes.md". Running state within 5 s; new output at most 4 s behind the PC; the end state arrives.
2. **Follow-up while running**, then **when idle.** Each appears exactly once on both sides. The PC shows the toast.
3. **Stop** a long command: the process is gone on the PC (`ps`), the phone shows stopped within 5 s.
4. **Phone closed.** Close the tab, let the turn end, reopen: complete transcript. During the closed time the CP log has no `device-live` except start and end.
5. **Offline.** Cut the PC's network. In at most 80 s the phone says offline and the composer is locked. A send in the first seconds keeps its draft and is **never** run after the network returns; wait 3 minutes to be sure.
6. **Sleep.** Suspend the PC right after sending; wake it after 5 minutes: the message did not run.
7. **Automatic handoff on.** Close the lid mid-turn: the same row on the phone continues in the cloud and is writable. Open the lid: it returns, and a new remote message works.
8. **Switch off** mid-task: phone shows "does not accept remote control"; a direct `fetch` is `declined`; the task keeps running.
9. **Unlink** from the phone: locked composer; the PC stops pushing (401 once).
10. **Move to cloud** from the PC while a message is in flight: refused or run on exactly one side, never both.
11. **Refusals by hand.** `remote-command` with a link token, from another origin, and for another account's conversation: all refused.
12. **Secrets.** The agent prints a fake `ghp_…` and a fake PEM: both redacted on the phone.
13. **Compatibility.** The previous desktop release against this cloud: read-only with "Update Qaaq". This desktop against production: no `device-live` calls.
14. **CP restart** during a send: the draft is kept; control works again within 30 s.
15. **Two PCs linked**: messages reach only the one that has the task.
