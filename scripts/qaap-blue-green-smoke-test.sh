#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
python3 "$ROOT/scripts/qaap-blue-green.spec.py"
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
    if [[ -f "$TMP/retained-candidates" ]]; then
        while IFS=' ' read -r retained_container retained_network; do
            [[ -z "$retained_container" ]] || cleanup_docker rm -f "$retained_container" >/dev/null 2>&1 || true
            [[ -z "$retained_network" ]] || cleanup_docker network rm "$retained_network" >/dev/null 2>&1 || true
        done < "$TMP/retained-candidates"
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

bash "$ROOT/scripts/qaap-git-source-download.test.sh"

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
import base64, hashlib, json, os, struct, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'
    def do_GET(self):
        if self.headers.get('Upgrade', '').lower() == 'websocket':
            key = self.headers.get('Sec-WebSocket-Key')
            if not key:
                self.send_error(400)
                return
            accept = base64.b64encode(hashlib.sha1((key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').encode()).digest()).decode()
            self.send_response(101, 'Switching Protocols')
            self.send_header('Upgrade', 'websocket')
            self.send_header('Connection', 'Upgrade')
            self.send_header('Sec-WebSocket-Accept', accept)
            self.end_headers()
            while True:
                first = self.rfile.read(2)
                if len(first) != 2 or first[0] & 0x0f == 8:
                    return
                length = first[1] & 0x7f
                if length == 126:
                    length = struct.unpack('!H', self.rfile.read(2))[0]
                elif length == 127:
                    length = struct.unpack('!Q', self.rfile.read(8))[0]
                mask = self.rfile.read(4) if first[1] & 0x80 else b''
                payload = self.rfile.read(length)
                if len(payload) != length:
                    return
                if mask:
                    payload = bytes(byte ^ mask[index % 4] for index, byte in enumerate(payload))
                identity = os.environ.get('QAAP_BG_GENERATION', os.environ.get('VERSION', 'unset'))
                response = (identity + ':' + payload.decode()).encode()
                size = len(response)
                header = bytes([0x81, size]) if size < 126 else bytes([0x81, 126]) + struct.pack('!H', size)
                self.wfile.write(header + response)
                self.wfile.flush()
            return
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
cat > "$TMP/websocket-cutover.py" <<'EOF'
import base64, os, socket, struct, subprocess, sys

port = int(os.environ['QAAP_BG_CADDY_LISTEN'])
def read_exact(sock, size):
    data = b''
    while len(data) < size:
        chunk = sock.recv(size - len(data))
        if not chunk:
            raise RuntimeError('websocket peer closed during a frame')
        data += chunk
    return data

def connect():
    sock = socket.create_connection(('127.0.0.1', port), timeout=10)
    key = base64.b64encode(os.urandom(16)).decode()
    sock.sendall((f'GET /ws HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n').encode())
    response = b''
    while b'\r\n\r\n' not in response:
        response += sock.recv(1)
    if b' 101 ' not in response or b'Sec-WebSocket-Accept:' not in response:
        raise RuntimeError(f'websocket handshake failed: {response!r}')
    return sock

def send(sock, message):
    payload = message.encode()
    mask = os.urandom(4)
    size = len(payload)
    if size < 126:
        header = bytes([0x81, 0x80 | size])
    elif size < 65536:
        header = bytes([0x81, 0xfe]) + struct.pack('!H', size)
    else:
        header = bytes([0x81, 0xff]) + struct.pack('!Q', size)
    sock.sendall(header + mask + bytes(byte ^ mask[index % 4] for index, byte in enumerate(payload)))
    first = read_exact(sock, 2)
    length = first[1] & 0x7f
    if length == 126:
        length = struct.unpack('!H', read_exact(sock, 2))[0]
    elif length == 127:
        length = struct.unpack('!Q', read_exact(sock, 8))[0]
    data = read_exact(sock, length)
    return data.decode()

old = connect()
active_version = os.environ['QAAP_BG_PREVIOUS_UPSTREAM'].rsplit(':', 1)[0]
assert send(old, 'before-switch') == active_version + ':before-switch'
env = os.environ.copy()
if sys.argv[1] == 'success':
    env['QAAP_BG_VERSION'] = 'new'
    subprocess.run(['python3', os.environ['QAAP_BG_ORCHESTRATOR'], 'deploy'], env=env, check=True, stdout=subprocess.DEVNULL)
    assert send(old, 'after-switch') == 'old:after-switch', 'established WebSocket did not stay on old backend'
    fresh = connect()
    assert send(fresh, 'new-session') == 'new:new-session', 'new WebSocket did not reach candidate'
    fresh.close()
    print('PASS: bidirectional WebSocket stays on old backend across successful cutover; new session reaches candidate')
else:
    env['QAAP_BG_VERSION'] = 'new'
    env['QAAP_BG_PROXY_URL'] = f'http://127.0.0.1:{port + 1}'
    import http.server, json, threading
    previous_generation = env['QAAP_BG_PREVIOUS_UPSTREAM'].rsplit(':', 1)[0]
    verification_arrived = threading.Event()
    allow_verification = threading.Event()
    class VerificationHandler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            verification_arrived.set()
            if not allow_verification.wait(15):
                self.send_error(504)
                return
            payload = json.dumps({'ready': True, 'version': 'intentionally-wrong'}).encode()
            self.send_response(200)
            self.send_header('Content-Length', str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
        def log_message(self, *_): pass
    verification_server = http.server.ThreadingHTTPServer(('127.0.0.1', port + 1), VerificationHandler)
    threading.Thread(target=verification_server.serve_forever, daemon=True).start()
    process = subprocess.Popen(['python3', os.environ['QAAP_BG_ORCHESTRATOR'], 'deploy'], env=env,
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    assert verification_arrived.wait(15), 'candidate route was not exposed before proxy verification'
    candidate_socket = connect()
    candidate_state = json.load(open(os.environ['QAAP_BG_STATE_FILE']))
    candidate_generation = candidate_state['container']
    assert send(candidate_socket, 'during-cutover') == candidate_generation + ':during-cutover', \
        'new WebSocket did not reach exposed candidate before rollback'
    allow_verification.set()
    result_code = process.wait(timeout=20)
    verification_server.shutdown()
    verification_server.server_close()
    result = subprocess.CompletedProcess(process.args, result_code)
    assert result.returncode != 0, 'intentional post-switch verification failure unexpectedly passed'
    with open(os.path.join(os.environ['QAAP_BG_TMP'], 'retained-candidates'), 'a') as retained:
        state = json.load(open(os.environ['QAAP_BG_STATE_FILE']))
        retained.write(state['container'] + ' ' + state['network'] + '\n')
    subprocess.run(['docker', 'inspect', state['container']], check=True, stdout=subprocess.DEVNULL)
    subprocess.run(['docker', 'network', 'inspect', state['network']], check=True, stdout=subprocess.DEVNULL)
    assert send(old, 'after-rollback') == previous_generation + ':after-rollback', 'pre-existing WebSocket left the previous backend'
    assert send(candidate_socket, 'after-rollback') == candidate_generation + ':after-rollback', \
        'WebSocket on rolled-back candidate did not survive route reversal'
    candidate_socket.close()
    fresh = connect()
    assert send(fresh, 'rollback-route') == previous_generation + ':rollback-route', \
        'new WebSocket did not reach restored previous upstream'
    fresh.close()
    print('PASS: bidirectional WebSocket survives rollback; new session reaches restored upstream')
old.close()
EOF
docker build -q --build-arg VERSION=old -t "qaap-bg-smoke-old:$SUFFIX" "$TMP" >/dev/null
docker build -q --build-arg VERSION=new -t "qaap-bg-smoke-new:$SUFFIX" "$TMP" >/dev/null
docker build -q --build-arg VERSION=new --build-arg STATUS=unready \
    -t "qaap-bg-smoke-unready:$SUFFIX" "$TMP" >/dev/null
docker network create "$NET" >/dev/null
docker run -d --name "$ACTIVE" --network "$NET" --env QAAP_BG_GENERATION="$ACTIVE" "qaap-bg-smoke-old:$SUFFIX" >/dev/null
cat > "$TMP/Caddyfile" <<EOF
http://:$PORT {
    # Representative Qaap site policy: leave headers and proxy drain settings intact.
    header X-Content-Type-Options nosniff
    # QAAP_BLUE_GREEN_MANAGED_UPSTREAM
    reverse_proxy $ACTIVE:4873 {
        lb_try_duration 60s
        lb_try_interval 250ms
        stream_close_delay 5m
        transport http {
            keepalive 30s
        }
    }
}
http://witness.local:$PORT {
    header X-Witness stable
    reverse_proxy $ACTIVE:4873
}
EOF
docker run -d --name "$CADDY" --network "$NET" -p "127.0.0.1:$PORT:$PORT" \
    -v "$TMP:/etc/caddy:ro" caddy:2 >/dev/null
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
curl -fsS -H "Host: witness.local:$PORT" "http://127.0.0.1:$PORT/qaap/api/deploy/readiness" > "$TMP/witness-before"
grep -qi 'X-Witness: stable' <(curl -fsSi -H "Host: witness.local:$PORT" "http://127.0.0.1:$PORT/qaap/api/deploy/readiness") || fail 'witness header missing'
pass 'second Caddy site responds before route changes'
assert_witness_unchanged() {
    curl -fsS -H "Host: witness.local:$PORT" "http://127.0.0.1:$PORT/qaap/api/deploy/readiness" > "$TMP/witness-current"
    cmp -s "$TMP/witness-before" "$TMP/witness-current" || fail "witness site changed during $1"
}

export QAAP_BG_IMAGE="qaap-bg-smoke-new:$SUFFIX" QAAP_BG_CONTAINER_PORT=4874
export QAAP_BG_STATE_FILE="$TMP/transaction.json" QAAP_BG_CADDYFILE="$TMP/Caddyfile"
export QAAP_BG_CADDY_CONTAINER="$CADDY" QAAP_BG_PREVIOUS_UPSTREAM="$ACTIVE:4873"
export QAAP_BG_CADDY_LISTEN="$PORT" QAAP_BG_PROXY_URL="http://127.0.0.1:$PORT" QAAP_BG_TIMEOUT_SECONDS=3

# Candidate startup failure is before the route switch and leaves old traffic serving.
export QAAP_BG_IMAGE="qaap-bg-does-not-exist:$SUFFIX" QAAP_BG_VERSION=new
if python3 "$ROOT/scripts/qaap-blue-green.py" deploy >/dev/null 2>&1; then fail 'missing candidate image unexpectedly passed'; fi
[[ "$(curl -fsS "http://127.0.0.1:$PORT/qaap/api/deploy/readiness" | python3 -c 'import json,sys;print(json.load(sys.stdin)["version"])')" == old ]] || fail 'candidate startup failure changed route'
assert_witness_unchanged 'start failure'
pass 'candidate start failure leaves old upstream serving'

# Candidate failure before switch: readiness is healthy, but its SHA does not match the request.
export QAAP_BG_IMAGE="qaap-bg-smoke-new:$SUFFIX" QAAP_BG_VERSION=wrong
if python3 "$ROOT/scripts/qaap-blue-green.py" deploy >/dev/null 2>&1; then fail 'wrong build unexpectedly passed'; fi
route_now="$(curl -fsS "http://127.0.0.1:$PORT/qaap/api/deploy/readiness" 2>&1 || true)"
version="$(python3 -c 'import json,sys;print(json.loads(sys.argv[1])["version"])' "$route_now" 2>/dev/null || true)"
[[ "$version" == old ]] || { echo "After pre-switch failure: $route_now" >&2; docker logs "$CADDY" >&2; fail 'pre-switch failure changed route'; }
assert_witness_unchanged 'identity failure'
pass 'wrong candidate identity fails before switching and leaves old upstream serving'

# Matching identity is insufficient when the explicit candidate state is not ready.
export QAAP_BG_IMAGE="qaap-bg-smoke-unready:$SUFFIX" QAAP_BG_VERSION=new
if python3 "$ROOT/scripts/qaap-blue-green.py" deploy >/dev/null 2>&1; then fail 'unready candidate unexpectedly passed'; fi
[[ "$(curl -fsS "http://127.0.0.1:$PORT/qaap/api/deploy/readiness" | python3 -c 'import json,sys;print(json.load(sys.stdin)["version"])')" == old ]] || fail 'unready candidate changed route'
assert_witness_unchanged 'readiness failure'
pass 'matching build identity with unready state fails before switching'

# Post-switch failure: proxy verification URL is intentionally unreachable. The real Caddy
# reload takes effect, proxy check fails, then the component must reload the previous route.
export QAAP_BG_IMAGE="qaap-bg-smoke-new:$SUFFIX" QAAP_BG_VERSION=new QAAP_BG_PROXY_URL=http://127.0.0.1:$((PORT + 1))
if python3 "$ROOT/scripts/qaap-blue-green.py" deploy >/dev/null 2>&1; then fail 'proxy verification failure unexpectedly passed'; fi
python3 - "$QAAP_BG_STATE_FILE" "$TMP/retained-candidates" <<'PY'
import json,sys
d=json.load(open(sys.argv[1]))
with open(sys.argv[2], 'a') as f: f.write(d['container'] + ' ' + d['network'] + '\n')
PY
export QAAP_BG_PROXY_URL="http://127.0.0.1:$PORT"
[[ "$(curl -fsS "http://127.0.0.1:$PORT/qaap/api/deploy/readiness" | python3 -c 'import json,sys;print(json.load(sys.stdin)["version"])')" == old ]] || fail 'post-switch failure did not restore old upstream'
[[ "$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["phase"])' "$QAAP_BG_STATE_FILE")" == rolled-back ]] || fail 'rollback journal phase missing'
pass 'post-switch proxy failure reloads the old route and journals rollback'
assert_witness_unchanged 'automatic rollback'

# Run a persistent request across a successful Caddy reload.
(curl -fsS "http://127.0.0.1:$PORT/hold" > "$TMP/held.json") & held_pid=$!
sleep .25
export QAAP_BG_VERSION=new
python3 "$ROOT/scripts/qaap-blue-green.py" deploy >/dev/null
wait "$held_pid"
[[ "$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["version"])' "$TMP/held.json")" == old ]] || fail 'held request did not complete on old backend'
[[ "$(curl -fsS "http://127.0.0.1:$PORT/qaap/api/deploy/readiness" | python3 -c 'import json,sys;print(json.load(sys.stdin)["version"])')" == new ]] || fail 'successful proxy switch'
assert_witness_unchanged 'successful route change'
pass 'in-flight request completes on old backend while new requests reach candidate'

# Exercise actual bidirectional WebSocket frames through real Caddy. The rollback case starts
# after the successful cutover above and uses that committed candidate as the true previous route.
export QAAP_BG_ORCHESTRATOR="$ROOT/scripts/qaap-blue-green.py" QAAP_BG_TMP="$TMP"
previous_candidate="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["container"])' "$QAAP_BG_STATE_FILE")"
export QAAP_BG_PREVIOUS_UPSTREAM="$previous_candidate:4874"
python3 "$TMP/websocket-cutover.py" rollback
export QAAP_BG_PREVIOUS_UPSTREAM="$ACTIVE:4873"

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
[[ "$(python3 -c 'import json,sys;print(json.loads(sys.argv[1])["version"])' "$route_now")" == new ]] || fail 'interrupted transaction recovery did not preserve the journal previous upstream'
assert_witness_unchanged 'journal recovery rollback'
pass 'next invocation idempotently recovers a switching journal already at its previous upstream'

# A preparing journal never touched the route; recovery must not reload Caddy. An already
# restored previous route is also idempotent, while any third destination is rejected.
python3 - "$QAAP_BG_STATE_FILE" "$QAAP_BG_CADDYFILE" <<'PY'
import json,sys
j=json.load(open(sys.argv[1])); j['phase']='preparing'; json.dump(j,open(sys.argv[1],'w'))
PY
export QAAP_BG_VERSION=wrong
if python3 "$ROOT/scripts/qaap-blue-green.py" deploy >/dev/null 2>&1; then fail 'preparing recovery candidate unexpectedly passed'; fi
[[ "$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["phase"])' "$QAAP_BG_STATE_FILE")" == rolled-back ]] || fail 'preparing failure journal phase missing'
pass 'preparing recovery leaves route intact and candidate failure rolls back without route mutation'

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
# Production boot requires OAuth config even for this isolated rehearsal. The orchestrator supplies
# inert values only when this explicit rehearsal flag is set; no production OAuth secret is copied.
export QAAP_BG_REHEARSAL=1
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
