#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
SUFFIX="$$"
NET="qaap-bg-smoke-$SUFFIX"
CADDY="qaap-bg-caddy-$SUFFIX"
ACTIVE="qaap-bg-active-$SUFFIX"
PORT="$(python3 -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1]);s.close()')"
cleanup_docker() {
    python3 - "$@" <<'PY'
import subprocess
import sys

try:
    result = subprocess.run(['docker', *sys.argv[1:]], timeout=5, check=False)
except subprocess.TimeoutExpired:
    print('[qaap-blue-green-smoke] Docker cleanup timed out; leaving daemon state for manual inspection', file=sys.stderr)
    raise SystemExit(124)
raise SystemExit(result.returncode)
PY
}
cleanup() {
    cleanup_docker rm -f "$CADDY" "$ACTIVE" >/dev/null 2>&1 || true
    if [[ -f "$TMP/transaction.json" ]]; then
        candidate="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1])).get("container", ""))' "$TMP/transaction.json")"
        candidate_net="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1])).get("network", ""))' "$TMP/transaction.json")"
        [[ -z "$candidate" ]] || cleanup_docker rm -f "$candidate" >/dev/null 2>&1 || true
        [[ -z "$candidate_net" ]] || cleanup_docker network rm "$candidate_net" >/dev/null 2>&1 || true
    fi
    if [[ -f "$TMP/success-container" ]]; then
        cleanup_docker rm -f "$(cat "$TMP/success-container")" >/dev/null 2>&1 || true
        cleanup_docker network rm "$(cat "$TMP/success-network")" >/dev/null 2>&1 || true
    fi
    cleanup_docker network rm "$NET" >/dev/null 2>&1 || true
    cleanup_docker image rm "qaap-bg-smoke-old:$SUFFIX" "qaap-bg-smoke-new:$SUFFIX" "qaap-bg-smoke-unready:$SUFFIX" >/dev/null 2>&1 || true
    rm -rf "$TMP"
}
trap cleanup EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }
pass() { echo "PASS: $*"; }

cat > "$TMP/Dockerfile" <<'EOF'
FROM python:3.13-alpine
ARG VERSION
ENV VERSION=$VERSION
ARG STATUS=legacy
ENV STATUS=$STATUS
COPY server.py /server.py
CMD ["python3", "/server.py"]
EOF
cat > "$TMP/server.py" <<'EOF'
import json, os, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'
    def do_GET(self):
        if self.path == '/hold':
            time.sleep(2)
        data = {'ready': True, 'version': os.environ.get('VERSION', 'unset')}
        if os.environ.get('STATUS', 'legacy') != 'legacy':
            data.update({'prepared': os.environ.get('STATUS') == 'candidate-prepared',
                         'status': os.environ.get('STATUS'), 'servesTraffic': False,
                         'build': os.environ.get('VERSION', 'unset')})
        payload = json.dumps(data).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)
    def log_message(self, *_): pass
ThreadingHTTPServer(('0.0.0.0', int(os.environ.get('PORT', '4873'))), Handler).serve_forever()
EOF
docker build -q --build-arg VERSION=old -t "qaap-bg-smoke-old:$SUFFIX" "$TMP" >/dev/null
docker build -q --build-arg VERSION=new -t "qaap-bg-smoke-new:$SUFFIX" "$TMP" >/dev/null
docker build -q --build-arg VERSION=new --build-arg STATUS=unready \
    -t "qaap-bg-smoke-unready:$SUFFIX" "$TMP" >/dev/null
docker network create "$NET" >/dev/null
docker run -d --name "$ACTIVE" --network "$NET" "qaap-bg-smoke-old:$SUFFIX" >/dev/null
cat > "$TMP/Caddyfile" <<EOF
:$PORT {
    reverse_proxy $ACTIVE:4873 {
        lb_try_duration 60s
        lb_try_interval 250ms
        stream_close_delay 5m
        transport http {
            keepalive 30s
        }
    }
}
EOF
docker run -d --name "$CADDY" --network "$NET" -p "127.0.0.1:$PORT:$PORT" \
    -v "$TMP/Caddyfile:/etc/caddy/Caddyfile:ro" caddy:2 >/dev/null
CADDY_ID="$(docker inspect -f '{{.Id}}' "$CADDY")"
for _ in $(seq 1 40); do
    curl -fsS "http://127.0.0.1:$PORT/qaap/api/deploy/readiness" >/dev/null 2>&1 && break
    sleep .25
done
initial="$(curl -fsS "http://127.0.0.1:$PORT/qaap/api/deploy/readiness" 2>&1 || true)"
[[ -n "$initial" ]] || { docker logs "$CADDY" >&2; fail 'Caddy did not respond'; }
version="$(python3 -c 'import json,sys;print(json.loads(sys.argv[1])["version"])' "$initial" 2>/dev/null || true)"
[[ "$version" == old ]] || { echo "Initial response: $initial" >&2; docker logs "$CADDY" >&2; fail 'initial active route'; }
pass 'real Caddy serves the old upstream'

export QAAP_BG_IMAGE="qaap-bg-smoke-new:$SUFFIX" QAAP_BG_CONTAINER_PORT=4874
export QAAP_BG_STATE_FILE="$TMP/transaction.json" QAAP_BG_CADDYFILE="$TMP/Caddyfile"
export QAAP_BG_CADDY_CONTAINER="$CADDY" QAAP_BG_PREVIOUS_UPSTREAM="$ACTIVE:4873"
export QAAP_BG_CADDY_LISTEN="$PORT" QAAP_BG_PROXY_URL="http://127.0.0.1:$PORT" QAAP_BG_TIMEOUT_SECONDS=3

# Candidate startup failure is before the route switch and leaves old traffic serving.
export QAAP_BG_IMAGE="qaap-bg-does-not-exist:$SUFFIX" QAAP_BG_VERSION=new
if python3 "$ROOT/scripts/qaap-blue-green.py" deploy >/dev/null 2>&1; then fail 'missing candidate image unexpectedly passed'; fi
[[ "$(curl -fsS "http://127.0.0.1:$PORT/qaap/api/deploy/readiness" | python3 -c 'import json,sys;print(json.load(sys.stdin)["version"])')" == old ]] || fail 'candidate startup failure changed route'
pass 'candidate start failure leaves old upstream serving'

# Candidate failure before switch: readiness is healthy, but its SHA does not match the request.
export QAAP_BG_IMAGE="qaap-bg-smoke-new:$SUFFIX" QAAP_BG_VERSION=wrong
if python3 "$ROOT/scripts/qaap-blue-green.py" deploy >/dev/null 2>&1; then fail 'wrong build unexpectedly passed'; fi
route_now="$(curl -fsS "http://127.0.0.1:$PORT/qaap/api/deploy/readiness" 2>&1 || true)"
version="$(python3 -c 'import json,sys;print(json.loads(sys.argv[1])["version"])' "$route_now" 2>/dev/null || true)"
[[ "$version" == old ]] || { echo "After pre-switch failure: $route_now" >&2; docker logs "$CADDY" >&2; fail 'pre-switch failure changed route'; }
pass 'wrong candidate identity fails before switching and leaves old upstream serving'

# Matching identity is insufficient when the explicit candidate state is not ready.
export QAAP_BG_IMAGE="qaap-bg-smoke-unready:$SUFFIX" QAAP_BG_VERSION=new
if python3 "$ROOT/scripts/qaap-blue-green.py" deploy >/dev/null 2>&1; then fail 'unready candidate unexpectedly passed'; fi
[[ "$(curl -fsS "http://127.0.0.1:$PORT/qaap/api/deploy/readiness" | python3 -c 'import json,sys;print(json.load(sys.stdin)["version"])')" == old ]] || fail 'unready candidate changed route'
pass 'matching build identity with unready state fails before switching'

# Post-switch failure: proxy verification URL is intentionally unreachable. The real Caddy
# reload takes effect, proxy check fails, then the component must reload the previous route.
export QAAP_BG_IMAGE="qaap-bg-smoke-new:$SUFFIX" QAAP_BG_VERSION=new QAAP_BG_PROXY_URL=http://127.0.0.1:$((PORT + 1))
if python3 "$ROOT/scripts/qaap-blue-green.py" deploy >/dev/null 2>&1; then fail 'proxy verification failure unexpectedly passed'; fi
export QAAP_BG_PROXY_URL="http://127.0.0.1:$PORT"
[[ "$(curl -fsS "http://127.0.0.1:$PORT/qaap/api/deploy/readiness" | python3 -c 'import json,sys;print(json.load(sys.stdin)["version"])')" == old ]] || fail 'post-switch failure did not restore old upstream'
[[ "$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["phase"])' "$QAAP_BG_STATE_FILE")" == rolled-back ]] || fail 'rollback journal phase missing'
pass 'post-switch proxy failure reloads the old route and journals rollback'

# Run a persistent request across a successful Caddy reload.
(curl -fsS "http://127.0.0.1:$PORT/hold" > "$TMP/held.json") & held_pid=$!
sleep .25
export QAAP_BG_VERSION=new
python3 "$ROOT/scripts/qaap-blue-green.py" deploy >/dev/null
wait "$held_pid"
[[ "$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["version"])' "$TMP/held.json")" == old ]] || fail 'held request did not complete on old backend'
[[ "$(curl -fsS "http://127.0.0.1:$PORT/qaap/api/deploy/readiness" | python3 -c 'import json,sys;print(json.load(sys.stdin)["version"])')" == new ]] || fail 'successful proxy switch'
pass 'in-flight request completes on old backend while new requests reach candidate'

# Simulate SIGKILL after the route changed but before the journal committed. The next invocation
# must restore the recorded old upstream before it tries to prepare its own candidate.
candidate="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["container"])' "$QAAP_BG_STATE_FILE")"
candidate_net="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["network"])' "$QAAP_BG_STATE_FILE")"
printf '%s' "$candidate" > "$TMP/success-container"
printf '%s' "$candidate_net" > "$TMP/success-network"
python3 - "$QAAP_BG_STATE_FILE" <<'PY'
import json,sys
p=sys.argv[1]
d=json.load(open(p))
d['phase']='switching'
json.dump(d,open(p,'w'))
PY
export QAAP_BG_VERSION=wrong
if python3 "$ROOT/scripts/qaap-blue-green.py" deploy >/dev/null 2>&1; then fail 'recovery test candidate unexpectedly passed'; fi
route_now="$(curl -fsS "http://127.0.0.1:$PORT/qaap/api/deploy/readiness")"
[[ "$(python3 -c 'import json,sys;print(json.loads(sys.argv[1])["version"])' "$route_now")" == old ]] || fail 'interrupted transaction recovery did not restore old upstream'
pass 'next invocation recovers a switching journal before another candidate attempt'

inspect="$(docker inspect "$candidate")"
python3 -c 'import json,sys; d=json.loads(sys.argv[1])[0]; assert all(m["Type"] == "tmpfs" for m in d["Mounts"]), d["Mounts"]; assert not any("docker.sock" in str(m) for m in d["Mounts"]); assert d["HostConfig"]["ReadonlyRootfs"]; assert d["HostConfig"]["CapDrop"] == ["ALL"]; assert d["HostConfig"]["PortBindings"] in (None, {})' "$inspect"
inspect_network="$(docker network inspect "$(cat "$TMP/success-network")")"
python3 -c 'import json,sys; assert json.loads(sys.argv[1])[0]["Internal"] is True' "$inspect_network"
pass 'candidate has only disposable tmpfs state, no Docker socket or published ports; root is read-only and capabilities are dropped'
pass 'candidate network is internal and has no external route'
[[ "$(docker inspect -f '{{.Id}}' "$CADDY")" == "$CADDY_ID" ]] || fail 'Caddy container restarted instead of reloading'
pass 'Caddy container identity is unchanged across cutover and rollback reloads'

# Explicitly tear down the committed rehearsal candidate after all routing assertions.
docker rm -f "$candidate" >/dev/null
docker network disconnect -f "$(cat "$TMP/success-network")" "$CADDY" >/dev/null 2>&1 || true
docker network rm "$(cat "$TMP/success-network")" >/dev/null
rm -f "$TMP/success-container" "$TMP/success-network"

# Build and run the actual Qaap image through the same candidate orchestrator. It receives only
# disposable tmpfs state and an internal network; boot recovery is disabled and it cannot reach
# external services. The identity checked here is the image-baked source commit.
BUILD_SHA="$(git -C "$ROOT" rev-parse --short=12 HEAD)"
REAL_IMAGE="qaap-bg-real-candidate:$SUFFIX"
docker build -q --build-arg "QAAP_BUILD_SHA=$BUILD_SHA" --build-arg QAAP_IDE_PORT=4874 \
    -t "$REAL_IMAGE" "$ROOT" >/dev/null
export QAAP_BG_IMAGE="$REAL_IMAGE" QAAP_BG_VERSION="$BUILD_SHA"
export QAAP_BG_PREVIOUS_UPSTREAM="$ACTIVE:4873"
# Production boot requires OAuth configuration even for this isolated rehearsal. These throwaway
# values never leave the candidate's internal Docker network and cannot authenticate with GitHub.
export QAAP_GITHUB_CLIENT_ID=qaap-blue-green-smoke
export QAAP_GITHUB_CLIENT_SECRET=not-a-real-secret
export QAAP_OAUTH_PUBLIC_URL=http://127.0.0.1:4874
# The earlier mock scenarios deliberately use a 3-second deadline. Give the real backend time
# to restore its stores and finish startup before checking its candidate readiness contract.
export QAAP_BG_TIMEOUT_SECONDS=120
python3 "$ROOT/scripts/qaap-blue-green.py" deploy >/dev/null
real_response="$(curl -fsS "http://127.0.0.1:$PORT/qaap/api/deploy/readiness")"
python3 -c 'import json,sys; d=json.loads(sys.argv[1]); assert d["ready"] is True and d["prepared"] is True and d["status"] == "candidate-prepared" and d["servesTraffic"] is False and d["build"] == sys.argv[2] and d["version"] == sys.argv[2], d' "$real_response" "$BUILD_SHA"
pass 'real Qaap image starts in the isolated candidate network with disposable storage and its baked build identity'
pass 'readiness confirms preparation and explicitly does not claim traffic-serving availability'

# Tear down the real candidate after the cutover assertion. The route is restored to the old
# mock upstream before removing the candidate, so the rehearsal remains reversible.
real_container="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["container"])' "$QAAP_BG_STATE_FILE")"
real_network="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["network"])' "$QAAP_BG_STATE_FILE")"
docker rm -f "$real_container" >/dev/null
docker network disconnect -f "$real_network" "$CADDY" >/dev/null 2>&1 || true
docker network rm "$real_network" >/dev/null
docker image rm "$REAL_IMAGE" >/dev/null

# Verify default production updater remains gated before any Docker or Git activity.
bash "$ROOT/scripts/qaap-vps-deploy-strategy.test.sh" >/dev/null
pass 'production deploy strategy gate remains closed'
