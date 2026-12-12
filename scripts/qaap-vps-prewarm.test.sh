#!/usr/bin/env bash
# Docker-free contract tests for qaap-vps-prewarm.sh.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
mkdir -m 700 "$TMP/bin" "$TMP/repo" "$TMP/home"
mkdir -m 700 "$TMP/repo/scripts"
ln -s "$ROOT/scripts/qaap-theia-service.sh" "$TMP/repo/scripts/qaap-theia-service.sh"
export PATH="$TMP/bin:$PATH" HOME="$TMP/home" XDG_STATE_HOME="$TMP/state"
REPO_DIR="$TMP/repo"
source "$ROOT/scripts/qaap-vps-prewarm.sh"

cat > "$TMP/bin/docker" <<'MOCK'
#!/usr/bin/env bash
set -eu
case "$*" in
  'compose config --format json') printf '{"name":"qaaptest"}\n' ;;
  'inspect '*)
    id="${*: -1}"
    env="\"QAAP_BUILD_SHA=${MOCK_SHA:-aaaaaaaaaaaa}\",\"SECRET_MARKER=supersecret\""
    [[ -z "${MOCK_LOCK:-}" ]] || env="$env,\"QAAP_WRITER_LOCK_FILE=$MOCK_LOCK\""
    printf '[{"Id":"%s","State":{"Running":true},"Config":{"Labels":{"com.docker.compose.project":"qaaptest","com.docker.compose.service":"%s"},"Env":[%s]}}]\n' \
      "$id" "${MOCK_SERVICE:-theia}" "$env"
    ;;
  'image inspect --format {{.Id}} '* ) [[ "${MOCK_IMAGE_FAIL:-}" != 1 ]] || exit 31; printf 'sha256:%064d\n' 0 ;;
  'compose --profile green ps -q caddy') printf '%064d\n' 2 ;;
  'network inspect '* ) printf '[{"Id":"%064d","Name":"qaaptest_default","Labels":{"com.docker.compose.project":"qaaptest"}}]\n' 3 ;;
  *) echo "unexpected docker mock call: $*" >&2; exit 90 ;;
esac
MOCK
chmod +x "$TMP/bin/docker"
cat > "$TMP/bin/flock" <<'MOCK'
#!/usr/bin/env bash
[[ "$*" == '-n -x 9' ]] || { echo "flock was not exclusive: $*" >&2; exit 92; }
exit 0
MOCK
chmod +x "$TMP/bin/flock"

cat > "$TMP/bin/python3" <<'MOCK'
#!/usr/bin/env bash
set -eu
case "${1:-}" in
  -) [[ "$*" != *supersecret* ]] || { echo 'inspect data appeared in python argv' >&2; exit 93; }; exec "${REAL_PYTHON3:-/usr/bin/python3}" "$@" ;;
  */qaap-prewarm-candidate.py) [[ -z "${MOCK_CANDIDATE_MARKER:-}" ]] || : > "$MOCK_CANDIDATE_MARKER"; printf '%064d\n' 4 ;;
  */qaap-prewarm-switch.py)
    cmd="$2"
    shift 2
    while (($#)); do
      if [[ "$1" == --journal ]]; then journal="$2"; shift 2; else shift; fi
    done
    case "$cmd" in
      prepare) [[ "${MOCK_SWITCH_FAIL:-}" != "$cmd" ]] || exit 1; umask 077; : > "$journal" ;;
      commit) [[ "${MOCK_SWITCH_FAIL:-}" != "$cmd" ]] || exit 1 ;;
      recover) [[ "${MOCK_RECOVER_FAIL:-}" != 1 ]] || exit 1 ;;
    esac
    ;;
  *) exec "${REAL_PYTHON3:-/usr/bin/python3}" "$@" ;;
esac
MOCK
chmod +x "$TMP/bin/python3"

export MOCK_LOCK=/home/theia/.qaap/deploy/writer.lock
qaap_prewarm_init
[[ "$QAAP_PREWARM_PROJECT" == qaaptest && -n "$QAAP_PREWARM_LOCK_FD" ]]
umask 077; : > "$QAAP_PREWARM_JOURNAL"
qaap_prewarm_init
[[ ! -e "$QAAP_PREWARM_JOURNAL" ]]

export MOCK_SERVICE=theia MOCK_SHA=aaaaaaaaaaaa
qaap_prewarm_plan "$(printf '%064d' 1)" aaaaaaaaaaaa
[[ "$QAAP_PREWARM_PLAN" == unchanged && "$QAAP_PREWARM_IDLE_SERVICE" == theia-green ]]
[[ "$QAAP_PREWARM_TIMEOUT_SECONDS" == 180 ]]
[[ "$QAAP_WRITER_LOCK_TIMEOUT_SEC" == 1200 ]]
qaap_prewarm_plan "$(printf '%064d' 1)" bbbbbbbbbbbb
[[ "$QAAP_PREWARM_PLAN" == switch && "$QAAP_PREWARM_IDLE_SERVICE" == theia-green ]]

# Lock budget is checked independently of HTTP readiness; failures return even under `if`.
export QAAP_WRITER_LOCK_TIMEOUT_SEC=900
if qaap_prewarm_plan "$(printf '%064d' 1)" bbbbbbbbbbbb; then echo 'undersized writer lock timeout was accepted' >&2; exit 1; fi
unset QAAP_WRITER_LOCK_TIMEOUT_SEC
export QAAP_PREWARM_TIMEOUT_SECONDS=900
qaap_prewarm_plan "$(printf '%064d' 1)" bbbbbbbbbbbb
[[ "$QAAP_PREWARM_TIMEOUT_SECONDS" == 900 ]]
unset QAAP_PREWARM_TIMEOUT_SECONDS

export MOCK_SERVICE=theia-green MOCK_SHA=cccccccccccc
qaap_prewarm_plan "$(printf '%064d' 1)" dddddddddddd
[[ "$QAAP_PREWARM_PLAN" == switch && "$QAAP_PREWARM_IDLE_SERVICE" == theia ]]
qaap_prewarm_plan "$(printf '%064d' 1)" cccccccccccc
[[ "$QAAP_PREWARM_PLAN" == unchanged ]]

unset MOCK_LOCK
export MOCK_SERVICE=theia
qaap_prewarm_plan "$(printf '%064d' 1)" bbbbbbbbbbbb
[[ "$QAAP_PREWARM_PLAN" == bootstrap ]]
export MOCK_SERVICE=theia-green
if qaap_prewarm_plan "$(printf '%064d' 1)" bbbbbbbbbbbb; then echo 'green without lock was accepted' >&2; exit 1; fi

# Exercise candidate, prepare, commit, evidence archive, and bounded failure recovery.
export MOCK_LOCK=/home/theia/.qaap/deploy/writer.lock MOCK_SERVICE=theia MOCK_SHA=aaaaaaaaaaaa
qaap_prewarm_plan "$(printf '%064d' 1)" bbbbbbbbbbbb
qaap_prewarm_run "$(printf '%064d' 1)" registry/qaap:verified bbbbbbbbbbbb qaap.example.test
[[ "$QAAP_PREWARM_NEW_ID" == "$(printf '%064d' 4)" && -f "$QAAP_PREWARM_EVIDENCE" && ! -e "$QAAP_PREWARM_JOURNAL" ]]
export MOCK_SWITCH_FAIL=prepare MOCK_RECOVER_FAIL=1
if qaap_prewarm_run "$(printf '%064d' 1)" registry/qaap:verified bbbbbbbbbbbb qaap.example.test; then echo 'prepare failure was ignored' >&2; exit 1; fi
[[ -f "$QAAP_PREWARM_JOURNAL" ]]
unset MOCK_SWITCH_FAIL MOCK_RECOVER_FAIL

# A controlled early failure inside a conditional must stop before candidate creation.
export MOCK_IMAGE_FAIL=1 MOCK_CANDIDATE_MARKER="$TMP/candidate-created"
if qaap_prewarm_run "$(printf '%064d' 1)" registry/qaap:verified bbbbbbbbbbbb qaap.example.test; then echo 'image inspect failure was ignored' >&2; exit 1; fi
[[ ! -e "$MOCK_CANDIDATE_MARKER" ]]
unset MOCK_IMAGE_FAIL MOCK_CANDIDATE_MARKER

# HOME-based state initialization is private and works without XDG_STATE_HOME.
unset XDG_STATE_HOME
qaap_prewarm_init
[[ "$QAAP_PREWARM_JOURNAL_DIR" == "$HOME/.local/state/qaap-deploy/prewarm" ]]
state_mode="$(stat -f '%Lp' "$QAAP_PREWARM_JOURNAL_DIR" 2>/dev/null || stat -c '%a' "$QAAP_PREWARM_JOURNAL_DIR")"
[[ "$state_mode" == 700 ]]
export XDG_STATE_HOME="$TMP/state"
export QAAP_PREWARM_LOCK_FILE=/home/theia/.qaap/../../tmp/unsafe.lock
if qaap_prewarm_init; then echo 'unsafe expected lock path was accepted' >&2; exit 1; fi
unset QAAP_PREWARM_LOCK_FILE
export MOCK_SWITCH_FAIL=commit MOCK_RECOVER_FAIL=1
if qaap_prewarm_run "$(printf '%064d' 1)" registry/qaap:verified bbbbbbbbbbbb qaap.example.test; then echo 'commit failure was ignored' >&2; exit 1; fi
[[ -f "$QAAP_PREWARM_JOURNAL" ]]
unset MOCK_SWITCH_FAIL MOCK_RECOVER_FAIL

# Existing .env must remain data, never shell code.
cat > "$REPO_DIR/.env" <<'ENV'
QAAP_PREWARM_HANDOFF=0
export SHOULD_NOT_RUN=1
$(touch /tmp/qaap-env-source-was-run)
ENV
[[ "$(qaap_env_value QAAP_PREWARM_HANDOFF)" == 0 ]]
! qaap_prewarm_enabled
[[ ! -e /tmp/qaap-env-source-was-run ]]
echo 'all updater prewarm contract tests passed'
