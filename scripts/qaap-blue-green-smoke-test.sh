#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
export QAAP_TEST_NODE="$(command -v node)"
[[ -x "$QAAP_TEST_NODE" ]] || { echo 'Node.js from PATH is required' >&2; exit 2; }
python3 -c 'import sqlite3' || { echo 'Python sqlite3 is required' >&2; exit 2; }
echo "Using Node.js $($QAAP_TEST_NODE --version) from PATH; Python sqlite3 is available"
python3 "$ROOT/scripts/qaap-blue-green.spec.py"
python3 "$ROOT/scripts/qaap-writer-gate.test.py"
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
    record_candidate
    if [[ -f "$TMP/candidates.tsv" ]]; then
        active_identity=""
        active_identity="$(python3 - "$ROOT/scripts/qaap-blue-green.py" "$CADDY" "$TMP/candidates.tsv" "$TMP/Caddyfile" <<'PY' 2>/dev/null || true
import importlib.util, pathlib, sys
spec=importlib.util.spec_from_file_location('qaap_blue_green', sys.argv[1])
module=importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
targets=tuple(line.rstrip('\n').split('\t')[3] for line in open(sys.argv[3]) if line.rstrip('\n').split('\t')[3])
print(module.effective_upstream(sys.argv[2], targets, pathlib.Path(sys.argv[4])))
PY
)"
        while IFS=$'\t' read -r candidate candidate_net candidate_version candidate_upstream; do
            # A loaded Caddy destination is authoritative. If the route cannot be observed,
            # retain candidates rather than guessing from the staged Caddyfile.
            [[ -z "$candidate" || -z "$active_identity" || "$active_identity" == "$candidate_upstream" ]] && continue
            cleanup_docker rm -f "$candidate" >/dev/null 2>&1 || true
            [[ -z "$candidate_net" ]] || cleanup_docker network rm "$candidate_net" >/dev/null 2>&1 || true
        done < "$TMP/candidates.tsv"
    fi
    cleanup_docker rm -f "$CADDY" "$ACTIVE" >/dev/null 2>&1 || true
    cleanup_docker rm -f "qaap-bg-writer-a-$SUFFIX" "qaap-bg-writer-b-$SUFFIX" >/dev/null 2>&1 || true
    cleanup_docker volume rm "qaap-bg-writer-$SUFFIX" >/dev/null 2>&1 || true
    cleanup_docker network rm "$NET" >/dev/null 2>&1 || true
    cleanup_docker image rm "qaap-bg-smoke-old:$SUFFIX" "qaap-bg-smoke-new:$SUFFIX" "qaap-bg-smoke-unready:$SUFFIX" "qaap-bg-smoke-no-generation:$SUFFIX" >/dev/null 2>&1 || true
    rm -rf "$TMP"
}
trap cleanup EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }
pass() { echo "PASS: $*"; }
record_candidate() {
    [[ -n "${QAAP_BG_STATE_FILE:-}" && -f "$QAAP_BG_STATE_FILE" ]] || return 0
    python3 - "$QAAP_BG_STATE_FILE" "$TMP/candidates.tsv" <<'PY'
import json, pathlib, sys
state = json.loads(pathlib.Path(sys.argv[1]).read_text())
container, network = state.get('container'), state.get('network')
version, upstream = state.get('version'), state.get('candidate_upstream')
if container and network and version and upstream:
    path = pathlib.Path(sys.argv[2])
    row = f'{container}\t{network}\t{version}\t{upstream}'
    existing = path.read_text().splitlines() if path.exists() else []
    if row not in existing:
        with path.open('a') as stream:
            stream.write(row + '\n')
PY
}

bash "$ROOT/scripts/qaap-git-source-download.test.sh"

cat > "$TMP/Dockerfile" <<'EOF'
FROM python:3.13-alpine
ARG VERSION
ENV VERSION=$VERSION
ARG STATUS=legacy
ENV STATUS=$STATUS
ARG OMIT_GENERATION=0
ENV OMIT_GENERATION=$OMIT_GENERATION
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
        if os.environ.get('OMIT_GENERATION') != '1':
            data['generation'] = os.environ.get('QAAP_BG_GENERATION', 'unset')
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
import base64, json, os, socket, struct, subprocess, sys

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
previous_generation = os.environ['QAAP_BG_PREVIOUS_UPSTREAM'].rsplit(':', 1)[0]
assert send(old, 'before-switch') == previous_generation + ':before-switch'
env = os.environ.copy()
if sys.argv[1] == 'success':
    env['QAAP_BG_VERSION'] = 'new'
    subprocess.run(['python3', os.environ['QAAP_BG_ORCHESTRATOR'], 'deploy'], env=env, check=True, stdout=subprocess.DEVNULL)
    candidate_generation = __import__('json').load(open(os.environ['QAAP_BG_STATE_FILE']))['container']
    assert send(old, 'after-switch') == previous_generation + ':after-switch', 'established WebSocket did not stay on old backend'
    fresh = connect()
    assert send(fresh, 'new-session') == candidate_generation + ':new-session', 'new WebSocket did not reach candidate'
    fresh.close()
    print(f'PASS: WebSocket cutover verified old={previous_generation} candidate={candidate_generation}')
else:
    env['QAAP_BG_VERSION'] = 'new'
    env['QAAP_BG_PROXY_URL'] = f'http://127.0.0.1:{port + 1}'
    import http.server, threading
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
    state = json.load(open(os.environ['QAAP_BG_STATE_FILE']))
    assert state.get('phase') == 'rolled-back', f"journal did not record rollback: {state.get('phase')}"
    assert state.get('container') == candidate_state['container'], 'rollback journal candidate identity changed'
    assert state.get('network') == candidate_state['network'], 'rollback journal network identity changed'
    container_info = json.loads(subprocess.check_output(['docker', 'inspect', state['container']]))[0]
    network_info = json.loads(subprocess.check_output(['docker', 'network', 'inspect', state['network']]))[0]
    assert container_info['Name'].lstrip('/') == state['container'], 'rollback candidate container mismatch'
    attached_networks = (container_info.get('NetworkSettings') or {}).get('Networks') or {}
    assert set(attached_networks) == {state['network']}, 'rollback candidate network does not match journal'
    assert network_info.get('Name') == state['network'], 'rollback journal network name mismatch'
    attachments = {entry.get('Name') for entry in network_info['Containers'].values()}
    assert state['container'] in attachments and os.environ['QAAP_BG_CADDY_CONTAINER'] in attachments, \
        'rollback candidate/network inspection mismatch'
    assert send(old, 'after-rollback') == previous_generation + ':after-rollback', 'pre-existing WebSocket left the previous backend'
    assert send(candidate_socket, 'after-rollback') == candidate_generation + ':after-rollback', \
        'WebSocket on rolled-back candidate did not survive route reversal'
    candidate_socket.close()
    fresh = connect()
    assert send(fresh, 'rollback-route') == previous_generation + ':rollback-route', \
        'new WebSocket did not reach restored previous upstream'
    fresh.close()
    print(f'PASS: WebSocket rollback verified previous={previous_generation} failed_candidate={candidate_generation}')
old.close()
EOF
docker build -q --build-arg VERSION=old -t "qaap-bg-smoke-old:$SUFFIX" "$TMP" >/dev/null
docker build -q --build-arg VERSION=new -t "qaap-bg-smoke-new:$SUFFIX" "$TMP" >/dev/null
docker build -q --build-arg VERSION=new --build-arg OMIT_GENERATION=1 \
    -t "qaap-bg-smoke-no-generation:$SUFFIX" "$TMP" >/dev/null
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
curl -fsSi -H "Host: witness.local:$PORT" "http://127.0.0.1:$PORT/qaap/api/deploy/readiness" > "$TMP/witness-before-headers"
pass 'second Caddy site responds before route changes'
assert_witness_unchanged() {
    curl -fsS -H "Host: witness.local:$PORT" "http://127.0.0.1:$PORT/qaap/api/deploy/readiness" > "$TMP/witness-current"
    cmp -s "$TMP/witness-before" "$TMP/witness-current" || fail "witness site changed during $1"
    curl -fsSi -H "Host: witness.local:$PORT" "http://127.0.0.1:$PORT/qaap/api/deploy/readiness" > "$TMP/witness-current-headers"
    grep -i '^X-Witness:' "$TMP/witness-before-headers" > "$TMP/witness-before-value"
    grep -i '^X-Witness:' "$TMP/witness-current-headers" > "$TMP/witness-current-value" || fail "witness header missing during $1"
    cmp -s "$TMP/witness-before-value" "$TMP/witness-current-value" || fail "witness header changed during $1"
}
restore_live_route() {
    local expected_current="$1" destination="$2" expected_generation="$3"
    QAAP_BG_CURRENT_UPSTREAM="$expected_current" python3 - "$ROOT/scripts/qaap-blue-green.py" "$QAAP_BG_CADDYFILE" "$destination" "$CADDY" <<'PY'
import importlib.util, pathlib, sys
spec = importlib.util.spec_from_file_location('qaap_blue_green', sys.argv[1])
module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
module.write_route(pathlib.Path(sys.argv[2]), sys.argv[3], True, sys.argv[4])
PY
    assert_loaded_route "$destination"
    live_generation="$(curl -fsS "http://127.0.0.1:$PORT/qaap/api/deploy/readiness" | python3 -c 'import json,sys;d=json.load(sys.stdin);print(d.get("generation",d.get("version","")))')"
    [[ "$live_generation" == "$expected_generation" ]] || fail "live route is $live_generation after restoring $destination"
}
assert_loaded_route() {
    local expected="$1"
    python3 - "$ROOT/scripts/qaap-blue-green.py" "$CADDY" "$expected" "$TMP/Caddyfile" <<'PY'
import importlib.util, pathlib, sys
spec=importlib.util.spec_from_file_location('qaap_blue_green', sys.argv[1])
module=importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
actual=module.effective_upstream(sys.argv[2], (sys.argv[3],), pathlib.Path(sys.argv[4]))
assert actual == sys.argv[3], f'loaded Caddy target is {actual}, expected {sys.argv[3]}'
PY
}

export QAAP_BG_IMAGE="qaap-bg-smoke-new:$SUFFIX" QAAP_BG_CONTAINER_PORT=4874
export QAAP_BG_STATE_FILE="$TMP/transaction.json" QAAP_BG_CADDYFILE="$TMP/Caddyfile"
export QAAP_BG_CADDY_CONTAINER="$CADDY" QAAP_BG_PREVIOUS_UPSTREAM="$ACTIVE:4873"
export QAAP_BG_CADDY_LISTEN="$PORT" QAAP_BG_PROXY_URL="http://127.0.0.1:$PORT" QAAP_BG_TIMEOUT_SECONDS=3

# Candidate startup failure is before the route switch and leaves old traffic serving.
export QAAP_BG_IMAGE="qaap-bg-does-not-exist:$SUFFIX" QAAP_BG_VERSION=new
if python3 "$ROOT/scripts/qaap-blue-green.py" deploy >/dev/null 2>&1; then fail 'missing candidate image unexpectedly passed'; fi
record_candidate
[[ "$(curl -fsS "http://127.0.0.1:$PORT/qaap/api/deploy/readiness" | python3 -c 'import json,sys;print(json.load(sys.stdin)["version"])')" == old ]] || fail 'candidate startup failure changed route'
assert_witness_unchanged 'start failure'
pass 'candidate start failure leaves old upstream serving'

# Candidate failure before switch: readiness is healthy, but its SHA does not match the request.
export QAAP_BG_IMAGE="qaap-bg-smoke-no-generation:$SUFFIX" QAAP_BG_VERSION=wrong
if python3 "$ROOT/scripts/qaap-blue-green.py" deploy >/dev/null 2>&1; then fail 'wrong build unexpectedly passed'; fi
record_candidate
route_now="$(curl -fsS "http://127.0.0.1:$PORT/qaap/api/deploy/readiness" 2>&1 || true)"
version="$(python3 -c 'import json,sys;print(json.loads(sys.argv[1])["version"])' "$route_now" 2>/dev/null || true)"
[[ "$version" == old ]] || { echo "After pre-switch failure: $route_now" >&2; docker logs "$CADDY" >&2; fail 'pre-switch failure changed route'; }
assert_witness_unchanged 'identity failure'
pass 'wrong candidate identity fails before switching and leaves old upstream serving'

# Matching identity is insufficient when the explicit candidate state is not ready.
export QAAP_BG_IMAGE="qaap-bg-smoke-unready:$SUFFIX" QAAP_BG_VERSION=new
if python3 "$ROOT/scripts/qaap-blue-green.py" deploy >/dev/null 2>&1; then fail 'unready candidate unexpectedly passed'; fi
record_candidate
[[ "$(curl -fsS "http://127.0.0.1:$PORT/qaap/api/deploy/readiness" | python3 -c 'import json,sys;print(json.load(sys.stdin)["version"])')" == old ]] || fail 'unready candidate changed route'
assert_witness_unchanged 'readiness failure'
pass 'matching build identity with unready state fails before switching'

# Post-switch failure: proxy verification URL is intentionally unreachable. The real Caddy
# reload takes effect, proxy check fails, then the component must reload the previous route.
export QAAP_BG_IMAGE="qaap-bg-smoke-new:$SUFFIX" QAAP_BG_VERSION=new QAAP_BG_PROXY_URL=http://127.0.0.1:$((PORT + 1))
if python3 "$ROOT/scripts/qaap-blue-green.py" deploy >/dev/null 2>&1; then fail 'proxy verification failure unexpectedly passed'; fi
record_candidate
export QAAP_BG_PROXY_URL="http://127.0.0.1:$PORT"
[[ "$(curl -fsS "http://127.0.0.1:$PORT/qaap/api/deploy/readiness" | python3 -c 'import json,sys;print(json.load(sys.stdin)["version"])')" == old ]] || fail 'post-switch failure did not restore old upstream'
assert_loaded_route "$ACTIVE:4873"
[[ "$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["phase"])' "$QAAP_BG_STATE_FILE")" == rolled-back ]] || fail 'rollback journal phase missing'
pass 'post-switch proxy failure reloads the old route and journals rollback'
assert_witness_unchanged 'automatic rollback'

# Run a persistent request across a successful Caddy reload.
(curl -fsS "http://127.0.0.1:$PORT/hold" > "$TMP/held.json") & held_pid=$!
sleep .25
export QAAP_BG_VERSION=new
python3 "$ROOT/scripts/qaap-blue-green.py" deploy >/dev/null
record_candidate
wait "$held_pid"
[[ "$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["version"])' "$TMP/held.json")" == old ]] || fail 'held request did not complete on old backend'
[[ "$(curl -fsS "http://127.0.0.1:$PORT/qaap/api/deploy/readiness" | python3 -c 'import json,sys;print(json.load(sys.stdin)["version"])')" == new ]] || fail 'successful proxy switch'
assert_witness_unchanged 'successful route change'
pass 'in-flight request completes on old backend while new requests reach candidate'

# Exercise actual bidirectional WebSocket frames through real Caddy. First verify a successful
# WebSocket cutover, then use that newly committed candidate as rollback's true previous route.
export QAAP_BG_ORCHESTRATOR="$ROOT/scripts/qaap-blue-green.py" QAAP_BG_TMP="$TMP"
previous_candidate="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["container"])' "$QAAP_BG_STATE_FILE")"
export QAAP_BG_PREVIOUS_UPSTREAM="$previous_candidate:4874"
python3 "$TMP/websocket-cutover.py" success
record_candidate
previous_candidate="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["container"])' "$QAAP_BG_STATE_FILE")"
export QAAP_BG_PREVIOUS_UPSTREAM="$previous_candidate:4874"
assert_witness_unchanged 'successful WebSocket cutover'
python3 "$TMP/websocket-cutover.py" rollback
record_candidate
assert_witness_unchanged 'WebSocket rollback'
restore_live_route "$previous_candidate:4874" "$ACTIVE:4873" "$ACTIVE"
export QAAP_BG_PREVIOUS_UPSTREAM="$ACTIVE:4873"

# Simulate interruption after atomic file replacement but before Caddy reload. The file names
# the candidate while the live Caddy process still serves ACTIVE; recovery must reload the
# journal's previous destination and validate that live response before later cleanup.
recovery_candidate="$previous_candidate"
python3 - "$ROOT/scripts/qaap-blue-green.py" "$QAAP_BG_CADDYFILE" "$ACTIVE:4873" "$recovery_candidate:4874" <<'PY'
import importlib.util, pathlib, sys
spec=importlib.util.spec_from_file_location('qaap_blue_green', sys.argv[1])
module=importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
module.replace_managed_upstream(pathlib.Path(sys.argv[2]), sys.argv[4], sys.argv[3])
PY
python3 - "$QAAP_BG_STATE_FILE" "$ACTIVE:4873" "$recovery_candidate:4874" "$recovery_candidate" <<'PY'
import json,sys
p=sys.argv[1]; d=json.load(open(p)); d.update({'phase':'switching','previous_upstream':sys.argv[2],
    'candidate_upstream':sys.argv[3],'container':sys.argv[4]}); json.dump(d,open(p,'w'))
PY
export QAAP_BG_VERSION=wrong
if python3 "$ROOT/scripts/qaap-blue-green.py" deploy >/dev/null 2>&1; then fail 'recovery test candidate unexpectedly passed'; fi
record_candidate
route_now="$(curl -fsS "http://127.0.0.1:$PORT/qaap/api/deploy/readiness")"
[[ "$(python3 -c 'import json,sys;print(json.loads(sys.argv[1])["generation"])' "$route_now")" == "$ACTIVE" ]] || fail 'interrupted transaction recovery did not reload the recorded previous upstream'
assert_witness_unchanged 'journal recovery rollback'
pass 'next invocation recovers a replace-before-reload interruption using the live route'

# Reverse interruption: Caddy has loaded the candidate, then the file is restored before the
# process is interrupted. Recovery must notice the live candidate and reload the previous route.
python3 - "$ROOT/scripts/qaap-blue-green.py" "$QAAP_BG_CADDYFILE" "$ACTIVE:4873" "$recovery_candidate:4874" "$CADDY" <<'PY'
import importlib.util, pathlib, sys
spec=importlib.util.spec_from_file_location('qaap_blue_green', sys.argv[1])
module=importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
module.write_route(pathlib.Path(sys.argv[2]), sys.argv[4], True, sys.argv[5])
module.replace_managed_upstream(pathlib.Path(sys.argv[2]), sys.argv[3], sys.argv[4])
journal={'phase':'switching','previous_upstream':sys.argv[3],'candidate_upstream':sys.argv[4]}
module.recover_route(pathlib.Path(sys.argv[2]), journal, sys.argv[5])
PY
[[ "$(curl -fsS "http://127.0.0.1:$PORT/qaap/api/deploy/readiness" | python3 -c 'import json,sys;print(json.load(sys.stdin)["generation"])')" == "$ACTIVE" ]] || fail 'reverse rollback recovery left candidate serving traffic'
assert_witness_unchanged 'reverse rollback recovery'
pass 'reverse rollback interruption reloads previous route from real Caddy and preserves witness'

# A preparing journal never touched the route; recovery must not reload Caddy. Also exercise
# an interrupted journal whose file and live route are already restored to the previous target.
python3 - "$QAAP_BG_STATE_FILE" "$QAAP_BG_CADDYFILE" <<'PY'
import json,sys
j=json.load(open(sys.argv[1])); j['phase']='preparing'; json.dump(j,open(sys.argv[1],'w'))
PY
export QAAP_BG_VERSION=wrong
if python3 "$ROOT/scripts/qaap-blue-green.py" deploy >/dev/null 2>&1; then fail 'preparing recovery candidate unexpectedly passed'; fi
[[ "$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["phase"])' "$QAAP_BG_STATE_FILE")" == rolled-back ]] || fail 'preparing failure journal phase missing'
assert_witness_unchanged 'preparing journal recovery'
record_candidate
python3 - "$QAAP_BG_STATE_FILE" "$ACTIVE:4873" "$recovery_candidate:4874" "$recovery_candidate" <<'PY'
import json,sys
p=sys.argv[1]; d=json.load(open(p)); d.update({'phase':'switching','previous_upstream':sys.argv[2],
    'candidate_upstream':sys.argv[3],'container':sys.argv[4]}); json.dump(d,open(p,'w'))
PY
if python3 "$ROOT/scripts/qaap-blue-green.py" deploy >/dev/null 2>&1; then fail 'already-restored recovery candidate unexpectedly passed'; fi
record_candidate
[[ "$(curl -fsS "http://127.0.0.1:$PORT/qaap/api/deploy/readiness" | python3 -c 'import json,sys;print(json.load(sys.stdin)["generation"])')" == "$ACTIVE" ]] || fail 'already-restored journal changed the live route'
assert_witness_unchanged 'already-restored journal recovery'
pass 'interrupted transaction already restored is idempotent and keeps live previous route'
pass 'preparing recovery leaves route intact and candidate failure rolls back without route mutation'

candidate="$recovery_candidate"
candidate_net="$(docker inspect -f '{{range $name, $net := .NetworkSettings.Networks}}{{$name}}{{end}}' "$candidate")"
inspect="$(docker inspect "$candidate")"
python3 -c 'import json,sys; d=json.loads(sys.argv[1])[0]; assert all(m["Type"] == "tmpfs" for m in d["Mounts"]), d["Mounts"]; assert not any("docker.sock" in str(m) for m in d["Mounts"]); assert d["HostConfig"]["ReadonlyRootfs"]; assert d["HostConfig"]["CapDrop"] == ["ALL"]; assert d["HostConfig"]["PortBindings"] in (None, {})' "$inspect"
inspect_network="$(docker network inspect "$candidate_net")"
python3 -c 'import json,sys; assert json.loads(sys.argv[1])[0]["Internal"] is True' "$inspect_network"
pass 'candidate has only disposable tmpfs state, no Docker socket or published ports; root is read-only and capabilities are dropped'
pass 'candidate network is internal and has no external route'
[[ "$(docker inspect -f '{{.Id}}' "$CADDY")" == "$CADDY_ID" ]] || fail 'Caddy container restarted instead of reloading'
pass 'Caddy container identity is unchanged across cutover and rollback reloads'

# Restore and verify the live route before retiring any rehearsal candidates or beginning the
# real-image phase. Every entry comes from a journal captured at candidate creation time.
[[ "$(curl -fsS "http://127.0.0.1:$PORT/qaap/api/deploy/readiness" | python3 -c 'import json,sys;print(json.load(sys.stdin)["generation"])')" == "$ACTIVE" ]] || fail 'mock candidate retirement attempted before live route restoration'
while IFS=$'\t' read -r candidate_to_remove network_to_remove candidate_version candidate_upstream; do
    [[ -z "$candidate_to_remove" ]] && continue
    docker rm -f "$candidate_to_remove" >/dev/null 2>&1 || true
    docker network disconnect -f "$network_to_remove" "$CADDY" >/dev/null 2>&1 || true
    docker network rm "$network_to_remove" >/dev/null 2>&1 || true
done < "$TMP/candidates.tsv"
: > "$TMP/candidates.tsv"
pass 'live mock route is verified restored before exact candidate inventory cleanup'

# Build and run the actual Qaap image through the same candidate orchestrator. It receives only
# disposable tmpfs state and an internal network; boot recovery is disabled and it cannot reach
# external services. The identity checked here is the image-baked source commit.
BUILD_SHA="$(git -C "$ROOT" rev-parse --short=12 HEAD)"
REAL_IMAGE="qaap-bg-real-candidate:$SUFFIX"
docker build -q --build-arg "QAAP_BUILD_SHA=$BUILD_SHA" --build-arg QAAP_IDE_PORT=4874 \
    -t "$REAL_IMAGE" "$ROOT" >/dev/null
# Exercise the actual image wrapper twice against one disposable Docker volume. The custom Node
# command stands in for application startup, proving both instances acquire the gate before writer
# code runs; production stores and secrets are never mounted.
WRITER_VOLUME="qaap-bg-writer-$SUFFIX"
WRITER_A="qaap-bg-writer-a-$SUFFIX"
WRITER_B="qaap-bg-writer-b-$SUFFIX"
docker volume create "$WRITER_VOLUME" >/dev/null
docker run --rm --user 0:0 --volume "$WRITER_VOLUME:/writer" --entrypoint node "$REAL_IMAGE" -e \
    "const fs=require('node:fs');const {DatabaseSync}=require('node:sqlite');fs.closeSync(fs.openSync('/writer/lock','wx'));const db=new DatabaseSync('/writer/schema.sqlite');db.exec('PRAGMA user_version=7');db.close();fs.chownSync('/writer/lock',1000,1000);fs.chownSync('/writer/schema.sqlite',1000,1000);fs.chownSync('/writer',1000,1000);"
WRITER_CODE="const fs=require('node:fs');const id=process.argv[1];const log=event=>fs.appendFileSync('/writer/events.jsonl',JSON.stringify({writer:id,event})+'\\n');log('entered');if(id==='first'){fs.writeFileSync('/writer/first-started','ready\\n');const deadline=Date.now()+20000;const wait=()=>{if(fs.existsSync('/writer/release')){log('released');process.exit(0)}if(Date.now()>deadline){console.error('bounded release wait expired');process.exit(70)}setTimeout(wait,20)};wait()}else process.exit(0);"
docker run -d --name "$WRITER_A" --volume "$WRITER_VOLUME:/writer" \
    --env QAAP_BG_WRITER_MODE=promote --env QAAP_BG_WRITER_LOCK_PATH=/writer/lock \
    --env QAAP_BG_WRITER_SCHEMA_DB=/writer/schema.sqlite --env QAAP_BG_WRITER_SCHEMA_VERSION=7 \
    --entrypoint /usr/local/bin/qaap-writer-gate "$REAL_IMAGE" node -e "$WRITER_CODE" first >/dev/null
wait_for_writer_file() { # wait_for_writer_file <path> <description>
    local path="$1" description="$2" attempt
    for attempt in $(seq 1 100); do
        if docker run --rm --volume "$WRITER_VOLUME:/writer" --entrypoint node "$REAL_IMAGE" \
            -e "const fs=require('node:fs');process.exit(fs.existsSync('$path')?0:1)" >/dev/null 2>&1; then return 0; fi
        sleep .1
    done
    fail "timed out waiting for $description"
}
wait_for_writer_file /writer/first-started 'writer A to enter and hold the gate'
docker run -d --name "$WRITER_B" --volume "$WRITER_VOLUME:/writer" \
    --env QAAP_BG_WRITER_MODE=promote --env QAAP_BG_WRITER_LOCK_PATH=/writer/lock \
    --env QAAP_BG_WRITER_SCHEMA_DB=/writer/schema.sqlite --env QAAP_BG_WRITER_SCHEMA_VERSION=7 \
    --env QAAP_BG_WRITER_WAITING_FILE=/writer/b-waiting \
    --entrypoint /usr/local/bin/qaap-writer-gate "$REAL_IMAGE" node -e "$WRITER_CODE" second >/dev/null
wait_for_writer_file /writer/b-waiting 'writer B to signal that it is blocked on the gate'
WRITER_EVENTS="$(docker run --rm --volume "$WRITER_VOLUME:/writer" --entrypoint node "$REAL_IMAGE" \
    -e "const fs=require('node:fs');process.stdout.write(JSON.stringify(fs.readFileSync('/writer/events.jsonl','utf8').trim().split('\\n').map(JSON.parse)))")"
[[ "$WRITER_EVENTS" == '[{"writer":"first","event":"entered"}]' ]] || fail "writer B executed before release: $WRITER_EVENTS"
docker run --rm --volume "$WRITER_VOLUME:/writer" --entrypoint node "$REAL_IMAGE" \
    -e "require('node:fs').writeFileSync('/writer/release','release\\n')" >/dev/null
WAIT_A="$(docker wait "$WRITER_A")" || fail 'docker wait failed for writer A'
WAIT_B="$(docker wait "$WRITER_B")" || fail 'docker wait failed for writer B'
[[ "$WAIT_A" == 0 ]] || fail "writer A exited with $WAIT_A"
[[ "$WAIT_B" == 0 ]] || fail "writer B exited with $WAIT_B"
WRITER_EVENTS="$(docker run --rm --volume "$WRITER_VOLUME:/writer" --entrypoint node "$REAL_IMAGE" \
    -e "const fs=require('node:fs');process.stdout.write(JSON.stringify(fs.readFileSync('/writer/events.jsonl','utf8').trim().split('\\n').map(JSON.parse)))")"
[[ "$WRITER_EVENTS" == '[{"writer":"first","event":"entered"},{"writer":"first","event":"released"},{"writer":"second","event":"entered"}]' ]] || fail "writers did not acquire in release order: $WRITER_EVENTS"
pass 'two actual Qaap image instances serialize through one disposable Docker volume before simulated writer startup'
export QAAP_BG_IMAGE="$REAL_IMAGE" QAAP_BG_VERSION="$BUILD_SHA"
export QAAP_BG_PREVIOUS_UPSTREAM="$ACTIVE:4873"
# Production boot requires OAuth config even for this isolated rehearsal. The orchestrator supplies
# inert values only when this explicit rehearsal flag is set; no production OAuth secret is copied.
export QAAP_BG_REHEARSAL=1
# The earlier mock scenarios deliberately use a 3-second deadline. Give the real backend time
# to restore its stores and finish startup before checking its candidate readiness contract.
export QAAP_BG_TIMEOUT_SECONDS=120
[[ "$(curl -fsS "http://127.0.0.1:$PORT/qaap/api/deploy/readiness" | python3 -c 'import json,sys;print(json.load(sys.stdin)["generation"])')" == "$ACTIVE" ]] || fail 'real-image phase started before live mock route restoration'
python3 "$ROOT/scripts/qaap-blue-green.py" deploy >/dev/null
record_candidate
real_response="$(curl -fsS "http://127.0.0.1:$PORT/qaap/api/deploy/readiness")"
python3 -c 'import json,sys; d=json.loads(sys.argv[1]); assert d["ready"] is True and d["prepared"] is True and d["status"] == "candidate-prepared" and d["servesTraffic"] is False and d["build"] == sys.argv[2] and d["version"] == sys.argv[2], d' "$real_response" "$BUILD_SHA"
assert_witness_unchanged 'real candidate cutover'
pass 'real Qaap image starts in the isolated candidate network with disposable storage and its baked build identity'
pass 'readiness confirms preparation and explicitly does not claim traffic-serving availability'

# Restore and verify the old live mock route before removing the real candidate.
real_container="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["container"])' "$QAAP_BG_STATE_FILE")"
real_network="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["network"])' "$QAAP_BG_STATE_FILE")"
export QAAP_BG_PREVIOUS_UPSTREAM="$real_container:4874" QAAP_BG_PROXY_URL="http://127.0.0.1:$((PORT + 1))"
if python3 "$ROOT/scripts/qaap-blue-green.py" deploy >/dev/null 2>&1; then fail 'real-image rollback rehearsal unexpectedly passed'; fi
record_candidate
[[ "$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["phase"])' "$QAAP_BG_STATE_FILE")" == rolled-back ]] || fail 'real-image rollback journal phase missing'
assert_loaded_route "$real_container:4874"
export QAAP_BG_PROXY_URL="http://127.0.0.1:$PORT"
curl -fsS "http://127.0.0.1:$PORT/qaap/api/deploy/readiness" >/dev/null || fail 'real-image rollback did not restore a serving backend'
pass 'real-image rollback restores the exact previous container after public probe failure'
failed_real_container="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["container"])' "$QAAP_BG_STATE_FILE")"
failed_real_network="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["network"])' "$QAAP_BG_STATE_FILE")"
restore_live_route "$real_container:4874" "$ACTIVE:4873" "$ACTIVE"
assert_witness_unchanged 'real candidate route restoration'
docker rm -f "$failed_real_container" "$real_container" >/dev/null
docker network disconnect -f "$failed_real_network" "$CADDY" >/dev/null 2>&1 || true
docker network rm "$failed_real_network" >/dev/null
docker network disconnect -f "$real_network" "$CADDY" >/dev/null 2>&1 || true
docker network rm "$real_network" >/dev/null
docker image rm "$REAL_IMAGE" >/dev/null

# Verify default production updater remains gated before any Docker or Git activity.
bash "$ROOT/scripts/qaap-vps-deploy-strategy.test.sh" >/dev/null
pass 'production deploy strategy gate remains closed'
