# Rehearsal on staging: keep serving after a deploy

Checks `QAAP_TENANT_KEEP_SERVING_AFTER_DEPLOY` ([Tenant backends after a deploy](qaap-vps-deployment.md#tenant-backends-after-a-deploy))
with two deploys in a row and a user connected. An ordinary staging deploy removes every staging tenant first, so it can
never show this: only `scripts/qaap-staging-keep-serving-check.sh` deploys the second image the way production does.

Staging is shared: check whose image it runs and warn before starting. Merging to `master` during the rehearsal deploys
staging too and ends it.

## Before

1. Build two images with the workflow **Qaap staging deploy** (`action: build`). **A** is this branch. **B** is the same
   branch plus one commit that is compiled into the image and touches no protocol file (a log text, for example). Build A
   first. An empty commit is not enough: a build that takes every layer from the cache keeps the old creation date and
   counts as a rollback. `first` compares both dates and refuses to start if B is not newer. That workflow also deploys what it builds, which does no harm here.
   Note both references (`ghcr.io/…:<sha>@sha256:…`).
2. Until the branch is in the VPS checkout, copy `qaap-staging-keep-serving-check.sh` and `qaap-staging-update.sh` from it to
   one private folder on the VPS, for example `/root/keep-serving/`. Run them from there; they work on `/opt/qaap-staging`.
3. Note the image staging runs now: `cat /opt/qaap-staging/.current-image`.

Below, `check` is `bash /root/keep-serving/qaap-staging-keep-serving-check.sh`.

## Steps

| # | Do | Expect |
|---|---|---|
| 1 | `check first <A> <B>` | Both flags at `1` in the control plane. No tenant backends yet. |
| 2 | Open `https://staging.<host>` on a sandbox project **without a remote** (a turn may open a pull request). In a terminal: `while true; do date; sleep 1; done`. Send an agent a turn of several minutes. `check status` | One backend: build A, with a `spec=` hash. |
| 3 | `check second <A> <B>`, with the page in view | The page reconnects by itself, without reloading. The log says `keeps serving its previous image` and `backend wake … action=kept`: write down its milliseconds. The backend has the **same start time** and build A; the control plane has build B. |
| 4 | Look at the page | The terminal goes on counting, without a restart. The turn goes on and ends with its full text. The update button is in the sidebar. |
| 5 | Turn still running: leave the tab, come back, press **Reload** in "Qaap was updated". Then **Cancel** | It asks about the running turn, and names terminals and previews. After Cancel nothing changed: same start time, turn alive. |
| 6 | Turn finished: type in a file without saving (auto save off), then update from the sidebar button or from Reload | "Updating…", then one reload, and no "Leave site?". The page offers the unsaved text. `check status`: build B, `action=created`. The terminal is gone: expected. |
| 7 | Rollback: `check rollback <A>`, page open | `action=created`, build A: a rollback never keeps the withdrawn build. |
| 8 | Frozen backend: `check first <A> <B>`, open the page, close it, then freeze the backend: `docker -H unix:///run/user/1000/docker.sock pause <name shown by status>`. `check second <A> <B>`, wait 3 minutes with the page closed | `backend refresh … refreshed … restored=paused`: replaced before anybody came back. |
| 9 | The limit: `QAAP_CHECK_LIMIT_MINUTES=10 check first <A> <B>`, open the page and leave the **Work Hub in front**, idle, with a terminal open. `check second <A> <B>`, touch nothing for 20 minutes. Then the same with a turn of 20 minutes running | Kept at first. Between minutes 10 and 16, `backend refresh … refreshed`, and the page reloads by itself. With the turn: `skipped busy` until it ends, then refreshed. |

The rehearsal fails if the page reloads by itself in step 3, if the terminal or the turn stops before step 6, if
`action=created` appears in step 3, or if any request in the browser's network panel answers 5xx after the reconnect. The
second deploy itself does cut the page for as long as the staging control plane takes to start (staging has no
blue-green handoff): that is not part of this check.

The Work Hub keeps an event stream open all the time, and the first version of this change never reached its limit because
of it: that is what step 9 checks on a real page.

## Scenarios the review found missing (point 6)

Each one needs its own check; none is covered by steps 1 to 9.

| # | Do | Expect |
|---|---|---|
| 10 | Blue-green handover: deploy while a kept backend is serving, with the new control plane taking the traffic over | Not testable on staging, which has no blue-green handover. Test it with two control planes on one host before enabling in production. |
| 11 | Deploy an image B that changes a file of the channel (for example a protocol field): the same as step 2, with B | `action=created` at once: a changed fingerprint is never kept. |
| 12 | A PR autofix waiting for CI on a tenant (unattended), limit shortened with `QAAP_TENANT_KEEP_SERVING_MAX_MS` and `QAAP_TENANT_KEEP_SERVING_ABSOLUTE_MS` | Overdue backend is refreshed although the loop is unattended; with no turn running. |
| 13 | A mute backend: a build B where `/qaap/api/busy` hangs (fault switch) | Three refresh checks say `unanswered`, the fourth refreshes it; a user visit recreates it at once. |
| 14 | Docker errors during a refresh: remove the image of B for one run | One tenant backs off (5 min, doubling); the other tenants still refresh; after the cooldown one trial runs. |
| 15 | A sandboxed turn across the deploy: a task whose sandbox runs image A when B is served | The turn finishes on A; the sandbox is replaced only when no task runs; a new sandbox after that runs B. |
| 16 | A public preview open across the deploy | Preview keeps answering until the backend is replaced; then it reloads with the page. |
| 17 | Two tabs of the same user, one kept | The second tab reaches the kept backend; "Update now" from one tab is seen by the other. |
| 18 | `docker kill` of a kept backend (restart policy on failure) and a control-plane restart | The backend comes back on A; `staleImageSince` survives the restart; the refresher then replaces it. |
| 19 | Five tenants kept at once | Memory and disk stay within the limits below; refreshes run one at a time. |
| 20 | **Separate the two clocks.** Keep image A serving after deploying B. Over the next 12 h, keep the backend busy with ordinary requests and successive agent turns that finish or are replaced; do not make one turn last 12 h. With the default `QAAP_MAX_TURN_MINUTES=180`, start a fresh turn less than 3 h before the 12 h image-age cap (for example at 11 h 55 min), and keep it active when the cap is crossed. Watch `staleImageSince`/the first-kept log for image age and the turn's own start time in the conversation status. | At 12 h of **stale image age**, the refresh takes the capped path even though `/busy` reports the fresh turn, logs `cutting 1 agent turn(s)`, and replaces A with B. After the restarted backend restores persisted conversation state, that turn is auto-resumed (at most twice) and can finish; its `restartResumeCount` increases. The per-turn 180 min guard remains in force: a turn already past 180 min is not auto-resumed and is finalized by the startup sweep. |

## Numeric criteria (proposal, to be confirmed by the owner)

For step 20, use the same staging procedure as steps 1–3 to establish image A, deploy B, and preserve the A backend. Maintain the busy condition through the kept window with ordinary traffic and turns that stay below their individual `QAAP_MAX_TURN_MINUTES` limit; create the final active turn shortly before the stale-image cap so it is recent at replacement. This is a long-running rehearsal: the default absolute image-age cap is 12 h. Confirm the cap log, replacement with B, persisted conversation recovery, and completed resumed turn. A single 13 h turn is not a valid setup because the default watchdog ends it at 180 min before the image-age cap is reached.

To turn it on (all of these, over two deploys in a row):
- reconnect to a kept backend: time to first answer p95 under 1 s (cold start is 10 to 19 s);
- no 5xx in the browser network panel after a reconnect; no tab reloads by itself before step 6;
- every turn that a replacement cut is resumed (two at most); no turn lost;
- with five tenants kept: free disk above 6 GB on the host before each step, and the host memory under 80 %;
- 24 h with keep-serving on: the number of backend containers returns to the number of active tenants (no leak).

To turn it off (any one):
- more than 1 % of requests answer 5xx during the kept window;
- a turn is lost without being resumed;
- a backend is kept for more than 12 h;
- the circuit stays open for more than 30 min;
- free disk below 6 GB or host memory above 90 %.

## After

`check restore` removes the flags (only the ones it added), deploys the image production runs now, with clean tenants, and
fails if the flag is still on. If `first` fails it takes the flags out of the files itself; run `restore` all the same.
Then delete the private folder, and confirm that `/opt/qaap-staging/.current-image` is
production's image. Production's `.env` is never touched.
