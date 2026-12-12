#!/usr/bin/env bash
# Real-image check for the pre-warmed handoff writer lock (QaapWriterLockCliManager).
#
#   IMAGE=<ref> bash scripts/qaap-writer-lock-prewarm.test.sh
#
# Holder A owns the lock on a shared volume. Backend B (the image's default CMD, QAAP_WRITER_LOCK_FILE set) must,
# while blocked on the lock:
#   - log "[qaap-writer-lock] waiting"
#   - keep no open fd under ~/.qaap except the lock file
#   - listen on no TCP port
#   - have no child processes
#   - leave every *.sqlite mtime unchanged
# After A releases, B must log "acquired" and answer HTTP within SERVE_BUDGET_SEC.
# Needs: docker, an image that contains util-linux `flock`. Not wired into CI yet.
set -euo pipefail

IMAGE="${IMAGE:?set IMAGE=<image ref>}"
SERVE_BUDGET_SEC="${SERVE_BUDGET_SEC:-10}"
WARM_WAIT_SEC="${WARM_WAIT_SEC:-90}"
PORT="${QAAP_IDE_PORT:-3000}"
RUN_ID="qaap-wl-$$"
VOL="${RUN_ID}-vol"
A="${RUN_ID}-a"
B="${RUN_ID}-b"
LOCK_DIR=/qaap-lock
LOCK_FILE="${LOCK_DIR}/writer.lock"
fail=0

cleanup() {
    docker rm -f "$A" "$B" >/dev/null 2>&1 || true
    docker volume rm -f "$VOL" >/dev/null 2>&1 || true
}
trap cleanup EXIT

check() { # check <description> <command...>
    local description="$1"
    shift
    if "$@"; then
        echo "ok   - ${description}"
    else
        echo "FAIL - ${description}"
        fail=1
    fi
}

docker volume create "$VOL" >/dev/null
# The volume must be writable by the image's user (theia).
docker run --rm -u 0 -v "${VOL}:${LOCK_DIR}" --entrypoint sh "$IMAGE" -c "chmod 1777 ${LOCK_DIR}"

# A: stands in for the live backend, holding the lock for as long as it runs.
docker run -d --name "$A" -u "$(docker run --rm --entrypoint id "$IMAGE" -u theia 2>/dev/null || echo 0)" \
    -v "${VOL}:${LOCK_DIR}" --entrypoint flock "$IMAGE" -x "$LOCK_FILE" sleep 3600 >/dev/null
for _ in $(seq 1 50); do
    docker exec "$A" flock -x -n "$LOCK_FILE" true 2>/dev/null || break
    sleep 0.2
done
docker exec "$A" flock -x -n "$LOCK_FILE" true 2>/dev/null && { echo "FAIL - holder A did not take the lock"; exit 1; }

# B: the image's normal command, blocked on the lock.
docker run -d --name "$B" -v "${VOL}:${LOCK_DIR}" \
    -e QAAP_WRITER_LOCK_FILE="$LOCK_FILE" -e QAAP_WRITER_LOCK_TIMEOUT_SEC=300 \
    ${EXTRA_DOCKER_ARGS:-} "$IMAGE" >/dev/null

echo "waiting up to ${WARM_WAIT_SEC}s for B to reach the lock..."
reached=0
for _ in $(seq 1 "$WARM_WAIT_SEC"); do
    if docker logs "$B" 2>&1 | grep -q '\[qaap-writer-lock\] waiting'; then reached=1; break; fi
    docker inspect -f '{{.State.Running}}' "$B" | grep -q true || break
    sleep 1
done
check 'B logs "[qaap-writer-lock] waiting"' test "$reached" = 1
if [ "$reached" != 1 ]; then
    docker logs "$B" 2>&1 | tail -30
    exit 1
fi
sleep 2 # let any late starter show up

# Everything below runs inside B's namespaces, against node's PID (the container's PID 1 may be `sh`).
inspect() {
    docker exec "$B" sh -c '
        node_pid=""
        for p in /proc/[0-9]*; do
            if grep -q "^Name:[[:space:]]*node$" "$p/status" 2>/dev/null; then node_pid="${p#/proc/}"; break; fi
        done
        [ -n "$node_pid" ] || { echo "NO_NODE"; exit 0; }
        echo "node_pid=$node_pid"
        echo "--fds"
        ls -l /proc/$node_pid/fd 2>/dev/null | sed "s/.*-> //"
        echo "--children"
        for s in /proc/[0-9]*/stat; do
            ppid=$(sed "s/^.*) [A-Za-z] //" "$s" 2>/dev/null | cut -d" " -f1)
            [ "$ppid" = "$node_pid" ] && echo "${s%/stat}"
        done
        echo "--listeners"
        if command -v ss >/dev/null 2>&1; then ss -ltn | tail -n +2; else
            # No iproute2: TCP state 0A = LISTEN.
            awk "NR>1 && \$4==\"0A\"" /proc/net/tcp /proc/net/tcp6 2>/dev/null
        fi
        echo "--sqlite"
        find "${HOME}/.qaap" -name "*.sqlite*" -printf "%p %T@\n" 2>/dev/null | sort
    '
}
section() { awk -v s="--$1" '/^--/{p=($0==s);next} p' <<<"$2"; }

snapshot1="$(inspect)"
check 'B has a node process' bash -c '! grep -q NO_NODE <<<"$1"' _ "$snapshot1"
fds="$(section fds "$snapshot1")"
echo "$fds" | sed 's/^/     fd: /'
home_fds="$(grep -E '/\.qaap(/|$)' <<<"$fds" || true)"
check 'no open fd under ~/.qaap' test -z "$home_fds"
check 'the lock file is held open' grep -q "$LOCK_FILE" <<<"$fds"
check 'no listening TCP socket' test -z "$(section listeners "$snapshot1")"
check 'no child processes' test -z "$(section children "$snapshot1")"
sqlite_before="$(section sqlite "$snapshot1")"

sleep 3
snapshot2="$(inspect)"
check '*.sqlite mtimes unchanged while waiting' test "$sqlite_before" = "$(section sqlite "$snapshot2")"
check 'still no listeners after 3 s' test -z "$(section listeners "$snapshot2")"

# Release: A dies, B must take over quickly.
docker rm -f "$A" >/dev/null
released=$(date +%s)
served=0
for _ in $(seq 1 $((SERVE_BUDGET_SEC * 5))); do
    if docker exec "$B" sh -c "node -e \"require('http').get({host:'127.0.0.1',port:${PORT},path:'/'},r=>process.exit(r.statusCode<500?0:1)).on('error',()=>process.exit(1))\"" 2>/dev/null; then
        served=1
        break
    fi
    sleep 0.2
done
elapsed=$(( $(date +%s) - released ))
check "B logged acquired" bash -c "docker logs '$B' 2>&1 | grep -q '\[qaap-writer-lock\] acquired after'"
check "B serves HTTP within ${SERVE_BUDGET_SEC}s of the release (took ~${elapsed}s)" test "$served" = 1

if [ "$fail" != 0 ]; then
    echo '--- B logs (tail) ---'
    docker logs "$B" 2>&1 | tail -40
    exit 1
fi
echo 'all checks passed'
