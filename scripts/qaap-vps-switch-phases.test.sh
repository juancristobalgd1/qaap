#!/usr/bin/env bash
# Regression for the QAAP_DEPLOY_PHASES line in scripts/qaap-vps-update.sh. Extracts the functions and runs
# them against a fake `docker` (events + compose logs/ps); never touches a daemon. Needs GNU date/timeout.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
UPDATE="$ROOT/scripts/qaap-vps-update.sh"
TEST_ROOT="$(mktemp -d)"
trap 'rm -rf "$TEST_ROOT"' EXIT

pass() { echo "ok - $1"; }
fail() { echo "not ok - $1" >&2; exit 1; }

{
    sed -n '/^switch_now_ms() {$/,/^}$/p' "$UPDATE"
    echo "SWITCH_PHASES_T0_MS=''; SWITCH_PHASES_OLD_ID=''"
    sed -n '/^switch_phases_begin() {$/,/^}$/p' "$UPDATE"
    sed -n '/^switch_phases_line() {$/,/^}$/p' "$UPDATE"
} > "$TEST_ROOT/phases.sh"
for fn in switch_now_ms switch_phases_begin switch_phases_line; do
    grep -q "^$fn() {" "$TEST_ROOT/phases.sh" || fail "$fn() not found in qaap-vps-update.sh"
done

# Wiring: begin runs when the samplers start, the line is printed by collect_switch_metrics, and no
# background process is added (nothing for the EXIT trap to clean up).
sed -n '/^start_switch_samplers() {$/,/^}$/p' "$UPDATE" | grep -q 'switch_phases_begin' || fail 'start_switch_samplers does not call switch_phases_begin'
sed -n '/^collect_switch_metrics() {$/,/^}$/p' "$UPDATE" | grep -q 'switch_phases_line "\$ok_ms"' || fail 'collect_switch_metrics does not print the phases line'
sed -n '/^switch_phases_line() {$/,/^}$/p' "$UPDATE" | grep -qE '(^|[^&])&[[:space:]]*$' && fail 'phases code must not background anything'
pass 'phases are wired into start/collect'

mkdir -p "$TEST_ROOT/bin"
cat > "$TEST_ROOT/bin/docker" <<'DOCKER'
#!/usr/bin/env bash
case "$1" in
    events)
        # Docker 29 accepts only {{.Actor.ID}} on events; {{.ID}} fails like the real daemon (exit 64).
        if [[ "$*" == *'{{.ID}}'* ]]; then
            echo "can't evaluate field ID in type *events.Message" >&2
            exit 64
        fi
        if [[ -n "${FAKE_EVENTS_FAIL:-}" ]]; then
            echo "Error response from daemon: fake events failure" >&2
            exit 1
        fi
        printf '%s' "${FAKE_EVENTS:-}" ;;
    compose)
        case "$2" in
            ps) printf '%s\n' "${FAKE_OLD_ID:-}" ;;
            logs) [[ -n "${FAKE_LOGS_FAIL:-}" ]] && exit 1; printf '%s' "${FAKE_LOGS:-}" ;;
        esac ;;
esac
DOCKER
chmod +x "$TEST_ROOT/bin/docker"

OLD=aaaa NEW=bbbb
T0=1700000000000
# Event times in ns: kill +1.0 s, die +3.5 s, new start +5.0 s.
ev() { printf '%s %s %s\n' "$(( (T0 + $1) * 1000000 ))" "$2" "$3"; }
EVENTS="$(ev 1000 kill $OLD)
$(ev 3500 die $OLD)
$(ev 5000 start $NEW)
"
# Backend says it was listening 14.5 s after T0 (boot 9.5 s after start); probe recovered 14.9 s after T0.
SERVING_ISO="$(date -u -d "@$(( (T0 + 14500) / 1000 )).500" +%Y-%m-%dT%H:%M:%S.%3NZ)"
LOGS="theia-1  | noise
theia-1  | [qaap-lifecycle] serving at $SERVING_ISO after 9400 ms
"

run() { # args: ok_ms; env supplies FAKE_*
    PATH="$TEST_ROOT/bin:$PATH" bash -c 'set -euo pipefail; source "$1"; SWITCH_PHASES_T0_MS="$2"; SWITCH_PHASES_OLD_ID="$3"; switch_phases_line "$4"' _ \
        "$TEST_ROOT/phases.sh" "$T0" "${OLD_ID_OVERRIDE-$OLD}" "$1"
}
expect() { [[ "$1" == "$2" ]] || fail "$3: got '$1', want '$2'"; pass "$3"; }
P='[qaap-vps-update] QAAP_DEPLOY_PHASES mode=serial'

got="$(FAKE_EVENTS="$EVENTS" FAKE_LOGS="$LOGS" run $((T0 + 14900)))"
expect "$got" "$P stop_ms=2500 recreate_ms=1500 boot_ms=9500 ready_ms=400" 'all four phases computed'
expect "$(printf '%s\n' "$got" | wc -l | tr -d ' ')" 1 'exactly one line'

got="$(OLD_ID_OVERRIDE='' FAKE_EVENTS="$EVENTS" FAKE_LOGS="$LOGS" run $((T0 + 14900)))"
expect "$got" "$P stop_ms=2500 recreate_ms=1500 boot_ms=9500 ready_ms=400" 'unknown old id: first die is the old container'

got="$(FAKE_EVENTS="$EVENTS" FAKE_LOGS="" run $((T0 + 14900)))"
expect "$got" "$P stop_ms=2500 recreate_ms=1500 boot_ms=n/a ready_ms=n/a" 'missing serving line leaves boot/ready n/a'

got="$(FAKE_EVENTS="$EVENTS" FAKE_LOGS="$LOGS" run -)"
expect "$got" "$P stop_ms=2500 recreate_ms=1500 boot_ms=9500 ready_ms=n/a" 'no probe recovery leaves ready n/a'

got="$(FAKE_EVENTS="$EVENTS" FAKE_LOGS="$LOGS" run $((T0 + 14000)))"
expect "$got" "$P stop_ms=2500 recreate_ms=1500 boot_ms=9500 ready_ms=0" 'ready_ms is clamped at 0'

got="$(FAKE_EVENTS="$(ev 3500 die $OLD)
" FAKE_LOGS="$LOGS" run $((T0 + 14900)))"
expect "$got" "$P stop_ms=n/a recreate_ms=n/a boot_ms=n/a ready_ms=400" 'partial events degrade per phase'

got="$(FAKE_EVENTS_FAIL=1 FAKE_LOGS_FAIL=1 run $((T0 + 14900)))"
expect "$(printf '%s\n' "$got" | tail -n 1)" "$P stop_ms=n/a recreate_ms=n/a boot_ms=n/a ready_ms=n/a" 'failing docker still prints the phases line with n/a'
expect "$(printf '%s\n' "$got" | head -n 1)" '[qaap-vps-update] QAAP_DEPLOY_PHASES note: docker events failed: Error response from daemon: fake events failure' 'docker events failure prints one note line with the first stderr line'
expect "$(printf '%s\n' "$got" | wc -l | tr -d ' ')" 2 'events failure adds exactly one note line'

# Regression guard: the old {{.ID}} format is rejected by the fake daemon, so the phases stay n/a.
got="$(PATH="$TEST_ROOT/bin:$PATH" bash -c 'set -euo pipefail; docker events --format "{{.TimeNano}} {{.Action}} {{.ID}}"' 2>&1 || true)"
expect "$got" "can't evaluate field ID in type *events.Message" 'fake docker rejects {{.ID}} with exit 64'
got="$(PATH="$TEST_ROOT/bin:$PATH" bash -c 'docker events --format "{{.TimeNano}} {{.Action}} {{.Actor.ID}}"; echo "rc=$?"')"
expect "$got" "rc=0" 'fake docker accepts {{.Actor.ID}}'

got="$(PATH="$TEST_ROOT/bin:$PATH" bash -c 'set -euo pipefail; source "$1"; switch_phases_line ""' _ "$TEST_ROOT/phases.sh")"
expect "$got" "$P stop_ms=n/a recreate_ms=n/a boot_ms=n/a ready_ms=n/a" 'no T0 recorded prints n/a'

# switch_phases_begin records T0 and the old container id.
got="$(FAKE_OLD_ID=cafe PATH="$TEST_ROOT/bin:$PATH" bash -c 'set -euo pipefail; source "$1"; switch_phases_begin; echo "$SWITCH_PHASES_OLD_ID ${SWITCH_PHASES_T0_MS//[0-9]/N}"' _ "$TEST_ROOT/phases.sh")"
[[ "$got" == cafe\ N* ]] || fail "begin: got '$got'"
pass 'switch_phases_begin records T0 and old id'

# Handoff (switch plan): one line with the measured stop->ready outage from the archived evidence.
printf '{"phase": "committed", "stop_to_ready_ms": 327}\n' > "$TEST_ROOT/evidence.json"
got="$(QAAP_PREWARM_PLAN=switch QAAP_PREWARM_EVIDENCE="$TEST_ROOT/evidence.json" PATH="$TEST_ROOT/bin:$PATH" bash -c 'set -euo pipefail; source "$1"; switch_phases_line ""' _ "$TEST_ROOT/phases.sh")"
expect "$got" '[qaap-vps-update] QAAP_DEPLOY_PHASES mode=switch stop_to_ready_ms=327' 'switch plan reports stop_to_ready_ms from the evidence'
got="$(QAAP_PREWARM_PLAN=switch QAAP_PREWARM_EVIDENCE=/nonexistent PATH="$TEST_ROOT/bin:$PATH" bash -c 'set -euo pipefail; source "$1"; switch_phases_line ""' _ "$TEST_ROOT/phases.sh")"
expect "$got" '[qaap-vps-update] QAAP_DEPLOY_PHASES mode=switch stop_to_ready_ms=n/a' 'switch plan without evidence prints n/a'

echo 'all switch phases checks passed'
