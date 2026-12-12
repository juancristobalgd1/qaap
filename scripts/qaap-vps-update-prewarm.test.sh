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
echo 'all updater prewarm switch tests passed'
