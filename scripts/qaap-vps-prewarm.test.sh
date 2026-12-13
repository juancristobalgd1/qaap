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
    [[ "${MOCK_INSPECT_FAIL:-}" != 1 ]] || { echo 'inspect failed' >&2; exit 32; }
    id="${*: -1}"
    if [[ "$id" == "$(printf '%064d' 4)" ]]; then
      env="\"QAAP_BUILD_SHA=${MOCK_CANDIDATE_SHA:-bbbbbbbbbbbb}\",\"SECRET_MARKER=supersecret\""
      status=created image="sha256:$(printf '%064d' 0)" running=false service="${MOCK_IDLE_SERVICE:-theia-green}"
    else
      env="\"QAAP_BUILD_SHA=${MOCK_SHA:-aaaaaaaaaaaa}\",\"SECRET_MARKER=supersecret\""
      status=running image="sha256:$(printf '%064d' 0)" running=true service="${MOCK_SERVICE:-theia}"
    fi
    [[ -z "${MOCK_LOCK:-}" ]] || env="$env,\"QAAP_WRITER_LOCK_FILE=$MOCK_LOCK\""
    [[ "${MOCK_DUPLICATE_SHA:-}" != 1 ]] || env="$env,\"QAAP_BUILD_SHA=bbbbbbbbbbbb\""
    printf '[{"Id":"%s","Image":"%s","State":{"Running":%s,"Status":"%s"},"Config":{"Labels":{"com.docker.compose.project":"qaaptest","com.docker.compose.service":"%s"},"Env":[%s]}}]\n' \
      "$id" "$image" "$running" "$status" "$service" "$env"
    ;;
  'rm '*) [[ "${*: -1}" == "$(printf '%064d' 4)" ]] || { echo 'unexpected container removal' >&2; exit 91; }; [[ -z "${MOCK_LOG:-}" ]] || echo "docker rm ${*: -1}" >> "$MOCK_LOG" ;;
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
  */qaap-prewarm-candidate.py)
    [[ -z "${MOCK_LOG:-}" ]] || echo "candidate $*" >> "$MOCK_LOG"
    [[ -z "${MOCK_CANDIDATE_MARKER:-}" ]] || : > "$MOCK_CANDIDATE_MARKER"; printf '%064d\n' 4 ;;
  */qaap-prewarm-switch.py)
    [[ -z "${MOCK_LOG:-}" ]] || echo "switch ${*:2}" >> "$MOCK_LOG"
    cmd="$2"
    shift 2
    while (($#)); do
      if [[ "$1" == --journal ]]; then journal="$2"; shift 2; else shift; fi
    done
    case "$cmd" in
      # `prepare` fails after it persisted the journal (B started); `prepare-early` fails in validation, before it.
      prepare) [[ "${MOCK_SWITCH_FAIL:-}" != prepare-early ]] || exit 1; umask 077; : > "$journal"; [[ "${MOCK_SWITCH_FAIL:-}" != "$cmd" ]] || exit 1 ;;
      commit|commit-detached) [[ "${MOCK_SWITCH_FAIL:-}" != commit ]] || exit 1 ;;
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

# The real inspect validation rejects a wrong build before the switch can prepare/drain A.
qaap_prewarm_plan "$(printf '%064d' 1)" bbbbbbbbbbbb
export MOCK_CANDIDATE_SHA=cccccccccccc MOCK_LOG="$TMP/wrong-sha.log"; : > "$MOCK_LOG"
if qaap_prewarm_run "$(printf '%064d' 1)" registry/qaap:verified bbbbbbbbbbbb qaap.example.test; then echo 'wrong candidate SHA was accepted' >&2; exit 1; fi
if grep -q '^switch prepare ' "$MOCK_LOG"; then echo 'prepare ran for wrong candidate SHA' >&2; exit 1; fi
grep -q '^docker rm ' "$MOCK_LOG"
unset MOCK_CANDIDATE_SHA

# Inspection must be successful and structurally unambiguous even with Python optimizations.
for failure in inspect duplicate; do
  : > "$MOCK_LOG"
  if [[ "$failure" == inspect ]]; then export MOCK_INSPECT_FAIL=1 PYTHONOPTIMIZE=1; else export MOCK_DUPLICATE_SHA=1 PYTHONOPTIMIZE=1; fi
  if qaap_prewarm_run "$(printf '%064d' 1)" registry/qaap:verified bbbbbbbbbbbb qaap.example.test; then echo "$failure candidate inspect was accepted" >&2; exit 1; fi
  if grep -q '^switch prepare ' "$MOCK_LOG"; then echo "prepare ran after $failure candidate inspect" >&2; exit 1; fi
  if grep -q '^docker rm ' "$MOCK_LOG"; then echo "candidate was removed after uncertain $failure inspect" >&2; exit 1; fi
  unset MOCK_INSPECT_FAIL MOCK_DUPLICATE_SHA PYTHONOPTIMIZE
done
unset MOCK_LOG

export MOCK_SWITCH_FAIL=prepare MOCK_RECOVER_FAIL=1
if qaap_prewarm_run "$(printf '%064d' 1)" registry/qaap:verified bbbbbbbbbbbb qaap.example.test; then echo 'prepare failure was ignored' >&2; exit 1; fi
[[ -f "$QAAP_PREWARM_JOURNAL" ]]
unset MOCK_SWITCH_FAIL MOCK_RECOVER_FAIL

# A controlled early failure inside a conditional must stop before candidate creation.
export MOCK_IMAGE_FAIL=1 MOCK_CANDIDATE_MARKER="$TMP/candidate-created"
if qaap_prewarm_run "$(printf '%064d' 1)" registry/qaap:verified bbbbbbbbbbbb qaap.example.test; then echo 'image inspect failure was ignored' >&2; exit 1; fi
[[ ! -e "$MOCK_CANDIDATE_MARKER" ]]
unset MOCK_IMAGE_FAIL MOCK_CANDIDATE_MARKER

# The switch is detached, bounded below Caddy's 60 s hold, and failed candidates are cleaned up.
export MOCK_LOG="$TMP/calls.log"; : > "$MOCK_LOG"
qaap_prewarm_plan "$(printf '%064d' 1)" bbbbbbbbbbbb
[[ "$QAAP_PREWARM_READY_TIMEOUT_SECONDS" == 45 ]]
qaap_prewarm_run "$(printf '%064d' 1)" registry/qaap:verified bbbbbbbbbbbb qaap.example.test
grep -q '^switch prepare .*--ready-timeout 45' "$MOCK_LOG"
grep -q '^switch commit-detached --journal' "$MOCK_LOG"
! grep -q '^switch commit --journal' "$MOCK_LOG"
[[ "$(export -p | grep -c 'QAAP_PREWARM_LOCK_FD')" -ge 1 ]]
for bad in 0 56 60 abc; do
    export QAAP_PREWARM_READY_TIMEOUT_SECONDS=$bad
    if qaap_prewarm_plan "$(printf '%064d' 1)" bbbbbbbbbbbb 2>/dev/null; then echo "ready timeout $bad was accepted" >&2; exit 1; fi
done
export QAAP_PREWARM_READY_TIMEOUT_SECONDS=30
qaap_prewarm_plan "$(printf '%064d' 1)" bbbbbbbbbbbb
: > "$MOCK_LOG"; qaap_prewarm_run "$(printf '%064d' 1)" registry/qaap:verified bbbbbbbbbbbb qaap.example.test
grep -q '^switch prepare .*--ready-timeout 30' "$MOCK_LOG"
unset QAAP_PREWARM_READY_TIMEOUT_SECONDS
qaap_prewarm_plan "$(printf '%064d' 1)" bbbbbbbbbbbb
# prepare failing before it wrote a journal: the candidate is removed immediately.
export MOCK_SWITCH_FAIL=prepare-early MOCK_RECOVER_FAIL=1; : > "$MOCK_LOG"; rm -f "$QAAP_PREWARM_JOURNAL"
if qaap_prewarm_run "$(printf '%064d' 1)" registry/qaap:verified bbbbbbbbbbbb qaap.example.test; then echo 'prepare failure was ignored' >&2; exit 1; fi
grep -q '^candidate .*--cleanup-only --active-id' "$MOCK_LOG"
# ...but when prepare did persist a journal, recovery owns the cleanup and the journal stays.
export MOCK_SWITCH_FAIL=prepare; : > "$MOCK_LOG"
if qaap_prewarm_run "$(printf '%064d' 1)" registry/qaap:verified bbbbbbbbbbbb qaap.example.test; then echo 'prepare failure was ignored' >&2; exit 1; fi
[[ -f "$QAAP_PREWARM_JOURNAL" ]]
if grep -q -- '--cleanup-only' "$MOCK_LOG"; then echo 'candidate cleanup raced the recovery journal' >&2; exit 1; fi
unset MOCK_SWITCH_FAIL MOCK_RECOVER_FAIL MOCK_LOG; rm -f "$QAAP_PREWARM_JOURNAL"

# Automatic recovery unit: rendered, installed with the unit directory, enabled; every skip path is explicit.
export QAAP_SYSTEMD_UNIT_DIR="$TMP/units" QAAP_SYSTEMCTL_LOG="$TMP/systemctl.log"
cat > "$TMP/bin/systemctl" <<'MOCK'
#!/usr/bin/env bash
echo "$*" >> "$QAAP_SYSTEMCTL_LOG"
MOCK
cat > "$TMP/bin/sudo" <<'MOCK'
#!/usr/bin/env bash
[[ "${1:-}" == -n ]] && shift
[[ "${1:-}" == true ]] && exit 0
exec "$@"
MOCK
chmod +x "$TMP/bin/systemctl" "$TMP/bin/sudo"
mkdir -p "$TMP/repo/deploy"; cp -R "$ROOT/deploy/systemd" "$TMP/repo/deploy/systemd"
qaap_prewarm_init
qaap_prewarm_install_recover
for unit in qaap-prewarm-recover.service qaap-prewarm-recover.timer; do [[ -f "$QAAP_SYSTEMD_UNIT_DIR/$unit" ]]; done
! grep -q '@[A-Z_]*@' "$QAAP_SYSTEMD_UNIT_DIR"/qaap-prewarm-recover.*
grep -q "^ExecStart=/usr/bin/env bash $REPO_DIR/scripts/qaap-prewarm-recover.sh" "$QAAP_SYSTEMD_UNIT_DIR/qaap-prewarm-recover.service"
grep -q "^ConditionPathExistsGlob=$QAAP_PREWARM_JOURNAL_DIR/\*.recovery.json" "$QAAP_SYSTEMD_UNIT_DIR/qaap-prewarm-recover.service"
grep -q "^User=$(id -un)" "$QAAP_SYSTEMD_UNIT_DIR/qaap-prewarm-recover.service"
grep -q '^enable --now qaap-prewarm-recover.timer' "$QAAP_SYSTEMCTL_LOG"
grep -q '^daemon-reload' "$QAAP_SYSTEMCTL_LOG"
qaap_prewarm_install_recover   # idempotent
QAAP_PREWARM_RECOVER_UNIT=0 qaap_prewarm_install_recover 2>/dev/null
if QAAP_PREWARM_RECOVER_UNIT=maybe qaap_prewarm_install_recover 2>/dev/null; then echo 'bad recover mode accepted' >&2; exit 1; fi
rm "$TMP/repo/deploy/systemd/qaap-prewarm-recover.timer"
if qaap_prewarm_install_recover 2>/dev/null; then echo 'missing unit file was ignored' >&2; exit 1; fi
cp "$ROOT/deploy/systemd/qaap-prewarm-recover.timer" "$TMP/repo/deploy/systemd/"

# The recovery wrapper hands each journal to `recover` with its own host lock, and archives under the lock.
mkdir -p "$TMP/rec-state"; : > "$TMP/rec-state/p.recovery.json"
cat > "$TMP/fakepy" <<'MOCK'
#!/usr/bin/env bash
echo "$*" >> "$REC_LOG"; exit "${REC_RC:-0}"
MOCK
chmod +x "$TMP/fakepy"; mkdir -p "$TMP/recbin"; ln -sf "$TMP/fakepy" "$TMP/recbin/python3"
export REC_LOG="$TMP/rec.log"
for rc in 0 75 1; do
    : > "$REC_LOG"
    status=0; PATH="$TMP/recbin:$PATH" REC_RC=$rc QAAP_PREWARM_STATE_DIR="$TMP/rec-state" bash "$ROOT/scripts/qaap-prewarm-recover.sh" >/dev/null 2>&1 || status=$?
    grep -q "recover --journal $TMP/rec-state/p.recovery.json --lock-file $TMP/rec-state/p.lock --archive $TMP/rec-state/p.last-operation.json" "$REC_LOG"
    if [[ "$rc" == 1 ]]; then [[ "$status" == 1 ]]; else [[ "$status" == 0 ]]; fi
done

# HOME-based state initialization is private and works without XDG_STATE_HOME.
unset XDG_STATE_HOME
qaap_prewarm_init
[[ "$QAAP_PREWARM_JOURNAL_DIR" == "$HOME/.local/state/qaap-deploy/prewarm" ]]
state_mode="$(stat -c '%a' "$QAAP_PREWARM_JOURNAL_DIR" 2>/dev/null || stat -f '%Lp' "$QAAP_PREWARM_JOURNAL_DIR")"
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
