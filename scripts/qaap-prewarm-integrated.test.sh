#!/usr/bin/env bash
# Linux-only real Compose/Caddy blue-green rehearsal. It creates temporary data,
# local TLS and synthetic runtime build identities; it never uses production data.
# IMAGE=<ref> EXPECTED_BUILD_SHA=<40 hex> bash scripts/qaap-prewarm-integrated.test.sh
set -euo pipefail

IMAGE="${IMAGE:?set IMAGE=<Theia image ref>}"
EXPECTED_BUILD_SHA="${EXPECTED_BUILD_SHA:?set EXPECTED_BUILD_SHA to the image QAAP_BUILD_SHA}"
[[ "$EXPECTED_BUILD_SHA" =~ ^[0-9a-f]{40}$ ]] || { echo 'EXPECTED_BUILD_SHA must be 40 lowercase hex characters' >&2; exit 2; }
[[ "$IMAGE" =~ ^[A-Za-z0-9._/:@-]+$ ]] || { echo 'IMAGE contains unsupported characters' >&2; exit 2; }
CONFIG_ONLY="${CONFIG_ONLY:-0}"
[[ "$CONFIG_ONLY" == 0 || "$CONFIG_ONLY" == 1 ]] || { echo 'CONFIG_ONLY must be 0 or 1' >&2; exit 2; }
[[ "$(uname -s)" == Linux || "$CONFIG_ONLY" == 1 ]] || { echo 'This isolated integration rehearsal requires a Linux runner' >&2; exit 2; }
for tool in docker python3 openssl sha256sum; do command -v "$tool" >/dev/null || { echo "required tool unavailable: $tool" >&2; exit 2; }; done

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WARM_WAIT_SEC="${WARM_WAIT_SEC:-120}"
SWITCH_TIMEOUT_SEC="${SWITCH_TIMEOUT_SEC:-180}"
# Budget for the negative-rollback phase only: A is cold-started again there, so it scales with the host's backend boot
# time (CI ~3 s, the production VPS ~7 s). The handoff phases keep the strict 5000 ms budget regardless.
ROLLBACK_BUDGET_MS="${ROLLBACK_BUDGET_MS:-5000}"
[[ "$ROLLBACK_BUDGET_MS" =~ ^[1-9][0-9]*$ ]] || { echo 'ROLLBACK_BUDGET_MS must be a positive integer' >&2; exit 2; }
[[ "$WARM_WAIT_SEC" =~ ^[1-9][0-9]*$ && "$SWITCH_TIMEOUT_SEC" =~ ^[1-9][0-9]*$ ]] || { echo 'timeouts must be positive integer seconds' >&2; exit 2; }
RUN="qaap-prewarm-integrated-${GITHUB_RUN_ID:-local}-$(python3 -c 'import uuid; print(uuid.uuid4().hex)')"
PROJECT="$RUN"
LABEL_KEY=qaap.prewarm.integrated.test
WORK="$(mktemp -d "${TMPDIR:-/tmp}/${RUN}.XXXXXX")"
COMPOSE="$WORK/compose.yaml"
JOURNAL="$WORK/switch.journal"
CA_FILE="$WORK/ca.crt"
OBSERVER_LOG="$WORK/observer.json"
OBSERVER_PHASE="$WORK/observer-phase.json"
OBSERVER_PHASE_TMP="$WORK/observer-phase.tmp"
OBSERVER_PID=''
COMPOSE_STARTED=0
STEP='initialization'
export COMPOSE_PROJECT_NAME="$PROJECT"
# The retired color's image is tagged for rollback; use a throwaway tag so a rehearsal never touches the real one.
export QAAP_ROLLBACK_IMAGE_TAG="qaap-prewarm-integrated-rollback:${RUN##*-}"
export COMPOSE_FILE=''

cleanup() {
    local status=$?
    trap - EXIT
    if [[ -n "$OBSERVER_PID" ]]; then
        kill "$OBSERVER_PID" >/dev/null 2>&1 || true
        wait "$OBSERVER_PID" >/dev/null 2>&1 || true
    fi
    if (( status != 0 )); then echo "FAIL: integrated prewarm rehearsal at stage: $STEP (exit $status)" >&2; fi
    if (( status != 0 )); then report_failure_metrics; fi
    # Compose project and explicit label uniquely identify this run's objects.
    # CONFIG_ONLY exits before daemon interaction, so cleanup must stay local too.
    if (( COMPOSE_STARTED )); then
        docker compose -p "$PROJECT" -f "$COMPOSE" --profile green down --volumes --remove-orphans >/dev/null 2>&1 || true
        # The per-color prewarm networks come from the candidate CLI's Compose override, not from this file, so `down` keeps them.
        docker network ls -q --filter "label=com.docker.compose.project=$PROJECT" | xargs -r docker network rm >/dev/null 2>&1 || true
        docker image rm "$QAAP_ROLLBACK_IMAGE_TAG" >/dev/null 2>&1 || true
    fi
    rm -rf -- "$WORK"
    return "$status"
}
trap cleanup EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }
set_observer_phase() {
    local phase="$1"
    printf '{"phase":"%s"}\n' "$phase" > "$OBSERVER_PHASE_TMP"
    mv -f -- "$OBSERVER_PHASE_TMP" "$OBSERVER_PHASE"
}
compose() { docker compose -p "$PROJECT" -f "$COMPOSE" "$@" >/dev/null 2>&1; }
container_id() {
    local service="$1" id
    id="$(docker compose -p "$PROJECT" -f "$COMPOSE" --profile green ps -q "$service" 2>/dev/null || true)"
    [[ "$id" =~ ^[0-9a-f]{64}$ ]] || fail "cannot resolve full ID for service $service"
    printf '%s' "$id"
}
is_running() { [[ "$(docker inspect -f '{{.State.Running}}' "$1" 2>/dev/null || true)" == true ]]; }
probe_tls() {
    SSL_CERT_FILE="$CA_FILE" python3 - "$1" "$2" <<'PY'
import json, sys, urllib.request
class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl): return None
opener = urllib.request.build_opener(NoRedirect())
try:
    with opener.open(sys.argv[1], timeout=2) as response:
        value = json.loads(response.read(4097).decode())
    raise SystemExit(0 if response.status == 200 and value.get('ok') is True
                     and value.get('state') == 'serving' and value.get('build') == sys.argv[2] else 1)
except Exception:
    raise SystemExit(1)
PY
}
wait_tls() {
    local url="$1" expected="$2" deadline=$((SECONDS + WARM_WAIT_SEC))
    while (( SECONDS < deadline )); do
        probe_tls "$url" "$expected" && return 0
        sleep 0.2
    done
    return 1
}
run_prepare() {
    local active="$1" candidate="$2" old="$3" new="$4" journal="$5"
    SSL_CERT_FILE="$CA_FILE" python3 "$ROOT/scripts/qaap-prewarm-switch.py" prepare \
        --active "$active" --candidate "$candidate" --caddy "$CADDY_ID" \
        --network "$NETWORK" --network-id "$NETWORK_ID" --project "$PROJECT" \
        --old-sha "$old" --new-sha "$new" --url "$HEALTH_URL" \
        --timeout "$SWITCH_TIMEOUT_SEC" --journal "$journal" >&2
}
run_commit() {
    local journal="$1"
    # Detached, like the updater: the worker survives its caller and only the exit status comes back.
    # The wall-clock bounds let observer_http_error timestamps be placed inside or outside a handoff.
    echo "METRIC commit_window journal=$(basename "$journal") start_unix_ms=$(python3 -c 'import time; print(int(time.time() * 1000))')"
    local status=0
    SSL_CERT_FILE="$CA_FILE" python3 "$ROOT/scripts/qaap-prewarm-switch.py" commit-detached --journal "$journal" >&2 || status=$?
    echo "METRIC commit_window journal=$(basename "$journal") end_unix_ms=$(python3 -c 'import time; print(int(time.time() * 1000))') status=$status"
    return "$status"
}
# Prints the per-step outage breakdown that qaap-prewarm-switch.py recorded in a committed journal.
print_switch_metric() {
    python3 - "$1" "$2" <<'PY' || true
import json, sys
with open(sys.argv[1], encoding='utf-8') as stream:
    j = json.load(stream)
steps = j.get('switch_steps_ms') or {}
print('METRIC switch_steps_ms handoff=%s stop_to_ready_ms=%s %s' % (sys.argv[2], j.get('stop_to_ready_ms'),
      ' '.join('%s=%s' % item for item in steps.items())))
PY
}
# Report only the timestamp distance between the writer-lock acquisition and serving markers.
# Ambiguous or absent markers are diagnostic only and never affect the handoff result.
print_backend_lock_to_serving_metric() {
    local container_id="$1" phase="$2"
    docker logs --timestamps "$container_id" 2>/dev/null | python3 -c '
import datetime, re, sys
events = {"acquired": [], "serving": []}
for line in sys.stdin:
    match = re.match(r"^(\S+) (.*)$", line.rstrip("\n"))
    if not match:
        continue
    try:
        stamp = datetime.datetime.fromisoformat(match.group(1).replace("Z", "+00:00"))
    except ValueError:
        continue
    message = match.group(2)
    if "[qaap-writer-lock] acquired after" in message:
        events["acquired"].append(stamp)
    if "[qaap-lifecycle] serving at" in message:
        events["serving"].append(stamp)
if len(events["acquired"]) == 1 and len(events["serving"]) == 1:
    value = (events["serving"][0] - events["acquired"][0]).total_seconds() * 1000
    if value >= 0:
        print(f"METRIC backend_lock_to_serving phase={sys.argv[1]} ms={value:.3f}")
    else:
        print(f"METRIC backend_lock_to_serving phase={sys.argv[1]} ms=n/a")
else:
    print(f"METRIC backend_lock_to_serving phase={sys.argv[1]} ms=n/a")
' "$phase" || printf 'METRIC backend_lock_to_serving phase=%s ms=n/a\n' "$phase"
}
# Diagnostic timeline of one handoff, in ms after the stop request: B's lock and serving log markers and the
# moment the coordinator saw B ready. Never affects the result.
print_handoff_timeline() {
    local journal="$1" container_id="$2" phase="$3"
    docker logs --timestamps "$container_id" 2>/dev/null | python3 -c '
import datetime, json, re, sys
try:
    with open(sys.argv[1], encoding="utf-8") as stream:
        j = json.load(stream)
    stop = int(j["stop_requested_unix_ms"])
except Exception:
    print(f"METRIC handoff_timeline phase={sys.argv[2]} n/a"); raise SystemExit(0)
marks = {}
for line in sys.stdin:
    match = re.match(r"^(\S+) (.*)$", line.rstrip("\n"))
    if not match:
        continue
    try:
        stamp = datetime.datetime.fromisoformat(match.group(1).replace("Z", "+00:00")).timestamp() * 1000
    except ValueError:
        continue
    for key, needle in (("b_lock", "[qaap-writer-lock] acquired after"), ("b_serving", "[qaap-lifecycle] serving at")):
        if needle in match.group(2):
            marks.setdefault(key, stamp)
ready = j.get("b_ready_unix_ms")
parts = ["%s=%d" % (key, value - stop) for key, value in sorted(marks.items())]
if ready is not None:
    parts.append("coordinator_b_ready=%d" % (int(ready) - stop))
print("METRIC handoff_timeline phase=%s %s" % (sys.argv[2], " ".join(parts)))
' "$journal" "$phase" || printf 'METRIC handoff_timeline phase=%s n/a\n' "$phase"
}
report_failure_metrics() {
    local journal="$WORK/blue-green.journal" return_journal="$WORK/green-blue.journal" bad_journal="$WORK/bad-sha.journal"
    if [[ -s "$journal" ]]; then print_switch_metric "$journal" blue-to-green
    else echo 'METRIC switch_steps_ms handoff=blue-to-green stop_to_ready_ms=n/a steps=n/a'; fi
    if [[ -n "${GREEN_ID:-}" ]]; then print_backend_lock_to_serving_metric "$GREEN_ID" blue-to-green
        print_handoff_timeline "$journal" "$GREEN_ID" blue-to-green
    else echo 'METRIC backend_lock_to_serving phase=blue-to-green ms=n/a'; fi
    if [[ -s "$return_journal" ]]; then print_switch_metric "$return_journal" green-to-blue
    else echo 'METRIC switch_steps_ms handoff=green-to-blue stop_to_ready_ms=n/a steps=n/a'; fi
    if [[ -n "${BLUE_RETURN_ID:-}" ]]; then print_backend_lock_to_serving_metric "$BLUE_RETURN_ID" green-to-blue
        print_handoff_timeline "$return_journal" "$BLUE_RETURN_ID" green-to-blue
    else echo 'METRIC backend_lock_to_serving phase=green-to-blue ms=n/a'; fi
    if [[ -s "$bad_journal.log" ]]; then
        grep -h '^METRIC rollback_steps_ms' "$bad_journal.log" || true
    elif [[ -s "$bad_journal" ]]; then
        echo 'METRIC rollback_steps_ms handoff=negative-rollback steps=n/a'
    else
        echo 'METRIC rollback_steps_ms handoff=negative-rollback steps=n/a'
    fi
    python3 - "$OBSERVER_LOG" <<'PY'
import json, sys
phases = ('handoffs', 'negative-rollback-green-only', 'return-to-blue')
try:
    with open(sys.argv[1], encoding='utf-8') as stream:
        result = json.load(stream)
except (OSError, ValueError):
    result = {}
for name in phases:
    phase = result.get('phases', {}).get(name)
    if phase is None:
        print('observer_phase=%s metrics=n/a' % name)
    else:
        print('observer_phase=%s samples=%s failures=%s timeouts=%s http_errors=%s transport_errors=%s slow_over_2s=%s max_request_latency_ms=%s max_success_gap_ms=%s versions=%s' %
              (name, phase.get('samples', 0), phase.get('failures', 0), phase.get('timeouts', 0),
               phase.get('http_errors', 0), phase.get('transport_errors', 0), phase.get('slow_over_2s', 0),
               phase.get('max_latency_ms', 0), phase.get('max_success_gap_ms', 0),
               ','.join(phase.get('versions', []))))
PY
}
assert_production_limits() {
    local container_id="$1" memory pids
    memory="$(docker inspect -f '{{.HostConfig.Memory}}' "$container_id" 2>/dev/null || true)"
    pids="$(docker inspect -f '{{.HostConfig.PidsLimit}}' "$container_id" 2>/dev/null || true)"
    [[ "$memory" == 4294967296 && "$pids" == 512 ]] || fail 'Theia container resource limits do not match production'
}
count_service() {
    docker ps -aq --no-trunc --filter "label=com.docker.compose.project=$PROJECT" --filter "label=com.docker.compose.service=$1" | wc -l | tr -d ' '
}
# After every handoff exactly one container exists for the serving color and none (not even a stopped one) for the other.
assert_clean_colors() {
    local serving="$1" idle="$2"
    [[ "$(count_service "$serving")" == 1 ]] || fail "expected exactly one $serving container, found $(count_service "$serving")"
    [[ "$(count_service "$idle")" == 0 ]] || fail "$idle left $(count_service "$idle") container(s) behind"
    [[ "$(docker ps -q --filter "label=com.docker.compose.project=$PROJECT" --filter "label=com.docker.compose.service=$serving" | wc -l | tr -d ' ')" == 1 ]] || fail "$serving is not running"
}
check_caddy() { is_running "$CADDY_ID" || fail 'Caddy stopped during handoff'; }
prepare_candidate() {
    local active="$1" service="$2"
    env -u QAAP_THEIA_IMAGE python3 "$ROOT/scripts/qaap-prewarm-candidate.py" --active-id "$active" \
        --project "$PROJECT" --idle-service "$service" --image-id "$IMAGE_ID"
}
verify_route() {
    local expected="$1"
    wait_tls "$HEALTH_URL" "$expected" || fail 'HTTPS route did not report expected readiness identity'
    check_caddy
}

BLUE_SHA="$(printf 'qaap-synthetic-blue:%s' "$EXPECTED_BUILD_SHA" | sha256sum | cut -c1-40)"
GREEN_SHA="$(printf 'qaap-synthetic-green:%s' "$EXPECTED_BUILD_SHA" | sha256sum | cut -c1-40)"
BAD_SHA="$(printf 'qaap-synthetic-invalid:%s' "$EXPECTED_BUILD_SHA" | sha256sum | cut -c1-40)"
[[ "$BLUE_SHA" != "$GREEN_SHA" && "$BAD_SHA" != "$GREEN_SHA" && "$BAD_SHA" != "$BLUE_SHA" ]] || fail 'synthetic SHA collision'

STEP='creating disposable TLS CA and localhost certificate'
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -keyout "$WORK/ca.key" -out "$CA_FILE" -subj '/CN=Qaap ephemeral integration CA' >/dev/null 2>&1 || fail 'ephemeral CA generation failed'
openssl req -newkey rsa:2048 -nodes -keyout "$WORK/server.key" -out "$WORK/server.csr" -subj '/CN=localhost' >/dev/null 2>&1 || fail 'localhost key generation failed'
printf 'subjectAltName=DNS:localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth\n' > "$WORK/server.ext"
openssl x509 -req -in "$WORK/server.csr" -CA "$CA_FILE" -CAkey "$WORK/ca.key" -CAcreateserial -days 1 -extfile "$WORK/server.ext" -out "$WORK/server.crt" >/dev/null 2>&1 || fail 'localhost certificate signing failed'
rm -f "$WORK/ca.key" "$WORK/ca.srl" "$WORK/server.csr" "$WORK/server.ext"

STEP='writing minimal disposable Compose project'
cat > "$COMPOSE" <<EOF
name: ${PROJECT}
services:
  theia:
    image: "${IMAGE}"
    restart: "no"
    mem_limit: 4g
    pids_limit: 512
    environment:
      QAAP_BUILD_SHA: "${BLUE_SHA}"
      QAAP_WRITER_LOCK_FILE: /home/theia/.qaap/deploy/writer.lock
      QAAP_WRITER_LOCK_TIMEOUT_SEC: "300"
      NODE_ENV: production
      QAAP_SKIP_AUTH: "false"
      QAAP_GITHUB_CLIENT_ID: qaap-inert-integration-client
      QAAP_GITHUB_CLIENT_SECRET: qaap-inert-integration-secret
      QAAP_OAUTH_PUBLIC_URL: https://localhost.invalid
      QAAP_IDE_PORT: "4873"
      PORT: "4873"
    volumes:
      - qaap-data:/home/theia/.qaap
    networks:
      default:
        aliases: [theia]
    labels:
      ${LABEL_KEY}: "${RUN}"
  theia-green:
    image: "${IMAGE}"
    profiles: [green]
    restart: "no"
    mem_limit: 4g
    pids_limit: 512
    environment:
      QAAP_BUILD_SHA: "${GREEN_SHA}"
      QAAP_WRITER_LOCK_FILE: /home/theia/.qaap/deploy/writer.lock
      QAAP_WRITER_LOCK_TIMEOUT_SEC: "300"
      NODE_ENV: production
      QAAP_SKIP_AUTH: "false"
      QAAP_GITHUB_CLIENT_ID: qaap-inert-integration-client
      QAAP_GITHUB_CLIENT_SECRET: qaap-inert-integration-secret
      QAAP_OAUTH_PUBLIC_URL: https://localhost.invalid
      QAAP_IDE_PORT: "4873"
      PORT: "4873"
    volumes:
      - qaap-data:/home/theia/.qaap
    networks: [default]
    labels:
      ${LABEL_KEY}: "${RUN}"
  caddy:
    image: "${CADDY_IMAGE:-caddy:2-alpine}"
    restart: "no"
    ports:
      - "127.0.0.1::443"
    volumes:
      - "${WORK}/Caddyfile:/etc/caddy/Caddyfile:ro"
      - "${WORK}/server.crt:/etc/caddy/server.crt:ro"
      - "${WORK}/server.key:/etc/caddy/server.key:ro"
    networks: [default]
    labels:
      ${LABEL_KEY}: "${RUN}"
volumes:
  qaap-data:
    labels:
      ${LABEL_KEY}: "${RUN}"
networks:
  default:
    name: ${PROJECT}_default
    labels:
      ${LABEL_KEY}: "${RUN}"
EOF
cat > "$WORK/Caddyfile" <<'EOF'
{
    auto_https off
}

https://localhost {
    tls /etc/caddy/server.crt /etc/caddy/server.key
    reverse_proxy theia:4873 {
        lb_try_duration 60s
        lb_try_interval 250ms
        stream_close_delay 5m
        transport http {
            keepalive 30s
        }
    }
}
EOF
chmod 600 "$COMPOSE" "$WORK/Caddyfile" "$WORK/server.key"
STEP='validating Compose syntax without starting a daemon'
docker compose -p "$PROJECT" -f "$COMPOSE" --profile green config -q >/dev/null 2>&1 || fail 'Compose config validation failed'
export COMPOSE_FILE="$COMPOSE"
if [[ "$CONFIG_ONLY" == 1 ]]; then
    echo 'OK: generated Compose config validates without starting containers or contacting a daemon'
    exit 0
fi

STEP='checking image and starting the real blue backend and Caddy'
docker image inspect "$IMAGE" >/dev/null 2>&1 || fail 'Theia image is unavailable locally'
IMAGE_ID="$(docker image inspect -f '{{.Id}}' "$IMAGE" 2>/dev/null)"
[[ "$IMAGE_ID" =~ ^sha256:[0-9a-f]{64}$ ]] || fail 'image ID is ambiguous'
COMPOSE_STARTED=1
compose --profile green up -d theia caddy || fail 'initial backend/Caddy startup failed'
BLUE_ID="$(container_id theia)"
assert_production_limits "$BLUE_ID"
CADDY_ID="$(container_id caddy)"
NETWORK="${PROJECT}_default"
NETWORK_ID="$(docker network inspect -f '{{.Id}}' "$NETWORK" 2>/dev/null || true)"
[[ "$NETWORK_ID" =~ ^[0-9a-f]{64}$ ]] || fail 'Compose default network identity is ambiguous'
PORT_PUBLISHED="$(docker compose -p "$PROJECT" -f "$COMPOSE" port caddy 443 2>/dev/null | sed -n 's/^127\.0\.0\.1:\([0-9][0-9]*\)$/\1/p')"
[[ "$PORT_PUBLISHED" =~ ^[1-9][0-9]*$ ]] || fail 'Caddy was not published on an ephemeral loopback port'
HEALTH_URL="https://localhost:${PORT_PUBLISHED}/qaap/api/health?probe=ready"
wait_tls "$HEALTH_URL" "$BLUE_SHA" || fail 'blue did not become ready through trusted local HTTPS'
echo 'runtime identities are synthetic overrides; both backends use the same immutable image'
echo "image_build_sha=${EXPECTED_BUILD_SHA} blue_identity=${BLUE_SHA} green_identity=${GREEN_SHA}"

STEP='starting independent HTTPS observer'
set_observer_phase handoffs
SSL_CERT_FILE="$CA_FILE" python3 "$ROOT/scripts/qaap-prewarm-observer.py" --url "$HEALTH_URL" --phase-file "$OBSERVER_PHASE" --stop-after-phase return-to-blue --rollback-request-timeout "$(( (ROLLBACK_BUDGET_MS + 999) / 1000 ))" >"$OBSERVER_LOG" 2>/dev/null &
OBSERVER_PID=$!
sleep 0.5

STEP='prewarming green and committing blue to green'
GREEN_ID="$(prepare_candidate "$BLUE_ID" theia-green)" || fail 'candidate CLI could not prepare green'
[[ "$GREEN_ID" =~ ^[0-9a-f]{64}$ ]] || fail 'candidate CLI returned an ambiguous green ID'
JOURNAL="$WORK/blue-green.journal"
run_prepare "$BLUE_ID" "$GREEN_ID" "$BLUE_SHA" "$GREEN_SHA" "$JOURNAL" || fail 'prepare blue-to-green failed'
run_commit "$JOURNAL" || fail 'commit blue-to-green failed'
print_switch_metric "$JOURNAL" blue-to-green
print_backend_lock_to_serving_metric "$GREEN_ID" blue-to-green
print_handoff_timeline "$JOURNAL" "$GREEN_ID" blue-to-green
verify_route "$GREEN_SHA"
assert_clean_colors theia-green theia
assert_production_limits "$GREEN_ID"
[[ "$(docker inspect -f '{{.HostConfig.RestartPolicy.Name}}' "$GREEN_ID")" == unless-stopped ]] || fail 'promoted green did not receive a restart policy'
docker image inspect "$QAAP_ROLLBACK_IMAGE_TAG" >/dev/null 2>&1 || fail 'retired blue image was not kept tagged for rollback'

STEP='proving expected-SHA failure triggers automatic rollback'
set_observer_phase negative-rollback-green-only
BLUE_BAD_ID="$(prepare_candidate "$GREEN_ID" theia)" || fail 'candidate CLI could not prepare rollback probe'
[[ "$BLUE_BAD_ID" =~ ^[0-9a-f]{64}$ ]] || fail 'candidate CLI returned an ambiguous rollback-probe ID'
BAD_JOURNAL="$WORK/bad-sha.journal"
run_prepare "$GREEN_ID" "$BLUE_BAD_ID" "$GREEN_SHA" "$BAD_SHA" "$BAD_JOURNAL" || fail 'prepare for expected-SHA failure failed'
if run_commit "$BAD_JOURNAL" 2>"$BAD_JOURNAL.commit-output"; then fail 'wrong expected SHA unexpectedly committed'; fi
if ! grep -Fq 'local serving build SHA mismatch' "$BAD_JOURNAL.log"; then
    echo '--- negative commit log (tail) ---' >&2; tail -n 30 "$BAD_JOURNAL.log" >&2 || true
    echo '--- negative commit stderr (tail) ---' >&2; tail -n 30 "$BAD_JOURNAL.commit-output" >&2 || true
    fail 'negative commit did not fail specifically for local serving build SHA mismatch'
fi
verify_route "$GREEN_SHA"
assert_clean_colors theia-green theia
assert_production_limits "$GREEN_ID"
grep -h '^METRIC' "$BAD_JOURNAL.log" | sed 's/^METRIC /METRIC negative-rollback /' || true
python3 - "$BAD_JOURNAL" <<'PY' || fail 'failed commit did not persist automatic aborted rollback'
import json, sys
with open(sys.argv[1], encoding='utf-8') as stream:
    raise SystemExit(0 if json.load(stream).get('phase') == 'aborted' else 1)
PY
set_observer_phase handoffs

STEP='prewarming blue and completing green-to-blue return'
BLUE_RETURN_ID="$(prepare_candidate "$GREEN_ID" theia)" || fail 'candidate CLI could not prepare blue return'
[[ "$BLUE_RETURN_ID" =~ ^[0-9a-f]{64}$ ]] || fail 'candidate CLI returned an ambiguous blue ID'
RETURN_JOURNAL="$WORK/green-blue.journal"
run_prepare "$GREEN_ID" "$BLUE_RETURN_ID" "$GREEN_SHA" "$BLUE_SHA" "$RETURN_JOURNAL" || fail 'prepare green-to-blue failed'
run_commit "$RETURN_JOURNAL" || fail 'commit green-to-blue failed'
print_switch_metric "$RETURN_JOURNAL" green-to-blue
print_backend_lock_to_serving_metric "$BLUE_RETURN_ID" green-to-blue
print_handoff_timeline "$RETURN_JOURNAL" "$BLUE_RETURN_ID" green-to-blue
verify_route "$BLUE_SHA"
assert_clean_colors theia theia-green
assert_production_limits "$BLUE_RETURN_ID"
check_caddy
set_observer_phase return-to-blue

STEP='collecting independent observer measurements'
if ! timeout 10s tail --pid="$OBSERVER_PID" -f /dev/null; then
    fail 'observer did not stop after its final return-to-blue measurement'
fi
wait "$OBSERVER_PID" || fail 'observer did not finish cleanly'
OBSERVER_PID=''
python3 - "$OBSERVER_LOG" "$ROLLBACK_BUDGET_MS" "$BLUE_SHA" "$GREEN_SHA" <<'PY' || fail 'observer saw failures, an excessive latency/gap, or the wrong identity during rollback'
import json, sys
with open(sys.argv[1], encoding='utf-8') as stream:
    result = json.load(stream)
budget = int(sys.argv[2])
expected = set(sys.argv[3:])
print('observer_samples=%d observer_failures=%d max_request_latency_ms=%s max_success_gap_ms=%s observed_versions=%s' %
      (result['samples'], result['failures'], result['max_latency_ms'],
       result['max_success_gap_ms'], ','.join(result['versions'])))
rollback = result['phases'].get('negative-rollback-green-only', {})
for name, phase in sorted(result['phases'].items()):
    print('observer_phase=%s samples=%d failures=%d timeouts=%d http_errors=%d transport_errors=%d slow_over_2s=%d max_request_latency_ms=%s max_success_gap_ms=%s versions=%s' %
          (name, phase.get('samples', 0), phase.get('failures', 0), phase.get('timeouts', 0),
           phase.get('http_errors', 0), phase.get('transport_errors', 0), phase.get('slow_over_2s', 0),
           phase.get('max_latency_ms', 0), phase.get('max_success_gap_ms', 0),
           ','.join(phase.get('versions', []))))
    for event in phase.get('http_error_events', []):
        print('observer_http_error phase=%s status=%s at_unix_ms=%s retry_after=%s' %
              (name, event.get('status'), event.get('at_unix_ms'), event.get('retry_after')))
raise SystemExit(0 if result['samples'] > 0 and result['failures'] == 0
                 and result['timeouts'] == 0 and result['http_errors'] == 0
                 and result['transport_errors'] == 0
                 and result['max_latency_ms'] <= budget
                 and result['max_success_gap_ms'] <= budget
                 and result['phases'].get('handoffs', {}).get('max_latency_ms', 0) <= 5000
                 and result['phases'].get('handoffs', {}).get('max_success_gap_ms', 0) <= 5000
                 and set(result['versions']) == expected
                 and rollback.get('samples', 0) > 0 and rollback.get('failures') == 0
                 and rollback.get('timeouts') == 0 and rollback.get('http_errors') == 0
                 and rollback.get('transport_errors') == 0
                 and rollback.get('max_latency_ms', 0) <= budget
                 and rollback.get('max_success_gap_ms', 0) <= budget
                 and set(rollback.get('versions', [])) == {sys.argv[4]}
                 and result['phases'].get('return-to-blue', {}).get('samples', 0) > 0
                 and result['phases']['return-to-blue'].get('failures', 0) == 0
                 and set(result['phases']['return-to-blue'].get('versions', [])) == {sys.argv[3]} else 1)
PY

echo 'OK: real same-image Compose blue -> green -> blue, automatic wrong-SHA rollback, trusted localhost TLS, observer failures=0 and readiness gap <= 5000 ms'
