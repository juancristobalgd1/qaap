#!/usr/bin/env bash
# Real-image check for the pre-warmed handoff writer lock.
# IMAGE=<ref> EXPECTED_BUILD_SHA=<40 hex> bash scripts/qaap-writer-lock-prewarm.test.sh
set -euo pipefail

IMAGE="${IMAGE:?set IMAGE=<image ref>}"
EXPECTED_BUILD_SHA="${EXPECTED_BUILD_SHA:?set EXPECTED_BUILD_SHA to the image QAAP_BUILD_SHA}"
[[ "$EXPECTED_BUILD_SHA" =~ ^[0-9a-f]{40}$ ]] || { echo 'EXPECTED_BUILD_SHA must be 40 lowercase hex characters' >&2; exit 2; }
WARM_WAIT_SEC="${WARM_WAIT_SEC:-90}"
HANDOFF_BUDGET_SEC="${HANDOFF_BUDGET_SEC:-5}"
[[ "$WARM_WAIT_SEC" =~ ^[1-9][0-9]*$ && "$HANDOFF_BUDGET_SEC" =~ ^[1-9][0-9]*$ ]] || { echo 'wait limits must be positive integer seconds' >&2; exit 2; }
PORT="${QAAP_IDE_PORT:-4873}" # Dockerfile ARG default; keep aligned with the actual image.
[[ "$PORT" =~ ^[0-9]+$ && "$PORT" -ge 1 && "$PORT" -le 65535 ]] || { echo 'invalid QAAP_IDE_PORT' >&2; exit 2; }
RUN_ID="qaap-wl-${GITHUB_RUN_ID:-local}-$(python3 -c 'import uuid; print(uuid.uuid4().hex)')"
VOL="${RUN_ID}-lock"
STATE_VOL="${RUN_ID}-state"
A="${RUN_ID}-holder"
B="${RUN_ID}-warm"
LOCK_DIR=/qaap-lock
LOCK_FILE="${LOCK_DIR}/writer.lock"
fail=0

cleanup() {
    for container in "$A" "$B"; do
        if [[ "$(docker inspect -f '{{ index .Config.Labels "qaap.prewarm.test" }}' "$container" 2>/dev/null || true)" == "$RUN_ID" ]]; then
            docker rm -f "$container" >/dev/null 2>&1 || true
        fi
    done
    for volume in "$VOL" "$STATE_VOL"; do
        if [[ "$(docker volume inspect -f '{{ index .Labels "qaap.prewarm.test" }}' "$volume" 2>/dev/null || true)" == "$RUN_ID" ]]; then
            docker volume rm -f "$volume" >/dev/null 2>&1 || true
        fi
    done
}
trap cleanup EXIT

# Fail on Docker API/exec errors; do not let an unavailable probe look like a closed listener.
docker image inspect "$IMAGE" >/dev/null
docker volume create --label "qaap.prewarm.test=$RUN_ID" "$VOL" >/dev/null
docker volume create --label "qaap.prewarm.test=$RUN_ID" "$STATE_VOL" >/dev/null
docker run --rm --network none -u 0 -v "${VOL}:${LOCK_DIR}" --entrypoint sh "$IMAGE" -ec "chmod 1777 '${LOCK_DIR}'"
docker run --rm --network none -u 0 -v "${STATE_VOL}:/state" --entrypoint sh "$IMAGE" -ec 'chmod 1777 /state'
# Seed disposable SQLite state before the blocked boot, then retain it on the named test volume.
docker run --rm --network none -v "${STATE_VOL}:/state" --entrypoint node "$IMAGE" -e \
    "const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync('/state/prewarm.sqlite');d.exec('CREATE TABLE probe (value TEXT)');d.prepare('INSERT INTO probe VALUES (?)').run('seed');d.close()"

uid="$(docker run --rm --network none --entrypoint id "$IMAGE" -u theia)"
[[ "$uid" =~ ^[0-9]+$ ]] || { echo 'could not resolve image theia uid' >&2; exit 1; }
docker run -d --name "$A" --label "qaap.prewarm.test=$RUN_ID" --network none --user "$uid" -v "${VOL}:${LOCK_DIR}" \
    --entrypoint flock "$IMAGE" -x "$LOCK_FILE" sleep 3600 >/dev/null
# Prove A owns the lock, not merely that the contender command failed.
LOCK_CONFLICT_EXIT=75
for _ in $(seq 1 50); do
    result=0
    docker exec "$A" flock -E "$LOCK_CONFLICT_EXIT" -x -n "$LOCK_FILE" true >/dev/null 2>&1 || result=$?
    if [[ "$result" == "$LOCK_CONFLICT_EXIT" ]]; then break; fi
    if [[ "$result" != 0 ]]; then
        echo "holder A lock probe failed with unexpected status $result" >&2
        exit 1
    fi
    sleep 0.1
done
result=0
docker exec "$A" flock -E "$LOCK_CONFLICT_EXIT" -x -n "$LOCK_FILE" true >/dev/null 2>&1 || result=$?
if [[ "$result" != "$LOCK_CONFLICT_EXIT" ]]; then
    echo "holder A did not prove lock contention (flock status $result)" >&2
    exit 1
fi

# Production runtime with auth enabled and inert, unreachable OAuth test values.
docker run -d --name "$B" --label "qaap.prewarm.test=$RUN_ID" --network none -v "${VOL}:${LOCK_DIR}" -v "${STATE_VOL}:/home/theia/.qaap" \
    -e QAAP_WRITER_LOCK_FILE="$LOCK_FILE" -e QAAP_WRITER_LOCK_TIMEOUT_SEC=300 \
    -e NODE_ENV=production -e QAAP_SKIP_AUTH=false \
    -e QAAP_GITHUB_CLIENT_ID=qaap-prewarm-inert-test-client \
    -e QAAP_GITHUB_CLIENT_SECRET=qaap-prewarm-inert-test-secret \
    -e QAAP_OAUTH_PUBLIC_URL=https://prewarm.invalid \
    -e QAAP_IDE_PORT="$PORT" -e PORT="$PORT" "$IMAGE" >/dev/null

echo "waiting up to ${WARM_WAIT_SEC}s for B to block on the writer lock..."
reached=0
for _ in $(seq 1 "$((WARM_WAIT_SEC * 2))"); do
    if docker logs "$B" 2>&1 | grep -q '\[qaap-writer-lock\] waiting'; then reached=1; break; fi
    running="$(docker inspect -f '{{.State.Running}}' "$B")"
    [[ "$running" == true ]] || { docker logs "$B" 2>&1 | tail -40; echo 'B exited before lock wait' >&2; exit 1; }
    sleep 0.5
done
[[ "$reached" == 1 ]] || { docker logs "$B" 2>&1 | tail -40; echo 'B never reported writer-lock wait' >&2; exit 1; }

inspect() {
    docker exec -e QAAP_TEST_LOCK_FILE="$LOCK_FILE" "$B" sh -ec '
        node_pid=""
        node_count=0
        for p in /proc/[0-9]*; do
            [ -r "$p/comm" ] || continue
            [ "$(cat "$p/comm")" = node ] || continue
            cmdline=$(tr "\\000" " " < "$p/cmdline")
            case "$cmdline" in *"src-gen/backend/main.js"*|*"lib/backend/main.js"*) node_pid="${p##*/}"; node_count=$((node_count + 1));; esac
        done
        [ "$node_count" -eq 1 ] && [ -n "$node_pid" ] || { echo "EXPECTED_ONE_BACKEND_NODE:$node_count" >&2; exit 31; }
        echo "node_pid=$node_pid"
        echo --children
        for s in /proc/[0-9]*/stat; do
            [ -r "$s" ] || continue
            ppid=$(sed "s/^.*) [A-Za-z] //" "$s" | cut -d" " -f1)
            if [ "$ppid" = "$node_pid" ]; then
                proc="${s%/stat}"
                printf "%s " "${proc##*/}"
                cat "$proc/comm"
            fi
        done
        echo --fds
        for f in /proc/"$node_pid"/fd/*; do readlink "$f" 2>/dev/null || true; done
        echo --lock
        stat -Lc "%d:%i" "$QAAP_TEST_LOCK_FILE"
        echo --lockfd
        for s in /proc/[0-9]*/stat; do
            [ -r "$s" ] || continue
            ppid=$(sed "s/^.*) [A-Za-z] //" "$s" | cut -d" " -f1)
            [ "$ppid" = "$node_pid" ] || continue
            proc="${s%/stat}"
            [ "$(cat "$proc/comm")" = flock ] || continue
            for f in "$proc"/fd/*; do
                target=$(readlink "$f" 2>/dev/null || true)
                case "$target" in "$QAAP_TEST_LOCK_FILE") stat -Lc "%d:%i" "$f";; esac
            done
        done
        echo --listeners
        awk "NR>1 && \$4==\"0A\"" /proc/net/tcp /proc/net/tcp6
        echo --sqlite-fds
        for p in /proc/[0-9]*; do
            for f in "$p"/fd/*; do
                target=$(readlink "$f" 2>/dev/null || true)
                case "$target" in *.sqlite*) printf "%s %s\\n" "${p##*/}" "$target";; esac
            done
        done
        echo --sqlite
        find /home/theia/.qaap -type f -name "*.sqlite*" -exec stat -Lc "%n %d:%i %s %y" {} \; | sort
    ' || return $?
}
section() { awk -v s="--$1" '/^--/{p=($0==s);next} p' <<<"$2"; }
check() { local description="$1"; shift; if "$@"; then echo "ok   - $description"; else echo "FAIL - $description"; fail=1; fi; }

snapshot1="$(inspect)"
children="$(section children "$snapshot1")"
check 'exactly one expected flock child' bash -c '[[ "$1" =~ ^[0-9]+[[:space:]]flock$ ]]' _ "$children"
lock_inode_b="$(section lock "$snapshot1")"
lock_inode_a="$(docker exec "$A" stat -Lc '%d:%i' "$LOCK_FILE")"
check 'holder A and waiting B see the same writer lock inode' test "$lock_inode_a" = "$lock_inode_b"
lock_inode="$lock_inode_b"
check 'writer lock inode is present' test -n "$lock_inode"
check 'flock descriptor inode matches writer lock inode' test "$lock_inode" = "$(section lockfd "$snapshot1")"
fds="$(section fds "$snapshot1")"
home_fds="$(grep -E '/home/theia/\.qaap(/|$)' <<<"$fds" || true)"
check 'Node has no open descriptor under ~/.qaap while waiting' test -z "$home_fds"
check 'no app or database listener before release' test -z "$(section listeners "$snapshot1")"
check 'no process has a SQLite file open before release' test -z "$(section sqlite-fds "$snapshot1")"
sqlite_before="$(section sqlite "$snapshot1")"
check 'pre-existing disposable SQLite database is present' bash -c 'grep -q "prewarm.sqlite" <<<"$1"' _ "$sqlite_before"
check 'SQLite state inode is recorded' bash -c 'grep -Eq "prewarm.sqlite [0-9]+:[0-9]+" <<<"$1"' _ "$sqlite_before"

sleep 2
snapshot2="$(inspect)"
check 'same expected flock child still waits' bash -c '[[ "$1" =~ ^[0-9]+[[:space:]]flock$ ]]' _ "$(section children "$snapshot2")"
check 'lock inode unchanged while waiting' test "$lock_inode" = "$(section lock "$snapshot2")"
check 'SQLite files unchanged while waiting' test "$sqlite_before" = "$(section sqlite "$snapshot2")"
check 'no database listener before release' test -z "$(section listeners "$snapshot2")"
check 'no SQLite file open before release' test -z "$(section sqlite-fds "$snapshot2")"

# Release monotonic timing starts immediately before holder removal.
start_ns="$(python3 -c 'import time; print(time.monotonic_ns())')"
docker rm -f "$A" >/dev/null
served=0
while :; do
    running="$(docker inspect -f '{{.State.Running}}' "$B")"
    [[ "$running" == true ]] || { echo 'B exited after lock release' >&2; exit 1; }
    probe="$(timeout 2s docker exec "$B" node -e 'const h=require("http"),expected=process.argv[1],port=Number(process.argv[2]);function get(path){return new Promise(resolve=>{const r=h.get({host:"127.0.0.1",port,path},x=>{let b="";x.setEncoding("utf8");x.on("data",d=>b+=d);x.on("end",()=>{try{resolve({status:x.statusCode,json:JSON.parse(b)})}catch{resolve({status:x.statusCode,json:{}})}})});r.on("error",()=>resolve({status:0,json:{}}));r.setTimeout(800,()=>{r.destroy();resolve({status:0,json:{}})})})}Promise.all([get("/qaap/api/auth/config"),get("/qaap/api/health?probe=ready")]).then(([auth,ready])=>{const ok=auth.status===200&&auth.json.skipAuth===false&&auth.json.productionRuntime===true&&auth.json.oauthConfigured===true&&auth.json.build===expected&&ready.status===200&&ready.json.ok===true&&ready.json.state==="serving"&&ready.json.build===expected;console.log(ok?"READY":"NOT_READY")})' "$EXPECTED_BUILD_SHA" "$PORT")"
    if [[ "$probe" == READY ]]; then served=1; break; fi
    now_ns="$(python3 -c 'import time; print(time.monotonic_ns())')"
    elapsed_ms=$(( (now_ns - start_ns) / 1000000 ))
    (( elapsed_ms < HANDOFF_BUDGET_SEC * 1000 )) || break
    sleep 0.1
done
end_ns="$(python3 -c 'import time; print(time.monotonic_ns())')"
elapsed_ms=$(( (end_ns - start_ns) / 1000000 ))
check "readiness and expected build SHA within ${HANDOFF_BUDGET_SEC}s (elapsed ${elapsed_ms}ms)" test "$served" = 1 -a "$elapsed_ms" -le "$((HANDOFF_BUDGET_SEC * 1000))"
check 'B logged acquired' grep -q '\[qaap-writer-lock\] acquired after' < <(docker logs "$B" 2>&1)
if (( fail != 0 )); then
    echo '--- B logs ---'; docker logs "$B" 2>&1 | tail -60
    exit 1
fi
echo 'all checks passed'
