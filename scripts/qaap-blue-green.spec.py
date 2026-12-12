#!/usr/bin/env python3
"""Focused regression coverage for the Blue-Green candidate environment."""

import importlib.util
import json
import os
import pathlib
import tempfile
import unittest
from unittest import mock


SCRIPT = pathlib.Path(__file__).with_name('qaap-blue-green.py')
SPEC = importlib.util.spec_from_file_location('qaap_blue_green', SCRIPT)
assert SPEC is not None and SPEC.loader is not None
qaap_blue_green = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(qaap_blue_green)


class CandidateEnvironmentTest(unittest.TestCase):
    def test_rehearsal_flag_supplies_only_inert_oauth_configuration(self) -> None:
        self.assertEqual(qaap_blue_green.rehearsal_oauth_args({'QAAP_BG_REHEARSAL': '1'}), [
            '--env', 'QAAP_GITHUB_CLIENT_ID=qaap-blue-green-smoke',
            '--env', 'QAAP_GITHUB_CLIENT_SECRET=not-a-real-secret',
            '--env', 'QAAP_OAUTH_PUBLIC_URL=http://127.0.0.1:4874',
        ])

    def test_production_candidate_gets_no_rehearsal_credentials(self) -> None:
        self.assertEqual(qaap_blue_green.rehearsal_oauth_args({
            'QAAP_GITHUB_CLIENT_ID': 'production-client',
            'QAAP_GITHUB_CLIENT_SECRET': 'production-secret',
            'QAAP_OAUTH_PUBLIC_URL': 'https://qaap.example',
        }), [])

    def test_drain_evidence_requires_complete_integer_counts(self) -> None:
        self.assertTrue(qaap_blue_green.empty_drain_evidence({
            'ready': True, 'frontendConnections': 0, 'activeTurns': 0,
            'activeConnections': 0, 'activeRequests': 0, 'build': 'old-version',
            'turnCoverage': 'complete', 'retirementAuthorized': True,
        }, 'old-version'))
        for incomplete in (
            None, {}, {'ready': False, 'frontendConnections': 0, 'activeTurns': 0},
            {'ready': True, 'frontendConnections': 0},
            {'ready': True, 'frontendConnections': False, 'activeTurns': 0},
            {'ready': True, 'frontendConnections': 1, 'activeTurns': 0},
            {'ready': True, 'frontendConnections': 0, 'activeTurns': 1},
        ):
            self.assertFalse(qaap_blue_green.empty_drain_evidence(incomplete), repr(incomplete))

    def test_command_timeout_is_fail_closed(self) -> None:
        with mock.patch.object(qaap_blue_green.subprocess, 'run', side_effect=qaap_blue_green.subprocess.TimeoutExpired('docker', 5)):
            with self.assertRaisesRegex(qaap_blue_green.DeployError, 'command timed out'):
                qaap_blue_green.run('docker', 'exec', 'candidate', 'node', '-e', 'probe', timeout=5)


class CandidateRetirementTest(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.root = pathlib.Path(self.temp.name)
        self.state = self.root / 'transaction.json'
        self.caddyfile = self.root / 'Caddyfile'
        self.caddyfile.write_text('reverse_proxy candidate:4874 {\n}')
        self.journal = {
            'phase': 'committed', 'previous_upstream': 'old-candidate:4874',
            'candidate_upstream': 'candidate:4874', 'container': 'candidate',
        }
        self.state.write_text(json.dumps(self.journal))
        self.env = mock.patch.dict(os.environ, {
            'QAAP_BG_STATE_FILE': str(self.state),
            'QAAP_BG_CADDYFILE': str(self.caddyfile),
            'QAAP_BG_CADDY_CONTAINER': 'test-caddy',
            'QAAP_BG_RETIRE_CONTAINER': 'old-candidate',
            'QAAP_BG_RETIRE_VERSION': 'old-version',
            'QAAP_BG_RETIRE_NETWORK': 'old-net',
            'QAAP_BG_DRAIN_TIMEOUT_SECONDS': '2',
        })
        self.env.start()

    def tearDown(self) -> None:
        self.env.stop()
        self.temp.cleanup()

    @staticmethod
    def docker_container(running: bool = True) -> str:
        return json.dumps([{
            'Config': {'Labels': {
                'com.qaap.blue-green.candidate': 'true',
                'com.qaap.blue-green.version': 'old-version',
            }},
            'State': {'Running': running},
            'NetworkSettings': {'Networks': {'old-net': {}}},
        }])

    def run_with_evidence(self, samples: list[dict[str, object]]) -> list[tuple[str, ...]]:
        calls: list[tuple[str, ...]] = []
        evidence = iter(samples)
        inspect_count = 0
        network_inspect_count = 0

        def fake_run(*args: str, **_kwargs: object) -> str:
            nonlocal inspect_count, network_inspect_count
            calls.append(args)
            if args[:2] == ('docker', 'inspect'):
                inspect_count += 1
                return self.docker_container(inspect_count == 1)
            if args[:3] == ('docker', 'network', 'inspect'):
                network_inspect_count += 1
                attached = {'old': {'Name': 'old-candidate'}, 'caddy': {'Name': 'test-caddy'}} if network_inspect_count == 1 else {'caddy': {'Name': 'test-caddy'}}
                return json.dumps([{'Labels': {'com.qaap.blue-green.network': 'true'}, 'Containers': attached}])
            if args[:2] == ('docker', 'exec'):
                return json.dumps(next(evidence, samples[-1]))
            return ''

        with mock.patch.object(qaap_blue_green, 'run', side_effect=fake_run), \
                mock.patch.object(qaap_blue_green.time, 'sleep'), \
                mock.patch.object(qaap_blue_green.time, 'monotonic', side_effect=[0, 0, 0, 0, 0, 2]):
            qaap_blue_green.retire_committed_candidate()
        return calls

    def test_zero_counts_without_admission_authorization_never_stops_candidate(self) -> None:
        empty = {'ready': True, 'frontendConnections': 0, 'activeTurns': 0, 'turnCoverage': 'observed', 'retirementAuthorized': False}
        with self.assertRaisesRegex(qaap_blue_green.DeployError, 'timed out'):
            self.run_with_evidence([empty])
        self.assertEqual(json.loads(self.state.read_text())['phase'], 'committed')

    def test_final_recheck_catches_new_session_and_keeps_candidate(self) -> None:
        empty = self.empty_status()
        busy = {**empty, 'frontendConnections': 1}
        calls: list[tuple[str, ...]] = []

        evidence = iter([empty, empty, busy])

        def fake_run(*args: str, **_kwargs: object) -> str:
            calls.append(args)
            if args[:2] == ('docker', 'inspect'):
                return self.docker_container()
            if args[:3] == ('docker', 'network', 'inspect'):
                return json.dumps([{'Labels': {'com.qaap.blue-green.network': 'true'},
                                    'Containers': {'old': {'Name': 'old-candidate'}, 'caddy': {'Name': 'test-caddy'}}}])
            if args[:2] == ('docker', 'exec'):
                return json.dumps(next(evidence))
            return ''

        with mock.patch.object(qaap_blue_green, 'run', side_effect=fake_run), \
                mock.patch.object(qaap_blue_green.time, 'sleep'):
            with self.assertRaises(qaap_blue_green.DeployError):
                qaap_blue_green.retire_committed_candidate()
        self.assertFalse(any(call[1] == 'stop' for call in calls if len(call) > 1))
        self.assertEqual(json.loads(self.state.read_text())['phase'], 'committed')

    @staticmethod
    def empty_status() -> dict[str, object]:
        return {
            'ready': True, 'frontendConnections': 0, 'activeTurns': 0,
            'activeConnections': 0, 'activeRequests': 0, 'build': 'old-version',
            'turnCoverage': 'complete', 'retirementAuthorized': True,
        }

    def test_complete_zero_evidence_gracefully_stops_and_removes_candidate(self) -> None:
        calls = self.run_with_evidence([self.empty_status(), self.empty_status(), self.empty_status()])
        operations = [call[1] for call in calls if len(call) > 1]
        self.assertIn('stop', operations)
        self.assertIn('rm', operations)
        journal = json.loads(self.state.read_text())
        self.assertEqual(journal['phase'], 'retired')
        self.assertTrue(qaap_blue_green.empty_drain_evidence(journal['drain_evidence'], 'old-version'))
        self.assertEqual(journal['drain_evidence']['samples'], 3)

    def test_wrong_target_identity_fails_before_docker_mutation(self) -> None:
        os.environ['QAAP_BG_RETIRE_CONTAINER'] = 'candidate'
        with mock.patch.object(qaap_blue_green, 'run') as docker:
            with self.assertRaises(qaap_blue_green.DeployError):
                qaap_blue_green.retire_committed_candidate()
        docker.assert_not_called()

    def test_timeout_keeps_container_and_network(self) -> None:
        calls: list[tuple[str, ...]] = []

        def fake_run(*args: str, **_kwargs: object) -> str:
            calls.append(args)
            if args[:2] == ('docker', 'inspect'):
                return self.docker_container()
            if args[:3] == ('docker', 'network', 'inspect'):
                return json.dumps([{'Labels': {'com.qaap.blue-green.network': 'true'},
                                    'Containers': {'old': {'Name': 'old-candidate'}, 'caddy': {'Name': 'test-caddy'}}}])
            if args[:2] == ('docker', 'exec'):
                return json.dumps({'ready': True, 'frontendConnections': 2, 'activeTurns': 0, 'turnCoverage': 'unknown', 'retirementAuthorized': False})
            return ''

        with mock.patch.object(qaap_blue_green, 'run', side_effect=fake_run), \
                mock.patch.object(qaap_blue_green.time, 'sleep'), \
                mock.patch.object(qaap_blue_green.time, 'monotonic', side_effect=[0, 0, 0, 2]):
            with self.assertRaisesRegex(qaap_blue_green.DeployError, 'timed out'):
                qaap_blue_green.retire_committed_candidate()
        self.assertFalse(any(call[1] in ('stop', 'rm', 'disconnect') for call in calls if len(call) > 1))
        self.assertEqual(json.loads(self.state.read_text())['phase'], 'committed')

    def test_idempotent_retry_accepts_only_confirmed_missing_container(self) -> None:
        self.journal.update({'phase': 'retired', 'retired_container': 'old-candidate'})
        self.state.write_text(json.dumps(self.journal))

        def missing(*_args: str, **_kwargs: object) -> str:
            raise qaap_blue_green.DeployError('command failed: Error: No such object: old-candidate')

        with mock.patch.object(qaap_blue_green, 'run', side_effect=missing):
            self.assertEqual(qaap_blue_green.retire_committed_candidate(), 0)


if __name__ == '__main__':
    unittest.main()
