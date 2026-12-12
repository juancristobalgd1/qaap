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
ACTIVE="${RUN}-blue"
CANDIDATE="${RUN}-green"
CADDY="${RUN}-caddy"
NEIGHBOR="${RUN}-neighbor"
IMAGE="${QAAP_PREWARM_SMOKE_IMAGE:-python:3.12-alpine}"
CADDY_IMAGE="${QAAP_PREWARM_SMOKE_CADDY_IMAGE:-caddy:2-alpine}"
cleanup() {
    docker ps -aq --filter "label=qaap.prewarm.run=$RUN" | xargs -r docker rm -f >/dev/null 2>&1 || true
    docker network rm "$NETWORK" >/dev/null 2>&1 || true
    docker network rm "${RUN}_isolated" >/dev/null 2>&1 || true
}
trap cleanup EXIT

docker pull "$IMAGE"
docker pull "$CADDY_IMAGE"
docker network create --internal --label "com.docker.compose.project=$PROJECT" --label "qaap.prewarm.run=$RUN" "$NETWORK" >/dev/null
docker network create --internal --label "qaap.prewarm.run=$RUN" "${RUN}_isolated" >/dev/null

labels=(--label "com.docker.compose.project=$PROJECT" --label "qaap.prewarm.run=$RUN")
serve='from http.server import BaseHTTPRequestHandler,HTTPServer; H=type("H",(BaseHTTPRequestHandler,),{"do_GET":lambda s:(s.send_response(200),s.end_headers(),s.wfile.write(("DESTINATION="+__import__("os").environ["DESTINATION"]+"\n").encode()))}); HTTPServer(("0.0.0.0",8080),H).serve_forever()'
docker run -d --name "$CANDIDATE" "${labels[@]}" --label com.docker.compose.service=theia-green --network "${RUN}_isolated" --network-alias candidate -e DESTINATION=B "$IMAGE" python3 -c "$serve" >/dev/null
docker run -d --name "$ACTIVE" "${labels[@]}" --label com.docker.compose.service=theia --network "$NETWORK" --network-alias theia -e DESTINATION=A "$IMAGE" python3 -c "$serve" >/dev/null

docker run -d --name "$CADDY" "${labels[@]}" --label com.docker.compose.service=caddy --network "$NETWORK" --network-alias caddy --entrypoint sh "$CADDY_IMAGE" -c 'printf "%s\n" "{ auto_https off }" ":80 { reverse_proxy theia:8080 }" > /tmp/Caddyfile; exec caddy run --config /tmp/Caddyfile' >/dev/null
docker run -d --name "$NEIGHBOR" "${labels[@]}" --label com.docker.compose.service=neighbor --network "$NETWORK" --network-alias neighbor "$IMAGE" sleep 600 >/dev/null

for _ in $(seq 1 40); do
    if docker exec "$NEIGHBOR" python3 -c 'import urllib.request; print(urllib.request.urlopen("http://caddy/",timeout=1).read().decode(),end="")' 2>/dev/null | grep -qx 'DESTINATION=A'; then break; fi
    sleep 1
done
read_caddy() { docker exec "$NEIGHBOR" python3 -c 'import urllib.request; print(urllib.request.urlopen("http://caddy/",timeout=5).read().decode(),end="")'; }
test "$(read_caddy)" = 'DESTINATION=A'

common=(--project "$PROJECT" --network "$NETWORK" --caddy "$(docker inspect -f '{{.Id}}' "$CADDY")" --active "$(docker inspect -f '{{.Id}}' "$ACTIVE")" --candidate "$(docker inspect -f '{{.Id}}' "$CANDIDATE")")
python3 "$ROOT/scripts/qaap-prewarm-route.py" preflight "${common[@]}"
docker stop "$ACTIVE" >/dev/null
docker network disconnect "$NETWORK" "$ACTIVE"
python3 "$ROOT/scripts/qaap-prewarm-route.py" attach "${common[@]}"
for _ in $(seq 1 40); do
    if [ "$(read_caddy)" = 'DESTINATION=B' ]; then break; fi
    sleep 1
done
test "$(read_caddy)" = 'DESTINATION=B'
docker stop "$CANDIDATE" >/dev/null
docker network disconnect "$NETWORK" "$CANDIDATE"
python3 "$ROOT/scripts/qaap-prewarm-route.py" rollback "${common[@]}"
python3 "$ROOT/scripts/qaap-prewarm-route.py" rollback "${common[@]}"
for _ in $(seq 1 40); do
    if [ "$(read_caddy)" = 'DESTINATION=A' ]; then break; fi
    sleep 1
done
test "$(read_caddy)" = 'DESTINATION=A'
echo 'OK: real Docker prewarm route A -> B -> A via Caddy'
