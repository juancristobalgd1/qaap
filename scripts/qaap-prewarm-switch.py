#!/usr/bin/env python3
"""Independent, journaled coordinator for a prewarmed Qaap backend switch.

Contract: prepare validates A/B/Caddy/network identities, immutable image
compatibility and route preflight, writes a mode-0600 journal, starts B and
proves its writer-lock wait. commit rechecks identities and lock handoff,
drains A, requests A's stop (docker stop -t 20, aligned with the compose
stop_grace_period) and waits for B's local readiness while Docker tears A down.
B answering locally with the new SHA proves it holds the writer lock (so A's
backend process is gone): B then gets A's restart policy at once, overlapped
with the end of A's teardown and with the route attach. The attach itself waits
for the confirmed, orderly stop of A (the route helper requires A exited with no
live endpoint). Public build-SHA readiness is bounded by --ready-timeout (45 s
by default, counted from the stop request, below Caddy's 60 s hold).
A keeps its own restart policy until it is removed: `docker stop` is never
undone by the daemon, and A (or B) is restartable at every instant. After the
commit the previous color's stopped container is removed (its image stays tagged
for rollback); after an abort the candidate is removed. abort rolls back;
recover finishes promotion when B holds the lock and serves (route attached or
not, A dead or blocked on the lock), otherwise it rolls back. Recovery is
conservative and leaves the journal on any uncertainty. Drain intent is
journaled before the request so rollback and recovery can remove the drain from
A by immutable ID. commit-detached runs commit in its own session so a dropped
caller (SSH) cannot interrupt it; `recover --lock-file` is what the systemd
recovery unit runs. The journal path must be outside the repository and protected.
"""
from __future__ import annotations

import argparse
import fcntl
import importlib.util
import json
import os
import re
import signal
import subprocess
from concurrent.futures import Future, ThreadPoolExecutor
from concurrent.futures import TimeoutError as FutureTimeoutError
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
STOP_GRACE_SECONDS = 20  # keep equal to stop_grace_period in docker-compose.yml
# Upper bound for A's concurrent stop request: the Engine/CLI stop deadline (grace + 20 s), then the late
# confirmation of a lost response (grace + 5 s, see confirm_late_stop), plus a margin. Past it the stop is
# treated as uncertain: nothing is rolled back while it could still be landing.
STOP_JOIN_SECONDS = (STOP_GRACE_SECONDS + 20) + (STOP_GRACE_SECONDS + 5) + 5
DEFAULT_READY_TIMEOUT = 45  # Caddy holds requests for 60 s (lb_try_duration)
MAX_READY_TIMEOUT = 55
MAX_LOCK_HELPER_TIMEOUT = 120  # qaap-prewarm-lock.py CLI contract
ROLLBACK_IMAGE_TAG = 'qaap-theia-rollback:previous'
EX_BUSY = 75


class SwitchError(Exception):
    pass


class ManualReviewError(SwitchError):
    """State is contradictory; recovery must not mutate anything further."""


class StopResultUncertain(SwitchError):
    """The stop request may have reached Engine, but its response was lost."""


class Switch:
    def __init__(self, docker: Any = None, helper: Callable[..., None] | None = None,
                 clock: Callable[[], int] = time.monotonic_ns):
        self.docker = docker or Docker()
        self.helper = helper or self.run_helper
        self.clock = clock
    def run_helper(self, script: Path, *args: str) -> None:
        try:
            result = subprocess.run([sys.executable, str(script), *args], capture_output=True,
                                    text=True, timeout=180, check=False)
        except subprocess.TimeoutExpired as exc:
            # subprocess.run kills and reaps the helper before raising. Keep one
            # effective deadline for DNS, imports and any accumulated CLI calls.
            raise SwitchError(f'{script.name} timed out after 180 seconds') from exc
        if result.returncode:
            raise SwitchError(f'{script.name} refused operation: {result.stderr.strip()}')

    @staticmethod
    def start_route_helper(args: list[str], script: Path = ROUTE) -> subprocess.Popen[str]:
        import select
        process = subprocess.Popen([sys.executable, str(script), *args, '--_wait-for-switch'],
                                   stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                   text=True, close_fds=True)
        if process.stdout is None or not select.select([process.stdout], [], [], 5)[0] or process.stdout.readline() != 'QAAP_ROUTE_ARMED\n':
            Switch.cancel_route_helper(process)
            raise SwitchError('route helper did not arm')
        return process

    @staticmethod
    def cancel_route_helper(process: subprocess.Popen[str]) -> None:
        try:
            if process.poll() is None:
                process.kill()
        except OSError:
            pass
        try:
            process.communicate(timeout=1)
        except subprocess.TimeoutExpired:
            try:
                process.kill()
            except OSError:
                pass
            try:
                process.communicate()
            except (OSError, subprocess.SubprocessError):
                pass
        except (OSError, subprocess.SubprocessError):
            pass

    def run_route_helper(self, processes: dict[str, subprocess.Popen[str]] | None,
                         key: str, args: list[str], timeout: float = 180) -> None:
        process = processes.pop(key, None) if processes is not None else None
        if process is None:
            self.helper(ROUTE, *args)
            return
        if process.poll() is not None:
            self.cancel_route_helper(process)
            self.helper(ROUTE, *args)
            return
        try:
            stdout, stderr = process.communicate('QAAP_ROUTE_GO\n', timeout=timeout)
        except subprocess.TimeoutExpired as exc:
            self.cancel_route_helper(process)
            raise SwitchError(f'qaap-prewarm-route.py {key} timed out after {timeout:g} seconds') from exc
        except OSError as exc:
            self.cancel_route_helper(process)
            raise SwitchError(f'qaap-prewarm-route.py {key} could not be released') from exc
        finally:
            for stream in (process.stdin, process.stdout, process.stderr):
                if stream is not None and not stream.closed:
                    try:
                        stream.close()
                    except OSError:
                        pass
        if process.returncode:
            raise SwitchError(f'qaap-prewarm-route.py {key} refused operation: {stderr.strip()}')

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

    @staticmethod
    def lock_timeout(timeout: int) -> int:
        """Bound lock-helper calls by that helper's 1..120 second CLI contract."""
        return min(timeout, MAX_LOCK_HELPER_TIMEOUT)

    def prepare(self, cfg: dict[str, Any]) -> None:
        path = Path(cfg['journal']).resolve()
        try: path.relative_to(ROOT.parent.resolve())
        except ValueError: pass
        else: raise SwitchError('journal path must be outside the repository')
        if path.exists(): raise SwitchError('journal already exists')
        self.validate_cfg(cfg)
        args = self.route_args(cfg)
        self.helper(ROUTE, 'preflight', *args)
        self.helper(LOCK, 'compatible', cfg['active'], cfg['candidate'], '--timeout', str(self.lock_timeout(cfg['timeout'])))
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
            self.helper(LOCK, 'handoff', cfg['active'], cfg['candidate'], '--timeout', str(self.lock_timeout(cfg['timeout'])))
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
        probe = None
        route_helpers: dict[str, subprocess.Popen[str]] = {}
        stop_pool: ThreadPoolExecutor | None = None
        stop_future: Future[None] | None = None
        try:
            self.helper(LOCK, 'handoff', c['active'], c['candidate'], '--timeout', str(self.lock_timeout(c['timeout'])))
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
            self.helper(LOCK, 'handoff', c['active'], c['candidate'], '--timeout', str(self.lock_timeout(c['timeout'])))
            self.helper(ROUTE, 'preflight', *self.route_args(c))
            if self.helper == self.run_helper:
                try:
                    route_helpers['attach'] = self.start_route_helper(['attach', *self.route_args(c, self.ready_timeout(c))])
                    route_helpers['verify'] = self.start_route_helper(['verify', *self.route_args(c, self.ready_timeout(c)), '--version-url', c['url'], '--sha', c['new_sha']])
                except Exception:
                    for process in route_helpers.values():
                        try: self.cancel_route_helper(process)
                        except Exception: pass
                    route_helpers.clear()
            # Pay docker exec + Node startup while B is still confirmed waiting.
            # The child is only armed here; it cannot issue HTTP until released below.
            start_probe = getattr(self.docker, 'start_local_probe', None)
            if start_probe is not None:
                try:
                    probe = start_probe(c['candidate'], j['lock_port'], c['new_sha'], self.ready_timeout(c))
                except Exception:
                    probe = None  # optional optimization; ordinary bounded probe remains authoritative
            final_drain = self.docker.drain(c['active'], int(self.port_from(a)), 'GET', 'drain-status')
            self.validate_drain_status(final_drain, True)
            if final_drain['runningTasks'] != 0:
                raise SwitchError('A became busy again while draining')
            # A keeps its restart policy: docker never restarts a container that was stopped by
            # `docker stop` while the daemon runs, and after a reboot A coming back is exactly the
            # safe outcome (recover reconciles it). B gets the policy once it holds the lock.
            j['phase'] = 'stopping-active'; self.write(path, j)
            start = self.clock()
            # Wall-clock anchors (diagnostic evidence only) to place backend log markers on the handoff timeline.
            j['stop_requested_unix_ms'] = int(time.time() * 1000)
            overlap: dict[str, int] = {}
            # A's stop request runs on its own thread while this (journal-owning) thread waits for B's local
            # readiness: B's lock acquisition and boot overlap Docker's teardown of A instead of following it.
            stop_pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix='qaap-stop-active')
            stop_future = stop_pool.submit(self.request_active_stop, c['active'], overlap)
            prepared_probe = probe
            probe = None
            self.finish_switch(path, j, start, prepared_probe=prepared_probe, route_helpers=route_helpers,
                               active_stop=stop_future, overlap=overlap)
            route_helpers = {}
        except Exception as exc:
            if probe is not None:
                try: self.docker.cancel_local_probe(probe)
                except Exception: pass
                probe = None
            for process in route_helpers.values():
                try: self.cancel_route_helper(process)
                except Exception: pass
            uncertain: BaseException | None = exc if isinstance(exc, StopResultUncertain) else None
            if stop_future is not None and uncertain is None:
                # Never let rollback (stop B, restart A, undrain A) race a stop request that may still be
                # landing on A: wait for it, bounded. A stop that cannot be settled is handled as uncertain.
                try:
                    self.join_active_stop(stop_future)
                except StopResultUncertain as stop_error:
                    uncertain = stop_error
                except Exception:
                    pass  # a definite stop failure: Engine knows A's state, rollback reconciles it
            if uncertain is not None:
                # Uncertain stop, possibly after B proved readiness. B cannot have been attached: the attach
                # waits for A's confirmed, orderly stop and the route helper refuses a running A. If B holds the
                # lock, A's backend is dead, but its container (and its live endpoint on the route) may not be,
                # and a late SIGKILL may still land. Rolling back now would stop the only writer and restart A
                # under that in-flight stop; finishing would need a stop of A whose outcome is unknown. So
                # mutate nothing more: B keeps running (and keeps the restart policy it may already have, so a
                # reboot still brings up a writer) and the journal stays at stopping-active for the recovery
                # timer, whose recover() proves the route first and, through recover_lock_holder, promotes B
                # only after proving A exited or is blocked behind B's lock — otherwise it rolls back.
                raise SwitchError(f'{uncertain}; journal retained at {path}') from exc
            # Once the journal is durable, every incomplete commit attempts one rollback.
            try:
                latest = self.read(path)
                if latest.get('phase') not in ('committed', 'aborted'):
                    self.rollback(path)
            except Exception as recovery_error:
                raise SwitchError(f'commit failed ({exc}); automatic recovery failed ({recovery_error}); journal retained at {path}') from exc
            raise
        finally:
            if stop_pool is not None:
                stop_pool.shutdown(wait=False)

    def request_active_stop(self, cid: str, overlap: dict[str, int]) -> None:
        """Stop A (runs on the stop thread; never touches the journal)."""
        started = self.clock()
        try:
            stop_active = getattr(self.docker, 'stop_active', None)
            try:
                if stop_active is None:
                    self.docker.run('stop', '--time', str(STOP_GRACE_SECONDS), cid)
                else:
                    stop_active(cid)
            except StopResultUncertain:
                # The POST may still be draining A. Never undo that drain or remove B
                # until Engine has had the complete stop grace plus a short margin.
                if not self.confirm_late_stop(cid):
                    raise StopResultUncertain('active stop result remains uncertain; journal retained for timer recovery')
        finally:
            overlap['stop_active'] = max(0, (self.clock() - started) // 1_000_000)

    @staticmethod
    def join_active_stop(stop: Future[None]) -> None:
        """Wait for A's stop request; its errors are re-raised here, on the journal-owning thread."""
        try:
            stop.result(timeout=STOP_JOIN_SECONDS)
        except FutureTimeoutError as exc:
            if stop.done():
                raise
            raise StopResultUncertain(f'active stop did not settle within {STOP_JOIN_SECONDS} seconds') from exc

    def finish_switch(self, path: Path, j: dict[str, Any], start: int | None,
                      prepared_probe: Any = None,
                      route_helpers: dict[str, subprocess.Popen[str]] | None = None,
                      active_stop: Future[None] | None = None,
                      overlap: dict[str, int] | None = None) -> None:
        """Route B once it holds the lock, give it the restart policy, verify publicly, clean up.

        active_stop is A's in-flight stop request (commit). Without it A is already confirmed stopped and
        journaled active-stopped (recover_lock_holder).

        switch_steps_ms is the critical path, in order, and sums to stop_to_ready_ms: b_lock_and_local_ready
        (from the stop request), a_stop_join (A's teardown still pending once B was ready, normally ~0),
        verify_stopped, route_attach, restart_policy_join (policy update still pending once attached, normally
        ~0), public_verify. switch_overlap_ms keeps the full durations of the overlapped operations
        (stop_active, restart_policy_update) and journal_stopped, written after public readiness.
        """
        c = j['config']; ready_timeout = self.ready_timeout(c)
        args = self.route_args(c, ready_timeout)
        steps: dict[str, int] = {}
        overlap = {} if overlap is None else overlap
        marks = [start if start is not None else self.clock()]

        def mark(name: str) -> None:
            # Per-step durations (ms) of the outage window, kept in the journal evidence and printed as METRIC.
            now = self.clock()
            steps[name] = max(0, (now - marks[0]) // 1_000_000); marks[0] = now

        def restart_policy() -> None:
            started = self.clock()
            try:
                self.update_candidate_restart(j)
            finally:
                overlap['restart_policy_update'] = max(0, (self.clock() - started) // 1_000_000)
        # B's writer-lock acquisition and its first serving answer are both inside this local readiness wait.
        try:
            if prepared_probe is not None:
                probe_started = time.monotonic()
                try:
                    self.docker.finish_local_probe(prepared_probe, ready_timeout)
                except SwitchError as exc:
                    if 'SHA mismatch' in str(exc): raise
                    remaining = ready_timeout - (time.monotonic() - probe_started)
                    if remaining <= 0: raise
                    self.local_ready(c['candidate'], j['lock_port'], c['new_sha'], remaining)
            else:
                self.local_ready(c['candidate'], j['lock_port'], c['new_sha'], ready_timeout)
        finally:
            if prepared_probe is not None:
                self.docker.cancel_local_probe(prepared_probe)
                prepared_probe = None
        mark('b_lock_and_local_ready')
        j['b_ready_unix_ms'] = int(time.time() * 1000)
        # B holds the writer lock and answers locally with the new SHA, so A's backend is gone and B is the
        # single writer: it is restartable from this moment on. Its policy update (Engine round trips) runs
        # beside the rest of A's teardown and the route attach; both must succeed before public verify.
        restart_pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix='qaap-restart-policy')
        restart_future = restart_pool.submit(restart_policy)
        try:
            try:
                if active_stop is not None:
                    # The route helper only attaches B once A is exited with no live endpoint, and an
                    # unorderly exit of A must reject B before Caddy can send it any writes.
                    self.join_active_stop(active_stop)
                    mark('a_stop_join')
                    self.stopped_snapshot(c['active'])
                    mark('verify_stopped')
                # B proved the exact image locally (above) before Caddy can send it any writes.
                self.run_route_helper(route_helpers, 'attach', ['attach', *args])
                mark('route_attach')
            except BaseException:
                # Never leave an Engine mutation running behind the caller's rollback.
                restart_future.exception()
                raise
            restart_error = restart_future.exception()
            if restart_error is not None:
                raise restart_error
            mark('restart_policy_join')
        finally:
            restart_pool.shutdown(wait=False)
        self.run_route_helper(route_helpers, 'verify', ['verify', *args, '--version-url', c['url'], '--sha', c['new_sha']])
        mark('public_verify')
        ready = marks[0]  # the steps above sum exactly to stop_to_ready_ms
        if active_stop is not None:
            # Evidence only: recover() treats stopping-active and active-stopped alike and proves the route first.
            j['phase'] = 'active-stopped'; self.write(path, j)
            overlap['journal_stopped'] = max(0, (self.clock() - ready) // 1_000_000)
        j['phase'] = 'committed'; j['drain_pending'] = False
        if start is not None:
            j['stop_to_ready_ms'] = max(0, (ready-start)//1_000_000)
            j['switch_steps_ms'] = steps
            j['switch_overlap_ms'] = overlap
        self.write(path, j)
        if start is not None:
            print(f"OK: committed stop_to_ready_ms={j['stop_to_ready_ms']}")
            print('METRIC switch_steps_ms ' + ' '.join(f'{k}={v}' for k, v in steps.items()))
            print('METRIC switch_overlap_ms ' + ' '.join(f'{k}={v}' for k, v in overlap.items()))
        self.remove_container(path, j, 'active', keep_image=True)

    def remove_container(self, path: Path, j: dict[str, Any], key: str, keep_image: bool = False) -> None:
        """Best effort and idempotent: never fails an already-decided switch."""
        c = j['config']; cid = c[key]
        if key in j.get('removed', []):
            return
        try:
            row = self.docker.inspect(cid)
            if (row.get('Id') != cid or row.get('State', {}).get('Running') is not False
                    or row.get('State', {}).get('Status') not in ('exited', 'created', 'dead')):
                raise SwitchError('container is not confirmed stopped')
            if row.get('Config', {}).get('Labels', {}).get('com.docker.compose.project') != c['project']:
                raise SwitchError('container project changed')
            if keep_image and isinstance(row.get('Image'), str) and row['Image']:
                # The rollback image must outlive its container (image history + this tag).
                self.docker.run('tag', row['Image'], os.environ.get('QAAP_ROLLBACK_IMAGE_TAG') or ROLLBACK_IMAGE_TAG)
            self.docker.run('rm', cid)
        except SwitchError as exc:
            print(f'WARNING: could not remove {key} container {cid[:12]} ({exc}); the next run cleans it', file=sys.stderr)
            return
        j['removed'] = sorted({*j.get('removed', []), key})
        try: self.write(path, j)
        except SwitchError: pass

    def final_restart(self, j: dict[str, Any]) -> str:
        policy = j['active_restart']
        # A color recreated with restart "no" must still come back after a crash or reboot.
        if policy.get('Name') in ('always', 'unless-stopped', 'on-failure'):
            return self.restart_name(policy)
        return 'unless-stopped'

    def update_candidate_restart(self, j: dict[str, Any]) -> None:
        """Restore B's policy, confirming Engine state before public verify."""
        cid = j['config']['candidate']
        source_policy = j.get('active_restart')
        if (not isinstance(source_policy, dict)
                or type(source_policy.get('MaximumRetryCount', 0)) is not int
                or source_policy.get('MaximumRetryCount', 0) < 0):
            raise SwitchError('candidate restart policy is ambiguous')
        restart = self.final_restart(j)
        name, _, count_text = restart.partition(':')
        retry_count = int(count_text or 0)
        if (name not in ('always', 'unless-stopped', 'on-failure') or retry_count < 0
                or (name != 'on-failure' and retry_count != 0)):
            raise SwitchError('candidate restart policy is ambiguous')
        before = self.docker.inspect(cid)
        host_config = before.get('HostConfig')
        if not isinstance(host_config, dict):
            raise SwitchError('candidate limits could not be confirmed')
        limits = {key: host_config.get(key) for key in ('Memory', 'PidsLimit')}
        if getattr(getattr(self.docker, 'engine', None), 'socket_path', None):
            try:
                self.docker.engine.update_restart_policy(cid, name, retry_count)
            except Exception as exc:
                uncertain_type = getattr(self.docker.engine, 'uncertain_error_type', ())
                if uncertain_type and isinstance(exc, uncertain_type):
                    raise SwitchError('Docker Engine restart policy result is uncertain') from exc
                raise SwitchError('Docker Engine restart policy update failed') from exc
        else:
            self.docker.run('update', '--restart=' + restart, cid)
        after = self.docker.inspect(cid)
        expected_policy = {'Name': name, 'MaximumRetryCount': retry_count}
        after_host = after.get('HostConfig', {})
        if (after.get('Id') != cid or after.get('State', {}).get('Running') is not True
                or after_host.get('RestartPolicy') != expected_policy
                or any(after_host.get(key) != value for key, value in limits.items())):
            raise SwitchError('candidate restart policy or resource limits could not be confirmed')

    @staticmethod
    def ready_timeout(c: dict[str, Any]) -> int:
        return int(c.get('ready_timeout', DEFAULT_READY_TIMEOUT))

    def rollback(self, path: Path) -> None:
        j = self.read(path); c = j['config']; self.assert_identity(j)
        if j.get('phase') not in ('prepared', 'handoff-proven', 'stopping-active', 'active-stopped'):
            raise SwitchError('journal phase does not authorize rollback mutations')
        if j.get('phase') in ('committed', 'aborted'):
            raise SwitchError(f"cannot roll back terminal phase {j['phase']}")
        a, b = self.docker.inspect(c['active']), self.docker.inspect(c['candidate'])
        steps: dict[str, int] = {}
        last = [self.clock()]

        def mark(name: str) -> None:
            now = self.clock()
            steps[name] = max(0, (now - last[0]) // 1_000_000); last[0] = now
        if b['State']['Running']:
            self.docker.run('update', '--restart=no', c['candidate'])
            self.docker.run('stop', '--time', str(STOP_GRACE_SECONDS), c['candidate'])
        mark('stop_candidate')
        self.require_stopped(c['candidate'], allow_created=True)
        # A created B never started or attached, so the preflighted route is unchanged.
        if b['State'].get('Status') == 'created':
            if a['State'].get('Running') is not True:
                raise SwitchError('candidate was never started but A is stopped; journal retained for manual recovery')
        elif a['State'].get('Running') is not True:
            # The route helper checks B is stopped before starting A.
            self.helper(ROUTE, 'rollback', *self.route_args(c))
            mark('route_rollback_start_active')
        self.require_running(c['active'])
        was_draining = bool(j.get('drain_pending'))
        port = int(self.port_from(self.docker.inspect(c['active']))) if was_draining else 0
        if was_draining:
            self.undrain(c['active'], port)
        mark('undrain')

        def check_drain_cleared() -> None:
            if was_draining:
                self.validate_drain_status(self.docker.drain(c['active'], port, 'GET', 'drain-status'), False)
        # The three proofs are independent reads of A (each costs a docker exec or an HTTPS call), and the site is
        # down until they all pass: overlap them instead of paying their latencies in sequence.
        with ThreadPoolExecutor(max_workers=3) as pool:
            futures = [pool.submit(check_drain_cleared),
                       pool.submit(self.local_ready, c['active'], j['lock_port'], c['old_sha'], c['timeout']),
                       pool.submit(self.public_ready, c['url'], c['old_sha'], c['timeout'])]
            for future in futures:
                future.result()
        mark('active_ready_proofs')
        if was_draining:
            j['drain_pending'] = False
            self.write(path, j)
        self.docker.run('update', '--restart=' + self.restart_name(j['active_restart']), c['active'])
        self.docker.run('update', '--restart=' + self.restart_name(j['candidate_restart']), c['candidate'])
        j['phase'] = 'aborted'; j['rollback_steps_ms'] = steps; self.write(path, j)
        print('METRIC rollback_steps_ms ' + ' '.join(f'{k}={v}' for k, v in steps.items()))
        # B never served (or is stopped and detached): drop it so the idle color keeps no container.
        self.remove_container(path, j, 'candidate')

    def confirm_late_stop(self, cid: str) -> bool:
        deadline = time.monotonic() + STOP_GRACE_SECONDS + 5
        while True:
            try:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    return False
                inspect = getattr(self.docker, 'inspect_with_timeout', None)
                state = (inspect(cid, remaining) if inspect is not None else self.docker.inspect(cid))['State']
                now = time.monotonic()
                if now <= deadline and state.get('Running') is False and state.get('Status') == 'exited':
                    return True
                if state.get('Running') is True and time.monotonic() >= deadline:
                    return False
            except Exception:
                if time.monotonic() >= deadline:
                    return False
            if time.monotonic() >= deadline:
                return False
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return False
            time.sleep(min(0.25, remaining))

    def recover(self, path: Path) -> None:
        j = self.read(path); c = j['config']; self.assert_identity(j)
        if j.get('phase') in ('committed', 'aborted'):
            committed = j['phase'] == 'committed'
            cid, sha = ((c['candidate'], c['new_sha']) if committed else (c['active'], c['old_sha']))
            self.require_running(cid)
            port = j['lock_port'] if cid == c['candidate'] else int(self.port_from(self.docker.inspect(cid)))
            self.local_ready(cid, port, sha, c['timeout'])
            if committed:
                if 'active' in j.get('removed', []):
                    # The route helper inspects A by immutable ID, which no longer exists: public proof only.
                    self.public_ready(c['url'], sha, c['timeout'])
                else:
                    self.helper(ROUTE, 'verify', *self.route_args(c, self.ready_timeout(c)), '--version-url', c['url'], '--sha', sha)
                self.remove_container(path, j, 'active', keep_image=True)
            else:
                self.public_ready(c['url'], sha, c['timeout'])
                self.remove_container(path, j, 'candidate')
            return
        # Complete only if the new version is demonstrably serving through the route.
        try:
            self.helper(ROUTE, 'verify', *self.route_args(c, self.ready_timeout(c)), '--version-url', c['url'], '--sha', c['new_sha'])
            verified = True
        except SwitchError:
            verified = False
        if verified:
            if self.docker.inspect(c['active'])['State']['Running']:
                raise ManualReviewError('new route evidence conflicts with a running A; manual review required')
            if not self.docker.inspect(c['candidate'])['State']['Running']:
                raise ManualReviewError('new route evidence conflicts with stopped B; manual review required')
            self.local_ready(c['candidate'], j['lock_port'], c['new_sha'], c['timeout'])
            self.docker.run('update', '--restart=' + self.final_restart(j), c['candidate'])
            j['phase'] = 'committed'; j['drain_pending'] = False; self.write(path, j)
            self.remove_container(path, j, 'active', keep_image=True)
            return
        try:
            if self.recover_lock_holder(path, j):
                return
        except ManualReviewError:
            raise
        except SwitchError:
            pass
        self.rollback(path)

    def recover_lock_holder(self, path: Path, j: dict[str, Any]) -> bool:
        """A died (or was killed) mid-way: B took the writer lock and serves off Caddy's network.

        A restarted by its policy would block on the lock forever. Only B can be serving, so when B is
        ready locally, retire a blocked A and finish the promotion; otherwise the caller rolls back,
        which stops B so A can acquire the lock.
        """
        c = j['config']
        if self.docker.inspect(c['candidate'])['State'].get('Running') is not True:
            return False
        try:
            self.docker.local_ready(c['candidate'], j['lock_port'], c['new_sha'], min(15, c['timeout']))
        except SwitchError:
            return False
        a = self.docker.inspect(c['active'])
        if a['State'].get('Running') is True:
            try:
                self.docker.local_ready(c['active'], self.port_from(a), c['old_sha'], 2)
            except Exception as probe_error:
                # A failed readiness probe alone does not prove that A is blocked on
                # B's lock. Require the lock helper to prove the inverse handoff:
                # B owns the same inode while A waits with its listener closed.
                try:
                    self.helper(LOCK, 'handoff', c['candidate'], c['active'],
                                '--timeout', str(min(15, c['timeout'])))
                except Exception as handoff_error:
                    raise ManualReviewError(
                        'A readiness failed and inverse lock handoff was not proven; '
                        'containers and journal retained for manual review '
                        f'(probe: {probe_error}; handoff: {handoff_error})'
                    ) from handoff_error
            else:
                raise ManualReviewError('A and B both answer as ready; manual review required')
            # A's closed listener and wait on B's lock were proven above.
            self.docker.run('stop', '--time', str(STOP_GRACE_SECONDS), c['active'])
        self.require_stopped(c['active'])
        j['phase'] = 'active-stopped'; self.write(path, j)
        self.finish_switch(path, j, None)
        return True

    # --- detached commit -------------------------------------------------------------------
    @staticmethod
    def worker_command(journal: Path, result: Path) -> list[str]:
        return [sys.executable, str(Path(__file__).resolve()), 'worker', '--journal', str(journal), '--result', str(result)]

    def commit_detached(self, journal: Path, poll: float = 0.25) -> int:
        """Run commit in its own session and only stream its log until it reports an exit status.

        If this caller dies (dropped SSH session, SIGHUP, SIGKILL) the worker still finishes the switch
        or rolls it back, holding the inherited host lock (QAAP_PREWARM_LOCK_FD) the whole time. If the
        worker itself dies, `recover` (systemd unit / next run) reconciles from the journal.
        """
        result = journal.with_name(journal.name + '.result'); log = journal.with_name(journal.name + '.log')
        for stale in (result, log):
            try: stale.unlink()
            except FileNotFoundError: pass
        pass_fds: tuple[int, ...] = ()
        raw_fd = os.environ.get('QAAP_PREWARM_LOCK_FD', '')
        if raw_fd.isdecimal():
            try: os.fstat(int(raw_fd)); pass_fds = (int(raw_fd),)
            except OSError: pass
        fd = os.open(log, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
        try:
            proc = subprocess.Popen(self.worker_command(journal, result), stdin=subprocess.DEVNULL, stdout=fd, stderr=fd,
                                    start_new_session=True, close_fds=True, pass_fds=pass_fds)
        finally:
            os.close(fd)
        offset = 0; streaming = True
        def stream() -> None:
            nonlocal offset, streaming
            try:
                with open(log, 'rb') as handle:
                    handle.seek(offset); chunk = handle.read(); offset += len(chunk)
            except OSError:
                return
            if chunk and streaming:
                try: sys.stdout.write(chunk.decode('utf-8', 'replace')); sys.stdout.flush()
                except OSError: streaming = False
        while True:
            stream()
            if result.exists():
                break
            if proc.poll() is not None and not result.exists():
                time.sleep(poll); stream()
                if not result.exists():
                    print('ERROR: detached switch worker died without a result; recover will reconcile the journal', file=sys.stderr)
                    return 1
                break
            time.sleep(poll)
        stream()
        try: return int(result.read_text(encoding='utf-8').strip())
        except (OSError, ValueError): return 1

    def worker(self, journal: Path, result: Path) -> int:
        for name in ('SIGHUP', 'SIGPIPE'):
            signal.signal(getattr(signal, name), signal.SIG_IGN)
        code = 1
        try:
            self.commit(journal); code = 0
        except SwitchError as exc:
            print('ERROR: ' + str(exc), file=sys.stderr)
        except Exception as exc:  # noqa: BLE001 - the caller must always get a verdict
            print(f'ERROR: unexpected {type(exc).__name__}: {exc}', file=sys.stderr)
        finally:
            tmp = result.with_name(result.name + '.tmp')
            fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(fd, 'w', encoding='utf-8') as stream:
                stream.write(str(code) + '\n'); stream.flush(); os.fsync(stream.fileno())
            os.replace(tmp, result)
        return code

    def drain_until_idle(self, cid: str, candidate: str, port: int, lock_timeout: int) -> None:
        b = self.docker.inspect(candidate)
        env = {item.partition('=')[0]: item.partition('=')[2] for item in b.get('Config', {}).get('Env', []) if '=' in item}
        raw_lock = env.get('QAAP_WRITER_LOCK_TIMEOUT_SEC', '')
        if not raw_lock.isdecimal() or int(raw_lock) < 1:
            raise SwitchError('candidate writer lock timeout is missing or invalid')
        started = b.get('State', {}).get('StartedAt')
        try:
            # Docker reports nanoseconds; Python < 3.11 only parses up to 6 fractional digits.
            started_at = datetime.fromisoformat(re.sub(r'(\.\d{6})\d+', r'\1', started.replace('Z', '+00:00')))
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
        # A may just have been docker-started by route rollback; allow its backend,
        # deploy token mount, and drain endpoint to come up before retaining evidence.
        deadline = time.monotonic() + 15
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
            if key in j.get('removed', []) and key != 'caddy':
                continue  # cleaned up after the decision; its immutable ID no longer exists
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
        ready = c.get('ready_timeout', DEFAULT_READY_TIMEOUT)
        if not isinstance(ready, int) or isinstance(ready, bool) or not 1 <= ready <= MAX_READY_TIMEOUT:
            raise SwitchError(f'ready timeout must be 1..{MAX_READY_TIMEOUT} seconds (Caddy holds requests for 60 s)')

    @staticmethod
    def route_args(c: dict[str, Any], timeout: int | None = None) -> list[str]:
        return ['--project', c['project'], '--network', c['network'], '--caddy', c['caddy'], '--active', c['active'], '--candidate', c['candidate'], '--timeout', str(c['timeout'] if timeout is None else min(timeout, c['timeout']))]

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

    def stopped_snapshot(self, cid: str) -> None:
        state = self.docker.inspect(cid)['State']
        if state.get('Running') is not False or state.get('Status') != 'exited':
            raise SwitchError('expected container is not confirmed stopped')
        if (state.get('ExitCode') not in (0, 1) or state.get('OOMKilled') is not False
                or state.get('Error') not in (None, '')):
            raise SwitchError('docker stop did not produce an orderly A shutdown (OOM, SIGKILL, or runtime error)')

    def local_ready(self, cid: str, port: int, sha: str, timeout: float) -> None:
        deadline = self.clock() + timeout * 1_000_000_000
        while True:
            try:
                self.docker.local_ready(cid, port, sha, min(2, timeout))
                return
            except SwitchError as exc:
                if 'local serving build SHA mismatch' in str(exc):
                    raise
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
    def __init__(self, engine: Any = None) -> None:
        # Share the route helper's conservative local Engine selection and Unix
        # socket transport. The commit window uses this only for A's stop.
        if engine is not None:
            self.engine = engine
            return
        spec = importlib.util.spec_from_file_location('qaap_prewarm_route_transport', ROUTE)
        if spec is None or spec.loader is None:
            raise SwitchError('Docker Engine transport could not be loaded')
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        self.engine = module.Docker(timeout=STOP_GRACE_SECONDS + 20)

    def stop_active(self, cid: str) -> None:
        if self.engine.socket_path:
            try:
                self.engine.stop_container(cid, STOP_GRACE_SECONDS)
            except Exception as exc:
                uncertain_type = getattr(self.engine, 'uncertain_error_type', ())
                if not uncertain_type:
                    uncertain_type = getattr(type(self.engine), 'MutationUncertain', ())
                if uncertain_type and isinstance(exc, uncertain_type):
                    raise StopResultUncertain('Docker Engine stop response was lost') from exc
                raise SwitchError('Docker Engine stop failed') from exc
            return
        self.run('stop', '--time', str(STOP_GRACE_SECONDS), cid)

    @staticmethod
    def local_probe_script(port: int, sha: str, timeout: int, armed: bool = False) -> str:
        gate = """const readline = require('node:readline');
process.stdout.write('QAAP_PROBE_ARMED\\n');
await new Promise((resolve) => {
    const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    let released = false;
    input.once('line', (line) => { if (line !== 'go') process.exit(1); released = true; input.close(); resolve(); });
    input.once('close', () => { if (!released) process.exit(1); });
});
""" if armed else ''
        # Armed probes report the definitive result on stdout so the coordinator need not wait for docker exec teardown.
        exit_with = ("process.stdout.write('QAAP_PROBE_RESULT ' + code + '\\n', () => process.exit(code))"
                     if armed else 'process.exit(code)')
        return ("""const http = require('node:http');
const duration = %d;
let end = 0;
const watchdog = setTimeout(() => process.exit(1), duration);
const expected = %s;
const exitWith = (code) => %s;
const url = { host: '127.0.0.1', port: %d, path: '/qaap/api/health?probe=ready', method: 'GET', agent: false, headers: { accept: 'application/json', connection: 'close' } };
process.exitCode = 1;

function probe() {
    return new Promise((resolve) => {
        let settled = false;
        let size = 0;
        let data = '';
        const finish = (value) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(value);
        };
        let timer;
        const req = http.request(url, (res) => {
            if (res.statusCode !== 200 || res.headers.location) {
                res.resume();
                finish(null);
                return;
            }
            res.on('data', (chunk) => {
                size += chunk.length;
                if (size > 4096) {
                    req.destroy();
                    finish(null);
                    return;
                }
                data += chunk.toString('utf8');
            });
            res.on('aborted', () => finish(null));
            res.on('error', () => finish(null));
            res.on('close', () => { if (!res.complete) finish(null); });
            res.on('end', () => {
                if (!res.complete) return finish(null);
                try { finish(JSON.parse(data)); } catch { finish(null); }
            });
        });
        const remaining = Math.max(1, end - Date.now());
        timer = setTimeout(() => req.destroy(), Math.min(1500, remaining));
        req.on('error', () => finish(null));
        req.end();
    });
}

(async () => {
    %s
    clearTimeout(watchdog);
    end = Date.now() + duration;
    while (Date.now() < end) {
        const result = await probe();
        if (result && result.ok === true && result.state === 'serving') {
            exitWith(result.build === expected ? 0 : 3);
        }
        const elapsed = %d - (end - Date.now());
        // Released at the stop request: A's exit plus B's lock and boot take about a second, so poll fast for 3 s.
        await new Promise((resolve) => setTimeout(resolve, Math.min(elapsed < 3000 ? 40 : 150, Math.max(0, end - Date.now()))));
    }
})().then(() => process.exit(process.exitCode || 1), () => process.exit(1));
""" % (timeout * 1000, json.dumps(sha), exit_with, port, gate, timeout * 1000))

    def start_local_probe(self, cid: str, port: int, sha: str, timeout: int) -> subprocess.Popen[str]:
        import select
        code = self.local_probe_script(port, sha, timeout, armed=True)
        try:
            process = subprocess.Popen(['docker', 'exec', '-i', cid, 'node', '-e', code], stdin=subprocess.PIPE,
                                        stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, close_fds=True,
                                        start_new_session=True)
            if process.stdout is None or not select.select([process.stdout], [], [], min(timeout, 5))[0]:
                self.cancel_local_probe(process)
                raise SwitchError('local readiness probe did not arm before deadline')
            if process.stdout.readline() != 'QAAP_PROBE_ARMED\n':
                self.cancel_local_probe(process)
                raise SwitchError('local readiness probe did not arm')
            return process
        except OSError as exc:
            raise SwitchError('local readiness probe could not be prewarmed') from exc

    @staticmethod
    def cancel_local_probe(process: subprocess.Popen[str]) -> None:
        if getattr(process, '_qaap_reaped', False):
            return
        Docker.reap_local_probe(process)

    @staticmethod
    def reap_local_probe(process: subprocess.Popen[str]) -> None:
        import os
        import signal
        if process.stdin is not None and process.stdin.closed:
            process.stdin = None
        if process.poll() is None:
            process.kill()
        try:
            process.communicate(timeout=1)
        except subprocess.TimeoutExpired:
            try: os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError: pass
            try: process.wait(timeout=1)
            except subprocess.TimeoutExpired: pass
        for stream in (process.stdin, process.stdout, process.stderr):
            if stream is not None and not stream.closed: stream.close()
        process._qaap_reaped = True

    def finish_local_probe(self, process: subprocess.Popen[str], timeout: int) -> None:
        import select
        import threading
        deadline = time.monotonic() + timeout
        result: int | None = None
        try:
            if process.stdin is None or process.stdout is None:
                raise OSError('local readiness probe pipes are missing')
            process.stdin.write('go\n')
            process.stdin.flush()
            # Read the raw fd: a text-mode readline() may already hold the verdict in its buffer, where select() cannot see it.
            fd = process.stdout.fileno()
            pending = b''
            lines = size = 0
            # The probe prints its verdict as soon as it has one; stop at that line instead of waiting for docker exec to exit.
            while result is None:
                remaining = deadline - time.monotonic()
                if remaining <= 0 or not select.select([fd], [], [], remaining)[0]:
                    raise subprocess.TimeoutExpired(process.args, timeout)
                chunk = os.read(fd, 4096)
                if chunk == b'':
                    break
                size += len(chunk)
                if size > 8192:
                    raise subprocess.SubprocessError('local readiness probe printed too much output')
                pending += chunk
                while result is None and b'\n' in pending:
                    raw, pending = pending.split(b'\n', 1)
                    lines += 1
                    if lines > 64:
                        raise subprocess.SubprocessError('local readiness probe printed too many lines')
                    line = raw.decode('utf-8', 'replace') + '\n'
                    if line in ('QAAP_PROBE_RESULT 0\n', 'QAAP_PROBE_RESULT 3\n'):
                        result = int(line.split()[1])
        except (OSError, ValueError, subprocess.SubprocessError) as exc:
            self.cancel_local_probe(process)
            raise SwitchError('prewarmed local readiness probe failed') from exc
        if result == 3:
            self.cancel_local_probe(process)
            raise SwitchError('local serving build SHA mismatch')
        if result == 0:
            # Definitive: the probe has answered, so the docker exec client is only noise now. Reap it off the critical path;
            # the flag makes the caller's later cancel a no-op while the thread kills and collects the process.
            process._qaap_reaped = True
            threading.Thread(target=Docker.reap_local_probe, args=(process,), daemon=True).start()
            return
        # EOF without a verdict line: fall back to the exit status, exactly as before the verdict line existed.
        try:
            process.communicate(timeout=max(0.001, deadline - time.monotonic()))
        except (OSError, ValueError, subprocess.SubprocessError) as exc:
            self.cancel_local_probe(process)
            raise SwitchError('prewarmed local readiness probe failed') from exc
        process._qaap_reaped = True
        for stream in (process.stdin, process.stdout, process.stderr):
            if stream is not None and not stream.closed: stream.close()
        if process.returncode == 3:
            raise SwitchError('local serving build SHA mismatch')
        if process.returncode != 0:
            raise SwitchError('prewarmed local readiness probe failed')

    def run(self, *args: str) -> str:
        try:
            timeout = 30
            if args and args[0] == 'stop' and '--time' in args:
                timeout = int(args[args.index('--time') + 1]) + 20
            result = subprocess.run(['docker', *args], capture_output=True, text=True, timeout=timeout, check=True)
            return result.stdout.strip()
        except (OSError, subprocess.SubprocessError) as exc: raise SwitchError('Docker operation failed') from exc

    def inspect(self, cid: str) -> dict[str, Any]:
        if getattr(self.engine, 'socket_path', None):
            try:
                return self.engine.container(cid)
            except Exception as exc:
                raise SwitchError('container identity could not be inspected') from exc
        try:
            rows = json.loads(self.run('inspect', cid))
            if len(rows) != 1 or rows[0].get('Id') != cid: raise ValueError()
            return rows[0]
        except Exception as exc: raise SwitchError('container identity could not be inspected') from exc

    def inspect_with_timeout(self, cid: str, timeout: float) -> dict[str, Any]:
        if getattr(self.engine, 'socket_path', None):
            try:
                return self.engine.container(cid, timeout=timeout)
            except Exception as exc:
                raise SwitchError('container identity could not be inspected') from exc
        try:
            result = subprocess.run(['docker', 'inspect', cid], check=True, capture_output=True,
                                    text=True, timeout=max(0.001, timeout))
            rows = json.loads(result.stdout)
            if len(rows) != 1 or rows[0].get('Id') != cid: raise ValueError()
            return rows[0]
        except Exception as exc:
            raise SwitchError('container identity could not be inspected') from exc

    def network(self, name: str) -> dict[str, Any]:
        try:
            rows = json.loads(self.run('network', 'inspect', name))
            if len(rows) != 1: raise ValueError()
            return rows[0]
        except Exception as exc: raise SwitchError('network identity could not be inspected') from exc

    def local_ready(self, cid: str, port: int, sha: str, timeout: float) -> None:
        code = self.local_probe_script(port, sha, timeout)
        try:
            result = subprocess.run(['docker', 'exec', cid, 'node', '-e', code], capture_output=True, text=True,
                                    timeout=timeout + 5, check=False)
        except (OSError, subprocess.SubprocessError) as exc:
            raise SwitchError('local readiness probe could not run') from exc
        if result.returncode == 3:
            raise SwitchError('local serving build SHA mismatch')
        if result.returncode != 0:
            raise SwitchError('local readiness/build SHA verification failed')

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
    prep.add_argument('--ready-timeout', type=int, default=DEFAULT_READY_TIMEOUT,
                      help='seconds allowed for B to serve after A stops (must stay below Caddy\'s 60 s hold)')
    for command in ('commit', 'abort', 'commit-detached'):
        sub.add_parser(command).add_argument('--journal', required=True)
    rec = sub.add_parser('recover'); rec.add_argument('--journal', required=True)
    rec.add_argument('--lock-file', help='host deployment lock; exit 75 without touching anything while it is held')
    rec.add_argument('--archive', help='move the journal here after a successful recovery (done under the lock)')
    work = sub.add_parser('worker'); work.add_argument('--journal', required=True); work.add_argument('--result', required=True)
    return p


def main(argv: list[str] | None = None, switch: Switch | None = None) -> int:
    args = parser().parse_args(argv); switch = switch or Switch()
    try:
        if args.command == 'prepare':
            cfg = vars(args).copy(); cfg.pop('command'); switch.prepare(cfg)
        elif args.command == 'commit': switch.commit(Path(args.journal))
        elif args.command == 'commit-detached': return switch.commit_detached(Path(args.journal))
        elif args.command == 'worker': return switch.worker(Path(args.journal), Path(args.result))
        elif args.command == 'abort': switch.rollback(Path(args.journal))
        else:
            lock_fd = None
            if args.lock_file:
                lock_fd = os.open(args.lock_file, os.O_RDWR | os.O_CREAT, 0o600)
                try: fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    print('BUSY: a deployment holds the host lock; recovery skipped'); return EX_BUSY
            switch.recover(Path(args.journal))
            if args.archive: os.replace(args.journal, args.archive)
        print('OK: ' + args.command); return 0
    except (SwitchError, KeyError, OSError) as exc:
        print('ERROR: ' + str(exc), file=sys.stderr); return 1


if __name__ == '__main__': raise SystemExit(main())
