"""Deterministic orchestration tests; Docker and both CLI helpers are mocked."""
import importlib.util
import json
import pathlib
import tempfile
import unittest
from datetime import datetime, timezone

SOURCE = pathlib.Path(__file__).with_name('qaap-prewarm-switch.py')
SPEC = importlib.util.spec_from_file_location('prewarm_switch', SOURCE)
switch_module = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(switch_module)

IDS = {'active': 'a' * 64, 'candidate': 'b' * 64, 'caddy': 'c' * 64, 'network_id': 'd' * 64}
OLD = '1' * 12
NEW = '2' * 12


class FakeDocker:
    def __init__(self):
        self.calls = []
        self.rows = {IDS['active']: self.row(IDS['active'], 'theia', True, 'always'),
                     IDS['candidate']: self.row(IDS['candidate'], 'theia-green', False, 'no'),
                     IDS['caddy']: self.row(IDS['caddy'], 'caddy', True, 'unless-stopped')}
        self.net = {'Id': IDS['network_id'], 'Labels': {'com.docker.compose.project': 'prod'}}

    @staticmethod
    def row(cid, service, running, restart):
        return {'Id': cid, 'Config': {'Labels': {'com.docker.compose.project': 'prod', 'com.docker.compose.service': service},
                'Env': ['PORT=3000', 'QAAP_WRITER_LOCK_TIMEOUT_SEC=300']},
                'HostConfig': {'RestartPolicy': {'Name': restart, 'MaximumRetryCount': 0}},
                'State': {'Running': running, 'Status': 'running' if running else 'created', 'ExitCode': 0, 'OOMKilled': False,
                          'StartedAt': datetime.now(timezone.utc).isoformat()}}

    def inspect(self, cid): return self.rows[cid]
    def network(self, name): return self.net
    def local_ready(self, cid, port, sha, timeout):
        self.calls.append(('local-ready', cid, port, sha))
        if getattr(self, 'refuse_once', False):
            self.refuse_once = False
            raise switch_module.SwitchError('ECONNREFUSED')
        if cid == IDS['candidate'] and sha == NEW and not self.rows[cid]['State']['Running']:
            raise switch_module.SwitchError('not ready')

    def drain(self, cid, port, method, path, body=None):
        self.calls.append(('drain', cid, port, method, path, body))
        response = getattr(self, 'drain_response', None)
        if response is None:
            response = {'busy': False, 'runningTasks': 0,
                        'draining': not (body and body.get('draining') is False)}
        if callable(response): response = response(method, path, body)
        return response

    def run(self, *args):
        self.calls.append(args); self.events.append(('docker', args))
        if args[0] == 'start': self.set_running(args[1], True)
        if args[0] == 'stop': self.set_running(args[-1], False)
        return ''

    def set_running(self, cid, yes):
        self.rows[cid]['State'].update(Running=yes, Status='running' if yes else 'exited')


class Harness:
    def __init__(self):
        self.docker = FakeDocker(); self.fail = None; self.steps = []; self.events = []; self.now = 0
        self.docker.events = self.events
        def helper(script, *args):
            self.steps.append((script.name, *args))
            self.events.append(('helper', script.name, args))
            if self.fail == (script.name, args[0]): raise switch_module.SwitchError('mock helper failure')
            if script.name.endswith('route.py') and args[0] == 'attach':
                if self.docker.rows[IDS['active']]['State']['Running']: raise switch_module.SwitchError('A still running')
                self.docker.rows[IDS['candidate']]['attached'] = True
            if script.name.endswith('route.py') and args[0] == 'rollback':
                self.docker.rows[IDS['active']]['attached'] = True
                self.docker.set_running(IDS['active'], True)
        self.switch = switch_module.Switch(self.docker, helper, self.clock)
    def clock(self): self.now += 1_000_000_000; return self.now

    def config(self, path):
        self.docker.net['Name'] = 'prod_default'
        return {'active': IDS['active'], 'candidate': IDS['candidate'], 'caddy': IDS['caddy'],
                'network': 'prod_default', 'network_id': IDS['network_id'], 'project': 'prod',
                'old_sha': OLD, 'new_sha': NEW, 'url': 'https://qaap.example/health',
                'journal': str(path), 'timeout': 3}


class SwitchTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup)
        self.path = pathlib.Path(self.tmp.name) / 'journal.json'; self.h = Harness()

    def prepare(self): self.h.switch.prepare(self.h.config(self.path))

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
        self.assertFalse(self.h.docker.inspect(IDS['candidate'])['State']['Running'])
        self.assertTrue(self.h.docker.inspect(IDS['active'])['State']['Running'])
        self.assertEqual(self.h.switch.read(self.path)['phase'], 'aborted')
        stop_b = self.h.docker.calls.index(('stop', '--time', '10', IDS['candidate']))
        self.assertLess(stop_b, next(i for i, step in enumerate(self.h.steps) if step[1] == 'rollback'))

    def test_abort_before_commit_stops_candidate_then_restores_active(self):
        self.prepare(); self.h.switch.public_ready = lambda url, sha, timeout=20: None; self.h.switch.rollback(self.path)
        self.assertTrue(self.h.docker.inspect(IDS['active'])['State']['Running'])
        self.assertFalse(self.h.docker.inspect(IDS['candidate'])['State']['Running'])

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

    def test_readiness_retries_connection_refused(self):
        self.prepare(); self.h.docker.refuse_once = True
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
        self.h.docker.drain_response = lambda method, path, body: (
            {'busy': False, 'runningTasks': 0, 'draining': False}
            if body and body.get('draining') is False
            else {'busy': True, 'runningTasks': 1, 'draining': True}
        )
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
        def terminate_candidate(method, path, body):
            if body and body.get('draining') is False:
                return {'busy': False, 'runningTasks': 0, 'draining': False}
            self.h.docker.set_running(IDS['candidate'], False)
            return {'busy': True, 'runningTasks': 1, 'draining': True}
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
            if args[2:5] == ('POST', 'drain', {'draining': False}) and failures['count'] == 0:
                failures['count'] += 1
                raise switch_module.SwitchError('ECONNREFUSED')
            return original(*args, **kwargs)
        self.h.docker.drain = delayed
        self.h.docker.drain_response = lambda method, path, body: (
            {'busy': True, 'runningTasks': 1, 'draining': True}
            if body and body.get('draining') is True else
            {'busy': False, 'runningTasks': 0, 'draining': False}
        )
        with self.assertRaises(switch_module.SwitchError): self.h.switch.commit(self.path)
        self.assertEqual(failures['count'], 1)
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
        self.assertEqual(captured['budget'], 900 if self._drain_limit_at_least(900) else 285)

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
        self.assertFalse(any(call[0] == 'drain' for call in self.h.docker.calls))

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


if __name__ == '__main__': unittest.main()
