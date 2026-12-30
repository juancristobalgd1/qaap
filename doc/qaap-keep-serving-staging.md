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

## After

`check restore` removes the flags (only the ones it added), deploys the image production runs now, with clean tenants, and
fails if the flag is still on. If `first` fails it takes the flags out of the files itself; run `restore` all the same.
Then delete the private folder, and confirm that `/opt/qaap-staging/.current-image` is
production's image. Production's `.env` is never touched.
