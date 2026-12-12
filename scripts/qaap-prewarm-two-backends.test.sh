#!/usr/bin/env bash
# Real-image, two-backend check for the pre-warmed writer-lock handoff.
# IMAGE=<ref> EXPECTED_BUILD_SHA=<40 hex> bash scripts/qaap-prewarm-two-backends.test.sh
set -euo pipefail

IMAGE="${IMAGE:?set IMAGE=<image ref>}"
EXPECTED_BUILD_SHA="${EXPECTED_BUILD_SHA:?set EXPECTED_BUILD_SHA to the image QAAP_BUILD_SHA}"
[[ "$EXPECTED_BUILD_SHA" =~ ^[0-9a-f]{40}$ ]] || { echo 'EXPECTED_BUILD_SHA must be 40 lowercase hex characters' >&2; exit 2; }
WARM_WAIT_SEC="${WARM_WAIT_SEC:-120}"
HANDOFF_TIMEOUT_SEC="${HANDOFF_TIMEOUT_SEC:-90}"
HANDOFF_BUDGET_SEC="${HANDOFF_BUDGET_SEC:-5}"
[[ "$WARM_WAIT_SEC" =~ ^[1-9][0-9]*$ && "$HANDOFF_TIMEOUT_SEC" =~ ^[1-9][0-9]*$ && "$HANDOFF_BUDGET_SEC" =~ ^[1-9][0-9]*$ ]] || {
    echo 'wait limits must be positive integer seconds' >&2; exit 2;
}
PORT="${QAAP_IDE_PORT:-4873}"
[[ "$PORT" =~ ^[0-9]+$ && "$PORT" -ge 1 && "$PORT" -le 65535 ]] || { echo 'invalid QAAP_IDE_PORT' >&2; exit 2; }

RUN_ID="qaap-prewarm-pair-${GITHUB_RUN_ID:-local}-$(python3 -c 'import uuid; print(uuid.uuid4().hex)')"
VOLUME="${RUN_ID}-data"
LABEL_KEY=qaap.prewarm.two-backends.test
LOCK_FILE=/home/theia/.qaap/deploy/writer.lock
A_NAME="${RUN_ID}-a"
B_NAME="${RUN_ID}-b"
C_NAME="${RUN_ID}-new-a"
A_ID=''
B_ID=''
C_ID=''
A_STATE_FILE="${TMPDIR:-/tmp}/${RUN_ID}-a-state.json"
A_LOGS_FILE="${TMPDIR:-/tmp}/${RUN_ID}-a-logs.txt"
VOLUME_CREATED=0
fail() { echo "FAIL: $*" >&2; exit 1; }

# Cleanup only resources bearing this run's unique ownership label. IDs are
# preferred, while labels also cover a failure between create and ID capture.
cleanup() {
    local id name
    rm -f "$A_STATE_FILE" "$A_LOGS_FILE"
    for id in "$A_ID" "$B_ID" "$C_ID"; do
        [[ -n "$id" ]] || continue
        if [[ "$(docker inspect -f '{{ index .Config.Labels "'"$LABEL_KEY"'" }}' "$id" 2>/dev/null || true)" == "$RUN_ID" ]]; then
            docker rm -f "$id" >/dev/null 2>&1 || true
        fi
    done
    for name in "$A_NAME" "$B_NAME" "$C_NAME"; do
        if [[ "$(docker inspect -f '{{ index .Config.Labels "'"$LABEL_KEY"'" }}' "$name" 2>/dev/null || true)" == "$RUN_ID" ]]; then
            docker rm -f "$name" >/dev/null 2>&1 || true
        fi
    done
    if (( VOLUME_CREATED )) && [[ "$(docker volume inspect -f '{{ index .Labels "'"$LABEL_KEY"'" }}' "$VOLUME" 2>/dev/null || true)" == "$RUN_ID" ]]; then
        docker volume rm -f "$VOLUME" >/dev/null 2>&1 || true
    fi
}
trap cleanup EXIT

docker image inspect "$IMAGE" >/dev/null 2>&1 || fail 'image is unavailable'
docker volume create --label "$LABEL_KEY=$RUN_ID" "$VOLUME" >/dev/null 2>&1 || fail 'could not create disposable local volume'
VOLUME_CREATED=1
# A local named volume mounted at Qaap home is disposable and contains no host data.
docker run --rm --network none -u 0 -v "${VOLUME}:/home/theia/.qaap" --entrypoint sh "$IMAGE" \
    -ec 'chmod 1777 /home/theia/.qaap' >/dev/null 2>&1 || fail 'could not prepare disposable Qaap volume'

common_env=(
    -e "QAAP_WRITER_LOCK_FILE=$LOCK_FILE"
    -e QAAP_WRITER_LOCK_TIMEOUT_SEC=300
    -e NODE_ENV=production
    -e QAAP_SKIP_AUTH=false
    -e QAAP_GITHUB_CLIENT_ID=qaap-prewarm-inert-test-client
    -e QAAP_GITHUB_CLIENT_SECRET=qaap-prewarm-inert-test-secret
    -e QAAP_OAUTH_PUBLIC_URL=https://prewarm.invalid
    -e "QAAP_IDE_PORT=$PORT"
    -e "PORT=$PORT"
)
docker create --name "$A_NAME" --label "$LABEL_KEY=$RUN_ID" --network none --init \
    -v "${VOLUME}:/home/theia/.qaap" "${common_env[@]}" "$IMAGE" >/dev/null 2>&1 || fail 'could not create active backend A'
A_ID="$(docker inspect -f '{{.Id}}' "$A_NAME")"
[[ "$A_ID" =~ ^[0-9a-f]{64}$ ]] || fail 'could not capture complete A container ID'
docker start "$A_ID" >/dev/null 2>&1 || fail 'could not start backend A'

# Probes run inside the container over loopback. No host ports or app data are exposed.
probe_ready() {
    local cid="$1"
    local status
    local output
    if output="$(timeout 5s docker exec "$cid" node -e '
const http=require("http"), expected=process.argv[1], port=Number(process.argv[2]);
function get(path){return new Promise(resolve=>{const req=http.get({host:"127.0.0.1",port,path},res=>{let body="";res.setEncoding("utf8");res.on("data",x=>body+=x);res.on("end",()=>{try{resolve({status:res.statusCode,json:JSON.parse(body)})}catch{resolve({status:res.statusCode,json:{}})}})});req.on("error",()=>resolve({status:0,json:{}}));req.setTimeout(900,()=>{req.destroy();resolve({status:0,json:{}})})})}
Promise.all([get("/qaap/api/auth/config"),get("/qaap/api/health?probe=ready")]).then(([auth,ready])=>{process.stdout.write("PROBE_EXECUTED");process.exitCode=auth.status===200&&auth.json.skipAuth===false&&auth.json.productionRuntime===true&&auth.json.oauthConfigured===true&&auth.json.build===expected&&ready.status===200&&ready.json.ok===true&&ready.json.state==="serving"&&ready.json.build===expected?0:1});' \
        "$EXPECTED_BUILD_SHA" "$PORT" 2>&1)"; then
        [[ "$output" == *PROBE_EXECUTED* ]] || fail "docker exec readiness probe returned no execution evidence for $cid"
        return 0
    else
        status=$?
        if [[ $status -eq 1 && "$output" == *PROBE_EXECUTED* ]]; then return 1; fi
        fail "docker exec readiness probe failed or timed out for $cid (status $status)"
    fi
}
probe_listening() {
    local cid="$1"
    timeout 5s docker exec "$cid" python3 -c '
import re,sys
port=int(sys.argv[1]); wanted=("%04X" % port); found=False
for path in ("/proc/net/tcp", "/proc/net/tcp6"):
    with open(path) as source:
        lines=source.read().splitlines()
    if not lines:
        raise SystemExit("missing proc header: "+path)
    header=lines[0].split()
    if len(header)<4 or header[0]!="sl" or header[1]!="local_address" or header[2] not in ("rem_address", "remote_address") or header[3]!="st":
        raise SystemExit("invalid proc header: "+path)
    address_length=8 if path.endswith("/tcp") else 32
    for line in lines[1:]:
        fields=line.split()
        if len(fields)<4: raise SystemExit("invalid proc row: "+path)
        address,sep,local_port=fields[1].rpartition(":")
        if not sep or len(address)!=address_length or not re.fullmatch(r"[0-9A-Fa-f]+",address) or not re.fullmatch(r"[0-9A-Fa-f]{4}",local_port) or not re.fullmatch(r"[0-9A-Fa-f]{2}",fields[3]):
            raise SystemExit("invalid proc row: "+path)
        if local_port.upper()==wanted and fields[3].upper()=="0A": found=True
print("LISTEN" if found else "CLOSED")' "$PORT" 2>/dev/null
}
wait_ready() {
    local cid="$1" seconds="$2" iteration
    for ((iteration=0; iteration<seconds*4; iteration++)); do
        local running
        running="$(docker inspect -f '{{.State.Running}}' "$cid" 2>/dev/null || true)"
        [[ "$running" == true ]] || return 1
        if probe_ready "$cid"; then return 0; fi
        sleep 0.25
    done
    return 1
}

echo "Waiting up to ${WARM_WAIT_SEC}s for A readiness (image build ${EXPECTED_BUILD_SHA}, port ${PORT})..."
wait_ready "$A_ID" "$WARM_WAIT_SEC" || fail 'A did not become ready with the expected build and port'
[[ "$(probe_listening "$A_ID")" == LISTEN ]] || fail 'A readiness passed without positive LISTEN evidence'
echo 'ok - A health probe reports serving with the expected build; configured port is listening'

docker create --name "$B_NAME" --label "$LABEL_KEY=$RUN_ID" --network none --init \
    -v "${VOLUME}:/home/theia/.qaap" "${common_env[@]}" "$IMAGE" >/dev/null 2>&1 || fail 'could not create candidate backend B'
B_ID="$(docker inspect -f '{{.Id}}' "$B_NAME")"
[[ "$B_ID" =~ ^[0-9a-f]{64}$ ]] || fail 'could not capture complete B container ID'
echo 'Checking stopped B against the running A with the production verifier...'
python3 scripts/qaap-prewarm-lock.py compatible "$A_ID" "$B_ID" --timeout 20 || fail 'compatible gate rejected the stopped candidate'

docker start "$B_ID" >/dev/null 2>&1 || fail 'could not start candidate backend B'
startup_listener="$(probe_listening "$B_ID")" || fail 'B startup port state could not be proven'
[[ "$startup_listener" == CLOSED ]] || fail 'B port was listening at startup'
echo 'ok - B has positive CLOSED evidence while A remains active'
probe_ready "$A_ID" || fail 'A stopped serving while B started'

echo "Waiting up to ${HANDOFF_TIMEOUT_SEC}s for verifier handoff evidence..."
python3 scripts/qaap-prewarm-lock.py handoff "$A_ID" "$B_ID" --timeout "$HANDOFF_TIMEOUT_SEC" || fail 'handoff gate did not prove B is waiting on the shared lock with listener evidence'
[[ "$(probe_listening "$A_ID")" == LISTEN ]] || fail 'A lost positive LISTEN evidence after verifier handoff'
[[ "$(probe_listening "$B_ID")" == CLOSED ]] || fail 'B lost positive CLOSED evidence after verifier handoff'
probe_ready "$A_ID" || fail 'A was not healthy after B handoff evidence'
if probe_ready "$B_ID"; then fail 'B became ready while A still held the writer lock'; fi
echo 'ok - verifier proved the live A/B lock handoff; A remains healthy'

# Capture the complete observed relay: immediately before docker stop through
# B's first valid ready response. Keep stopped A until normal trap cleanup.
probe_ready "$A_ID" || fail 'A was not ready immediately before stop'
[[ "$(probe_listening "$A_ID")" == LISTEN ]] || fail 'A lacked positive LISTEN evidence immediately before stop'
[[ "$(probe_listening "$B_ID")" == CLOSED ]] || fail 'B was not positively CLOSED immediately before stop'
stop_start_ns="$(python3 -c 'import time; print(time.monotonic_ns())')"
docker stop --time 10 "$A_ID" >/dev/null 2>&1 || fail 'docker stop A failed'
stop_done_ns="$(python3 -c 'import time; print(time.monotonic_ns())')"
ready_deadline=$((SECONDS + HANDOFF_TIMEOUT_SEC))
until probe_ready "$B_ID"; do
    (( SECONDS < ready_deadline )) || fail 'B did not become ready after A released the lock'
    sleep 0.1
done
ready_end_ns="$(python3 -c 'import time; print(time.monotonic_ns())')"
total_ms=$(( (ready_end_ns - stop_start_ns) / 1000000 ))
stop_ms=$(( (stop_done_ns - stop_start_ns) / 1000000 ))
readiness_ms=$(( (ready_end_ns - stop_done_ns) / 1000000 ))
[[ "$(probe_listening "$B_ID")" == LISTEN ]] || fail 'B readiness passed without positive LISTEN evidence'

# Theia gracefulShutdown handles SIGTERM, awaits ordered contribution cleanup,
# and intentionally exits 1. Validate Docker state and the complete log evidence.
docker inspect -f '{{json .State}}' "$A_ID" >"$A_STATE_FILE" || fail 'could not inspect stopped A'
docker logs "$A_ID" >"$A_LOGS_FILE" 2>&1 || fail 'could not capture complete stopped A logs'
python3 - "$A_STATE_FILE" "$A_LOGS_FILE" <<'PY' || fail 'A graceful SIGTERM shutdown evidence was rejected'
import json, sys
with open(sys.argv[1], encoding='utf-8') as source:
    state = json.load(source)
with open(sys.argv[2], encoding='utf-8', errors='replace') as source:
    logs = source.read()
if state.get('Status') != 'exited' or state.get('Running') is not False:
    raise SystemExit('A did not reach exited state')
if state.get('ExitCode') != 1 or state.get('OOMKilled') is not False or 'Error' not in state or state.get('Error'):
    raise SystemExit('A exit status, OOM, or Docker error evidence is invalid')
lines = logs.lower().splitlines()
started = [i for i, line in enumerate(lines) if '>>> stopping backend contributions...' in line]
finished = [i for i, line in enumerate(lines) if '<<< all backend contributions have been stopped.' in line]
if len(started) != 1 or len(finished) != 1 or started[0] >= finished[0]:
    raise SystemExit('ordered contribution shutdown markers are missing or ambiguous')
failures = ('backend contributions cleanup failed', 'backend root container cleanup failed',
            'could not stop contribution', 'could not initialize contribution',
            'could not configure contribution', 'could not start contribution',
            'timed out', 'timeout', 'uncaught exception')
if any(marker in line for marker in failures for line in lines):
    raise SystemExit('shutdown logs contain cleanup, contribution, crash, or timeout errors')
print('ok - A graceful SIGTERM shutdown verified')
PY
# A fresh, stopped container with the same mount must now be compatible with B,
# proving the promoted backend owns the shared canonical lock.
docker create --name "$C_NAME" --label "$LABEL_KEY=$RUN_ID" --network none --init \
    -v "${VOLUME}:/home/theia/.qaap" "${common_env[@]}" "$IMAGE" >/dev/null 2>&1 || fail 'could not create post-promotion stopped A'
C_ID="$(docker inspect -f '{{.Id}}' "$C_NAME")"
[[ "$C_ID" =~ ^[0-9a-f]{64}$ ]] || fail 'could not capture complete post-promotion A ID'
python3 scripts/qaap-prewarm-lock.py compatible "$B_ID" "$C_ID" --timeout 20 || fail 'promoted B did not prove ownership of the shared lock'
echo 'ok - promoted B is lock holder; a fresh stopped A passes compatible'
echo "observed_stop_to_ready_total=${total_ms}ms"
echo "observed_docker_stop=${stop_ms}ms"
echo "observed_readiness_after_stop=${readiness_ms}ms"
echo 'measurement=direct observed upper bound; includes Docker exec and probes; excludes Caddy latency'
(( total_ms <= HANDOFF_BUDGET_SEC * 1000 )) || fail "complete stop-to-ready relay exceeded ${HANDOFF_BUDGET_SEC}s budget"
echo 'all two-backend prewarm checks passed'
