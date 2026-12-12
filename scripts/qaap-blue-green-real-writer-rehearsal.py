#!/usr/bin/env python3
"""Exercise promotion with two full Qaap image containers and the real conversation API.

This is a disposable local-filesystem rehearsal. It never mounts host paths or the Docker socket.
"""
import json
import os
import signal
import sqlite3
import subprocess
import sys
import time


IMAGE = os.environ['QAAP_BG_IMAGE']
SUFFIX = os.environ['QAAP_BG_WRITER_SUFFIX']
NETWORK = f'qaap-bg-real-writers-net-{SUFFIX}'
VOLUME = f'qaap-bg-real-writers-data-{SUFFIX}'
A = f'qaap-bg-real-writer-a-{SUFFIX}'
B = f'qaap-bg-real-writer-b-{SUFFIX}'
LOCK = '/home/theia/.qaap/blue-green-writer.lock'
DB = '/home/theia/.qaap/agent-conversations/index.sqlite'
API = '/qaap/api/agent-conversations'
REPO = f'/workspace/repos/users/_dev/qaap-bg-rehearsal-{os.environ["QAAP_BG_WRITER_SUFFIX"]}/repo'
RESOURCE_LABEL = 'qaap.blue-green-rehearsal'
WAIT_SECONDS = 45
CONVERSATION_TITLE = 'blue-green real-writer rehearsal'
MESSAGE_REPLY = 'qaap-blue-green deterministic local shell reply'
MESSAGE_CONTENT = f"printf '%s\\n' '{MESSAGE_REPLY}'"
MESSAGE_ID = f'blue-green-{SUFFIX}-message'
FIRST_TURN_TITLE = "printf '%s\\n' 'qaap-blue-green deterministic"
UPDATED_TITLE = 'blue-green title written by B'


def docker(*args: str, timeout: int = 20, check: bool = True, capture: bool = True) -> str:
    result = subprocess.run(['docker', *args], text=True, stdout=subprocess.PIPE if capture else None,
                            stderr=subprocess.PIPE if capture else None, timeout=timeout, check=False)
    if check and result.returncode:
        # Docker diagnostics contain only command failures, never application response bodies.
        detail = (result.stderr or '').strip()[-1000:]
        raise RuntimeError(f'docker {args[0]} failed with {result.returncode}: {detail}')
    return (result.stdout or '').strip()


def resource_exists(kind: str, name: str) -> bool:
    result = subprocess.run(['docker', kind, 'inspect', name], text=True, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, timeout=15, check=False)
    if result.returncode == 0:
        return True
    error = (result.stderr or '').lower()
    if name.lower() in error and ('no such ' in error or ' not found' in error):
        return False
    raise RuntimeError(f'docker {kind} inspect failed unexpectedly (exit {result.returncode})')


def run_node(container: str, source: str, payload: dict | None = None, timeout: int = 15) -> dict:
    result = subprocess.run(['docker', 'exec', '-i', container, 'node', '-e', source],
                            input=json.dumps(payload or {}), text=True, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, timeout=timeout, check=False)
    if result.returncode:
        raise RuntimeError(f'container API probe failed ({container}, exit {result.returncode}); '
                           f'node stderr: {result.stderr[-500:].strip()}')
    try:
        return json.loads(result.stdout)
    except json.JSONDecodeError as error:
        raise RuntimeError(f'container API probe returned invalid evidence ({container})') from error


HTTP_SCRIPT = r"""let raw='';process.stdin.setEncoding('utf8');process.stdin.on('data',x=>raw+=x);process.stdin.on('end',async()=>{
try { const p=JSON.parse(raw); const r=await fetch('http://127.0.0.1:'+p.port+p.path,{method:p.method||'GET',headers:p.body?{'content-type':'application/json'}:{},body:p.body?JSON.stringify(p.body):undefined,signal:AbortSignal.timeout(8000)}); const text=await r.text(); let data;try{data=JSON.parse(text)}catch{data={}};process.stdout.write(JSON.stringify({status:r.status,data})); }
catch(e){process.stderr.write((e&&e.name==='TimeoutError'?'request-timeout':'request-unavailable'));process.exitCode=1;}});"""


def request(container: str, port: int, path: str, method: str = 'GET', body: dict | None = None) -> dict:
    return run_node(container, HTTP_SCRIPT, {'port': port, 'path': path, 'method': method, 'body': body})


def valid_created_conversation(response: dict) -> bool:
    data = response.get('data') or {}
    return response.get('status') == 201 and isinstance(data.get('id'), str) and bool(data['id'])


def valid_api_turn_evidence(response: dict, conversation_id: str,
                            title: str = FIRST_TURN_TITLE) -> bool:
    conversation = response.get('data') or {}
    messages = conversation.get('messages')
    return response.get('status') == 200 and conversation.get('id') == conversation_id \
        and conversation.get('title') == title and conversation.get('status') == 'idle' \
        and isinstance(messages, list) and len(messages) == 2 \
        and messages[0].get('role') == 'user' and messages[0].get('clientMessageId') == MESSAGE_ID \
        and messages[0].get('content') == MESSAGE_CONTENT \
        and (messages[0].get('turnVerdict') or {}).get('taskState') == 'completed' \
        and messages[1].get('role') == 'agent' and messages[1].get('content', '').strip() == MESSAGE_REPLY


def handoff_metrics(direction: str, last_valid_get: float, stop_started: float,
                    first_valid_get: float) -> str:
    """Format observed monotonic bounds; these include Docker/API probe overhead."""
    interval_ms = max(0.0, first_valid_get - last_valid_get) * 1000
    stop_to_get_ms = max(0.0, first_valid_get - stop_started) * 1000
    return (f'METRIC handoff={direction} valid_get_interval_ms={interval_ms:.1f} '
            f'stop_requested_to_first_valid_get_ms={stop_to_get_ms:.1f} '
            'clock=python_time.monotonic scope=observed_upper_bound')


def valid_sqlite_conversation_evidence(evidence: dict, conversation_id: str,
                                      title: str = FIRST_TURN_TITLE,
                                      message: str | None = MESSAGE_CONTENT) -> bool:
    """Validate the independently read namespace row without returning stored content to logs."""
    if evidence.get('matchingRows') != 1:
        return False
    conversation = evidence.get('conversation')
    if not isinstance(conversation, dict) or conversation.get('id') != conversation_id \
            or conversation.get('title') != title:
        return False
    messages = conversation.get('messages')
    if message is None:
        return True
    if not isinstance(messages, list):
        return False
    users = [row for row in messages if isinstance(row, dict) and row.get('role') == 'user'
             and row.get('clientMessageId') == MESSAGE_ID and row.get('content') == message
             and (row.get('turnVerdict') or {}).get('taskState') == 'completed']
    replies = [row for row in messages if isinstance(row, dict) and row.get('role') == 'agent'
               and row.get('content', '').strip() == MESSAGE_REPLY]
    return len(users) == 1 and len(replies) == 1 and len(messages) == 2


def read_sqlite_conversation_evidence(database_path: str, conversation_id: str) -> dict:
    """Read one row from a disposable SQLite database using a separate read-only connection."""
    uri = f'file:{database_path}?mode=ro'
    with sqlite3.connect(uri, uri=True, timeout=2) as database:
        rows = database.execute(
            "SELECT value FROM qaap_kv WHERE namespace = 'agent-conversations.v2' AND key = ?",
            (f'conv:{conversation_id}',),
        ).fetchall()
    evidence = {'matchingRows': len(rows)}
    if len(rows) == 1:
        evidence['conversation'] = json.loads(rows[0][0])
    return evidence


def ensure_workspace_cwd(container: str) -> None:
    docker('exec', container, 'mkdir', '-p', REPO)
    if docker('exec', container, 'sh', '-c',
              'test -d /workspace/repos/users/_dev && test -d "$1" && test -w "$1" && printf yes',
              'sh', REPO) != 'yes':
        raise RuntimeError(f'{container} canonical repository cwd is not present and writable')
    # Check the compiled production guard as well as filesystem shape before any API create.
    # This prevents a future rehearsal edit from passing a per-user repository container as cwd.
    docker('exec', container, 'node', '-e',
           "const g=require('@theia/qaap-adapters/lib/common/qaap-workspace-container-path');"
           "if(g.isQaapWorkspaceContainerPath(process.argv[1]))process.exit(3)", REPO)


SQLITE_CONVERSATION_PROBE = r"""let raw='';process.stdin.setEncoding('utf8');process.stdin.on('data',x=>raw+=x);process.stdin.on('end',()=>{
const id=JSON.parse(raw).id;const {DatabaseSync}=require('node:sqlite');
const d=new DatabaseSync(process.env.QAAP_BG_WRITER_SCHEMA_DB,{readOnly:true});
try {
  const rows=d.prepare("SELECT value FROM qaap_kv WHERE namespace='agent-conversations.v2' AND key=?").all('conv:'+id);
  let conversation;
  if(rows.length===1) conversation=JSON.parse(rows[0].value);
  process.stdout.write(JSON.stringify({matchingRows:rows.length,conversation}));
} finally { d.close(); }});"""


def sqlite_conversation_evidence(container: str, conversation_id: str,
                                 require_message: bool = True,
                                 title: str = FIRST_TURN_TITLE) -> bool:
    evidence = run_node(container, SQLITE_CONVERSATION_PROBE, {'id': conversation_id}, timeout=10)
    return valid_sqlite_conversation_evidence(evidence, conversation_id,
                                              title=title, message=MESSAGE_CONTENT if require_message else None)


def wait_for(description: str, probe, timeout: int = WAIT_SECONDS):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            value = probe()
            if value:
                return value
        except (subprocess.SubprocessError, RuntimeError, OSError):
            pass
        time.sleep(0.25)
    raise RuntimeError(f'timed out waiting for {description} ({timeout}s)')


def validate_graceful_writer_stop(state: dict, logs: str, stop_requested: bool,
                                  expected_exit_code: int = 1) -> tuple[bool, str]:
    """Require positive evidence of the backend's SIGTERM cleanup contract."""
    if not stop_requested:
        return False, 'stop was not requested for the live writer'
    if not isinstance(state, dict):
        return False, 'container state evidence is incomplete'
    if state.get('Status') != 'exited' or state.get('Running') is not False \
            or not state.get('StartedAt') or not state.get('FinishedAt'):
        return False, 'container did not reach a complete exited state'
    if state.get('OOMKilled') is not False:
        return False, 'container was OOM-killed or OOM evidence is incomplete'
    if 'Error' not in state:
        return False, 'container Docker error evidence is incomplete'
    if state.get('Error'):
        return False, 'container reports a Docker runtime error'
    if state.get('ExitCode') != expected_exit_code:
        return False, f'container exit code {state.get("ExitCode")} did not match expected graceful exit'
    if not isinstance(logs, str) or not logs:
        return False, 'container shutdown logs are missing'

    lines = logs.lower().splitlines()
    started = [index for index, line in enumerate(lines) if '>>> stopping backend contributions...' in line]
    finished = [index for index, line in enumerate(lines) if '<<< all backend contributions have been stopped.' in line]
    if len(started) != 1 or len(finished) != 1 or started[0] >= finished[0]:
        return False, 'ordered contribution shutdown markers are missing or ambiguous'
    failure_markers = (
        'backend contributions cleanup failed', 'backend root container cleanup failed',
        'could not stop contribution', 'could not initialize contribution',
        'could not configure contribution', 'could not start contribution',
        'timed out', 'timeout', 'uncaught exception',
    )
    if any(marker in line for marker in failure_markers for line in lines):
        return False, 'container logs contain a shutdown, contribution, crash, or timeout error'
    return True, 'graceful SIGTERM shutdown verified'


def stop_writer(container: str) -> None:
    """Stop one verified live writer and validate its complete Docker/log evidence."""
    raw_state = docker('inspect', '-f', '{{json .State}}', container)
    try:
        before = json.loads(raw_state)
    except (TypeError, json.JSONDecodeError) as error:
        raise RuntimeError(f'{container} pre-stop state evidence is incomplete') from error
    if before.get('Running') is not True or not isinstance(before.get('Pid'), int) or before['Pid'] <= 0:
        raise RuntimeError(f'{container} was not a live writer when graceful stop was requested')
    docker('stop', '--time', '20', container, timeout=30)
    raw_state = docker('inspect', '-f', '{{json .State}}', container)
    try:
        state = json.loads(raw_state)
    except (TypeError, json.JSONDecodeError) as error:
        raise RuntimeError(f'{container} post-stop state evidence is incomplete') from error
    # `docker logs` returns both container output streams; capture CLI stderr too so
    # daemon/engine diagnostics cannot be mistaken for complete application evidence.
    result = subprocess.run(['docker', 'logs', container], text=True,
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=20, check=False)
    if result.returncode != 0:
        raise RuntimeError(f'{container} shutdown logs could not be captured completely')
    # The Docker CLI normally puts container stdout and stderr together on stdout.
    # Preserve its stderr as well for engines that report stream errors separately.
    valid, reason = validate_graceful_writer_stop(state, result.stdout + '\n' + result.stderr, True)
    if not valid:
        raise RuntimeError(f'{container} graceful shutdown evidence rejected: {reason}')


def start(name: str, port: int, mode: str, waiting: bool = False):
    args = ['run', '-d', '--name', name, '--label', f'{RESOURCE_LABEL}={SUFFIX}', '--expose', str(port),
            '--network', NETWORK, '--read-only',
            '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true',
            '--pids-limit', '512', '--memory', '3g', '--cpus', '2',
            '--tmpfs', '/tmp:rw,noexec,nosuid,size=256m,uid=1000,gid=1000',
            '--tmpfs', '/workspace:rw,nosuid,nodev,size=512m,uid=1000,gid=1000,mode=0755',
            '--tmpfs', '/home/theia/.theia:rw,nosuid,nodev,size=64m,uid=1000,gid=1000,mode=0700',
            '--mount', f'type=volume,source={VOLUME},target=/home/theia/.qaap',
            '--env', 'HOME=/home/theia', '--env', 'HOST=0.0.0.0', '--env', f'PORT={port}',
            '--env', f'QAAP_BG_WRITER_MODE={mode}', '--env', f'QAAP_BG_WRITER_LOCK_PATH={LOCK}',
            '--env', f'QAAP_BG_WRITER_SCHEMA_DB={DB}', '--env', 'QAAP_BG_WRITER_SCHEMA_VERSION=1',
            '--env', f'QAAP_SQLITE_STORE_PATH={DB}',
            '--env', 'QAAP_BG_WRITER_LOCK_TIMEOUT_SECONDS=40',
            '--env', 'NODE_ENV=development', '--env', 'QAAP_CLOUD_MODE=local',
            '--env', 'QAAP_SKIP_AUTH=true', '--env', 'QAAP_BG_REHEARSAL=1',
            '--env', 'QAAP_GITHUB_CLIENT_ID=isolated-rehearsal',
            '--env', 'QAAP_GITHUB_CLIENT_SECRET=inert-not-a-credential',
            '--env', f'QAAP_OAUTH_PUBLIC_URL=http://127.0.0.1:{port}',
            '--env', 'QAAP_AUTO_RESUME_TURNS=0', '--env', 'QAAP_AGENT_AUTO_CONTINUE=0',
            '--env', 'QAAP_GITHUB_API_BASE_URL=http://127.0.0.1:9',
            '--env', 'HTTP_PROXY=http://127.0.0.1:9', '--env', 'HTTPS_PROXY=http://127.0.0.1:9',
            '--env', 'ALL_PROXY=http://127.0.0.1:9', '--env', 'NO_PROXY=127.0.0.1,localhost']
    if waiting:
        args += ['--env', 'QAAP_BG_WRITER_WAITING_FILE=/home/theia/.qaap/writer-b-waiting']
    args += [IMAGE]
    docker(*args, timeout=30)


def api_ready(container: str, port: int) -> bool:
    return request(container, port, '/qaap/api/health')['status'] == 200


def evidence():
    volume = json.loads(docker('volume', 'inspect', VOLUME))[0]
    if volume.get('Driver') != 'local' or volume.get('Labels', {}).get(RESOURCE_LABEL) != SUFFIX:
        raise RuntimeError('shared rehearsal volume is not the owned disposable local volume')
    for name in (A, B):
        inspect = json.loads(docker('inspect', name))[0]
        config = inspect['Config']
        host = inspect['HostConfig']
        if host.get('PortBindings') not in (None, {}) or host.get('ReadonlyRootfs') is not True \
                or host.get('CapDrop') != ['ALL']:
            raise RuntimeError(f'{name} container isolation configuration mismatch')
        mounts = inspect.get('Mounts', [])
        if any('docker.sock' in str(mount) or mount.get('Type') not in ('volume', 'tmpfs')
               for mount in mounts):
            raise RuntimeError(f'{name} has a forbidden or non-disposable mount')
        tmpfs = host.get('Tmpfs') or {}
        if not any(mount.get('Type') == 'volume' and mount.get('Name') == VOLUME
                   and mount.get('Destination') == '/home/theia/.qaap' for mount in mounts) \
                or '/workspace' not in tmpfs:
            raise RuntimeError(f'{name} persistent state or isolated workspace mount mismatch')
        networks = (inspect.get('NetworkSettings') or {}).get('Networks') or {}
        if set(networks) != {NETWORK}:
            raise RuntimeError(f'{name} is attached to an unexpected network')
        env = config.get('Env') or []
        port = 4874 if name == A else 4875
        expected = f'PORT={port}'
        if 'QAAP_SKIP_AUTH=true' not in env or 'QAAP_BG_REHEARSAL=1' not in env \
                or 'NODE_ENV=development' not in env or 'QAAP_CLOUD_MODE=local' not in env \
                or not any(value.startswith('QAAP_GITHUB_CLIENT_ID=') for value in env) \
                or not any(value.startswith('QAAP_GITHUB_CLIENT_SECRET=') for value in env) \
                or f'QAAP_OAUTH_PUBLIC_URL=http://127.0.0.1:{port}' not in env \
                or expected not in env:
            raise RuntimeError(f'{name} inert OAuth/dev environment or expected internal port mismatch')
        if f'{port}/tcp' not in (config.get('ExposedPorts') or {}):
            raise RuntimeError(f'{name} expected internal listener port is not exposed')
    net = json.loads(docker('network', 'inspect', NETWORK))[0]
    if net.get('Internal') is not True:
        raise RuntimeError('writer rehearsal network is not internal')
    print('PASS: full Qaap containers have no published ports, Docker socket, host bind mounts, or external network route')


def cleanup(made_volume: bool, made_network: bool, made_containers: set[str]):
    for name in (B, A):
        remove_owned_resource('container', name, name in made_containers, ('rm', '-f', name))
    remove_owned_resource('volume', VOLUME, made_volume, ('volume', 'rm', VOLUME))
    remove_owned_resource('network', NETWORK, made_network, ('network', 'rm', NETWORK))


def remove_owned_resource(kind: str, name: str, made: bool, remove_args: tuple[str, ...]) -> None:
    if not made or not resource_exists(kind, name):
        return
    if not owned_resource(kind, name):
        raise RuntimeError(f'refusing to remove rehearsal {kind} without the expected ownership label')
    docker(*remove_args, timeout=15)


def owned_resource(kind: str, name: str) -> bool:
    raw = json.loads(docker(kind, 'inspect', name))
    if not raw:
        return False
    record = raw[0]
    labels = ((record.get('Config') or {}).get('Labels') if kind == 'container' else record.get('Labels')) or {}
    return labels.get(RESOURCE_LABEL) == SUFFIX


def main() -> int:
    made_volume = made_network = False
    made_containers = set()
    try:
        for kind, name in (('volume', VOLUME), ('network', NETWORK), ('container', A), ('container', B)):
            if resource_exists(kind, name):
                raise RuntimeError(f'refusing to reuse a pre-existing rehearsal {kind}')
        # A normal local volume survives the final container unmount between handoffs; it is
        # disposable and exact-name/label guarded, unlike a local tmpfs volume on some engines.
        docker('volume', 'create', '--driver', 'local', '--label', f'{RESOURCE_LABEL}={SUFFIX}', VOLUME)
        made_volume = True
        docker('network', 'create', '--internal', '--label', f'{RESOURCE_LABEL}={SUFFIX}', NETWORK)
        made_network = True
        docker('run', '--rm', '--network', 'none', '--user', '0:0', '--mount',
               f'type=volume,source={VOLUME},target=/shared', '--entrypoint', 'sh', IMAGE,
               '-c', 'mkdir -p /shared/agent-conversations && touch /shared/blue-green-writer.lock && chown -R 1000:1000 /shared && chmod 0600 /shared/blue-green-writer.lock')
        docker('run', '--rm', '--network', 'none', '--user', '1000:1000', '--mount',
               f'type=volume,source={VOLUME},target=/home/theia/.qaap', '--env', f'QAAP_SQLITE_STORE_PATH={DB}',
               '--entrypoint', 'node', IMAGE, '-e',
               "const m=require('@theia/qaap-persistence/lib/node/qaap-sqlite-store');const p=m.resolveQaapSqlitePath('/home/theia/.qaap/agent-conversations/index.json');if(p!==process.env.QAAP_SQLITE_STORE_PATH)process.exit(5);m.QaapSqliteConnectionRegistry.shared.acquire(p);m.QaapSqliteConnectionRegistry.shared.closeAll()")
        lock_inode = docker('run', '--rm', '--network', 'none', '--mount',
                            f'type=volume,source={VOLUME},target=/home/theia/.qaap',
                            '--entrypoint', 'node', IMAGE, '-e',
                            "const s=require('fs').statSync('/home/theia/.qaap/blue-green-writer.lock');process.stdout.write(String(s.ino))")
        start(A, 4874, 'promote')
        made_containers.add(A)
        wait_for('writer A API readiness', lambda: api_ready(A, 4874), 110)
        # create safe repository cwd before API validation; request body contains no user data.
        ensure_workspace_cwd(A)
        created = request(A, 4874, API, 'POST', {
            'cwd': REPO, 'agent': 'shell', 'title': CONVERSATION_TITLE,
        })
        if not valid_created_conversation(created):
            raise RuntimeError(f'writer A failed to create conversation through API: HTTP {created["status"]}')
        conversation_id = created['data']['id']
        first_detail = request(A, 4874, f'{API}/{conversation_id}')
        if first_detail['status'] != 200 or first_detail['data'].get('title') != CONVERSATION_TITLE \
                or first_detail['data'].get('cwd') != REPO:
            raise RuntimeError('writer A conversation readback did not match API write')
        sent = request(A, 4874, f'{API}/{conversation_id}/messages', 'POST', {
            'content': MESSAGE_CONTENT, 'agent': 'shell', 'clientMessageId': MESSAGE_ID,
        })
        if sent['status'] != 202:
            raise RuntimeError(f'writer A failed to accept deterministic shell turn through API: HTTP {sent["status"]}')
        wait_for('completed deterministic shell response through conversation API',
                 lambda: valid_api_turn_evidence(request(A, 4874, f'{API}/{conversation_id}'), conversation_id,
                                                 title=FIRST_TURN_TITLE), 45)
        schema = run_node(A, "const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync(process.env.QAAP_BG_WRITER_SCHEMA_DB,{readOnly:true});process.stdout.write(JSON.stringify({version:d.prepare('PRAGMA user_version').get().user_version,tables:d.prepare(\"SELECT name FROM sqlite_master WHERE type='table' ORDER BY name\").all().map(x=>x.name)}));")
        if schema.get('version') != 1 or not {'qaap_kv', 'qaap_migration'}.issubset(set(schema.get('tables', []))):
            raise RuntimeError(f'real conversation SQLite schema mismatch: version={schema.get("version")}, tables={schema.get("tables")}')
        print('PASS: writer A created a conversation and completed one deterministic shell turn through the real API; SQLite schema v1')

        start(B, 4875, 'promote', waiting=True)
        made_containers.add(B)
        ensure_workspace_cwd(B)
        evidence()
        wait_for('writer B lock wait signal', lambda: docker('exec', B, 'node', '-e',
                 "process.stdout.write(require('fs').existsSync('/home/theia/.qaap/writer-b-waiting')?'ready':'')",
                 check=False) == 'ready')
        # A TCP listener cannot exist until the entrypoint gate execs the real backend.
        b_probe = subprocess.run(['docker', 'exec', B, 'node', '-e',
                                  "const net=require('node:net');const s=net.connect(4875,'127.0.0.1');s.setTimeout(800);s.on('connect',()=>process.exit(2));s.on('timeout',()=>process.exit(3));s.on('error',e=>process.exit(e.code==='ECONNREFUSED'?0:4));"],
                                 timeout=5, check=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        if b_probe.returncode != 0:
            raise RuntimeError(f'writer B contender port did not reject TCP unequivocally (probe exit {b_probe.returncode})')
        if request(A, 4874, f'{API}/{conversation_id}')['data'].get('id') != conversation_id:
            raise RuntimeError('writer A lost its conversation while B waited')
        print('PASS: writer B remains unready and does not serve while A owns the shared stable lock')

        # Verify exact stable lock identity from both mounted views before cleanly releasing A.
        b_inode = docker('exec', B, 'node', '-e',
                         "process.stdout.write(String(require('fs').statSync(process.env.QAAP_BG_WRITER_LOCK_PATH).ino))")
        if b_inode != lock_inode:
            raise RuntimeError('writer A/B do not see the same preprovisioned lock inode')
        if not wait_for('read-only SQLite conversation row and deterministic message before stopping A',
                        lambda: sqlite_conversation_evidence(A, conversation_id), 20):
            raise RuntimeError('SQLite conversation evidence missing before stopping writer A')
        if not valid_api_turn_evidence(request(A, 4874, f'{API}/{conversation_id}'), conversation_id,
                                       title=FIRST_TURN_TITLE):
            raise RuntimeError('writer A API evidence changed before clean shutdown')
        a_last_valid_get = time.monotonic()
        a_stop_started = time.monotonic()
        stop_writer(A)
        wait_for('writer B API readiness after A clean shutdown', lambda: api_ready(B, 4875), 60)
        detail = request(B, 4875, f'{API}/{conversation_id}')
        if not valid_api_turn_evidence(detail, conversation_id):
            raise RuntimeError('writer B did not recover the same persisted conversation over API')
        a_first_valid_get = time.monotonic()
        print(handoff_metrics('A-to-B', a_last_valid_get, a_stop_started, a_first_valid_get))
        if not wait_for('read-only SQLite conversation row and deterministic message after A-to-B handoff',
                        lambda: sqlite_conversation_evidence(B, conversation_id), 20):
            raise RuntimeError('SQLite conversation evidence missing after A-to-B handoff')
        listing = request(B, 4875, API)
        rows = listing['data'].get('conversations', [])
        matches = [row for row in rows if row.get('id') == conversation_id]
        if listing['status'] != 200 or len(matches) != 1 or matches[0].get('title') != FIRST_TURN_TITLE:
            raise RuntimeError('writer B API listing did not contain exactly one persisted conversation')
        changed = request(B, 4875, f'{API}/{conversation_id}', 'PATCH', {'title': UPDATED_TITLE})
        if changed['status'] != 200 or changed['data'].get('title') != UPDATED_TITLE:
            raise RuntimeError('writer B PATCH title did not persist through the real API')
        if not valid_api_turn_evidence(request(B, 4875, f'{API}/{conversation_id}'),
                                       conversation_id, title=UPDATED_TITLE):
            raise RuntimeError('writer B API readback did not retain the exact turn with its title update')
        if not wait_for('read-only SQLite row with B title update',
                        lambda: sqlite_conversation_evidence(B, conversation_id, title=UPDATED_TITLE), 20):
            raise RuntimeError('writer B title update missing from independent SQLite read')
        print('PASS: after A clean shutdown, B acquired the lock and recovered the exact SQLite conversation and message')

        # Reverse the handoff with a fresh A process, still using the same lock inode and data volume.
        if not valid_api_turn_evidence(request(B, 4875, f'{API}/{conversation_id}'),
                                       conversation_id, title=UPDATED_TITLE):
            raise RuntimeError('writer B API evidence changed before clean shutdown')
        b_last_valid_get = time.monotonic()
        b_stop_started = time.monotonic()
        stop_writer(B)
        docker('rm', B)
        made_containers.discard(B)
        docker('rm', A)
        made_containers.discard(A)
        start(A, 4874, 'promote')
        made_containers.add(A)
        ensure_workspace_cwd(A)
        wait_for('writer A API readiness after reverse handoff', lambda: api_ready(A, 4874), 60)
        reverse = request(A, 4874, f'{API}/{conversation_id}')
        if reverse['status'] != 200 or reverse['data'].get('title') != UPDATED_TITLE:
            raise RuntimeError('reverse handoff did not retain the expected conversation title')
        if not valid_api_turn_evidence(reverse, conversation_id, title=UPDATED_TITLE):
            raise RuntimeError('reverse handoff API did not retain the exact ID, turn, and B title update')
        b_first_valid_get = time.monotonic()
        print(handoff_metrics('B-to-A', b_last_valid_get, b_stop_started, b_first_valid_get))
        if not wait_for('read-only SQLite conversation row and deterministic message after B-to-A handoff',
                        lambda: sqlite_conversation_evidence(A, conversation_id, title=UPDATED_TITLE), 20):
            raise RuntimeError('SQLite conversation evidence missing after B-to-A handoff')
        print('PASS: reverse handoff restored A and retained the exact SQLite conversation and message')
        return 0
    except Exception as error:
        # Keep diagnostics structural; never dump request bodies, records, environment or full logs.
        print(f'FAIL: {error}', file=sys.stderr)
        for name in (A, B):
            raw_state = docker('inspect', '-f', '{{json .State}}', name, check=False)
            if raw_state:
                try:
                    state = json.loads(raw_state)
                    summary = {key: state.get(key) for key in ('Status', 'ExitCode', 'OOMKilled', 'Running')}
                    summary['DockerErrorPresent'] = bool(state.get('Error'))
                except json.JSONDecodeError:
                    summary = {'evidence': 'unparseable'}
                try:
                    result = subprocess.run(['docker', 'logs', name], text=True,
                                            stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=20, check=False)
                    logs = result.stdout + '\n' + result.stderr
                    categories = ('error', 'failed', 'writer promotion refused', 'ready', 'listening', 'sqlite',
                                  'stopping backend contributions', 'all backend contributions have been stopped',
                                  'timed out', 'timeout')
                    counts = {category: sum(category in line.lower() for line in logs.splitlines()) for category in categories}
                    capture_exit = result.returncode
                except (subprocess.SubprocessError, OSError):
                    counts = {'log_capture_failed': 1}
                    capture_exit = 'unavailable'
                print(f'DIAGNOSTIC {name} state={json.dumps(summary, sort_keys=True)} '
                      f'log-capture-exit={capture_exit} structural-log-counts={json.dumps(counts, sort_keys=True)}', file=sys.stderr)
        return 1
    finally:
        if made_volume or made_network:
            cleanup(made_volume, made_network, made_containers)


if __name__ == '__main__':
    def stop_on_sigterm(_signum, _frame):
        raise KeyboardInterrupt()

    signal.signal(signal.SIGTERM, stop_on_sigterm)
    try:
        raise SystemExit(main())
    except KeyboardInterrupt:
        print('FAIL: rehearsal interrupted; exact disposable resources were cleaned up', file=sys.stderr)
        raise SystemExit(130)
