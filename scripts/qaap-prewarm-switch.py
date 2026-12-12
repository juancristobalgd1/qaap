#!/usr/bin/env python3
"""Independent, journaled coordinator for a prewarmed Qaap backend switch.

Contract: prepare validates A/B/Caddy/network identities, immutable image
compatibility and route preflight, writes a mode-0600 journal, starts B and
proves its writer-lock wait. commit rechecks identities and lock handoff,
drains A, disables A's restart policy, stops A, attaches B,
and requires local and public build-SHA readiness before applying A's prior
restart policy to B. abort rolls back; recover finishes promotion only when
public new-SHA readiness is proven, otherwise it rolls back. Recovery is
conservative and leaves the journal on any uncertainty. Drain intent is
journaled before the request so rollback and recovery can remove the drain from
A by immutable ID. The journal path must be outside the repository and protected.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import time
from datetime import datetime, timezone
import urllib.request
from pathlib import Path
from typing import Any, Callable

ROOT = Path(__file__).resolve().parent
ROUTE = ROOT / 'qaap-prewarm-route.py'
LOCK = ROOT / 'qaap-prewarm-lock.py'
ID_RE = re.compile(r'[0-9a-f]{64}')
SHA_RE = re.compile(r'(?:[0-9a-fA-F]{12}|[0-9a-fA-F]{40})')


class SwitchError(Exception):
    pass


class Switch:
    def __init__(self, docker: Any = None, helper: Callable[..., None] | None = None,
                 clock: Callable[[], int] = time.monotonic_ns):
        self.docker = docker or Docker()
        self.helper = helper or self.run_helper
        self.clock = clock

    @staticmethod
    def run_helper(script: Path, *args: str) -> None:
        result = subprocess.run([sys.executable, str(script), *args], capture_output=True,
                                text=True, timeout=180, check=False)
        if result.returncode:
            raise SwitchError(f'{script.name} refused operation: {result.stderr.strip()}')

    def read(self, path: Path) -> dict[str, Any]:
        try:
            stat = path.stat()
            if stat.st_mode & 0o077:
                raise SwitchError('journal permissions must be 0600')
            data = json.loads(path.read_text(encoding='utf-8'))
            if not isinstance(data, dict) or data.get('schema') != 1:
                raise ValueError()
            return data
        except SwitchError:
            raise
        except Exception as exc:
            raise SwitchError('journal is missing or invalid') from exc

    def write(self, path: Path, data: dict[str, Any]) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_name(path.name + '.tmp-' + str(os.getpid()))
        try:
            fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(fd, 'w', encoding='utf-8') as stream:
                json.dump(data, stream, sort_keys=True)
                stream.write('\n'); stream.flush(); os.fsync(stream.fileno())
            os.replace(tmp, path)
            os.chmod(path, 0o600)
            dirfd = os.open(path.parent, os.O_RDONLY)
            try: os.fsync(dirfd)
            finally: os.close(dirfd)
        except Exception as exc:
            try: tmp.unlink()
            except OSError: pass
            raise SwitchError('could not atomically persist protected journal') from exc

    def prepare(self, cfg: dict[str, Any]) -> None:
        path = Path(cfg['journal']).resolve()
        try: path.relative_to(ROOT.parent.resolve())
        except ValueError: pass
        else: raise SwitchError('journal path must be outside the repository')
        if path.exists(): raise SwitchError('journal already exists')
        self.validate_cfg(cfg)
        args = self.route_args(cfg)
        self.helper(ROUTE, 'preflight', *args)
        self.helper(LOCK, 'compatible', cfg['active'], cfg['candidate'], '--timeout', str(cfg['timeout']))
        a = self.docker.inspect(cfg['active']); b = self.docker.inspect(cfg['candidate'])
        if b.get('HostConfig', {}).get('RestartPolicy', {}).get('Name') != 'no':
            raise SwitchError('prewarmed candidate must have restart policy no')
        self.local_ready(cfg['active'], int(self.port_from(a)), cfg['old_sha'], cfg['timeout'])
        env = {item.partition('=')[0]: item.partition('=')[2] for item in b.get('Config', {}).get('Env', []) if '=' in item}
        if not env.get('PORT', '').isdecimal(): raise SwitchError('candidate configured port is ambiguous')
        network = self.docker.network(cfg['network'])
        if network.get('Id') != cfg['network_id']: raise SwitchError('network ID does not match requested immutable identity')
        journal = dict(schema=1, phase='prepared', config=cfg,
                       active_restart=a['HostConfig']['RestartPolicy'],
                       candidate_restart=b['HostConfig']['RestartPolicy'], lock_port=int(env['PORT']),
                       service_identities={
                           key: self.docker.inspect(cfg[key]).get('Config', {}).get('Labels', {}).get('com.docker.compose.service')
                           for key in ('active', 'candidate', 'caddy')
                       })
        self.assert_identity(journal)
        self.write(path, journal)
        try:
            self.docker.run('start', cfg['candidate'])
            self.helper(LOCK, 'handoff', cfg['active'], cfg['candidate'], '--timeout', str(cfg['timeout']))
            self.helper(ROUTE, 'preflight', *args)
            self.require_running(cfg['active']); self.require_running(cfg['candidate'])
            journal['phase'] = 'handoff-proven'; self.write(path, journal)
        except Exception:
            # Keep durable evidence for explicit abort/recover.
            raise

    def commit(self, path: Path) -> None:
        j = self.read(path); c = j['config']; self.validate_cfg(c)
        if j.get('phase') != 'handoff-proven':
            raise SwitchError('commit requires handoff-proven phase')
        self.assert_identity(j)
        a = self.docker.inspect(c['active']); b = self.docker.inspect(c['candidate'])
        if a['State'].get('Running') is not True:
            raise SwitchError('active A must still be running at commit')
        if a.get('HostConfig', {}).get('RestartPolicy') != j.get('active_restart'):
            raise SwitchError('active A restart policy changed since prepare')
        candidate_restart = b.get('HostConfig', {}).get('RestartPolicy', {})
        if candidate_restart.get('Name') != 'no' or candidate_restart != j.get('candidate_restart'):
            raise SwitchError('candidate B must retain restart=no at commit')
        if b['State'].get('Running') is not True:
            raise SwitchError('candidate B must still be running at commit')
        try:
            self.helper(LOCK, 'handoff', c['active'], c['candidate'], '--timeout', str(c['timeout']))
            # Revalidate the route immediately before changing A.
            self.helper(ROUTE, 'preflight', *self.route_args(c))
            a, b = self.docker.inspect(c['active']), self.docker.inspect(c['candidate'])
            if a['State'].get('Running') is not True or b['State'].get('Running') is not True:
                raise SwitchError('A and B must still be running before draining A')
            j['drain_pending'] = True
            self.write(path, j)
            self.drain_until_idle(c['active'], c['candidate'], int(self.port_from(a)), c['timeout'])
            # A ready probe is expected to fail while draining; check identities and process state.
            self.assert_identity(j)
            a, b = self.docker.inspect(c['active']), self.docker.inspect(c['candidate'])
            if a['State'].get('Running') is not True or b['State'].get('Running') is not True:
                raise SwitchError('A or B stopped during drain')
            self.helper(LOCK, 'handoff', c['active'], c['candidate'], '--timeout', str(c['timeout']))
            self.helper(ROUTE, 'preflight', *self.route_args(c))
            final_drain = self.docker.drain(c['active'], int(self.port_from(a)), 'GET', 'drain-status')
            self.validate_drain_status(final_drain, True)
            if final_drain['runningTasks'] != 0:
                raise SwitchError('A became busy again while draining')
            self.docker.run('update', '--restart=no', c['active'])
            j['phase'] = 'stopping-active'; self.write(path, j)
            start = self.clock()
            self.docker.run('stop', '--time', '10', c['active'])
            self.require_stopped(c['active'])
            self.assert_orderly_stop(c['active'])
            j['phase'] = 'active-stopped'; self.write(path, j)
            self.helper(ROUTE, 'attach', *self.route_args(c))
            self.local_ready(c['candidate'], j['lock_port'], c['new_sha'], c['timeout'])
            self.helper(ROUTE, 'verify', *self.route_args(c), '--version-url', c['url'], '--sha', c['new_sha'])
            # The route verifier performs one public HTTPS check.
            ready = self.clock()
            self.docker.run('update', '--restart=' + self.restart_name(j['active_restart']), c['candidate'])
            j['phase'] = 'committed'; j['drain_pending'] = False
            j['stop_to_ready_ms'] = max(0, (ready-start)//1_000_000); self.write(path, j)
            print(f"OK: committed stop_to_ready_ms={j['stop_to_ready_ms']}")
        except Exception as exc:
            # Once the journal is durable, every incomplete commit attempts one rollback.
            try:
                latest = self.read(path)
                if latest.get('phase') not in ('committed', 'aborted'):
                    self.rollback(path)
            except Exception as recovery_error:
                raise SwitchError(f'commit failed ({exc}); automatic recovery failed ({recovery_error}); journal retained at {path}') from exc
            raise

    def rollback(self, path: Path) -> None:
        j = self.read(path); c = j['config']; self.assert_identity(j)
        if j.get('phase') not in ('prepared', 'handoff-proven', 'stopping-active', 'active-stopped'):
            raise SwitchError('journal phase does not authorize rollback mutations')
        if j.get('phase') in ('committed', 'aborted'):
            raise SwitchError(f"cannot roll back terminal phase {j['phase']}")
        a, b = self.docker.inspect(c['active']), self.docker.inspect(c['candidate'])
        if b['State']['Running']:
            self.docker.run('update', '--restart=no', c['candidate'])
            self.docker.run('stop', '--time', '10', c['candidate'])
        self.require_stopped(c['candidate'], allow_created=True)
        # A created B never started or attached, so the preflighted route is unchanged.
        if b['State'].get('Status') == 'created':
            if a['State'].get('Running') is not True:
                raise SwitchError('candidate was never started but A is stopped; journal retained for manual recovery')
        elif a['State'].get('Running') is not True:
            # The route helper checks B is stopped before starting A.
            self.helper(ROUTE, 'rollback', *self.route_args(c))
        self.require_running(c['active'])
        if j.get('drain_pending'):
            self.undrain(c['active'], int(self.port_from(self.docker.inspect(c['active']))))
            status = self.docker.drain(c['active'], int(self.port_from(self.docker.inspect(c['active']))), 'GET', 'drain-status')
            self.validate_drain_status(status, False)
            j['drain_pending'] = False
            self.write(path, j)
        self.local_ready(c['active'], j['lock_port'], c['old_sha'], c['timeout'])
        self.public_ready(c['url'], c['old_sha'], c['timeout'])
        self.docker.run('update', '--restart=' + self.restart_name(j['active_restart']), c['active'])
        self.docker.run('update', '--restart=' + self.restart_name(j['candidate_restart']), c['candidate'])
        j['phase'] = 'aborted'; self.write(path, j)

    def recover(self, path: Path) -> None:
        j = self.read(path); c = j['config']; self.assert_identity(j)
        if j.get('phase') in ('committed', 'aborted'):
            cid, sha = ((c['candidate'], c['new_sha']) if j['phase'] == 'committed'
                        else (c['active'], c['old_sha']))
            self.require_running(cid)
            port = j['lock_port'] if cid == c['candidate'] else int(self.port_from(self.docker.inspect(cid)))
            self.local_ready(cid, port, sha, c['timeout'])
            if j['phase'] == 'committed':
                self.helper(ROUTE, 'verify', *self.route_args(c), '--version-url', c['url'], '--sha', sha)
            else:
                self.public_ready(c['url'], sha, c['timeout'])
            return
        # Complete only if the new version is demonstrably serving through the route.
        try:
            self.helper(ROUTE, 'verify', *self.route_args(c), '--version-url', c['url'], '--sha', c['new_sha'])
        except SwitchError:
            self.rollback(path); return
        if self.docker.inspect(c['active'])['State']['Running']:
            raise SwitchError('new route evidence conflicts with a running A; manual review required')
        if not self.docker.inspect(c['candidate'])['State']['Running']:
            raise SwitchError('new route evidence conflicts with stopped B; manual review required')
        self.local_ready(c['candidate'], j['lock_port'], c['new_sha'], c['timeout'])
        self.docker.run('update', '--restart=' + self.restart_name(j['active_restart']), c['candidate'])
        j['phase'] = 'committed'; j['drain_pending'] = False; self.write(path, j)

    def drain_until_idle(self, cid: str, candidate: str, port: int, lock_timeout: int) -> None:
        b = self.docker.inspect(candidate)
        env = {item.partition('=')[0]: item.partition('=')[2] for item in b.get('Config', {}).get('Env', []) if '=' in item}
        raw_lock = env.get('QAAP_WRITER_LOCK_TIMEOUT_SEC', '')
        if not raw_lock.isdecimal() or int(raw_lock) < 1:
            raise SwitchError('candidate writer lock timeout is missing or invalid')
        started = b.get('State', {}).get('StartedAt')
        try:
            started_at = datetime.fromisoformat(started.replace('Z', '+00:00'))
            elapsed = max(0, (datetime.now(timezone.utc) - started_at.astimezone(timezone.utc)).total_seconds())
        except Exception as exc:
            raise SwitchError('candidate start time is missing or invalid') from exc
        budget = self.drain_timeout_seconds(int(raw_lock), elapsed)
        if budget <= 0:
            raise SwitchError('candidate writer lock deadline has no safe drain time remaining')
        deadline = time.monotonic() + budget
        status = self.docker.drain(cid, port, 'POST', 'drain', {'draining': True})
        self.validate_drain_status(status, True)
        while status['runningTasks'] != 0:
            self.require_running(candidate)
            remaining = deadline - time.monotonic()
            if remaining <= 0: raise SwitchError('A drain deadline exceeded')
            time.sleep(min(0.25, remaining))
            status = self.docker.drain(cid, port, 'GET', 'drain-status')
            self.validate_drain_status(status, True)

    @staticmethod
    def drain_timeout_seconds(lock_timeout: int, elapsed: float = 0, verification_margin: int = 15) -> int:
        raw_timeout = os.environ.get('QAAP_DEPLOY_DRAIN_TIMEOUT_SECONDS', '900')
        try: requested = int(raw_timeout)
        except ValueError as exc: raise SwitchError('QAAP_DEPLOY_DRAIN_TIMEOUT_SECONDS must be a positive integer') from exc
        if requested < 1: raise SwitchError('QAAP_DEPLOY_DRAIN_TIMEOUT_SECONDS must be a positive integer')
        return max(0, min(requested, int(lock_timeout - elapsed - verification_margin)))

    @staticmethod
    def validate_drain_status(status: Any, expected_draining: bool) -> None:
        if (not isinstance(status, dict) or type(status.get('draining')) is not bool
                or status.get('draining') is not expected_draining or type(status.get('busy')) is not bool
                or type(status.get('runningTasks')) is not int or status['runningTasks'] < 0
                or status['busy'] != (status['runningTasks'] > 0)):
            raise SwitchError('A drain response is invalid or inconsistent')

    def undrain(self, cid: str, port: int) -> None:
        deadline = time.monotonic() + 1.5
        last_error: Exception | None = None
        while time.monotonic() < deadline:
            try:
                row = self.docker.inspect(cid)
                if row.get('Id') != cid or row.get('State', {}).get('Running') is not True:
                    raise SwitchError('A immutable identity or running state changed during undrain')
                # The internal operation is idempotent and can race A's startup.
                status = self.docker.drain(cid, port, 'POST', 'drain', {'draining': False})
                self.validate_drain_status(status, False)
                return
            except Exception as exc:
                last_error = exc
                time.sleep(min(0.25, max(0.01, deadline - time.monotonic())))
        raise SwitchError(f'A undrain did not recover; drain evidence retained ({last_error})')

    def assert_identity(self, j: dict[str, Any]) -> None:
        c = j['config']; self.validate_cfg(c)
        services: set[str] = set()
        for key in ('active', 'candidate', 'caddy'):
            row = self.docker.inspect(c[key])
            labels = row.get('Config', {}).get('Labels', {})
            if row.get('Id') != c[key] or labels.get('com.docker.compose.project') != c['project']:
                raise SwitchError(f'{key} immutable identity/project changed')
            service = labels.get('com.docker.compose.service')
            if not isinstance(service, str) or not service or service in services:
                raise SwitchError('compose service identities must be stable and unique')
            if j.get('service_identities', {}).get(key) != service:
                raise SwitchError(f'{key} compose service identity changed since prepare')
            services.add(service)
        net = self.docker.network(c['network'])
        if net.get('Id') != c['network_id'] or net.get('Name') != c['network'] or net.get('Labels', {}).get('com.docker.compose.project') != c['project']:
            raise SwitchError('network identity/project changed')

    @staticmethod
    def validate_cfg(c: dict[str, Any]) -> None:
        for key in ('active', 'candidate', 'caddy'):
            if not ID_RE.fullmatch(c[key]): raise SwitchError(f'{key} must be a complete immutable ID')
        if c['active'] == c['candidate'] or not ID_RE.fullmatch(c['network_id']): raise SwitchError('IDs are invalid or not distinct')
        if not SHA_RE.fullmatch(c['old_sha']) or not SHA_RE.fullmatch(c['new_sha']): raise SwitchError('SHAs must be 12 or 40 hexadecimal characters')
        if c['old_sha'].lower() == c['new_sha'].lower(): raise SwitchError('old and new SHA must differ')
        if not isinstance(c['project'], str) or not re.fullmatch(r'[a-z0-9][a-z0-9_-]*', c['project']): raise SwitchError('project must be a stable Compose project name')
        if not isinstance(c['network'], str) or not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9_.-]*', c['network']): raise SwitchError('network must be a stable network name')
        if not c['url'].startswith('https://') or not isinstance(c['timeout'], int) or c['timeout'] < 1: raise SwitchError('HTTPS URL and positive timeout required')

    @staticmethod
    def route_args(c: dict[str, Any]) -> list[str]:
        return ['--project', c['project'], '--network', c['network'], '--caddy', c['caddy'], '--active', c['active'], '--candidate', c['candidate'], '--timeout', str(c['timeout'])]

    @staticmethod
    def port_from(container: dict[str, Any]) -> int:
        values = [value.partition('=')[2] for value in container.get('Config', {}).get('Env', []) if value.startswith('PORT=')]
        if len(values) != 1 or not values[0].isdecimal(): raise SwitchError('active configured port is ambiguous')
        return int(values[0])

    def require_running(self, cid: str) -> None:
        if self.docker.inspect(cid)['State'].get('Running') is not True: raise SwitchError('expected container is not running')

    def require_stopped(self, cid: str, allow_created: bool = False) -> None:
        state = self.docker.inspect(cid)['State']
        allowed_status = ('exited', 'created') if allow_created else ('exited',)
        if state.get('Running') is not False or state.get('Status') not in allowed_status: raise SwitchError('expected container is not confirmed stopped')

    def assert_orderly_stop(self, cid: str) -> None:
        state = self.docker.inspect(cid)['State']
        if (state.get('ExitCode') not in (0, 1) or state.get('OOMKilled') is not False
                or state.get('Error') is not None and state.get('Error') != ''):
            raise SwitchError('docker stop did not produce an orderly A shutdown (OOM, SIGKILL, or runtime error)')

    def local_ready(self, cid: str, port: int, sha: str, timeout: int) -> None:
        deadline = self.clock() + timeout * 1_000_000_000
        while True:
            try:
                self.docker.local_ready(cid, port, sha, min(2, timeout))
                return
            except SwitchError as exc:
                if self.clock() >= deadline:
                    raise SwitchError(f'local readiness/build SHA deadline exceeded: {exc}') from exc
                time.sleep(min(0.25, max(0.01, (deadline-self.clock())/1_000_000_000)))

    @staticmethod
    def public_ready(url: str, sha: str, timeout: int = 20) -> None:
        deadline = time.monotonic() + timeout
        while True:
            try:
                class NoRedirect(urllib.request.HTTPRedirectHandler):
                    def redirect_request(self, req, fp, code, msg, headers, newurl): return None
                opener = urllib.request.build_opener(NoRedirect)
                request = urllib.request.Request(url, headers={'Accept': 'application/json'})
                with opener.open(request, timeout=min(2, timeout)) as response:
                    payload = json.loads(response.read(4097).decode('utf-8'))
                if response.status != 200 or payload.get('ok') is not True or payload.get('state') != 'serving' or payload.get('build') != sha:
                    raise ValueError('health payload does not match expected build')
                return
            except Exception as exc:
                if time.monotonic() >= deadline:
                    raise SwitchError(f'public readiness deadline exceeded for build {sha}: {exc}') from exc
                time.sleep(min(0.25, max(0.01, deadline-time.monotonic())))

    @staticmethod
    def restart_name(policy: dict[str, Any]) -> str:
        name = policy.get('Name')
        if name not in ('no', 'always', 'unless-stopped', 'on-failure'): raise SwitchError('restart policy is ambiguous')
        count = policy.get('MaximumRetryCount', 0)
        return name + (':' + str(count) if name == 'on-failure' and count else '')


class Docker:
    def run(self, *args: str) -> str:
        try:
            result = subprocess.run(['docker', *args], capture_output=True, text=True, timeout=30, check=True)
            return result.stdout.strip()
        except (OSError, subprocess.SubprocessError) as exc: raise SwitchError('Docker operation failed') from exc

    def inspect(self, cid: str) -> dict[str, Any]:
        try:
            rows = json.loads(self.run('inspect', cid))
            if len(rows) != 1 or rows[0].get('Id') != cid: raise ValueError()
            return rows[0]
        except Exception as exc: raise SwitchError('container identity could not be inspected') from exc

    def network(self, name: str) -> dict[str, Any]:
        try:
            rows = json.loads(self.run('network', 'inspect', name))
            if len(rows) != 1: raise ValueError()
            return rows[0]
        except Exception as exc: raise SwitchError('network identity could not be inspected') from exc

    def local_ready(self, cid: str, port: int, sha: str, timeout: int) -> None:
        code = "const end=Date.now()+%d; (async()=>{while(Date.now()<end){try{const r=await fetch('http://127.0.0.1:%d/qaap/api/health?probe=ready',{signal:AbortSignal.timeout(1500)});if(r.status===200&&!r.redirected){const d=await r.json();if(d.ok===true&&d.state==='serving'&&d.build===%s)process.exit(0)}}catch{} await new Promise(r=>setTimeout(r,200))}process.exit(1)})()" % (timeout * 1000, port, json.dumps(sha))
        try: self.run('exec', '-e', 'QAAP_READY_TIMEOUT=' + str(timeout), cid, 'node', '-e', code)
        except SwitchError as exc: raise SwitchError('local readiness/build SHA verification failed') from exc

    def drain(self, cid: str, port: int, method: str, path: str,
              body: dict[str, Any] | None = None) -> dict[str, Any]:
        # Token lookup and HTTP request run inside A; neither token nor body is logged.
        code = r'''const [method,path,body]=process.argv.slice(1);const fs=require('fs'),os=require('os'),p=require('path');let token='';try{token=fs.readFileSync(process.env.QAAP_DEPLOY_TOKEN_FILE||p.join(os.homedir(),'.qaap','deploy','drain.token'),'utf8').trim()}catch{}const headers={'content-type':'application/json'};if(token)headers['x-qaap-deploy-token']=token;const req=require('http').request({host:'127.0.0.1',port:process.env.PORT||4873,method,path:'/qaap/api/cloud/runtime/'+path,headers,timeout:5000},res=>{let data='';res.on('data',chunk=>data+=chunk);res.on('end',()=>{if(res.statusCode!==200)process.exit(2);process.stdout.write(data)})});req.on('timeout',()=>req.destroy(new Error('timeout')));req.on('error',()=>process.exit(1));if(body)req.write(body);req.end()'''
        try:
            raw = self.run('exec', cid, 'node', '-e', code, method, path, json.dumps(body) if body else '')
            value = json.loads(raw)
            if not isinstance(value, dict): raise ValueError()
            return value
        except Exception as exc:
            raise SwitchError('A drain request failed or returned invalid JSON') from exc


def parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description=__doc__); sub = p.add_subparsers(dest='command', required=True)
    prep = sub.add_parser('prepare')
    for key in ('active', 'candidate', 'caddy', 'network', 'network-id', 'project', 'old-sha', 'new-sha', 'url', 'journal'): prep.add_argument('--' + key, required=True)
    prep.add_argument('--timeout', type=int, default=20)
    for command in ('commit', 'abort', 'recover'):
        sub.add_parser(command).add_argument('--journal', required=True)
    return p


def main(argv: list[str] | None = None, switch: Switch | None = None) -> int:
    args = parser().parse_args(argv); switch = switch or Switch()
    try:
        if args.command == 'prepare':
            cfg = vars(args).copy(); cfg.pop('command'); switch.prepare(cfg)
        elif args.command == 'commit': switch.commit(Path(args.journal))
        elif args.command == 'abort': switch.rollback(Path(args.journal))
        else: switch.recover(Path(args.journal))
        print('OK: ' + args.command); return 0
    except (SwitchError, KeyError, OSError) as exc:
        print('ERROR: ' + str(exc), file=sys.stderr); return 1


if __name__ == '__main__': raise SystemExit(main())
