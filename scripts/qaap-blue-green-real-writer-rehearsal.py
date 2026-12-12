#!/usr/bin/env python3
"""Exercise promotion with two full Qaap image containers and the real conversation API.

This is a disposable local-filesystem rehearsal. It never mounts host paths or the Docker socket.
"""
import json
import os
import signal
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
REPO = '/home/theia/.qaap/rehearsal-repo'
WAIT_SECONDS = 45


def docker(*args: str, timeout: int = 20, check: bool = True, capture: bool = True) -> str:
    result = subprocess.run(['docker', *args], text=True, stdout=subprocess.PIPE if capture else None,
                            stderr=subprocess.PIPE if capture else None, timeout=timeout, check=False)
    if check and result.returncode:
        # Docker diagnostics contain only command failures, never application response bodies.
        detail = (result.stderr or '').strip()[-1000:]
        raise RuntimeError(f'docker {args[0]} failed with {result.returncode}: {detail}')
    return (result.stdout or '').strip()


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


def start(name: str, port: int, mode: str, waiting: bool = False):
    args = ['run', '-d', '--name', name, '--network', NETWORK, '--read-only',
            '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true',
            '--pids-limit', '512', '--memory', '3g', '--cpus', '2',
            '--tmpfs', '/tmp:rw,noexec,nosuid,size=256m,uid=1000,gid=1000',
            '--tmpfs', '/home/theia/.theia:rw,nosuid,nodev,size=64m,uid=1000,gid=1000,mode=0700',
            '--mount', f'type=volume,source={VOLUME},target=/home/theia/.qaap',
            '--env', 'HOME=/home/theia', '--env', 'HOST=0.0.0.0', '--env', f'PORT={port}',
            '--env', f'QAAP_BG_WRITER_MODE={mode}', '--env', f'QAAP_BG_WRITER_LOCK_PATH={LOCK}',
            '--env', f'QAAP_BG_WRITER_SCHEMA_DB={DB}', '--env', 'QAAP_BG_WRITER_SCHEMA_VERSION=1',
            '--env', 'QAAP_BG_WRITER_LOCK_TIMEOUT_SECONDS=40',
            '--env', 'NODE_ENV=development', '--env', 'QAAP_CLOUD_MODE=local',
            '--env', 'QAAP_SKIP_AUTH=true', '--env', 'QAAP_GITHUB_CLIENT_ID=isolated-rehearsal',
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
    options = volume.get('Options') or {}
    if volume.get('Driver') != 'local' or options.get('type') != 'tmpfs' \
            or 'size=512m' not in options.get('o', ''):
        raise RuntimeError('shared rehearsal volume is not the expected bounded tmpfs volume')
    for name in (A, B):
        inspect = json.loads(docker('inspect', name))[0]
        config = inspect['Config']
        host = inspect['HostConfig']
        if host.get('PortBindings') not in (None, {}) or host.get('ReadonlyRootfs') is not True \
                or host.get('CapDrop') != ['ALL']:
            raise RuntimeError(f'{name} container isolation configuration mismatch')
        if any('docker.sock' in str(mount) or mount.get('Type') != 'volume' for mount in inspect.get('Mounts', [])):
            raise RuntimeError(f'{name} has a forbidden or non-disposable mount')
        networks = (inspect.get('NetworkSettings') or {}).get('Networks') or {}
        if set(networks) != {NETWORK}:
            raise RuntimeError(f'{name} is attached to an unexpected network')
    net = json.loads(docker('network', 'inspect', NETWORK))[0]
    if net.get('Internal') is not True:
        raise RuntimeError('writer rehearsal network is not internal')
    print('PASS: full Qaap containers have no published ports, Docker socket, host bind mounts, or external network route')


def cleanup():
    for name in (B, A):
        docker('rm', '-f', name, timeout=15, check=False)
    docker('volume', 'rm', VOLUME, timeout=15, check=False)
    docker('network', 'rm', NETWORK, timeout=15, check=False)


def main() -> int:
    made_volume = made_network = False
    try:
        if docker('volume', 'inspect', VOLUME, check=False) or docker('network', 'inspect', NETWORK, check=False):
            raise RuntimeError('refusing to reuse a pre-existing rehearsal volume or network')
        docker('volume', 'create', '--driver', 'local', '--opt', 'type=tmpfs', '--opt', 'device=tmpfs',
               '--opt', 'o=size=512m,nosuid,nodev', '--label', 'qaap.blue-green-rehearsal=disposable', VOLUME)
        made_volume = True
        docker('network', 'create', '--internal', '--label', 'qaap.blue-green-rehearsal=disposable', NETWORK)
        made_network = True
        # Provision the lock before either real backend can start. It remains at the same inode.
        docker('run', '--rm', '--network', 'none', '--user', '0:0', '--mount',
               f'type=volume,source={VOLUME},target=/shared', '--entrypoint', 'sh', IMAGE,
               '-c', 'mkdir -p /shared/agent-conversations /shared/rehearsal-repo && '
               'touch /shared/blue-green-writer.lock && chown -R 1000:1000 /shared && chmod 0600 /shared/blue-green-writer.lock')
        lock_inode = docker('run', '--rm', '--network', 'none', '--mount',
                            f'type=volume,source={VOLUME},target=/home/theia/.qaap',
                            '--entrypoint', 'node', IMAGE, '-e',
                            "const s=require('fs').statSync('/home/theia/.qaap/blue-green-writer.lock');process.stdout.write(String(s.ino))")
        start(A, 4874, 'promote')
        wait_for('writer A API readiness', lambda: api_ready(A, 4874), 110)
        created = request(A, 4874, API, 'POST', {
            'cwd': REPO, 'agent': 'shell', 'title': 'blue-green real-writer rehearsal',
            'clientRequestId': f'blue-green-{SUFFIX}',
        })
        if created['status'] != 201 or not isinstance(created['data'].get('id'), str):
            raise RuntimeError(f'writer A failed to create conversation through API: HTTP {created["status"]}')
        conversation_id = created['data']['id']
        first_detail = request(A, 4874, f'{API}/{conversation_id}')
        if first_detail['status'] != 200 or first_detail['data'].get('title') != 'blue-green real-writer rehearsal':
            raise RuntimeError('writer A conversation readback did not match API write')
        schema = run_node(A, "const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync(process.env.QAAP_BG_WRITER_SCHEMA_DB,{readOnly:true});process.stdout.write(JSON.stringify({version:d.prepare('PRAGMA user_version').get().user_version,tables:d.prepare(\"SELECT name FROM sqlite_master WHERE type='table' ORDER BY name\").all().map(x=>x.name)}));")
        if schema.get('version') != 1 or not {'qaap_kv', 'qaap_migration'}.issubset(set(schema.get('tables', []))):
            raise RuntimeError(f'real conversation SQLite schema mismatch: version={schema.get("version")}, tables={schema.get("tables")}')
        print('PASS: writer A created and read one unique conversation using the real API and Qaap SQLite schema v1')

        start(B, 4875, 'promote', waiting=True)
        evidence()
        wait_for('writer B lock wait signal', lambda: docker('exec', B, 'node', '-e',
                 "process.stdout.write(require('fs').existsSync('/home/theia/.qaap/writer-b-waiting')?'ready':'')",
                 check=False) == 'ready')
        # A TCP listener cannot exist until the entrypoint gate execs the real backend.
        b_probe = subprocess.run(['docker', 'exec', B, 'node', '-e',
                                  "fetch('http://127.0.0.1:4875/qaap/api/health',{signal:AbortSignal.timeout(700)}).then(()=>process.exit(2)).catch(()=>process.exit(0))"],
                                 timeout=5, check=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        if b_probe.returncode != 0:
            raise RuntimeError('writer B served or accepted API traffic before owning the lock')
        if request(A, 4874, f'{API}/{conversation_id}')['data'].get('id') != conversation_id:
            raise RuntimeError('writer A lost its conversation while B waited')
        print('PASS: writer B remains unready and does not serve while A owns the shared stable lock')

        # Verify exact stable lock identity from both mounted views before cleanly releasing A.
        b_inode = docker('exec', B, 'node', '-e',
                         "process.stdout.write(String(require('fs').statSync(process.env.QAAP_BG_WRITER_LOCK_PATH).ino))")
        if b_inode != lock_inode:
            raise RuntimeError('writer A/B do not see the same preprovisioned lock inode')
        docker('stop', '--time', '20', A, timeout=30)
        if docker('inspect', '-f', '{{.State.ExitCode}}:{{.State.OOMKilled}}', A) != '0:false':
            raise RuntimeError('writer A did not exit cleanly')
        wait_for('writer B API readiness after A clean shutdown', lambda: api_ready(B, 4875), 60)
        detail = request(B, 4875, f'{API}/{conversation_id}')
        if detail['status'] != 200 or detail['data'].get('id') != conversation_id \
                or detail['data'].get('title') != 'blue-green real-writer rehearsal':
            raise RuntimeError('writer B did not recover the same persisted conversation over API')
        updated = request(B, 4875, f'{API}/{conversation_id}', 'PATCH', {'title': 'writer B confirmed persistence'})
        verify = request(B, 4875, f'{API}/{conversation_id}')
        if updated['status'] != 200 or verify['status'] != 200 \
                or verify['data'].get('title') != 'writer B confirmed persistence':
            raise RuntimeError('writer B could not persist its API update after promotion')
        listing = request(B, 4875, API)
        rows = listing['data'].get('conversations', [])
        matches = [row for row in rows if row.get('id') == conversation_id]
        if listing['status'] != 200 or len(matches) != 1:
            raise RuntimeError('writer B API listing did not contain exactly one persisted conversation')
        print('PASS: after A clean shutdown, B acquired the lock, read the same conversation once, and wrote an API update')

        # Reverse the handoff with a fresh A process, still using the same lock inode and data volume.
        docker('stop', '--time', '20', B, timeout=30)
        if docker('inspect', '-f', '{{.State.ExitCode}}:{{.State.OOMKilled}}', B) != '0:false':
            raise RuntimeError('writer B did not exit cleanly before reverse handoff')
        docker('rm', B)
        docker('rm', A)
        start(A, 4874, 'promote')
        wait_for('writer A API readiness after reverse handoff', lambda: api_ready(A, 4874), 60)
        reverse = request(A, 4874, f'{API}/{conversation_id}')
        if reverse['status'] != 200 or reverse['data'].get('title') != 'writer B confirmed persistence':
            raise RuntimeError('reverse handoff did not retain writer B persisted update')
        reversal = request(A, 4874, f'{API}/{conversation_id}', 'PATCH', {'title': 'reverse handoff confirmed'})
        final = request(A, 4874, f'{API}/{conversation_id}')
        if reversal['status'] != 200 or final['data'].get('title') != 'reverse handoff confirmed':
            raise RuntimeError('reverse handoff writer A could not persist an API update')
        print('PASS: reverse handoff restored A as writer and retained B data')
        return 0
    except Exception as error:
        # Keep diagnostics structural; never dump request bodies, records, environment or full logs.
        print(f'FAIL: {error}', file=sys.stderr)
        for name in (A, B):
            state = docker('inspect', '-f', '{{.State.Status}}', name, check=False)
            if state:
                logs = docker('logs', '--tail', '30', name, check=False)
                safe = [line for line in logs.splitlines() if any(token in line.lower() for token in
                        ('error', 'failed', 'writer promotion refused', 'ready', 'listening', 'sqlite'))]
                print(f'DIAGNOSTIC {name} state={state} selected-log-lines={len(safe)}', file=sys.stderr)
                for line in safe[-8:]:
                    print(f'DIAGNOSTIC {name}: {line[:300]}', file=sys.stderr)
        return 1
    finally:
        if made_volume or made_network:
            cleanup()


if __name__ == '__main__':
    def stop_on_sigterm(_signum, _frame):
        raise KeyboardInterrupt()

    signal.signal(signal.SIGTERM, stop_on_sigterm)
    try:
        raise SystemExit(main())
    except KeyboardInterrupt:
        print('FAIL: rehearsal interrupted; exact disposable resources were cleaned up', file=sys.stderr)
        raise SystemExit(130)
