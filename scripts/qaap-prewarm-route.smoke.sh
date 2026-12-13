#!/usr/bin/env bash
set -euo pipefail

# Real Docker network/DNS/Caddy exercise. Uses only per-run labeled objects on
# a private internal bridge; it never publishes ports or mounts host paths.
command -v docker >/dev/null
command -v python3 >/dev/null
ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
RUN="qaap-prewarm-smoke-${GITHUB_RUN_ID:-local}-$$"
PROJECT="$RUN"
NETWORK="${RUN}_default"
NETWORK_ID=
ACTIVE="${RUN}-blue"
CANDIDATE="${RUN}-green"
CADDY="${RUN}-caddy"
NEIGHBOR="${RUN}-neighbor"
IMAGE="${QAAP_PREWARM_SMOKE_IMAGE:-python:3.12-alpine}"
CADDY_IMAGE="${QAAP_PREWARM_SMOKE_CADDY_IMAGE:-caddy:2-alpine}"
STEP='initialization'
cleanup() {
    docker ps -aq --filter "label=qaap.prewarm.run=$RUN" | xargs -r docker rm -f >/dev/null 2>&1 || true
    docker network ls -q --filter "label=qaap.prewarm.run=$RUN" | xargs -r docker network rm >/dev/null 2>&1 || true
}
diagnose_failure() {
    status=$?
    if [ "$status" -ne 0 ]; then
        echo "ERROR: prewarm route smoke failed during: $STEP (exit $status)" >&2
        if [ -n "$NETWORK_ID" ]; then
            echo '--- bounded network endpoint state ---' >&2
            docker network inspect --format '{{json .Containers}}' "$NETWORK_ID" 2>&1 | head -c 4096 >&2 || true
            echo >&2
        fi
        if docker inspect "$NEIGHBOR" >/dev/null 2>&1 && [ "$(docker inspect -f '{{.State.Running}}' "$NEIGHBOR" 2>/dev/null || true)" = true ]; then
            echo '--- bounded DNS lookup state from neighbor (caddy, theia) ---' >&2
            timeout 5 docker exec "$NEIGHBOR" python3 -c 'import signal,socket; signal.alarm(3)
for name in ("caddy", "theia"):
    try: print(name + "=" + ",".join(sorted({item[4][0] for item in socket.getaddrinfo(name, None)})))
    except Exception as error: print(name + "=ERROR:" + type(error).__name__ + ":" + str(error))' 2>&1 | head -c 2048 >&2 || true
            echo >&2
        fi
        for container in "$CADDY" "$ACTIVE" "$CANDIDATE" "$NEIGHBOR"; do
            if docker inspect "$container" >/dev/null 2>&1; then
                echo "--- docker logs $container ---" >&2
                docker logs --tail 80 "$container" >&2 || true
            fi
        done
    fi
    cleanup
    return "$status"
}
trap diagnose_failure EXIT

STEP='pulling smoke images'

docker pull "$IMAGE"
docker pull "$CADDY_IMAGE"
STEP='creating labeled private networks'
docker network create --internal --label "com.docker.compose.project=$PROJECT" --label "qaap.prewarm.run=$RUN" "$NETWORK" >/dev/null
docker network create --internal --label "qaap.prewarm.run=$RUN" "${RUN}_isolated" >/dev/null
NETWORK_ID=$(docker network inspect -f '{{.Id}}' "$NETWORK")

labels=(--label "com.docker.compose.project=$PROJECT" --label "qaap.prewarm.run=$RUN")
serve='from http.server import BaseHTTPRequestHandler,HTTPServer; H=type("H",(BaseHTTPRequestHandler,),{"do_GET":lambda s:(s.send_response(200),s.end_headers(),s.wfile.write(("DESTINATION="+__import__("os").environ["DESTINATION"]+"\n").encode()))}); HTTPServer(("0.0.0.0",8080),H).serve_forever()'
STEP='starting labeled backend and Caddy containers'
docker run -d --name "$CANDIDATE" "${labels[@]}" --label com.docker.compose.service=theia-green --network "${RUN}_isolated" --network-alias candidate -e DESTINATION=B "$IMAGE" python3 -c "$serve" >/dev/null
docker run -d --name "$ACTIVE" "${labels[@]}" --label com.docker.compose.service=theia --network "$NETWORK" --network-alias theia -e DESTINATION=A "$IMAGE" python3 -c "$serve" >/dev/null

docker run -d --name "$CADDY" "${labels[@]}" --label com.docker.compose.service=caddy --network "$NETWORK" --network-alias caddy --entrypoint sh "$CADDY_IMAGE" -c 'cat > /tmp/Caddyfile <<"EOF"
{
    auto_https off
}

:80 {
    reverse_proxy theia:8080
}
EOF
exec caddy run --adapter caddyfile --config /tmp/Caddyfile' >/dev/null
docker run -d --name "$NEIGHBOR" "${labels[@]}" --label com.docker.compose.service=neighbor --network "$NETWORK" --network-alias neighbor "$IMAGE" sleep 600 >/dev/null

read_caddy() { docker exec "$NEIGHBOR" python3 -c 'import urllib.request; print(urllib.request.urlopen("http://caddy/",timeout=2).read().decode(),end="")'; }
require_caddy_alive() {
    if [ "$(docker inspect -f '{{.State.Running}}' "$CADDY")" != true ]; then
        echo 'ERROR: Caddy exited during the prewarm route smoke' >&2
        return 1
    fi
}
wait_for_destination() {
    expected=$1
    for _ in $(seq 1 30); do
        require_caddy_alive || return 1
        if [ "$(read_caddy 2>/dev/null || true)" = "DESTINATION=$expected" ]; then return 0; fi
        sleep 1
    done
    echo "ERROR: Caddy did not route to expected destination $expected within 30 seconds" >&2
    return 1
}

STEP='waiting for initial Caddy route to A'
wait_for_destination A
require_caddy_alive
test "$(read_caddy)" = 'DESTINATION=A'

common=(--project "$PROJECT" --network "$NETWORK_ID" --caddy "$(docker inspect -f '{{.Id}}' "$CADDY")" --active "$(docker inspect -f '{{.Id}}' "$ACTIVE")" --candidate "$(docker inspect -f '{{.Id}}' "$CANDIDATE")" --timeout 10)
STEP='preflight'
python3 "$ROOT/scripts/qaap-prewarm-route.py" preflight "${common[@]}"
STEP='stopping A while preserving its inactive saved network attachment'
docker stop --time 2 "$ACTIVE" >/dev/null
STEP='attaching B through the route helper'
python3 "$ROOT/scripts/qaap-prewarm-route.py" attach "${common[@]}"
STEP='waiting for Caddy route to B'
wait_for_destination B
require_caddy_alive
STEP='stopping B while preserving its inactive saved network attachment'
docker stop --time 2 "$CANDIDATE" >/dev/null
STEP='rolling back to A'
python3 "$ROOT/scripts/qaap-prewarm-route.py" rollback "${common[@]}"
STEP='checking rollback idempotency'
python3 "$ROOT/scripts/qaap-prewarm-route.py" rollback "${common[@]}"
STEP='waiting for Caddy route back to A'
wait_for_destination A
require_caddy_alive
test "$(read_caddy)" = 'DESTINATION=A'
echo 'OK: real Docker prewarm route A -> B -> A via Caddy; rollback idempotent and Caddy stayed alive'
