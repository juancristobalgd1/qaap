#!/usr/bin/env python3
"""Isolated, reversible Caddy cutover for stateless candidate containers.

This intentionally does not integrate with qaap-vps-update.sh. Candidate containers have
no mounts, no published host ports, and no Docker socket.
"""
from collections.abc import Mapping
import fcntl
import json
import os
import pathlib
import re
import signal
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import uuid


class DeployError(RuntimeError):
    pass


def interrupted(signum: int, _frame: object) -> None:
    raise KeyboardInterrupt(f'received signal {signum}')


def required(name: str) -> str:
    value = os.environ.get(name, '').strip()
    if not value:
        raise DeployError(f'{name} is required')
    return value


def rehearsal_oauth_args(env: Mapping[str, str] = os.environ) -> list[str]:
    """Supply inert OAuth config only to the explicitly isolated rehearsal candidate."""
    if env.get('QAAP_BG_REHEARSAL') != '1':
        return []
    return [
        '--env', 'QAAP_GITHUB_CLIENT_ID=qaap-blue-green-smoke',
        '--env', 'QAAP_GITHUB_CLIENT_SECRET=not-a-real-secret',
        '--env', 'QAAP_OAUTH_PUBLIC_URL=http://127.0.0.1:4874',
    ]


def run(*args: str, capture: bool = True) -> str:
    result = subprocess.run(args, check=False, text=True, stdout=subprocess.PIPE if capture else None,
                            stderr=subprocess.PIPE if capture else None)
    if result.returncode:
        message = (result.stderr or '').strip()
        raise DeployError(f"command failed ({result.returncode}): {' '.join(args)}: {message}")
    return (result.stdout or '').strip()


def http_json(url: str, timeout: float = 2.0) -> dict:
    with urllib.request.urlopen(url, timeout=timeout) as response:
        if response.status != 200:
            raise DeployError(f'{url} returned HTTP {response.status}')
        return json.loads(response.read())


def atomic_json(path: pathlib.Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, name = tempfile.mkstemp(prefix=f'.{path.name}.', dir=path.parent)
    try:
        with os.fdopen(fd, 'w') as stream:
            json.dump(data, stream, sort_keys=True)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(name, path)
        directory_fd = os.open(path.parent, os.O_DIRECTORY)
        try:
            os.fsync(directory_fd)
        finally:
            os.close(directory_fd)
    finally:
        if os.path.exists(name):
            os.unlink(name)


def caddy_reload(config: pathlib.Path, container: str) -> None:
    # Reload is graceful and leaves Caddy's process and established streams alive.
    run('docker', 'exec', container, 'caddy', 'reload', '--config', '/etc/caddy/Caddyfile',
        '--adapter', 'caddyfile')


def route_text(upstream: str, listen: str) -> str:
    # Keep the production reverse_proxy retry and WebSocket drain policy aligned.
    return f''':{listen} {{
    reverse_proxy {upstream} {{
        lb_try_duration 60s
        lb_try_interval 250ms
        stream_close_delay 5m
        transport http {{
            keepalive 30s
        }}
    }}
}}
'''


def write_route(path: pathlib.Path, upstream: str, reload: bool, container: str) -> None:
    path.write_text(route_text(upstream, os.environ.get('QAAP_BG_CADDY_LISTEN', '8080')))
    if reload:
        caddy_reload(path, container)


def main() -> int:
    signal.signal(signal.SIGTERM, interrupted)
    signal.signal(signal.SIGHUP, interrupted)
    if len(sys.argv) != 2 or sys.argv[1] != 'deploy':
        print('usage: qaap-blue-green.py deploy', file=sys.stderr)
        return 2
    candidate_image = required('QAAP_BG_IMAGE')
    expected_version = required('QAAP_BG_VERSION')
    candidate_port = int(os.environ.get('QAAP_BG_CONTAINER_PORT', '4874'))
    if not 1 <= candidate_port <= 65535:
        raise DeployError('QAAP_BG_CONTAINER_PORT must be between 1 and 65535')
    timeout = int(os.environ.get('QAAP_BG_TIMEOUT_SECONDS', '45'))
    state = pathlib.Path(required('QAAP_BG_STATE_FILE'))
    caddyfile = pathlib.Path(required('QAAP_BG_CADDYFILE'))
    caddy = required('QAAP_BG_CADDY_CONTAINER')
    previous_upstream = required('QAAP_BG_PREVIOUS_UPSTREAM')
    if not expected_version.replace('.', '').replace('-', '').isalnum():
        raise DeployError('QAAP_BG_VERSION must be a simple build identity')
    if not candidate_image:
        raise DeployError('candidate image is empty')
    listen = os.environ.get('QAAP_BG_CADDY_LISTEN', '8080')
    if not listen.isdecimal() or not 1 <= int(listen) <= 65535:
        raise DeployError('QAAP_BG_CADDY_LISTEN must be between 1 and 65535')
    if not re.fullmatch(r'[A-Za-z0-9._-]+:[0-9]{1,5}', previous_upstream):
        raise DeployError('QAAP_BG_PREVIOUS_UPSTREAM must be a DNS name or IPv4 address and port')
    state.parent.mkdir(parents=True, exist_ok=True)
    with (state.with_suffix(state.suffix + '.lock')).open('w') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        # A previous interrupted transaction is always repaired before a new one starts.
        if state.exists():
            pending = json.loads(state.read_text())
            if pending.get('phase') not in ('committed', 'rolled-back', 'recovered'):
                write_route(caddyfile, pending['previous_upstream'], True, caddy)
                atomic_json(state, {**pending, 'phase': 'recovered'})
                print('recovered interrupted route transaction', file=sys.stderr)

        name = f"qaap-bg-{uuid.uuid4().hex[:12]}"
        network = f"qaap-bg-{uuid.uuid4().hex[:12]}"
        run('docker', 'network', 'create', '--internal', network)
        started = False
        route_exposed = False
        rollback_failed = False
        candidate_upstream = f'{name}:{candidate_port}'
        pending = {'phase': 'preparing', 'previous_upstream': previous_upstream,
                   'candidate_upstream': candidate_upstream, 'image': candidate_image,
                   'version': expected_version, 'container': name, 'network': network}
        atomic_json(state, pending)
        try:
            run('docker', 'run', '-d', '--name', name, '--network', network,
                '--read-only', '--cap-drop', 'ALL',
                '--security-opt', 'no-new-privileges', '--pids-limit', '256',
                '--memory', '2g', '--restart', 'no',
                '--tmpfs', '/home/theia/.qaap:rw,nosuid,nodev,size=256m,uid=1000,gid=1000,mode=0700',
                '--tmpfs', '/home/theia/.theia:rw,nosuid,nodev,size=64m,uid=1000,gid=1000,mode=0700',
                '--tmpfs', '/workspace:rw,nosuid,nodev,size=512m,uid=1000,gid=1000,mode=0700',
                '--tmpfs', '/tmp:rw,nosuid,nodev,size=256m,uid=1000,gid=1000,mode=0700',
                '--env', f'PORT={candidate_port}',
                '--env', 'QAAP_AUTO_RESUME_TURNS=0',
                '--env', 'QAAP_TENANT_REAPER_ENABLED=0',
                '--env', 'QAAP_TASK_FANOUT=off',
                *rehearsal_oauth_args(),
                candidate_image)
            started = True
            # Caddy gets access to the private candidate network; candidate gets no host access.
            run('docker', 'network', 'connect', network, caddy)
            probe_image = os.environ.get('QAAP_BG_PROBE_IMAGE', 'curlimages/curl:8.12.1')
            health_url = f'http://{name}:{candidate_port}/qaap/api/deploy/readiness'
            deadline = time.monotonic() + timeout
            while time.monotonic() < deadline:
                try:
                    result = run('docker', 'run', '--rm', '--network', network, '--read-only',
                                 '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
                                 probe_image, '-fsS', '--max-time', '2', health_url)
                    health = json.loads(result)
                    # The older isolated harness contract used ready/version only. Qaap's
                    # production-shaped endpoint additionally distinguishes preparation from
                    # serving traffic and supplies the baked `build` field. Honor that stronger
                    # contract whenever present while keeping existing harness consumers working.
                    identity = health.get('build', health.get('version'))
                    preparation_valid = (
                        health.get('prepared') is True
                        and health.get('status') == 'candidate-prepared'
                        and health.get('servesTraffic') is False
                    ) if any(key in health for key in ('prepared', 'status', 'servesTraffic')) else True
                    if health.get('ready') is True and identity == expected_version and preparation_valid:
                        break
                except (DeployError, OSError, ValueError, urllib.error.URLError):
                    time.sleep(0.25)
            else:
                # Preserve the reason for an unhealthy real candidate in CI logs. The readiness
                # endpoint intentionally returns 503 while stores are unhealthy, so curl -f
                # hides its useful JSON body during the normal polling loop.
                diagnostic = subprocess.run(
                    ['docker', 'run', '--rm', '--network', network, '--read-only',
                     '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', probe_image,
                     '-sS', '--max-time', '5', health_url],
                    check=False, text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                    timeout=10,
                )
                print(f'candidate readiness diagnostic: {diagnostic.stdout.strip() or diagnostic.stderr.strip()}',
                      file=sys.stderr)
                logs = subprocess.run(['docker', 'logs', '--tail', '100', name], check=False,
                                      text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                      timeout=10)
                print(f'candidate container logs:\n{logs.stdout.strip()}', file=sys.stderr)
                raise DeployError('candidate readiness or build identity timed out')

            pending['phase'] = 'switching'
            atomic_json(state, pending)
            # From this point Caddy may have opened long-lived streams to the candidate.
            # Even after rollback, do not force-remove it or its network: we have no backend
            # connection counter to prove those streams have drained.
            route_exposed = True
            write_route(caddyfile, candidate_upstream, True, caddy)
            public_url = os.environ.get('QAAP_BG_PROXY_URL', 'http://127.0.0.1:8080')
            proxied = http_json(public_url.rstrip('/') + '/qaap/api/deploy/readiness')
            if proxied.get('ready') is not True or proxied.get('version') != expected_version:
                raise DeployError('proxy verification returned not-ready or wrong build identity')
            pending['phase'] = 'committed'
            atomic_json(state, pending)
            print(f"committed {expected_version}; candidate {name} retained")
            return 0
        except BaseException:
            # Restore the previous route before removing an unsuccessful candidate.
            try:
                write_route(caddyfile, previous_upstream, True, caddy)
                pending['phase'] = 'rolled-back'
                atomic_json(state, pending)
            except BaseException as rollback_error:
                rollback_failed = True
                pending['phase'] = 'rollback-required'
                pending['rollback_error'] = str(rollback_error)
                atomic_json(state, pending)
                print(f'CRITICAL: automatic route rollback failed: {rollback_error}', file=sys.stderr)
            if started and not rollback_failed and not route_exposed:
                subprocess.run(['docker', 'rm', '-f', name], check=False, stdout=subprocess.DEVNULL)
            elif started and route_exposed and not rollback_failed:
                print(f'candidate {name} retained after route rollback; live streams are not observable',
                      file=sys.stderr)
            raise
        finally:
            # Keep candidate's network when committed or when Caddy might still have streams.
            committed = state.exists() and json.loads(state.read_text()).get('phase') == 'committed'
            if not committed and not rollback_failed and not route_exposed:
                subprocess.run(['docker', 'network', 'disconnect', '-f', network, caddy],
                               check=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                subprocess.run(['docker', 'network', 'rm', network], check=False,
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (DeployError, ValueError, OSError, json.JSONDecodeError) as error:
        print(f'[qaap-blue-green] {error}', file=sys.stderr)
        sys.exit(1)
