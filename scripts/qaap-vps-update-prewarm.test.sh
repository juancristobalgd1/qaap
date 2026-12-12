#!/usr/bin/env bash
# Docker-free tests for the updater's real active-color selector and switch dispatcher.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BLUE_ID="$(printf '%064d' 1)"
GREEN_ID="$(printf '%064d' 2)"
MOCK_BLUE_ID="$BLUE_ID"
MOCK_GREEN_ID=''
MOCK_BLUE_STATUS=0
MOCK_GREEN_STATUS=0
MOCK_PARTIAL=0
MOCK_UP_STATUS=0
UP_COUNT=0
docker() {
    case "$*" in
        'compose --profile green ps -q --status running theia')
            [[ -z "$MOCK_BLUE_ID" ]] || printf '%s\n' "$MOCK_BLUE_ID"
            (( MOCK_PARTIAL == 0 )) || { printf 'partial-output\n'; return 1; }
            return "$MOCK_BLUE_STATUS" ;;
        'compose --profile green ps -q --status running theia-green')
            [[ -z "$MOCK_GREEN_ID" ]] || printf '%s\n' "$MOCK_GREEN_ID"
            return "$MOCK_GREEN_STATUS" ;;
        'compose config --services') printf 'theia\ncaddy\n' ;;
        'compose up -d --no-build'|'compose up -d')
            UP_COUNT=$((UP_COUNT + 1))
            return "$MOCK_UP_STATUS" ;;
        *) echo "unexpected docker mock call: $*" >&2; return 90 ;;
    esac
}
export QAAP_VPS_UPDATE_TEST_SOURCE_ONLY=1
source "$ROOT/scripts/qaap-vps-update.sh"
unset QAAP_VPS_UPDATE_TEST_SOURCE_ONLY

select_active_theia
[[ "$ACTIVE_SERVICE" == theia && "$ACTIVE_ID" == "$BLUE_ID" ]]
MOCK_BLUE_ID=''; MOCK_GREEN_ID="$GREEN_ID"
select_active_theia
[[ "$ACTIVE_SERVICE" == theia-green && "$ACTIVE_ID" == "$GREEN_ID" ]]
MOCK_BLUE_ID="$BLUE_ID"
if select_active_theia; then echo 'ambiguous active colors were accepted' >&2; exit 1; fi
MOCK_GREEN_ID=''
MOCK_BLUE_STATUS=1
if select_active_theia; then echo 'docker rc 1 was treated as an empty inventory' >&2; exit 1; else [[ $? != 1 ]]; fi
MOCK_BLUE_STATUS=0
MOCK_GREEN_STATUS=23
if select_active_theia; then echo 'green query failure after blue was ignored' >&2; exit 1; else [[ $? == 23 ]]; fi
MOCK_GREEN_STATUS=0
MOCK_PARTIAL=1
if select_active_theia; then echo 'partial inventory was accepted' >&2; exit 1; else [[ $? != 1 ]]; fi
MOCK_PARTIAL=0

eval "$(declare -f wait_tenant_image_prefetch | sed '1s/wait_tenant_image_prefetch/wait_tenant_image_prefetch_real/')"
WAIT_COUNT=0 PRELOAD_COUNT=0 DRAIN_COUNT=0 SAMPLER_COUNT=0 END_ID=''
wait_tenant_image_prefetch() { WAIT_COUNT=$((WAIT_COUNT + 1)); wait_tenant_image_prefetch_real; }
preload_tenant_image_before_switch() { PRELOAD_COUNT=$((PRELOAD_COUNT + 1)); }
drain_agent_turns() { DRAIN_COUNT=$((DRAIN_COUNT + 1)); }
start_switch_samplers() { SAMPLER_COUNT=$((SAMPLER_COUNT + 1)); }
end_drain_after_switch() { END_ID="$ACTIVE_ID"; }
switch_public_host() { printf 'qaap.example.test'; }
QAAP_PREWARM_PLAN=switch IMAGE_REF='ghcr.io/qaap/theia@sha256:abc' BEFORE=bbbbbbbbbbbb
QAAP_PREWARM_IDLE_SERVICE=theia-green ACTIVE_SERVICE=theia ACTIVE_ID="$BLUE_ID"
qaap_prewarm_run() {
    [[ "$1" == "$BLUE_ID" && "$2" == "$IMAGE_REF" && "$3" == "$BEFORE" && "$4" == qaap.example.test ]]
    QAAP_PREWARM_NEW_ID="$GREEN_ID"
}
DRAIN_ACTIVE=1
dispatch_theia_switch
[[ "$ACTIVE_ID" == "$GREEN_ID" && "$ACTIVE_SERVICE" == theia-green && "$DRAIN_ACTIVE" == 0 ]]
[[ "$UP_COUNT" == 0 && "$DRAIN_COUNT" == 0 && "$SAMPLER_COUNT" == 1 ]]

QAAP_PREWARM_IDLE_SERVICE=theia ACTIVE_SERVICE=theia-green ACTIVE_ID="$GREEN_ID"
qaap_prewarm_run() {
    [[ "$1" == "$GREEN_ID" && "$2" == "$IMAGE_REF" && "$4" == qaap.example.test ]]
    QAAP_PREWARM_NEW_ID="$BLUE_ID"
}
dispatch_theia_switch
[[ "$ACTIVE_ID" == "$BLUE_ID" && "$ACTIVE_SERVICE" == theia && "$DRAIN_COUNT" == 0 ]]
ACTIVE_ID="$GREEN_ID"
qaap_prewarm_run() { return 1; }
if dispatch_theia_switch; then echo 'failed handoff was ignored' >&2; exit 1; fi
[[ "$ACTIVE_ID" == "$GREEN_ID" && "$UP_COUNT" == 0 && "$DRAIN_COUNT" == 0 ]]

# Bootstrap and serial deployment must reselect the real container before releasing drain.
MOCK_BLUE_ID="$BLUE_ID" MOCK_GREEN_ID=''
QAAP_PREWARM_PLAN=bootstrap ACTIVE_SERVICE=theia ACTIVE_ID="$BLUE_ID" QAAP_PREWARM_LOCK=/tmp/writer.lock
MOCK_BLUE_ID="$GREEN_ID"
BEFORE_UP="$UP_COUNT"
dispatch_theia_switch
[[ "$UP_COUNT" == "$((BEFORE_UP + 1))" && "$ACTIVE_ID" == "$GREEN_ID" && "$END_ID" == "$GREEN_ID" ]]
[[ "$QAAP_WRITER_LOCK_FILE" == "$QAAP_PREWARM_LOCK" ]]
if QAAP_PREWARM_PLAN=bootstrap ACTIVE_SERVICE=theia-green dispatch_theia_switch; then echo 'green bootstrap was accepted' >&2; exit 1; fi

MOCK_BLUE_ID="$BLUE_ID" MOCK_GREEN_ID=''
QAAP_PREWARM_PLAN=unchanged ACTIVE_SERVICE=theia ACTIVE_ID="$BLUE_ID"
dispatch_theia_switch
[[ "$ACTIVE_ID" == "$BLUE_ID" ]]

# First install: no image prefetch exists, but serial deploy still succeeds and selects its ID.
MOCK_BLUE_ID=''; MOCK_GREEN_ID=''
QAAP_PREWARM_PLAN=serial IMAGE_REF=''
MOCK_UP_STATUS=0
docker() {
    case "$*" in
        'compose --profile green ps -q --status running theia') [[ -z "$MOCK_BLUE_ID" ]] || printf '%s\n' "$MOCK_BLUE_ID" ;;
        'compose --profile green ps -q --status running theia-green') [[ -z "$MOCK_GREEN_ID" ]] || printf '%s\n' "$MOCK_GREEN_ID" ;;
        'compose up -d') MOCK_BLUE_ID="$BLUE_ID" ;;
        *) echo "unexpected docker mock call: $*" >&2; return 90 ;;
    esac
}
unset TENANT_PREFETCH_PID TENANT_PREFETCH_LOG
dispatch_theia_switch
[[ "$ACTIVE_ID" == "$BLUE_ID" && "$END_ID" == "$BLUE_ID" ]]

# Compose failures propagate and never release drain or fall back to another path.
QAAP_PREWARM_PLAN=serial IMAGE_REF=''
end_drain_after_switch() { echo 'drain released after failed compose' >&2; return 99; }
docker() { case "$*" in 'compose up -d') return 42 ;; *) return 90 ;; esac; }
if dispatch_theia_switch; then echo 'compose failure was ignored' >&2; exit 1; else [[ $? == 42 ]]; fi

# A successful up followed by an invalid/ambiguous inventory is still a hard failure.
docker() {
    case "$*" in
        'compose --profile green ps -q --status running theia') printf '%s\n' "$BLUE_ID" ;;
        'compose --profile green ps -q --status running theia-green') printf '%s\n' "$GREEN_ID" ;;
        'compose up -d') : ;;
        *) return 90 ;;
    esac
}
if dispatch_theia_switch; then echo 'ambiguous post-up inventory was accepted' >&2; exit 1; fi

# ---- Serial path with green active: drain (stubbed) -> stop green -> `up -d` (blue) -> blue is the active color. ----
export QAAP_SELECT_ACTIVE_INTERVAL_SECONDS=0
sleep() { :; }
CALLS=()
STATE_BLUE='' STATE_GREEN="$GREEN_ID" UP_FAIL=0 UP_NO_RUNNING=0
docker() {
    CALLS+=("$*")
    case "$*" in
        'compose --profile green ps -q --status running theia') [[ -z "$STATE_BLUE" ]] || printf '%s\n' "$STATE_BLUE" ;;
        'compose --profile green ps -q --status running theia-green') [[ -z "$STATE_GREEN" ]] || printf '%s\n' "$STATE_GREEN" ;;
        'compose --profile green stop -t 20 theia-green') STATE_GREEN='' ;;
        'compose --profile green stop -t 20 theia') STATE_BLUE='' ;;
        'compose --profile green rm -f theia-green') ;;
        "start $GREEN_ID") STATE_GREEN="$GREEN_ID" ;;
        'compose up -d --no-build'|'compose up -d')
            (( UP_FAIL == 0 )) || return 7
            (( UP_NO_RUNNING == 1 )) || STATE_BLUE="$BLUE_ID" ;;
        *) echo "unexpected docker mock call: $*" >&2; return 90 ;;
    esac
}
index_of() { local i; for i in "${!CALLS[@]}"; do [[ "${CALLS[$i]}" == "$1" ]] && { echo "$i"; return 0; }; done; return 1; }
unset TENANT_PREFETCH_PID TENANT_PREFETCH_LOG
end_drain_after_switch() { END_ID="$ACTIVE_ID"; }
QAAP_PREWARM_PLAN=serial IMAGE_REF='ghcr.io/qaap/theia@sha256:abc' ACTIVE_SERVICE=theia-green ACTIVE_ID="$GREEN_ID" END_ID=''
dispatch_theia_switch
[[ "$ACTIVE_SERVICE" == theia && "$ACTIVE_ID" == "$BLUE_ID" && "$END_ID" == "$BLUE_ID" ]] || { echo 'serial deploy with green active did not end on blue' >&2; exit 1; }
stop_i="$(index_of 'compose --profile green stop -t 20 theia-green')" up_i="$(index_of 'compose up -d --no-build')"
(( stop_i < up_i )) || { echo 'green was not stopped before blue started' >&2; exit 1; }
index_of 'compose --profile green rm -f theia-green' >/dev/null || { echo 'stopped green was not removed' >&2; exit 1; }
[[ -z "$GREEN_RESTORE_ID" ]] || { echo 'green restore id leaked after a successful serial deploy' >&2; exit 1; }

# Blue fails to start: green is put back (blue stopped first) and the failure propagates.
CALLS=(); STATE_BLUE=''; STATE_GREEN="$GREEN_ID"; UP_FAIL=1
ACTIVE_SERVICE=theia-green ACTIVE_ID="$GREEN_ID"
if dispatch_theia_switch; then echo 'failed serial up was ignored' >&2; exit 1; else [[ $? == 7 ]] || { echo 'serial up failure code was lost' >&2; exit 1; }; fi
index_of "start $GREEN_ID" >/dev/null || { echo 'green was not restarted after the failed serial deploy' >&2; exit 1; }
[[ "$STATE_GREEN" == "$GREEN_ID" && -z "$GREEN_RESTORE_ID" ]] || { echo 'green is not serving after the failed serial deploy' >&2; exit 1; }
UP_FAIL=0

# `restarting` right after `up`: no running color yet (rc 1) is retried instead of failing at once.
select_calls=0
real_select_active_theia="$(declare -f select_active_theia)"
select_active_theia() { select_calls=$((select_calls + 1)); if (( select_calls < 4 )); then return 1; fi; ACTIVE_SERVICE=theia; ACTIVE_ID="$BLUE_ID"; }
QAAP_SELECT_ACTIVE_ATTEMPTS=10 select_active_theia_after_up || { echo 'a restarting container was not tolerated' >&2; exit 1; }
[[ "$select_calls" == 4 ]] || { echo "unexpected retry count $select_calls" >&2; exit 1; }
select_calls=0
select_active_theia() { select_calls=$((select_calls + 1)); return 2; }
if select_active_theia_after_up; then echo 'an ambiguous inventory was retried into success' >&2; exit 1; fi
[[ "$select_calls" == 1 ]] || { echo 'an ambiguous inventory was retried' >&2; exit 1; }
select_calls=0
select_active_theia() { select_calls=$((select_calls + 1)); return 1; }
if QAAP_SELECT_ACTIVE_ATTEMPTS=3 select_active_theia_after_up; then echo 'a never-running container was accepted' >&2; exit 1; fi
[[ "$select_calls" == 3 ]] || { echo 'retries did not stop at the attempt limit' >&2; exit 1; }
eval "$real_select_active_theia"

# ---- `unchanged` plan: other services still converge (caddy is refresh_caddy's job; theia colors stay untouched). ----
CALLS=()
docker() {
    CALLS+=("$*")
    case "$*" in
        'compose config --services') printf 'theia\ncaddy\nsearxng\nextra\n' ;;
        'compose up -d --no-build --no-deps searxng extra') ;;
        *) echo "unexpected docker mock call: $*" >&2; return 90 ;;
    esac
}
QAAP_PREWARM_PLAN=unchanged ACTIVE_SERVICE=theia ACTIVE_ID="$BLUE_ID"
dispatch_theia_switch
index_of 'compose up -d --no-build --no-deps searxng extra' >/dev/null || { echo 'unchanged plan did not apply other services' >&2; exit 1; }
for call in "${CALLS[@]}"; do case "$call" in *'up -d'*theia*|*'up -d'*caddy*) echo "unchanged plan touched a Theia color or Caddy: $call" >&2; exit 1 ;; esac; done

# ---- EXIT trap ownership: the updater undoes the drain only while it still owns it. ----
DRAINS=()
drain_request() { DRAINS+=("$*"); }
GREEN_RESTORE_ID=''
DRAIN_ACTIVE=0 PREWARM_DRAIN_OWNED=1; QAAP_PREWARM_JOURNAL=/nonexistent/qaap-journal
undo_drain_on_failure 2>/dev/null
[[ "${#DRAINS[@]}" == 1 ]] || { echo 'drain was not undone on the switch plan before the hand-off' >&2; exit 1; }
JOURNAL_TMP="$(mktemp)"; QAAP_PREWARM_JOURNAL="$JOURNAL_TMP"   # the journal exists: the detached switch owns the drain
DRAINS=()
undo_drain_on_failure 2>/dev/null
[[ "${#DRAINS[@]}" == 0 ]] || { echo 'drain was undone after the detached switch took ownership' >&2; exit 1; }
rm -f -- "$JOURNAL_TMP"
PREWARM_DRAIN_OWNED=0 DRAIN_ACTIVE=1
undo_drain_on_failure 2>/dev/null
[[ "${#DRAINS[@]}" == 1 ]] || { echo 'serial drain was not undone' >&2; exit 1; }
DRAINS=(); DRAIN_ACTIVE=0
undo_drain_on_failure 2>/dev/null
[[ "${#DRAINS[@]}" == 0 ]] || { echo 'drain undone although nothing owned it' >&2; exit 1; }
# ---- Recovery unit install policy: required with the flag on, never fatal (never even attempted) with it off. ----
INSTALL_CALLS=0
qaap_prewarm_install_recover() { INSTALL_CALLS=$((INSTALL_CALLS + 1)); return "${INSTALL_RC:-0}"; }
INSTALL_RC=0 ensure_prewarm_recover_unit 1 || { echo 'flag on: a successful install failed' >&2; exit 1; }
[[ "$INSTALL_CALLS" == 1 ]] || { echo 'flag on: the recovery unit was not installed' >&2; exit 1; }
if INSTALL_RC=1 ensure_prewarm_recover_unit 1 2>/dev/null; then echo 'flag on: a failed unit install was ignored' >&2; exit 1; fi
INSTALL_CALLS=0
INSTALL_RC=1 ensure_prewarm_recover_unit 0 || { echo 'flag off: the unit made the deploy fail' >&2; exit 1; }
[[ "$INSTALL_CALLS" == 0 ]] || { echo 'flag off: the recovery unit was touched' >&2; exit 1; }
grep -qx '    ensure_prewarm_recover_unit 1 || exit 1' "$ROOT/scripts/qaap-vps-update.sh" || { echo 'the updater does not install the recovery unit after qaap_prewarm_init' >&2; exit 1; }
# Serial plan keeps the drain undo.
DRAINS=(); DRAIN_ACTIVE=1 PREWARM_DRAIN_OWNED=0 QAAP_PREWARM_JOURNAL=/nonexistent/j GREEN_RESTORE_ID=''
undo_drain_on_failure 2>/dev/null
[[ "${#DRAINS[@]}" == 1 ]] || { echo 'serial plan lost its drain undo' >&2; exit 1; }
echo 'all updater prewarm switch tests passed'
