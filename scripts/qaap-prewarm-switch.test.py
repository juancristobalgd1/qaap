"""Deterministic orchestration tests; Docker and both CLI helpers are mocked."""
import importlib.util
import json
import pathlib
import socket
import subprocess
import tempfile
import threading
import time
import unittest
from unittest.mock import patch
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from http.server import HTTPServer
from datetime import datetime, timezone

SOURCE = pathlib.Path(__file__).with_name('qaap-prewarm-switch.py')
SPEC = importlib.util.spec_from_file_location('prewarm_switch', SOURCE)
switch_module = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(switch_module)

IDS = {'active': 'a' * 64, 'candidate': 'b' * 64, 'caddy': 'c' * 64, 'network_id': 'd' * 64}
OLD = '1' * 12
NEW = '2' * 12


class FakeTime:
    """Virtual clock so drain/readiness loops run instantly and deterministically."""
    def __init__(self): self.now = 1000.0
    def monotonic(self): return self.now
    def monotonic_ns(self): return int(self.now * 1e9)
    def sleep(self, seconds):
        import time as real_time
        self.now += max(0.0, seconds)
        real_time.sleep(0.0005)  # yield to the coordinator's stop/restart-policy threads
    def __getattr__(self, name):
        import time as real_time
        return getattr(real_time, name)


class FakeDocker:
    def __init__(self):
        self.draining = False
        self.calls = []
        self.removed = {}
        self.unready = set(); self.force_ready = set()
        self.restartable_log = []  # after every docker call: is A or B restartable?
        self.watch = (IDS['active'], IDS['candidate'])
        self.rows = {IDS['active']: self.row(IDS['active'], 'theia', True, 'always'),
                     IDS['candidate']: self.row(IDS['candidate'], 'theia-green', False, 'no'),
                     IDS['caddy']: self.row(IDS['caddy'], 'caddy', True, 'unless-stopped')}
        # The writer lock is taken in start order: only the first running container is ready.
        self.start_order = [IDS['active']]
        self.net = {'Id': IDS['network_id'], 'Labels': {'com.docker.compose.project': 'prod'}}

    @staticmethod
    def row(cid, service, running, restart):
        return {'Id': cid, 'Image': 'sha256:' + cid[0] * 64,
                'Config': {'Labels': {'com.docker.compose.project': 'prod', 'com.docker.compose.service': service},
                'Env': ['PORT=3000', 'QAAP_WRITER_LOCK_TIMEOUT_SEC=300']},
                'HostConfig': {'RestartPolicy': {'Name': restart, 'MaximumRetryCount': 0}},
                'State': {'Running': running, 'Status': 'running' if running else 'created', 'ExitCode': 0, 'OOMKilled': False,
                          'StartedAt': datetime.now(timezone.utc).isoformat()}}

    def add(self, cid, service, running, restart):
        self.rows[cid] = self.row(cid, service, running, restart)
        if running: self.start_order.append(cid)

    def inspect(self, cid):
        if cid not in self.rows: raise switch_module.SwitchError('container identity could not be inspected')
        return self.rows[cid]
    def peek(self, cid): return self.rows.get(cid) or self.removed[cid]
    def network(self, name): return self.net
    def holder(self):
        return next((cid for cid in self.start_order if cid in self.rows and self.rows[cid]['State']['Running']), None)

    def local_ready(self, cid, port, sha, timeout):
        self.calls.append(('local-ready', cid, port, sha))
        self.events.append(('local-ready', cid, sha))
        if getattr(self, 'refuse_once', False):
            self.refuse_once = False
            raise switch_module.SwitchError('ECONNREFUSED')
        if cid in self.force_ready: return
        row = self.rows.get(cid)
        if row is None or not row['State']['Running'] or cid in self.unready or self.holder() != cid:
            raise switch_module.SwitchError('not ready (stopped, or waiting for the writer lock)')

    def drain(self, cid, port, method, path, body=None):
        self.calls.append(('drain', cid, port, method, path, body))
        response = getattr(self, 'drain_response', None)
        if response is None:
            if method == 'POST' and body is not None: self.draining = bool(body.get('draining'))
            response = {'busy': False, 'runningTasks': 0, 'draining': self.draining}
        if callable(response): response = response(method, path, body)
        return response

    def run(self, *args):
        self.calls.append(args); self.events.append(('docker', args))
        if args[0] == 'start': self.set_running(args[1], True)
        if args[0] == 'stop': self.set_running(args[-1], False)
        if args[0] == 'update':
            name, _, count = args[1].removeprefix('--restart=').partition(':')
            self.rows[args[-1]]['HostConfig']['RestartPolicy'] = {'Name': name, 'MaximumRetryCount': int(count or 0)}
        if args[0] == 'tag': self.tags = getattr(self, 'tags', {}) | {args[2]: args[1]}
        if args[0] == 'rm': self.removed[args[-1]] = self.rows.pop(args[-1])
        live = [self.rows[c]['HostConfig']['RestartPolicy']['Name'] != 'no' for c in self.watch if c in self.rows]
        self.restartable_log.append((args, any(live)))
        return ''

    def set_running(self, cid, yes):
        was = self.rows[cid]['State']['Running']
        self.rows[cid]['State'].update(Running=yes, Status='running' if yes else 'exited')
        if yes and not was:
            if cid in self.start_order: self.start_order.remove(cid)
            self.start_order.append(cid)

    def containers(self, service):
        return [c for c, r in self.rows.items() if r['Config']['Labels']['com.docker.compose.service'] == service]


def opt(args, name): return args[args.index(name) + 1]


class Harness:
    def __init__(self):
        self.docker = FakeDocker(); self.fail = None; self.steps = []; self.events = []; self.now = 0
        self.docker.events = self.events
        def helper(script, *args):
            self.steps.append((script.name, *args))
            self.events.append(('helper', script.name, args))
            if self.fail == (script.name, args[0]): raise switch_module.SwitchError('mock helper failure')
            if script.name.endswith('route.py') and args[0] == 'attach':
                if self.docker.rows[opt(args, '--active')]['State']['Running']: raise switch_module.SwitchError('A still running')
                self.docker.rows[opt(args, '--candidate')]['attached'] = True
            if script.name.endswith('route.py') and args[0] == 'verify':
                if self.docker.rows[opt(args, '--active')]['State']['Running'] or not self.docker.rows[opt(args, '--candidate')].get('attached'):
                    raise switch_module.SwitchError('B is not the routed owner')
            if script.name.endswith('route.py') and args[0] == 'rollback':
                self.docker.rows[opt(args, '--active')]['attached'] = True
                self.docker.set_running(opt(args, '--active'), True)
        self.switch = switch_module.Switch(self.docker, helper, self.clock)
    def clock(self): self.now += 1_000_000_000; return self.now

    def config(self, path, active=IDS['active'], candidate=IDS['candidate'], old=OLD, new=NEW, **extra):
        self.docker.net['Name'] = 'prod_default'
        return {'active': active, 'candidate': candidate, 'caddy': IDS['caddy'],
                'network': 'prod_default', 'network_id': IDS['network_id'], 'project': 'prod',
                'old_sha': old, 'new_sha': new, 'url': 'https://qaap.example/health',
                'journal': str(path), 'timeout': 3, **extra}


class SwitchTest(unittest.TestCase):
    def setUp(self):
        self.fake_time = FakeTime(); real_time = switch_module.time
        switch_module.time = self.fake_time; self.addCleanup(setattr, switch_module, 'time', real_time)
        self.tmp = tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup)
        self.path = pathlib.Path(self.tmp.name) / 'journal.json'; self.h = Harness()

    def prepare(self): self.h.switch.prepare(self.h.config(self.path))

    def test_switch_docker_inspect_uses_injected_engine_and_wraps_errors(self):
        class Engine:
            socket_path = '/fake/docker.sock'
            def __init__(self): self.calls = []
            def container(self, cid):
                self.calls.append(cid)
                return {'Id': cid, 'State': {'Running': False}}
        engine = Engine()
        docker = switch_module.Docker(engine=engine)
        self.assertEqual(docker.inspect(IDS['active'])['Id'], IDS['active'])
        self.assertEqual(engine.calls, [IDS['active']])
        engine.container = lambda cid: (_ for _ in ()).throw(RuntimeError('raw engine detail'))
        with self.assertRaisesRegex(switch_module.SwitchError, '^container identity could not be inspected$'):
            docker.inspect(IDS['active'])

    def test_uncertain_stop_waits_for_exited_before_continuing(self):
        self.prepare()
        # B's readiness budget and A's late stop confirmation run concurrently: share one virtual clock.
        self.h.switch.clock = self.fake_time.monotonic_ns
        self.h.switch.public_ready = lambda url, sha, timeout=20: None
        def uncertain_stop(cid):
            self.h.docker.stop_pending_at = self.fake_time.now
            raise switch_module.StopResultUncertain('response lost')
        self.h.docker.stop_active = uncertain_stop
        original_inspect = self.h.docker.inspect
        def delayed_inspect(cid):
            if (cid == IDS['active'] and hasattr(self.h.docker, 'stop_pending_at')
                    and self.fake_time.now - self.h.docker.stop_pending_at >= 21):
                self.h.docker.set_running(cid, False)
            return original_inspect(cid)
        self.h.docker.inspect = delayed_inspect
        self.h.switch.commit(self.path)
        self.assertEqual(self.h.switch.read(self.path)['phase'], 'committed')
        self.assertFalse(self.h.docker.peek(IDS['active'])['State']['Running'])
        self.assertFalse(any(call[0] == 'stop' and call[-1] == IDS['active'] for call in self.h.docker.calls))

    def test_uncertain_stop_still_running_retains_journal_without_rollback(self):
        self.prepare()
        def uncertain_stop(cid):
            raise switch_module.StopResultUncertain('response lost')
        self.h.docker.stop_active = uncertain_stop
        with self.assertRaisesRegex(switch_module.SwitchError, 'journal retained'):
            self.h.switch.commit(self.path)
        self.assertEqual(self.h.switch.read(self.path)['phase'], 'stopping-active')
        self.assertTrue(self.h.docker.rows[IDS['active']]['State']['Running'])
        self.assertIn(IDS['candidate'], self.h.docker.rows)
        self.assertFalse(any(step[1] == 'rollback' for step in self.h.steps if step[0].endswith('route.py')))

    def test_real_engine_socket_lost_stop_enters_late_confirmation_and_retains_journal(self):
        posts = []

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                length = int(self.headers.get('Content-Length', '0'))
                self.rfile.read(length)
                posts.append((self.command, self.path))
                self.connection.shutdown(socket.SHUT_RDWR)
                self.connection.close()

            def log_message(self, *_args):
                pass

        class UnixHTTPServer(HTTPServer):
            address_family = socket.AF_UNIX

        self.prepare()
        server_path = pathlib.Path(self.tmp.name) / 'engine.sock'
        server = UnixHTTPServer(str(server_path), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            spec = importlib.util.spec_from_file_location('switch_test_route_transport', switch_module.ROUTE)
            route = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(route)
            with patch.object(route.Docker, '_local_socket_api',
                              return_value=(str(server_path), '1.46')):
                engine = route.Docker(timeout=1)

            class EngineAdapter:
                uncertain_error_type = route.MutationUncertain
                def stop_container(self, cid, grace): return engine.stop_container(cid, grace)
                def container(self, cid, timeout=None): return self_outer.h.docker.inspect(cid)

            self_outer = self
            adapter = EngineAdapter()
            adapter.socket_path = str(server_path)
            engine_docker = switch_module.Docker(engine=adapter)
            self.h.docker.stop_active = engine_docker.stop_active
            late_checks = []
            original_confirm = self.h.switch.confirm_late_stop
            def confirm(cid):
                late_checks.append(cid)
                return original_confirm(cid)
            self.h.switch.confirm_late_stop = confirm
            with self.assertRaisesRegex(switch_module.SwitchError, 'journal retained'):
                self.h.switch.commit(self.path)
            self.assertEqual(posts, [('POST', f'/v1.46/containers/{IDS["active"]}/stop?t=20')],
                             f'late checks={late_checks}; phase={self.h.switch.read(self.path)["phase"]}')
            self.assertEqual(late_checks, [IDS['active']])
            self.assertEqual(self.h.switch.read(self.path)['phase'], 'stopping-active')
            self.assertTrue(self.h.docker.rows[IDS['active']]['State']['Running'])
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=2)

    def test_late_stop_inspect_that_finishes_after_deadline_is_not_accepted(self):
        calls = []
        def delayed_inspect(cid, timeout):
            calls.append((cid, timeout))
            self.fake_time.now += timeout + 1
            return {'Id': cid, 'State': {'Running': False, 'Status': 'exited'}}
        self.h.docker.inspect_with_timeout = delayed_inspect
        self.assertFalse(self.h.switch.confirm_late_stop(IDS['active']))
        self.assertEqual(calls, [(IDS['active'], 25)])

    def test_prepare_commit_records_protected_journal_and_policy(self):
        self.prepare()
        self.h.switch.public_ready = lambda url, sha, timeout=20: None
        self.assertEqual(self.path.stat().st_mode & 0o777, 0o600)
        self.assertTrue(self.h.docker.inspect(IDS['active'])['State']['Running'])
        self.assertEqual(self.h.switch.read(self.path)['phase'], 'handoff-proven')
        self.h.switch.commit(self.path)
        journal = self.h.switch.read(self.path)
        self.assertEqual(journal['phase'], 'committed')
        self.assertGreater(journal['stop_to_ready_ms'], 0)
        self.assertIn(('update', '--restart=always', IDS['candidate']), self.h.docker.calls)

    def test_prepare_helper_failure_keeps_journal_for_recovery(self):
        self.h.fail = ('qaap-prewarm-lock.py', 'handoff')
        with self.assertRaises(switch_module.SwitchError): self.prepare()
        self.assertTrue(self.path.exists())
        self.assertTrue(self.h.docker.inspect(IDS['active'])['State']['Running'])

    def test_commit_failure_then_abort_restores_A_after_stopping_B(self):
        self.prepare()
        self.h.fail = ('qaap-prewarm-route.py', 'attach')
        with self.assertRaises(switch_module.SwitchError): self.h.switch.commit(self.path)
        self.h.fail = None
        self.h.switch.public_ready = lambda url, sha, timeout=20: None
        # A is stopped, B runs; route rollback is called only after stop B.
        self.h.switch.rollback(self.path)
        self.assertFalse(self.h.docker.peek(IDS['candidate'])['State']['Running'])
        self.assertTrue(self.h.docker.inspect(IDS['active'])['State']['Running'])
        self.assertEqual(self.h.switch.read(self.path)['phase'], 'aborted')
        stop_b = self.h.docker.calls.index(('stop', '--time', '20', IDS['candidate']))
        self.assertLess(stop_b, next(i for i, step in enumerate(self.h.steps) if step[1] == 'rollback'))

    def test_abort_before_commit_stops_candidate_then_restores_active(self):
        self.prepare(); self.h.switch.public_ready = lambda url, sha, timeout=20: None; self.h.switch.rollback(self.path)
        self.assertTrue(self.h.docker.inspect(IDS['active'])['State']['Running'])
        self.assertFalse(self.h.docker.peek(IDS['candidate'])['State']['Running'])

    def test_recover_rolls_back_when_new_route_not_proven(self):
        self.prepare(); self.h.fail = ('qaap-prewarm-route.py', 'verify')
        self.h.switch.public_ready = lambda url, sha, timeout=20: None
        self.h.switch.recover(self.path)
        self.assertEqual(self.h.switch.read(self.path)['phase'], 'aborted')

    def test_recover_promotes_only_when_new_route_proven(self):
        self.prepare()
        self.h.docker.set_running(IDS['active'], False)
        self.h.docker.rows[IDS['candidate']]['attached'] = True
        # The helper's verify succeeds in this scenario; public probe is mocked.
        old = self.h.switch.public_ready
        self.h.switch.public_ready = lambda url, sha, timeout=20: None
        self.h.switch.recover(self.path)
        self.assertEqual(self.h.switch.read(self.path)['phase'], 'committed')
        self.assertIn(('update', '--restart=always', IDS['candidate']), self.h.docker.calls)
        self.h.switch.public_ready = old

    def test_invalid_or_permissive_journal_fails_closed(self):
        self.path.write_text(json.dumps({'schema': 1}), encoding='utf-8')
        self.path.chmod(0o644)
        with self.assertRaises(switch_module.SwitchError): self.h.switch.read(self.path)

    def test_commit_requires_handoff_proven_and_live_A(self):
        self.prepare(); journal = self.h.switch.read(self.path); journal['phase'] = 'prepared'; self.h.switch.write(self.path, journal)
        with self.assertRaises(switch_module.SwitchError): self.h.switch.commit(self.path)
        journal['phase'] = 'handoff-proven'; self.h.switch.write(self.path, journal)
        self.h.docker.set_running(IDS['active'], False)
        with self.assertRaises(switch_module.SwitchError): self.h.switch.commit(self.path)

    def test_preflight_is_last_helper_before_active_stop(self):
        self.prepare(); self.h.switch.public_ready = lambda url, sha, timeout=20: None
        self.h.switch.commit(self.path)
        stop_at = next(i for i, event in enumerate(self.h.events) if event[0] == 'docker' and event[1][0] == 'stop' and event[1][-1] == IDS['active'])
        preflights = [i for i, event in enumerate(self.h.events[:stop_at])
                      if event[0] == 'helper' and event[1] == 'qaap-prewarm-route.py' and event[2][0] == 'preflight']
        self.assertTrue(preflights)
        self.assertEqual(self.h.events[preflights[-1]][2][0], 'preflight')

    def test_route_helper_uses_real_cli_validation(self):
        # The real CLI remains the source of truth and receives a hard process deadline.
        switch = switch_module.Switch(self.h.docker)
        with self.assertRaisesRegex(switch_module.SwitchError, 'verify requires'):
            switch.run_helper(switch_module.ROUTE, 'verify', '--project', 'prod', '--network', 'prod_default',
                              '--caddy', IDS['caddy'], '--active', IDS['active'], '--candidate', IDS['candidate'])

    def test_helper_failure_and_timeout_are_reported_without_leaking_timeout_output(self):
        from unittest.mock import patch
        switch = switch_module.Switch(self.h.docker)
        failed = subprocess.CompletedProcess([], 2, '', 'identity mismatch')
        with patch.object(switch_module.subprocess, 'run', return_value=failed) as run:
            with self.assertRaisesRegex(switch_module.SwitchError, 'identity mismatch'):
                switch.run_helper(switch_module.ROUTE, 'verify')
            self.assertEqual(run.call_args.kwargs['timeout'], 180)
        with patch.object(switch_module.subprocess, 'run', side_effect=subprocess.TimeoutExpired([], 180, stderr='private output')) as run:
            with self.assertRaisesRegex(switch_module.SwitchError, 'timed out after 180 seconds') as error:
                switch.run_helper(switch_module.ROUTE, 'verify')
            self.assertNotIn('private output', str(error.exception))
            self.assertEqual(run.call_args.kwargs['timeout'], 180)

    def test_stopped_snapshot_combines_state_and_orderly_exit_proofs(self):
        state = self.h.docker.inspect(IDS['active'])['State']
        state.update(Running=False, Status='exited', ExitCode=137)
        with self.assertRaisesRegex(switch_module.SwitchError, 'orderly A shutdown'):
            self.h.switch.stopped_snapshot(IDS['active'])
        state.update(ExitCode=0)
        self.h.switch.stopped_snapshot(IDS['active'])

    def test_bad_stopped_snapshot_rejects_before_attach(self):
        self.prepare()
        self.h.switch.public_ready = lambda url, sha, timeout=20: None
        original_run = self.h.docker.run
        def sigkill_active(*args):
            result = original_run(*args)
            if args[0] == 'stop' and args[-1] == IDS['active']:
                self.h.docker.rows[IDS['active']]['State']['ExitCode'] = 137
            return result
        self.h.docker.run = sigkill_active
        with self.assertRaisesRegex(switch_module.SwitchError, 'orderly A shutdown'):
            self.h.switch.commit(self.path)
        # B may have proven readiness while A was torn down, but it is never routed.
        self.assertFalse(any(step[1] == 'attach' for step in self.h.steps))
        self.assertNotIn(IDS['candidate'], self.h.docker.rows)
        self.assertEqual(self.h.switch.read(self.path)['phase'], 'aborted')
        self.assertTrue(self.h.docker.inspect(IDS['active'])['State']['Running'])

    def test_readiness_retries_connection_refused(self):
        self.prepare(); self.h.docker.refuse_once = True
        self.h.docker.set_running(IDS['active'], False)  # B only answers once it holds the lock
        self.h.switch.local_ready(IDS['candidate'], 3000, NEW, 2)
        attempts = [call for call in self.h.docker.calls if call[0] == 'local-ready' and call[1] == IDS['candidate']]
        self.assertGreaterEqual(len(attempts), 2)

    def test_candidate_created_start_failure_leaves_A_running(self):
        original = self.h.docker.run
        def fail_start(*args):
            if args[0] == 'start': raise switch_module.SwitchError('start failed')
            return original(*args)
        self.h.docker.run = fail_start
        with self.assertRaises(switch_module.SwitchError): self.prepare()
        self.assertTrue(self.h.docker.inspect(IDS['active'])['State']['Running'])
        self.assertFalse(self.h.docker.inspect(IDS['candidate'])['State']['Running'])
        self.assertEqual(self.h.docker.inspect(IDS['candidate'])['State']['Status'], 'created')
        self.h.switch.public_ready = lambda url, sha, timeout=20: None
        self.h.switch.rollback(self.path)
        self.assertNotIn(IDS['candidate'], self.h.docker.rows)  # a never-started candidate is removed too
        self.assertEqual(self.h.switch.read(self.path)['phase'], 'aborted')

    def test_commit_attach_failure_automatically_restores_A_idempotently(self):
        self.prepare(); self.h.fail = ('qaap-prewarm-route.py', 'attach')
        self.h.switch.public_ready = lambda url, sha, timeout=20: None
        with self.assertRaises(switch_module.SwitchError): self.h.switch.commit(self.path)
        self.assertEqual(self.h.switch.read(self.path)['phase'], 'aborted')
        self.assertTrue(self.h.docker.inspect(IDS['active'])['State']['Running'])
        with self.assertRaises(switch_module.SwitchError): self.h.switch.rollback(self.path)

    def test_commit_rejects_sigkill_even_when_docker_stop_returns(self):
        self.prepare(); self.h.switch.public_ready = lambda url, sha, timeout=20: None
        original = self.h.docker.run
        def killed(*args):
            result = original(*args)
            if args[0] == 'stop': self.h.docker.rows[IDS['active']]['State']['ExitCode'] = 137
            return result
        self.h.docker.run = killed
        with self.assertRaises(switch_module.SwitchError): self.h.switch.commit(self.path)
        self.assertEqual(self.h.switch.read(self.path)['phase'], 'aborted')

    def test_green_to_blue_promotes_blue_and_keeps_stable_identities(self):
        self.h.docker.rows[IDS['active']]['Config']['Labels']['com.docker.compose.service'] = 'theia-green'
        self.h.docker.rows[IDS['candidate']]['Config']['Labels']['com.docker.compose.service'] = 'theia-blue'
        self.prepare()
        self.h.switch.public_ready = lambda url, sha, timeout=20: None
        self.h.switch.commit(self.path)
        self.assertIn(('update', '--restart=always', IDS['candidate']), self.h.docker.calls)
        self.assertEqual(self.h.switch.read(self.path)['phase'], 'committed')
        self.assertEqual(self.h.docker.network('prod_default')['Id'], IDS['network_id'])

    def test_recover_does_not_repeat_terminal_transition(self):
        self.prepare()
        self.h.switch.public_ready = lambda url, sha, timeout=20: None
        self.h.switch.commit(self.path)
        before = list(self.h.docker.calls)
        self.h.switch.local_ready = lambda cid, port, sha, timeout: None
        self.h.switch.recover(self.path)
        self.assertEqual(self.h.docker.calls, before)

    def test_commit_journals_drain_before_post_and_clears_on_rollback(self):
        self.prepare()
        self.h.switch.public_ready = lambda url, sha, timeout=20: None
        state = {'draining': False}
        def busy_until_undrained(method, path, body):
            if body is not None: state['draining'] = bool(body.get('draining'))
            busy = state['draining']
            return {'busy': busy, 'runningTasks': 1 if busy else 0, 'draining': state['draining']}
        self.h.docker.drain_response = busy_until_undrained
        with self.assertRaises(switch_module.SwitchError): self.h.switch.commit(self.path)
        self.assertEqual(self.h.switch.read(self.path)['phase'], 'aborted')
        self.assertFalse(self.h.switch.read(self.path)['drain_pending'])
        drain_call = next(i for i, call in enumerate(self.h.docker.calls) if call[0] == 'drain')
        journal_write = self.path.read_text(encoding='utf-8')
        self.assertIn('"drain_pending": false', journal_write)
        self.assertEqual(self.h.docker.calls[drain_call][3:5], ('POST', 'drain'))

    def test_bad_drain_payload_aborts_before_stopping_A(self):
        self.prepare()
        self.h.switch.public_ready = lambda url, sha, timeout=20: None
        self.h.docker.drain_response = lambda method, path, body: (
            {'busy': False, 'runningTasks': 1, 'draining': True} if body and body.get('draining') is True
            else {'busy': False, 'runningTasks': 0, 'draining': False}
        )
        with self.assertRaises(switch_module.SwitchError): self.h.switch.commit(self.path)
        self.assertTrue(self.h.docker.inspect(IDS['active'])['State']['Running'])
        self.assertFalse(any(call[0] == 'stop' and call[-1] == IDS['active'] for call in self.h.docker.calls))
        self.assertEqual(self.h.switch.read(self.path)['phase'], 'aborted')
        self.assertFalse(self.h.switch.read(self.path)['drain_pending'])

    def test_docker_nanosecond_start_time_is_parsed(self):
        self.prepare()
        self.h.docker.inspect(IDS['candidate'])['State']['StartedAt'] = datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%S.123456789Z')
        self.h.switch.commit(self.path)
        self.assertEqual(self.h.switch.read(self.path)['phase'], 'committed')

    def test_drain_timeout_is_configurable_and_capped_by_lock_timeout(self):
        import os
        old = os.environ.get('QAAP_DEPLOY_DRAIN_TIMEOUT_SECONDS')
        self.addCleanup(lambda: os.environ.pop('QAAP_DEPLOY_DRAIN_TIMEOUT_SECONDS', None)
                        if old is None else os.environ.__setitem__('QAAP_DEPLOY_DRAIN_TIMEOUT_SECONDS', old))
        os.environ['QAAP_DEPLOY_DRAIN_TIMEOUT_SECONDS'] = '40'
        self.assertEqual(switch_module.Switch.drain_timeout_seconds(80, 0), 40)
        self.assertEqual(switch_module.Switch.drain_timeout_seconds(20, 0), 5)
        self.assertEqual(switch_module.Switch.drain_timeout_seconds(80, 70), 0)

    def test_candidate_exit_during_drain_aborts_and_undrains_A(self):
        self.prepare()
        self.h.switch.public_ready = lambda url, sha, timeout=20: None
        state = {'draining': False}
        def terminate_candidate(method, path, body):
            if body is not None: state['draining'] = bool(body.get('draining'))
            if state['draining']:
                self.h.docker.set_running(IDS['candidate'], False)
                return {'busy': True, 'runningTasks': 1, 'draining': True}
            return {'busy': False, 'runningTasks': 0, 'draining': False}
        self.h.docker.drain_response = terminate_candidate
        with self.assertRaises(switch_module.SwitchError): self.h.switch.commit(self.path)
        self.assertTrue(self.h.docker.inspect(IDS['active'])['State']['Running'])
        self.assertFalse(self.h.switch.read(self.path)['drain_pending'])
        self.assertEqual(self.h.switch.read(self.path)['phase'], 'aborted')

    def test_drain_request_failure_keeps_journal_and_never_stops_A(self):
        self.prepare()
        self.h.docker.drain = lambda *args, **kwargs: (_ for _ in ()).throw(
            switch_module.SwitchError('mock drain request failed'))
        with self.assertRaises(switch_module.SwitchError): self.h.switch.commit(self.path)
        journal = self.h.switch.read(self.path)
        self.assertTrue(journal['drain_pending'])
        self.assertTrue(self.h.docker.inspect(IDS['active'])['State']['Running'])
        self.assertFalse(any(call[0] == 'stop' and call[-1] == IDS['active'] for call in self.h.docker.calls))

    def test_undrain_retries_startup_connection_refused_then_confirms_false(self):
        self.prepare()
        self.h.switch.public_ready = lambda url, sha, timeout=20: None
        original = self.h.docker.drain
        failures = {'count': 0}
        def delayed(*args, **kwargs):
            if (args[2:5] == ('POST', 'drain', {'draining': False})
                    and failures['count'] < 8):
                failures['count'] += 1  # backend/token endpoint still starting after docker start
                raise switch_module.SwitchError('ECONNREFUSED')
            return original(*args, **kwargs)
        self.h.docker.drain = delayed
        self.h.docker.drain_response = lambda method, path, body: (
            {'busy': True, 'runningTasks': 1, 'draining': True}
            if body and body.get('draining') is True else
            {'busy': False, 'runningTasks': 0, 'draining': False}
        )
        with self.assertRaises(switch_module.SwitchError): self.h.switch.commit(self.path)
        self.assertEqual(failures['count'], 8)
        self.assertEqual(self.h.switch.read(self.path)['phase'], 'aborted')
        self.assertFalse(self.h.switch.read(self.path)['drain_pending'])

    def test_undrain_continuous_failure_retains_pending_evidence(self):
        self.prepare()
        self.h.switch.public_ready = lambda url, sha, timeout=20: None
        def draining(method, path, body):
            if body and body.get('draining') is True:
                return {'busy': True, 'runningTasks': 1, 'draining': True}
            raise switch_module.SwitchError('ECONNREFUSED')
        self.h.docker.drain_response = draining
        with self.assertRaises(switch_module.SwitchError): self.h.switch.commit(self.path)
        journal = self.h.switch.read(self.path)
        self.assertTrue(journal['drain_pending'])
        self.assertEqual(journal['phase'], 'handoff-proven')
        self.assertTrue(self.h.docker.inspect(IDS['active'])['State']['Running'])

    def test_drain_budget_uses_lock_deadline_instead_of_readiness_timeout(self):
        self.prepare()
        self.h.switch.public_ready = lambda url, sha, timeout=20: None
        captured = {}
        original = self.h.switch.drain_until_idle
        def capture(cid, candidate, port, lock_timeout):
            captured['budget'] = self.h.switch.drain_timeout_seconds(300, 0)
            return original(cid, candidate, port, lock_timeout)
        self.h.switch.drain_until_idle = capture
        self.h.switch.commit(self.path)
        self.assertEqual(captured['budget'], 285)  # min(drain timeout, lock 300 s - 15 s margin)

    @staticmethod
    def _drain_limit_at_least(value):
        import os
        return int(os.environ.get('QAAP_DEPLOY_DRAIN_TIMEOUT_SECONDS', '900')) >= value

    def test_expired_lock_budget_aborts_before_drain_or_stopping_A(self):
        self.prepare()
        b = self.h.docker.inspect(IDS['candidate'])
        b['Config']['Env'] = ['PORT=3000', 'QAAP_WRITER_LOCK_TIMEOUT_SEC=1']
        b['State']['StartedAt'] = '2000-01-01T00:00:00+00:00'
        with self.assertRaises(switch_module.SwitchError): self.h.switch.commit(self.path)
        self.assertTrue(self.h.docker.inspect(IDS['active'])['State']['Running'])
        self.assertFalse(any(call[0] == 'drain' and call[5] == {'draining': True} for call in self.h.docker.calls))

    def test_failed_pre_cut_rollback_never_stops_A_or_calls_route_rollback(self):
        self.prepare()
        self.h.switch.public_ready = lambda url, sha, timeout=20: None
        journal = self.h.switch.read(self.path); journal['drain_pending'] = True
        self.h.switch.write(self.path, journal)
        self.h.docker.drain = lambda *args, **kwargs: (_ for _ in ()).throw(
            switch_module.SwitchError('endpoint unavailable'))
        with self.assertRaises(switch_module.SwitchError): self.h.switch.rollback(self.path)
        self.assertTrue(self.h.docker.inspect(IDS['active'])['State']['Running'])
        self.assertFalse(any(step[1] == 'rollback' for step in self.h.steps if step[0].endswith('route.py')))
        self.assertTrue(self.h.switch.read(self.path)['drain_pending'])




class Killed(BaseException):
    """Simulates the coordinator process dying (never caught by `except Exception`)."""


class HandoffHardeningTest(unittest.TestCase):
    def setUp(self):
        self.fake_time = FakeTime(); real_time = switch_module.time
        switch_module.time = self.fake_time; self.addCleanup(setattr, switch_module, 'time', real_time)
        self.tmp = tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup)
        self.path = pathlib.Path(self.tmp.name) / 'journal.json'; self.h = Harness()
        self.h.switch.public_ready = lambda url, sha, timeout=20: None
        self.d = self.h.docker

    def prepare(self, **extra): self.h.switch.prepare(self.h.config(self.path, **extra))

    # --- timeouts -------------------------------------------------------------------------------
    def test_stop_uses_compose_grace_and_route_steps_use_ready_timeout(self):
        self.h.config(self.path)
        cfg = self.h.config(self.path, timeout=180)
        self.h.switch.prepare(cfg)
        self.h.switch.commit(self.path)
        stops = [c for c in self.d.calls if c[0] == 'stop']
        self.assertEqual(stops, [('stop', '--time', '20', IDS['active'])])
        post = [s for s in self.h.steps if s[0].endswith('route.py') and s[1] in ('attach', 'verify')]
        self.assertEqual(len(post), 2)
        for step in post: self.assertEqual(opt(step, '--timeout'), '45')
        lock_steps = [step for step in self.h.steps if step[0].endswith('lock.py')]
        self.assertEqual(len(lock_steps), 4)
        self.assertTrue(all(opt(step, '--timeout') == '120' for step in lock_steps))

    def test_production_timeout_is_capped_only_for_lock_helper(self):
        cfg = self.h.config(self.path, timeout=180)
        self.h.switch.prepare(cfg)
        lock_steps = [step for step in self.h.steps if step[0].endswith('lock.py')]
        self.assertEqual([opt(step, '--timeout') for step in lock_steps], ['120', '120'])
        self.assertEqual(opt(next(step for step in self.h.steps if step[0].endswith('route.py')), '--timeout'), '180')

    def test_minimum_and_maximum_readiness_timeouts_keep_lock_contract(self):
        for timeout in (1, 1200):
            with self.subTest(timeout=timeout):
                h = Harness()
                path = pathlib.Path(self.tmp.name) / f'journal-{timeout}.json'
                h.switch.prepare(h.config(path, timeout=timeout))
                lock_steps = [step for step in h.steps if step[0].endswith('lock.py')]
                lock_timeout = str(min(timeout, 120))
                self.assertEqual([opt(step, '--timeout') for step in lock_steps], [lock_timeout, lock_timeout])
                route_step = next(step for step in h.steps if step[0].endswith('route.py'))
                self.assertEqual(opt(route_step, '--timeout'), str(timeout))

    def test_candidate_sha_is_proven_before_route_attach(self):
        self.prepare()
        self.h.switch.commit(self.path)
        local = next(i for i, event in enumerate(self.h.events)
                     if event == ('local-ready', IDS['candidate'], NEW))
        attach = next(i for i, event in enumerate(self.h.events)
                      if event[0] == 'helper' and event[1] == 'qaap-prewarm-route.py'
                      and event[2][0] == 'attach')
        self.assertLess(local, attach)

    def test_wrong_local_sha_aborts_immediately_without_attaching_candidate(self):
        self.prepare()
        self.h.switch.public_ready = lambda url, sha, timeout=20: None
        calls = []
        def wrong_sha(cid, port, sha, timeout):
            calls.append((cid, sha))
            if cid == IDS['candidate'] and sha == NEW:
                raise switch_module.SwitchError('local serving build SHA mismatch')
        self.h.switch.local_ready = wrong_sha
        with self.assertRaisesRegex(switch_module.SwitchError, 'SHA mismatch'):
            self.h.switch.commit(self.path)
        self.assertEqual(calls.count((IDS['candidate'], NEW)), 1)
        self.assertFalse(any(event[0] == 'helper' and event[1] == 'qaap-prewarm-route.py'
                             and event[2][0] == 'attach' for event in self.h.events))
        self.assertEqual(self.h.switch.read(self.path)['phase'], 'aborted')

    def test_real_node_local_probe_retries_transient_then_distinguishes_wrong_sha(self):
        responses = iter([
            (503, {'ok': False, 'state': 'warming', 'build': OLD}),
            (200, {'ok': True, 'state': 'serving', 'build': 'f' * 12}),
        ])
        seen = []
        class Handler(BaseHTTPRequestHandler):
            def do_GET(inner):
                seen.append(inner.path)
                status, payload = next(responses)
                data = json.dumps(payload).encode()
                inner.send_response(status); inner.send_header('Content-Type', 'application/json')
                inner.send_header('Content-Length', str(len(data))); inner.end_headers(); inner.wfile.write(data)
            def log_message(inner, *args): pass
        server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True); thread.start()
        def stop_server():
            server.shutdown(); server.server_close(); thread.join(timeout=2)
        self.addCleanup(stop_server)
        code = switch_module.Docker.local_probe_script(server.server_port, NEW, 3)
        result = subprocess.run(['node', '-e', code], capture_output=True, text=True, timeout=5)
        self.assertEqual(result.returncode, 3, result.stderr)
        self.assertEqual(len(seen), 2)

    def test_real_node_local_probe_accepts_complete_valid_response(self):
        payload = json.dumps({'ok': True, 'state': 'serving', 'build': NEW}).encode()
        class Handler(BaseHTTPRequestHandler):
            def do_GET(inner):
                inner.send_response(200)
                inner.send_header('Content-Length', str(len(payload)))
                inner.end_headers()
                inner.wfile.write(payload)
            def log_message(inner, *args): pass
        server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True); thread.start()
        self.addCleanup(thread.join, 2); self.addCleanup(server.server_close); self.addCleanup(server.shutdown)
        code = switch_module.Docker.local_probe_script(server.server_port, NEW, 2)
        result = subprocess.run(['node', '-e', code], capture_output=True, text=True, timeout=4)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_real_node_local_probe_rejects_truncated_response(self):
        payload = b'{"ok":true,"state":"serving","build":"' + NEW.encode() + b'"}'
        class Handler(BaseHTTPRequestHandler):
            def do_GET(inner):
                inner.send_response(200)
                inner.send_header('Content-Length', str(len(payload) + 32))
                inner.end_headers()
                inner.wfile.write(payload)
                inner.wfile.flush()
                inner.connection.shutdown(1)
            def log_message(inner, *args): pass
        server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True); thread.start()
        self.addCleanup(thread.join, 2); self.addCleanup(server.server_close); self.addCleanup(server.shutdown)
        code = switch_module.Docker.local_probe_script(server.server_port, NEW, 1)
        result = subprocess.run(['node', '-e', code], capture_output=True, text=True, timeout=3)
        self.assertEqual(result.returncode, 1, result.stderr)

    def assert_probe_armed(self, process):
        import select
        # Node may start cold on a shared runner. Match start_local_probe's 5 s startup cap
        # without extending the script's 2 s watchdog or the deadline after sending a signal.
        self.assertIsNotNone(process.stdout)
        self.assertTrue(select.select([process.stdout], [], [], 5)[0], 'probe did not arm within 5 s')
        self.assertEqual(process.stdout.readline(), 'QAAP_PROBE_ARMED\n')

    def test_armed_real_node_probe_makes_no_request_until_released(self):
        seen = []
        payload = json.dumps({'ok': True, 'state': 'serving', 'build': NEW}).encode()
        class Handler(BaseHTTPRequestHandler):
            def do_GET(inner):
                seen.append(inner.path)
                inner.send_response(200); inner.send_header('Content-Length', str(len(payload)))
                inner.end_headers(); inner.wfile.write(payload)
            def log_message(inner, *args): pass
        server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True); thread.start()
        self.addCleanup(thread.join, 2); self.addCleanup(server.server_close); self.addCleanup(server.shutdown)
        code = switch_module.Docker.local_probe_script(server.server_port, NEW, 2, armed=True)
        process = subprocess.Popen(['node', '-e', code], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                   stderr=subprocess.PIPE, text=True, close_fds=True)
        self.addCleanup(switch_module.Docker.cancel_local_probe, process)
        self.assert_probe_armed(process)
        self.assertEqual(seen, [])
        stdout, stderr = process.communicate('go\n', timeout=4)
        process._qaap_reaped = True
        self.assertEqual(process.returncode, 0, stderr or stdout)
        self.assertIn('QAAP_PROBE_RESULT 0\n', stdout)
        self.assertEqual(seen, ['/qaap/api/health?probe=ready'])

    def test_armed_probe_eof_and_wrong_signal_never_issue_http(self):
        seen = []
        class Handler(BaseHTTPRequestHandler):
            def do_GET(inner):
                seen.append(inner.path)
                inner.send_response(200); inner.end_headers()
            def log_message(inner, *args): pass
        server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True); thread.start()
        self.addCleanup(thread.join, 2); self.addCleanup(server.server_close); self.addCleanup(server.shutdown)
        code = switch_module.Docker.local_probe_script(server.server_port, NEW, 2, armed=True)
        for signal in (None, 'start\n'):
            with self.subTest(signal=signal):
                process = subprocess.Popen(['node', '-e', code], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                           stderr=subprocess.PIPE, text=True, close_fds=True)
                try:
                    self.assert_probe_armed(process)
                    if signal is None:
                        process.stdin.close()
                        process.wait(timeout=2)
                        switch_module.Docker.cancel_local_probe(process)
                    else:
                        process.communicate(signal, timeout=2)
                        process._qaap_reaped = True
                        for stream in (process.stdin, process.stdout, process.stderr):
                            if stream is not None and not stream.closed: stream.close()
                    self.assertNotEqual(process.returncode, 0)
                finally:
                    switch_module.Docker.cancel_local_probe(process)
        self.assertEqual(seen, [])

    def test_prepared_probe_is_released_at_the_stop_request_and_metrics_are_separate(self):
        self.prepare()
        self.h.switch.public_ready = lambda url, sha, timeout=20: None
        calls = []
        class Probe: pass
        probe = Probe()
        self.h.docker.start_local_probe = lambda *args: (calls.append(('start', self.h.switch.read(self.path)['phase'])), probe)[1]
        def finish(handle, timeout):
            calls.append(('finish', self.h.switch.read(self.path)['phase']))
        self.h.docker.finish_local_probe = finish
        self.h.docker.cancel_local_probe = lambda handle: calls.append(('cancel',))
        self.h.switch.commit(self.path)
        # Released as soon as A's stop is requested: B's lock wait and boot overlap A's teardown.
        self.assertEqual(calls[:2], [('start', 'handoff-proven'), ('finish', 'stopping-active')])
        journal = self.h.switch.read(self.path)
        steps = journal['switch_steps_ms']
        self.assertEqual(set(steps), {'b_lock_and_local_ready', 'a_stop_join', 'verify_stopped', 'route_attach',
                                      'restart_policy_join', 'public_verify'})
        self.assertEqual(sum(steps.values()), journal['stop_to_ready_ms'])
        self.assertEqual(set(journal['switch_overlap_ms']), {'stop_active', 'restart_policy_update', 'journal_stopped'})

    def test_dead_prepared_probe_falls_back_with_remaining_budget(self):
        self.prepare()
        probe = object(); captured = []
        self.h.switch.public_ready = lambda url, sha, timeout=20: None
        self.h.docker.start_local_probe = lambda *args: probe
        self.h.docker.finish_local_probe = lambda handle, timeout: (_ for _ in ()).throw(
            switch_module.SwitchError('prewarmed local readiness probe failed'))
        self.h.docker.cancel_local_probe = lambda handle: None
        original = self.h.switch.local_ready
        def capture(cid, port, sha, timeout):
            captured.append(timeout)
            return original(cid, port, sha, timeout)
        self.h.switch.local_ready = capture
        self.h.switch.commit(self.path)
        self.assertEqual(len(captured), 1)
        self.assertLessEqual(captured[0], self.h.switch.ready_timeout(self.h.switch.read(self.path)['config']))

    def test_prepared_probe_sha_mismatch_never_falls_back(self):
        self.prepare()
        probe = object(); calls = []
        self.h.docker.start_local_probe = lambda *args: probe
        self.h.docker.finish_local_probe = lambda handle, timeout: (_ for _ in ()).throw(
            switch_module.SwitchError('local serving build SHA mismatch'))
        self.h.docker.cancel_local_probe = lambda handle: None
        self.h.switch.local_ready = lambda *args: calls.append(args)
        with self.assertRaisesRegex(switch_module.SwitchError, 'SHA mismatch'):
            self.h.switch.commit(self.path)
        self.assertFalse(any(args[0] == IDS['candidate'] for args in calls))
        self.assertEqual(self.h.switch.read(self.path)['phase'], 'aborted')

    def test_ready_timeout_must_stay_below_caddy_hold(self):
        for bad in (0, 60, 181):
            with self.assertRaises(switch_module.SwitchError):
                self.prepare(ready_timeout=bad)
            self.assertFalse(self.path.exists())
        self.h.switch.prepare(self.h.config(self.path, ready_timeout=30))
        self.assertEqual(self.h.switch.read(self.path)['config']['ready_timeout'], 30)

    def test_cli_default_ready_timeout_is_45(self):
        args = switch_module.parser().parse_args(['prepare', '--active', 'a', '--candidate', 'b', '--caddy', 'c', '--network', 'n',
                                                  '--network-id', 'i', '--project', 'p', '--old-sha', 'o', '--new-sha', 'n',
                                                  '--url', 'https://x', '--journal', 'j'])
        self.assertEqual(args.ready_timeout, 45)

    # --- restart window -------------------------------------------------------------------------
    def assert_always_restartable(self):
        bad = [call for call, ok in self.d.restartable_log if not ok]
        self.assertEqual(bad, [], 'neither A nor B was restartable after: %s' % bad)

    def test_a_or_b_is_restartable_at_every_step_of_a_commit(self):
        self.prepare(); self.h.switch.commit(self.path)
        self.assert_always_restartable()
        self.assertFalse(any(c[:2] == ('update', '--restart=no') and c[-1] == IDS['active'] for c in self.d.calls))
        self.assertEqual(self.d.peek(IDS['candidate'])['HostConfig']['RestartPolicy']['Name'], 'always')

    def test_b_is_restartable_before_the_public_verification(self):
        self.prepare(); self.h.switch.commit(self.path)
        update_b = next(i for i, e in enumerate(self.h.events) if e[0] == 'docker' and e[1][0] == 'update' and e[1][-1] == IDS['candidate'])
        verify = next(i for i, e in enumerate(self.h.events) if e[0] == 'helper' and e[2][0] == 'verify')
        self.assertLess(update_b, verify)

    def test_candidate_restart_is_reinspected_with_resource_limits_before_verify(self):
        candidate = self.d.rows[IDS['candidate']]
        candidate['State'].update(Running=True, Status='running')
        candidate['HostConfig'].update(Memory=512 * 1024 * 1024, PidsLimit=512)
        journal = {'config': {'candidate': IDS['candidate']},
                   'active_restart': {'Name': 'on-failure', 'MaximumRetryCount': 4}}
        class Engine:
            socket_path = '/temporary/docker.sock'
            class uncertain_error_type(Exception): pass
            def __init__(self): self.calls = []
            def update_restart_policy(self, cid, name, retry_count):
                self.calls.append((cid, name, retry_count))
                candidate['HostConfig']['RestartPolicy'] = {'Name': name, 'MaximumRetryCount': retry_count}
        engine = Engine()
        self.d.engine = engine
        self.d.inspect = lambda cid: candidate if cid == IDS['candidate'] else self.d.rows[cid]
        self.h.switch.update_candidate_restart(journal)
        self.assertEqual(engine.calls, [(IDS['candidate'], 'on-failure', 4)])
        def mutate_limit(*_args):
            candidate['HostConfig']['PidsLimit'] = 1000
        engine.update_restart_policy = mutate_limit
        with self.assertRaisesRegex(switch_module.SwitchError, 'resource limits'):
            self.h.switch.update_candidate_restart(journal)

    def test_a_or_b_is_restartable_at_every_step_of_a_rollback(self):
        self.prepare(); self.h.fail = ('qaap-prewarm-route.py', 'attach')
        with self.assertRaises(switch_module.SwitchError): self.h.switch.commit(self.path)
        self.assert_always_restartable()
        self.assertEqual(self.h.switch.read(self.path)['phase'], 'aborted')

    def test_restart_no_active_still_gives_b_a_real_policy(self):
        self.d.rows[IDS['active']]['HostConfig']['RestartPolicy']['Name'] = 'no'  # recreated by safe-restart
        self.prepare(); self.h.switch.commit(self.path)
        self.assertEqual(self.d.peek(IDS['candidate'])['HostConfig']['RestartPolicy']['Name'], 'unless-stopped')

    # --- cleanup --------------------------------------------------------------------------------
    def test_commit_removes_previous_color_and_keeps_its_image_tagged(self):
        self.prepare(); self.h.switch.commit(self.path)
        self.assertNotIn(IDS['active'], self.d.rows)
        self.assertIn(IDS['candidate'], self.d.rows)
        tag = self.d.calls.index(('tag', 'sha256:' + 'a' * 64, switch_module.ROLLBACK_IMAGE_TAG))
        self.assertLess(tag, self.d.calls.index(('rm', IDS['active'])))
        self.assertEqual(self.h.switch.read(self.path)['removed'], ['active'])

    def test_failed_commit_removes_the_candidate_and_keeps_a(self):
        self.prepare(); self.h.fail = ('qaap-prewarm-route.py', 'attach')
        with self.assertRaises(switch_module.SwitchError): self.h.switch.commit(self.path)
        self.assertNotIn(IDS['candidate'], self.d.rows)
        self.assertIn(IDS['active'], self.d.rows)
        self.assertEqual(self.d.containers('theia-green'), [])
        self.assertFalse(any(c[0] == 'tag' for c in self.d.calls))  # the rejected image is not a rollback image

    def test_abort_before_commit_removes_candidate(self):
        self.prepare(); self.h.switch.rollback(self.path)
        self.assertNotIn(IDS['candidate'], self.d.rows)

    def test_cleanup_failure_never_fails_a_decided_commit(self):
        self.prepare()
        original = self.d.run
        def rm_fails(*args):
            if args[0] == 'rm': raise switch_module.SwitchError('daemon busy')
            return original(*args)
        self.d.run = rm_fails
        self.h.switch.commit(self.path)
        self.assertEqual(self.h.switch.read(self.path)['phase'], 'committed')
        self.d.run = original
        self.h.switch.local_ready = lambda *a, **k: None
        self.h.switch.recover(self.path)  # committed + stale A: recover finishes the cleanup
        self.assertNotIn(IDS['active'], self.d.rows)

    def test_recover_of_terminal_journal_after_cleanup_does_not_inspect_removed_ids(self):
        self.prepare(); self.h.switch.commit(self.path)
        self.h.switch.recover(self.path)
        self.assertEqual(self.h.switch.read(self.path)['phase'], 'committed')

    def test_three_consecutive_handoffs_leave_one_container_per_running_color(self):
        colors = ('theia', 'theia-green')
        active, active_color, sha = IDS['active'], 'theia', OLD
        history = []
        del self.d.rows[IDS['candidate']]  # the harness pre-creates a green; start from blue only
        for n in range(3):
            other = colors[1] if active_color == colors[0] else colors[0]
            candidate = 'efa'[n] * 64
            new = ('%x' % (3 + n)) * 12
            self.d.add(candidate, other, False, 'no')
            self.d.watch = (active, candidate)
            path = pathlib.Path(self.tmp.name) / ('j%d.json' % n)
            self.h.switch.prepare(self.h.config(path, active=active, candidate=candidate, old=sha, new=new))
            self.h.switch.commit(path)
            history.append((active_color, other))
            for color in colors:
                rows = self.d.containers(color)
                running = [c for c in rows if self.d.rows[c]['State']['Running']]
                self.assertLessEqual(len(rows), 1, f'handoff {n}: {color} has {len(rows)} containers')
                self.assertEqual(rows, running, f'handoff {n}: stopped {color} container left behind')
            self.assertEqual(self.d.containers(other), [candidate])
            self.assertEqual(self.d.containers(active_color), [])
            active, active_color, sha = candidate, other, new
        self.assert_always_restartable()
        self.assertEqual(len([c for c in self.d.calls if c[0] == 'rm']), 3)

    # --- A dies mid-way (blocker 5) -------------------------------------------------------------
    def test_recover_when_a_died_and_b_holds_the_lock_attaches_and_commits(self):
        self.prepare()
        self.d.set_running(IDS['active'], False)  # A crashed, restart policy had not fired yet
        self.h.switch.recover(self.path)
        j = self.h.switch.read(self.path)
        self.assertEqual(j['phase'], 'committed')
        self.assertTrue(self.d.rows[IDS['candidate']]['attached'])
        self.assertEqual(self.d.rows[IDS['candidate']]['HostConfig']['RestartPolicy']['Name'], 'always')
        self.assertNotIn(IDS['active'], self.d.rows)
        self.assertFalse(any(c[0] == 'stop' for c in self.d.calls))  # nothing left to stop

    def test_recover_when_a_restarted_and_blocks_on_the_lock_retires_a(self):
        self.prepare()
        self.d.set_running(IDS['active'], False)
        self.d.set_running(IDS['active'], True)  # restart policy brought A back behind B
        self.assertEqual(self.d.holder(), IDS['candidate'])
        self.h.switch.recover(self.path)
        self.assertEqual(self.h.switch.read(self.path)['phase'], 'committed')
        stop = self.d.calls.index(('stop', '--time', '20', IDS['active']))
        attach = next(i for i, step in enumerate(self.h.steps) if step[1] == 'attach')
        self.assertTrue(stop >= 0 and attach >= 0)
        self.assertNotIn(IDS['active'], self.d.rows)

    def test_recover_requires_inverse_handoff_before_stopping_unready_a(self):
        self.prepare()
        self.d.set_running(IDS['active'], False)
        self.d.set_running(IDS['active'], True)
        original_local_ready = self.d.local_ready
        def uncertain_a(cid, port, sha, timeout):
            if cid == IDS['active']:
                raise switch_module.SwitchError('probe failed without lock evidence')
            return original_local_ready(cid, port, sha, timeout)
        self.d.local_ready = uncertain_a
        original_helper = self.h.switch.helper
        def reject_inverse(script, *args):
            if script == switch_module.LOCK and args[:3] == ('handoff', IDS['candidate'], IDS['active']):
                self.h.steps.append((script.name, *args))
                raise switch_module.SwitchError('inverse handoff could not prove closed listener')
            return original_helper(script, *args)
        self.h.switch.helper = reject_inverse
        mutations = [call for call in self.d.calls if call[0] in ('stop', 'rm', 'update')]
        with self.assertRaises(switch_module.ManualReviewError):
            self.h.switch.recover(self.path)
        self.assertEqual([call for call in self.d.calls if call[0] in ('stop', 'rm', 'update')], mutations)
        self.assertTrue(self.d.rows[IDS['active']]['State']['Running'])
        self.assertTrue(self.d.rows[IDS['candidate']]['State']['Running'])
        self.assertEqual(self.h.switch.read(self.path)['phase'], 'handoff-proven')

    def test_recover_proves_inverse_handoff_with_b_owner_before_stopping_a(self):
        self.prepare()
        self.d.set_running(IDS['active'], False)
        self.d.set_running(IDS['active'], True)
        original_local_ready = self.d.local_ready
        def waiting_a(cid, port, sha, timeout):
            if cid == IDS['active']:
                raise switch_module.SwitchError('listener closed while waiting for lock')
            return original_local_ready(cid, port, sha, timeout)
        self.d.local_ready = waiting_a
        self.h.switch.recover(self.path)
        handoffs = [(i, step) for i, step in enumerate(self.h.steps)
                    if step[0] == 'qaap-prewarm-lock.py' and step[1] == 'handoff']
        inverse = [(i, step) for i, step in handoffs
                   if step[2:4] == (IDS['candidate'], IDS['active'])]
        self.assertEqual(len(inverse), 1)
        self.assertEqual(inverse[0][1][4:], ('--timeout', '3'))
        stop = self.d.calls.index(('stop', '--time', '20', IDS['active']))
        stop_event = next(i for i, event in enumerate(self.h.events)
                          if event == ('docker', ('stop', '--time', '20', IDS['active'])))
        handoff_event = next(i for i, event in enumerate(self.h.events)
                             if event == ('helper', 'qaap-prewarm-lock.py', inverse[0][1][1:]))
        self.assertLess(handoff_event, stop_event)
        self.assertGreaterEqual(stop, 0)

    def test_recover_when_b_is_not_ready_stops_b_and_lets_a_acquire(self):
        self.prepare()
        self.d.set_running(IDS['active'], False)
        self.d.unready.add(IDS['candidate'])  # B never got through boot
        self.h.switch.recover(self.path)
        self.assertEqual(self.h.switch.read(self.path)['phase'], 'aborted')
        self.assertTrue(self.d.rows[IDS['active']]['State']['Running'])
        self.assertNotIn(IDS['candidate'], self.d.rows)
        self.assertTrue(any(s[1] == 'rollback' for s in self.h.steps if s[0].endswith('route.py')))

    def test_recover_with_both_ready_demands_manual_review_and_changes_nothing(self):
        self.prepare()
        self.d.force_ready |= {IDS['active'], IDS['candidate']}
        self.d.set_running(IDS['active'], False); self.d.set_running(IDS['active'], True)
        before = [c for c in self.d.calls if c[0] in ('stop', 'rm', 'update')]
        with self.assertRaises(switch_module.ManualReviewError): self.h.switch.recover(self.path)
        self.assertEqual([c for c in self.d.calls if c[0] in ('stop', 'rm', 'update')], before)
        self.assertEqual(self.h.switch.read(self.path)['phase'], 'handoff-proven')

    def test_recover_after_a_stopped_but_before_attach_finishes_the_switch(self):
        self.prepare(); self.h.fail = ('qaap-prewarm-route.py', 'attach')
        # Killed right after docker stop A: journal says stopping-active/active-stopped.
        original = self.d.run
        def kill_after_stop(*args):
            result = original(*args)
            if args[0] == 'stop': raise Killed()
            return result
        self.d.run = kill_after_stop; self.h.fail = None
        with self.assertRaises(Killed): self.h.switch.commit(self.path)
        self.d.run = original
        self.assertEqual(self.h.switch.read(self.path)['phase'], 'stopping-active')
        self.h.switch.recover(self.path)
        self.assertEqual(self.h.switch.read(self.path)['phase'], 'committed')
        self.assertTrue(self.d.rows[IDS['candidate']]['attached'])

    # --- coordinator killed -> drain undone (blocker 4) -----------------------------------------
    def test_killed_during_drain_is_undone_by_recover_without_the_updater(self):
        self.prepare()
        def kill_when_draining(method, path, body):
            if body is not None and body.get('draining') is True:
                self.d.draining = True
                raise Killed()
            if body is not None: self.d.draining = bool(body.get('draining'))
            return {'busy': False, 'runningTasks': 0, 'draining': self.d.draining}
        self.d.drain_response = kill_when_draining
        with self.assertRaises(Killed): self.h.switch.commit(self.path)
        self.assertTrue(self.d.draining)
        self.assertTrue(self.h.switch.read(self.path)['drain_pending'])
        # A fresh process (systemd recovery unit) reconciles from the journal alone.
        fresh = Harness(); fresh.docker = self.d; fresh.switch = switch_module.Switch(self.d, self.h.switch.helper, self.h.clock)
        fresh.switch.public_ready = lambda url, sha, timeout=20: None
        self.h.fail = ('qaap-prewarm-route.py', 'verify')
        fresh.switch.recover(self.path)
        j = fresh.switch.read(self.path)
        self.assertEqual(j['phase'], 'aborted'); self.assertFalse(j['drain_pending'])
        self.assertFalse(self.d.draining)
        self.assertTrue(self.d.rows[IDS['active']]['State']['Running'])
        self.assertNotIn(IDS['candidate'], self.d.rows)

    # --- recover CLI: host lock, archive --------------------------------------------------------
    def test_recover_cli_skips_while_the_host_lock_is_held_and_archives_after(self):
        import fcntl, os
        self.prepare(); self.h.switch.commit(self.path)
        lock = pathlib.Path(self.tmp.name) / 'host.lock'; archive = pathlib.Path(self.tmp.name) / 'last.json'
        holder = os.open(lock, os.O_RDWR | os.O_CREAT, 0o600); fcntl.flock(holder, fcntl.LOCK_EX)
        self.addCleanup(os.close, holder)
        calls = len(self.d.calls)
        rc = switch_module.main(['recover', '--journal', str(self.path), '--lock-file', str(lock), '--archive', str(archive)], self.h.switch)
        self.assertEqual(rc, switch_module.EX_BUSY); self.assertEqual(len(self.d.calls), calls); self.assertTrue(self.path.exists())
        fcntl.flock(holder, fcntl.LOCK_UN)
        self.h.switch.local_ready = lambda *a, **k: None
        rc = switch_module.main(['recover', '--journal', str(self.path), '--lock-file', str(lock), '--archive', str(archive)], self.h.switch)
        self.assertEqual(rc, 0); self.assertFalse(self.path.exists()); self.assertTrue(archive.exists())



class ConcurrentStopTest(unittest.TestCase):
    """A's stop runs beside B's readiness wait; B's restart policy update runs beside the route attach."""

    def setUp(self):
        self.fake_time = FakeTime(); real_time = switch_module.time
        switch_module.time = self.fake_time; self.addCleanup(setattr, switch_module, 'time', real_time)
        self.tmp = tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup)
        self.path = pathlib.Path(self.tmp.name) / 'journal.json'; self.h = Harness()
        self.h.switch.public_ready = lambda url, sha, timeout=20: None
        self.d = self.h.docker
        self.h.switch.prepare(self.h.config(self.path))
        self.release = threading.Event()
        self.addCleanup(self.release.set)  # never leave a stop thread blocked behind a failed test

    def blocking_stop(self, before=None, outcome=None):
        """A's backend dies at once (B may take the lock) but the stop call returns only on self.release."""
        def stop_active(cid):
            self.h.events.append(('stop-requested',))
            if before is not None: before()
            if not self.release.wait(10): raise AssertionError('stop never released')
            if outcome is not None: return outcome(cid)
            self.d.set_running(cid, False)
            self.h.events.append(('stop-returned',))
        self.d.stop_active = stop_active

    def index(self, predicate):
        return next(i for i, event in enumerate(self.h.events) if predicate(event))

    def is_attach(self, event):
        return event[0] == 'helper' and event[1] == 'qaap-prewarm-route.py' and event[2][0] == 'attach'

    def is_b_policy(self, event):
        return event[0] == 'docker' and event[1][:2] == ('update', '--restart=always') and event[1][-1] == IDS['candidate']

    def is_b_ready(self, event):
        return event == ('local-ready', IDS['candidate'], NEW)

    def count_rollbacks(self):
        calls = []
        original = self.h.switch.rollback
        def rollback(path):
            calls.append(path); return original(path)
        self.h.switch.rollback = rollback
        return calls

    # (a)
    def test_b_readiness_and_restart_policy_overlap_a_stop_and_attach_follows_it_at_once(self):
        original_run = self.d.run
        def run(*args):
            result = original_run(*args)
            if args[:2] == ('update', '--restart=always'): self.release.set()  # only now may A's stop return
            return result
        self.d.run = run
        self.blocking_stop(before=lambda: self.d.force_ready.add(IDS['candidate']))
        self.h.switch.commit(self.path)
        stop_returned = self.index(lambda e: e == ('stop-returned',))
        self.assertLess(self.index(self.is_b_ready), stop_returned)
        self.assertLess(self.index(self.is_b_policy), stop_returned)
        # The attach needs A exited (route helper contract) and follows the stop with no journal write between.
        attach = self.index(self.is_attach)
        self.assertLess(stop_returned, attach)
        journal = self.h.switch.read(self.path)
        self.assertEqual(journal['phase'], 'committed')
        self.assertEqual(sum(journal['switch_steps_ms'].values()), journal['stop_to_ready_ms'])

    # (b)
    def test_attach_never_happens_when_b_is_not_ready(self):
        self.d.unready.add(IDS['candidate'])
        self.blocking_stop()
        self.release.set()
        rollbacks = self.count_rollbacks()
        with self.assertRaises(switch_module.SwitchError): self.h.switch.commit(self.path)
        self.assertFalse(any(self.is_attach(e) for e in self.h.events))
        self.assertFalse(any(self.is_b_policy(e) for e in self.h.events))
        self.assertEqual(len(rollbacks), 1)
        self.assertEqual(self.h.switch.read(self.path)['phase'], 'aborted')
        self.assertTrue(self.d.rows[IDS['active']]['State']['Running'])

    # (c)
    def test_restart_policy_update_and_route_attach_overlap(self):
        barrier = threading.Barrier(2, timeout=5)  # a serial implementation breaks it
        original_run = self.d.run
        def run(*args):
            if args[:2] == ('update', '--restart=always'): barrier.wait()
            return original_run(*args)
        self.d.run = run
        helper = self.h.switch.helper
        def overlapping_helper(script, *args):
            if script == switch_module.ROUTE and args[0] == 'attach': barrier.wait()
            return helper(script, *args)
        self.h.switch.helper = overlapping_helper
        self.blocking_stop(); self.release.set()
        self.h.switch.commit(self.path)
        self.assertEqual(self.h.switch.read(self.path)['phase'], 'committed')
        self.assertLess(self.index(self.is_b_policy), self.index(lambda e: e[0] == 'helper' and e[2][0] == 'verify'))

    # (d)
    def test_attach_failure_waits_for_the_restart_policy_update_then_rolls_back_once(self):
        update_release = threading.Event(); self.addCleanup(update_release.set)
        original_run = self.d.run
        def run(*args):
            if args[:2] == ('update', '--restart=always'):
                if not update_release.wait(10): raise AssertionError('update never released')
                result = original_run(*args)
                self.h.events.append(('policy-finished',))
                return result
            return original_run(*args)
        self.d.run = run
        helper = self.h.switch.helper
        def failing_attach(script, *args):
            if script == switch_module.ROUTE and args[0] == 'attach':
                threading.Timer(0.2, update_release.set).start()
                raise switch_module.SwitchError('mock attach failure')
            return helper(script, *args)
        self.h.switch.helper = failing_attach
        rollbacks = self.count_rollbacks()
        self.blocking_stop(); self.release.set()
        with self.assertRaisesRegex(switch_module.SwitchError, 'mock attach failure'): self.h.switch.commit(self.path)
        self.assertEqual(len(rollbacks), 1)
        first_rollback_mutation = self.index(lambda e: e == ('docker', ('update', '--restart=no', IDS['candidate'])))
        self.assertLess(self.index(lambda e: e == ('policy-finished',)), first_rollback_mutation)
        self.assertEqual(self.h.switch.read(self.path)['phase'], 'aborted')
        self.assertTrue(self.d.rows[IDS['active']]['State']['Running'])
        self.assertNotIn(IDS['candidate'], self.d.rows)

    def test_restart_policy_failure_waits_for_the_attach_then_rolls_back_once(self):
        original_run = self.d.run
        def run(*args):
            if args[:2] == ('update', '--restart=always') and args[-1] == IDS['candidate']:
                raise switch_module.SwitchError('mock policy failure')
            return original_run(*args)
        self.d.run = run
        helper = self.h.switch.helper
        def slow_attach(script, *args):
            if script == switch_module.ROUTE and args[0] == 'attach':
                time.sleep(0.2)  # real time: the policy update has already failed by now
                result = helper(script, *args)
                self.h.events.append(('attach-finished',))
                return result
            return helper(script, *args)
        self.h.switch.helper = slow_attach
        rollbacks = self.count_rollbacks()
        self.blocking_stop(); self.release.set()
        with self.assertRaisesRegex(switch_module.SwitchError, 'mock policy failure'): self.h.switch.commit(self.path)
        self.assertEqual(len(rollbacks), 1)
        first_rollback_mutation = self.index(lambda e: e == ('docker', ('update', '--restart=no', IDS['candidate'])))
        self.assertLess(self.index(lambda e: e == ('attach-finished',)), first_rollback_mutation)
        self.assertFalse(any(e[0] == 'helper' and e[2][0] == 'verify' for e in self.h.events))
        self.assertEqual(self.h.switch.read(self.path)['phase'], 'aborted')
        self.assertTrue(self.d.rows[IDS['active']]['State']['Running'])

    # (e)
    def test_uncertain_stop_after_b_ready_retains_journal_and_recovery_promotes_b(self):
        b_ready = threading.Event()
        original_local_ready = self.d.local_ready
        def local_ready(cid, port, sha, timeout):
            original_local_ready(cid, port, sha, timeout)
            if cid == IDS['candidate']: b_ready.set()
        self.d.local_ready = local_ready
        def lost_response(cid):
            raise switch_module.StopResultUncertain('response lost')
        self.blocking_stop(before=lambda: (self.d.force_ready.add(IDS['candidate']),
                                           threading.Thread(target=lambda: (b_ready.wait(5), self.release.set())).start()),
                           outcome=lost_response)
        self.h.switch.confirm_late_stop = lambda cid: False  # A's container still reports running
        rollbacks = self.count_rollbacks()
        with self.assertRaisesRegex(switch_module.SwitchError, 'journal retained'): self.h.switch.commit(self.path)
        self.assertTrue(b_ready.is_set())
        self.assertEqual(rollbacks, [])
        self.assertEqual(self.h.switch.read(self.path)['phase'], 'stopping-active')
        self.assertFalse(any(self.is_attach(e) for e in self.h.events))
        self.assertFalse(any(e[0] == 'docker' and e[1][0] == 'stop' for e in self.h.events))
        self.assertTrue(self.d.rows[IDS['active']]['State']['Running'])
        self.assertTrue(self.d.rows[IDS['candidate']]['State']['Running'])
        self.assertEqual(self.d.rows[IDS['candidate']]['HostConfig']['RestartPolicy']['Name'], 'always')
        # The late stop lands; the recovery timer finishes the promotion from the retained journal.
        self.d.force_ready.discard(IDS['candidate']); self.d.set_running(IDS['active'], False)
        self.h.switch.recover(self.path)
        self.assertEqual(self.h.switch.read(self.path)['phase'], 'committed')
        self.assertTrue(self.d.rows[IDS['candidate']]['attached'])

    # (f)
    def test_rollback_never_starts_while_the_stop_is_in_flight(self):
        self.d.unready.add(IDS['candidate'])
        self.blocking_stop(before=lambda: threading.Timer(0.3, self.release.set).start())
        rollbacks = self.count_rollbacks()
        with self.assertRaises(switch_module.SwitchError): self.h.switch.commit(self.path)
        self.assertEqual(len(rollbacks), 1)
        stop_requested = self.index(lambda e: e == ('stop-requested',))
        stop_returned = self.index(lambda e: e == ('stop-returned',))
        rollback_mutations = [i for i, e in enumerate(self.h.events) if i > stop_requested
                              and ((e[0] == 'docker' and e[1][0] in ('update', 'stop', 'start'))
                                   or (e[0] == 'helper' and e[2][0] == 'rollback'))]
        self.assertTrue(rollback_mutations)
        self.assertLess(stop_returned, min(rollback_mutations))
        self.assertEqual(self.h.switch.read(self.path)['phase'], 'aborted')

    def test_stop_that_never_settles_is_uncertain_and_nothing_is_rolled_back(self):
        self.d.unready.add(IDS['candidate'])
        self.blocking_stop()
        rollbacks = self.count_rollbacks()
        with patch.object(switch_module, 'STOP_JOIN_SECONDS', 0.2):
            with self.assertRaisesRegex(switch_module.SwitchError, 'did not settle.*journal retained'):
                self.h.switch.commit(self.path)
        self.assertEqual(rollbacks, [])
        self.assertEqual(self.h.switch.read(self.path)['phase'], 'stopping-active')
        self.assertTrue(self.d.rows[IDS['candidate']]['State']['Running'])

    def test_crash_after_attach_with_stopping_active_journal_recovers_to_committed(self):
        helper = self.h.switch.helper
        def die_in_verify(script, *args):
            if script == switch_module.ROUTE and args[0] == 'verify': raise Killed()
            return helper(script, *args)
        self.h.switch.helper = die_in_verify
        self.blocking_stop(); self.release.set()
        with self.assertRaises(Killed): self.h.switch.commit(self.path)
        self.assertEqual(self.h.switch.read(self.path)['phase'], 'stopping-active')
        self.assertTrue(self.d.rows[IDS['candidate']]['attached'])
        fresh = switch_module.Switch(self.d, helper, self.h.clock)
        fresh.public_ready = lambda url, sha, timeout=20: None
        fresh.recover(self.path)
        self.assertEqual(fresh.read(self.path)['phase'], 'committed')
        self.assertNotIn(IDS['active'], self.d.rows)
        self.assertEqual(self.d.rows[IDS['candidate']]['HostConfig']['RestartPolicy']['Name'], 'always')


WORKER = r"""
import os, sys, time
journal, result = sys.argv[1], sys.argv[2]
print('worker-started sid=%d' % os.getsid(0), flush=True)
time.sleep(float(os.environ.get('WORKER_SLEEP', '0.6')))
print('worker-finished', flush=True)
tmp = result + '.tmp'
open(tmp, 'w').write(os.environ.get('WORKER_CODE', '0') + '\n'); os.replace(tmp, result)
"""

PARENT = r"""
import importlib.util, pathlib, sys
spec = importlib.util.spec_from_file_location('sw', sys.argv[1]); sw = importlib.util.module_from_spec(spec); spec.loader.exec_module(sw)
switch = sw.Switch(docker=object(), helper=lambda *a: None)
switch.worker_command = lambda journal, result: [sys.executable, '-c', sys.argv[2], str(journal), str(result)]
sys.exit(switch.commit_detached(pathlib.Path(sys.argv[3]), poll=0.05))
"""


class RoutePrewarmProcessTest(unittest.TestCase):
    def test_route_helper_cleanup_errors_are_suppressed(self):
        class BrokenProcess:
            def poll(self): return None
            def kill(self): raise OSError('already exited')
            def communicate(self, **_kwargs): raise OSError('pipe closed')
        switch_module.Switch.cancel_route_helper(BrokenProcess())

    def test_temporary_helper_signal_diagnostic_and_cleanup(self):
        with tempfile.TemporaryDirectory() as directory:
            script = pathlib.Path(directory) / 'helper.py'
            script.write_text("import sys\nprint('QAAP_ROUTE_ARMED', flush=True)\nline=sys.stdin.readline()\nif line != 'QAAP_ROUTE_GO\\n': sys.exit(2)\nprint('simulated route error', file=sys.stderr)\nsys.exit(7)\n")
            process = switch_module.Switch.start_route_helper([], script)
            switch = switch_module.Switch(docker=FakeDocker(), helper=lambda *_: None)
            with self.assertRaisesRegex(switch_module.SwitchError, 'simulated route error'):
                switch.run_route_helper({'attach': process}, 'attach', [])
            self.assertIsNotNone(process.poll())
            waiting = switch_module.Switch.start_route_helper([], script)
            switch_module.Switch.cancel_route_helper(waiting)
            self.assertIsNotNone(waiting.poll())

    def test_expired_prewarm_falls_back_without_repeating_a_sent_signal(self):
        with tempfile.TemporaryDirectory() as directory:
            script = pathlib.Path(directory) / 'helper.py'
            script.write_text("import sys,time\nprint('QAAP_ROUTE_ARMED', flush=True)\ntime.sleep(.1)\n")
            process = switch_module.Switch.start_route_helper([], script)
            fallback = []
            switch = switch_module.Switch(docker=FakeDocker(), helper=lambda *_args: fallback.append(_args))
            process.wait(timeout=2)
            switch.run_route_helper({'attach': process}, 'attach', ['attach'])
            self.assertEqual(len(fallback), 1)
            self.assertIsNotNone(process.poll())

    def test_prewarmed_helper_timeout_after_go_reaps_without_fallback(self):
        with tempfile.TemporaryDirectory() as directory:
            script = pathlib.Path(directory) / 'helper.py'
            script.write_text("import sys,time\nprint('QAAP_ROUTE_ARMED', flush=True)\nsys.stdin.readline()\ntime.sleep(30)\n")
            process = switch_module.Switch.start_route_helper([], script)
            fallback = []
            switch = switch_module.Switch(docker=FakeDocker(), helper=lambda *_args: fallback.append(_args))
            with self.assertRaisesRegex(switch_module.SwitchError, 'timed out after 0.05 seconds'):
                switch.run_route_helper({'attach': process}, 'attach', ['attach'], timeout=0.05)
            self.assertIsNotNone(process.poll())
            self.assertEqual(fallback, [])


class DetachedCommitTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup)
        self.journal = pathlib.Path(self.tmp.name) / 'j.json'

    def spawn_parent(self, **env):
        import os, subprocess, sys
        return subprocess.Popen([sys.executable, '-c', PARENT, str(SOURCE), WORKER, str(self.journal)],
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env={**os.environ, **env}, **env.pop('_kw', {}))

    def test_caller_returns_the_workers_status_and_streams_its_log(self):
        proc = self.spawn_parent(WORKER_CODE='0'); out, err = proc.communicate(timeout=20)
        self.assertEqual(proc.returncode, 0, err); self.assertIn('worker-finished', out)
        proc = self.spawn_parent(WORKER_CODE='1', WORKER_SLEEP='0.1'); proc.communicate(timeout=20)
        self.assertEqual(proc.returncode, 1)

    def test_worker_survives_the_caller_being_killed_and_runs_in_its_own_session(self):
        import os, signal, time
        proc = self.spawn_parent(WORKER_SLEEP='1.0')
        log = self.journal.with_name(self.journal.name + '.log'); result = self.journal.with_name(self.journal.name + '.result')
        deadline = time.time() + 10
        while time.time() < deadline and not (log.exists() and 'worker-started' in log.read_text()): time.sleep(0.05)
        sid = int(log.read_text().split('sid=')[1].split()[0])
        self.assertNotEqual(sid, os.getsid(proc.pid)); self.assertNotEqual(sid, os.getsid(0))
        os.kill(proc.pid, signal.SIGKILL); proc.wait(timeout=5)
        self.assertFalse(result.exists())
        deadline = time.time() + 10
        while time.time() < deadline and not result.exists(): time.sleep(0.05)
        self.assertEqual(result.read_text().strip(), '0')
        self.assertIn('worker-finished', log.read_text())

    def test_worker_keeps_the_host_lock_after_the_caller_dies(self):
        import fcntl, os, signal, time
        lock = pathlib.Path(self.tmp.name) / 'host.lock'
        fd = os.open(lock, os.O_RDWR | os.O_CREAT, 0o600); fcntl.flock(fd, fcntl.LOCK_EX)
        import subprocess, sys
        proc = subprocess.Popen([sys.executable, '-c', PARENT, str(SOURCE), WORKER, str(self.journal)], pass_fds=(fd,),
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                env={**os.environ, 'QAAP_PREWARM_LOCK_FD': str(fd), 'WORKER_SLEEP': '1.2'})
        log = self.journal.with_name(self.journal.name + '.log'); result = self.journal.with_name(self.journal.name + '.result')
        deadline = time.time() + 10
        while time.time() < deadline and not (log.exists() and 'worker-started' in log.read_text()): time.sleep(0.05)
        os.close(fd)  # the caller's own copy goes away with the caller
        os.kill(proc.pid, signal.SIGKILL); proc.wait(timeout=5)
        probe = os.open(lock, os.O_RDWR)
        self.addCleanup(os.close, probe)
        with self.assertRaises(BlockingIOError): fcntl.flock(probe, fcntl.LOCK_EX | fcntl.LOCK_NB)  # worker still holds it
        deadline = time.time() + 10
        while time.time() < deadline and not result.exists(): time.sleep(0.05)
        time.sleep(0.3)
        fcntl.flock(probe, fcntl.LOCK_EX | fcntl.LOCK_NB)  # released once the worker exits

    def test_worker_dying_without_a_result_is_reported_as_failure(self):
        import os, subprocess, sys
        crash = 'import sys; sys.exit(3)'
        parent = PARENT.replace('sys.argv[2], str(journal)', 'sys.argv[2], str(journal)')
        proc = subprocess.run([sys.executable, '-c', parent, str(SOURCE), crash, str(self.journal)], capture_output=True, text=True, timeout=20)
        self.assertEqual(proc.returncode, 1); self.assertIn('died without a result', proc.stderr)

    def test_worker_entrypoint_records_the_commit_exit_status(self):
        harness = Harness(); result = pathlib.Path(self.tmp.name) / 'result'
        harness.switch.commit = lambda path: (_ for _ in ()).throw(switch_module.SwitchError('boom'))
        self.assertEqual(harness.switch.worker(self.journal, result), 1); self.assertEqual(result.read_text().strip(), '1')
        harness.switch.commit = lambda path: None
        self.assertEqual(harness.switch.worker(self.journal, result), 0); self.assertEqual(result.read_text().strip(), '0')


class LocalProbeVerdictTest(unittest.TestCase):
    """finish_local_probe against python stand-ins for the docker exec client; no docker, no node."""
    def spawn(self, body):
        import sys
        script = "import sys, time\nprint('QAAP_PROBE_ARMED', flush=True)\nsys.stdin.readline()\n" + body
        process = subprocess.Popen([sys.executable, '-I', '-c', script], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                   stderr=subprocess.PIPE, text=True, close_fds=True, start_new_session=True)
        self.addCleanup(switch_module.Docker.cancel_local_probe, process)
        self.assertEqual(process.stdout.readline(), 'QAAP_PROBE_ARMED\n')
        return process

    @staticmethod
    def docker():
        return switch_module.Docker(engine=object())

    @staticmethod
    def wait_exited(process, seconds=5):
        deadline = time.monotonic() + seconds
        while process.poll() is None and time.monotonic() < deadline:
            time.sleep(0.02)
        return process.poll()

    def test_result_zero_returns_promptly_and_reaps_in_background(self):
        process = self.spawn("print('QAAP_PROBE_RESULT 0', flush=True)\ntime.sleep(8)\n")
        started = time.monotonic()
        self.docker().finish_local_probe(process, 5)
        self.assertLess(time.monotonic() - started, 1.0)
        self.assertIsNotNone(self.wait_exited(process), 'probe process was not reaped')
        started = time.monotonic()
        self.docker().cancel_local_probe(process)  # caller's finally: must be a no-op after success
        self.assertLess(time.monotonic() - started, 0.5)

    def test_result_three_raises_mismatch_and_reaps_synchronously(self):
        process = self.spawn("print('QAAP_PROBE_RESULT 3', flush=True)\ntime.sleep(8)\n")
        with self.assertRaisesRegex(switch_module.SwitchError, 'local serving build SHA mismatch'):
            self.docker().finish_local_probe(process, 5)
        self.assertIsNotNone(process.poll())

    def test_no_result_line_exit_zero_falls_back_to_success(self):
        process = self.spawn('')
        self.docker().finish_local_probe(process, 5)
        self.assertEqual(process.returncode, 0)

    def test_no_result_line_exit_one_fails(self):
        process = self.spawn('sys.exit(1)\n')
        with self.assertRaisesRegex(switch_module.SwitchError, 'prewarmed local readiness probe failed'):
            self.docker().finish_local_probe(process, 5)

    def test_deadline_without_result_fails_and_kills_the_process(self):
        process = self.spawn('time.sleep(30)\n')
        started = time.monotonic()
        with self.assertRaisesRegex(switch_module.SwitchError, 'prewarmed local readiness probe failed'):
            self.docker().finish_local_probe(process, 1)
        self.assertLess(time.monotonic() - started, 5)
        self.assertIsNotNone(process.poll())

    def test_ignores_few_unrelated_lines_before_the_verdict(self):
        process = self.spawn("print('warming', flush=True)\nprint('QAAP_PROBE_RESULT 0', flush=True)\ntime.sleep(8)\n")
        self.docker().finish_local_probe(process, 5)

    def test_output_flood_without_verdict_fails(self):
        process = self.spawn("for _ in range(100): print('noise', flush=True)\n"
                             "print('QAAP_PROBE_RESULT 0', flush=True)\ntime.sleep(8)\n")
        with self.assertRaisesRegex(switch_module.SwitchError, 'prewarmed local readiness probe failed'):
            self.docker().finish_local_probe(process, 5)
        self.assertIsNotNone(process.poll())


if __name__ == '__main__': unittest.main()
