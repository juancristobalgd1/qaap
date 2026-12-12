#!/usr/bin/env bash
# Docker-free tests for qaap-theia-service.sh container-id validation and color selection.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# shellcheck source=scripts/qaap-theia-service.sh
source "$ROOT/scripts/qaap-theia-service.sh"

BLUE_OUT='' GREEN_OUT=''
docker() {
    case "$*" in
        'compose --profile green ps -q --status running theia'|'compose --profile green ps -aq theia') printf '%b' "$BLUE_OUT" ;;
        'compose --profile green ps -q --status running theia-green'|'compose --profile green ps -aq theia-green') printf '%b' "$GREEN_OUT" ;;
        *) echo "unexpected docker call: $*" >&2; return 90 ;;
    esac
}
fail() { echo "FAIL: $*" >&2; exit 1; }
LONG="$(printf 'a%.0s' $(seq 1 64))"
SHORT="$(printf 'b%.0s' $(seq 1 12))"

# Full 64-hex ids and short (12-hex) ids are both valid Docker container ids.
BLUE_OUT="$LONG\n"; GREEN_OUT=''
[[ "$(qaap_active_theia)" == "$LONG" ]] || fail '64-hex id was rejected'
[[ "$(qaap_active_theia_service)" == theia ]] || fail 'blue was not selected'
BLUE_OUT="$SHORT\n"
[[ "$(qaap_active_theia)" == "$SHORT" ]] || fail '12-hex id was rejected'
BLUE_OUT=''; GREEN_OUT="$SHORT\n"
[[ "$(qaap_active_theia_service)" == theia-green ]] || fail 'green was not selected'
[[ "$(qaap_idle_theia_service)" == theia ]] || fail 'idle color of green is not blue'

# Garbage is still refused (too short, non-hex, uppercase, too long, extra text).
for bad in abc123 "$(printf 'a%.0s' $(seq 1 11))" "$(printf 'a%.0s' $(seq 1 65))" "$(printf 'G%.0s' $(seq 1 12))" "$(printf 'A%.0s' $(seq 1 12))" 'not an id' '../../etc'; do
    BLUE_OUT="$bad\n"; GREEN_OUT=''
    rc=0; qaap_active_theia >/dev/null 2>&1 || rc=$?
    (( rc == 2 )) || fail "garbage id '$bad' was accepted (rc=$rc)"
done

# Two ids for one service, or two running colors, are never resolved by guessing.
BLUE_OUT="$LONG\n$SHORT\n"; GREEN_OUT=''
rc=0; qaap_active_theia >/dev/null 2>&1 || rc=$?; (( rc == 2 )) || fail 'two ids for one service were accepted'
BLUE_OUT="$LONG\n"; GREEN_OUT="$SHORT\n"
rc=0; qaap_active_theia >/dev/null 2>&1 || rc=$?; (( rc == 2 )) || fail 'two running colors were accepted'
BLUE_OUT=''; GREEN_OUT=''
rc=0; qaap_active_theia >/dev/null 2>&1 || rc=$?; (( rc == 1 )) || fail 'empty inventory is not rc 1'
echo 'qaap-theia-service tests passed'
