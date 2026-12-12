#!/usr/bin/env python3
"""Deterministic setup and validation checks for the Docker real-writer rehearsal."""
import importlib.util
import json
import os
import pathlib
import sqlite3
import subprocess
import tempfile
import unittest
from unittest import mock

SCRIPT = pathlib.Path(__file__).with_name('qaap-blue-green-real-writer-rehearsal.py')
with mock.patch.dict(os.environ, {'QAAP_BG_IMAGE': 'test-image', 'QAAP_BG_WRITER_SUFFIX': 'test123'}):
    SPEC = importlib.util.spec_from_file_location('qaap_real_writer_rehearsal', SCRIPT)
    rehearsal = importlib.util.module_from_spec(SPEC)
    SPEC.loader.exec_module(rehearsal)


class RehearsalSetupTest(unittest.TestCase):
    def test_graceful_stop_accepts_backend_sigterm_exit_one_with_ordered_clean_markers(self):
        state = {'Status': 'exited', 'Running': False, 'StartedAt': 'start', 'FinishedAt': 'finish',
                 'OOMKilled': False, 'Error': '', 'ExitCode': 1}
        logs = ('>>> Stopping backend contributions...\n'
                '<<< All backend contributions have been stopped.\n')
        self.assertEqual(rehearsal.validate_graceful_writer_stop(state, logs, True),
                         (True, 'graceful SIGTERM shutdown verified'))

    def test_graceful_stop_fails_closed_for_crash_oom_timeout_cleanup_and_missing_evidence(self):
        state = {'Status': 'exited', 'Running': False, 'StartedAt': 'start', 'FinishedAt': 'finish',
                 'OOMKilled': False, 'Error': '', 'ExitCode': 1}
        clean = ('>>> Stopping backend contributions...\n'
                 '<<< All backend contributions have been stopped.\n')
        cases = (
            ({**state, 'ExitCode': 137}, clean, True),
            ({**state, 'OOMKilled': True}, clean, True),
            (state, clean + 'Backend contributions cleanup failed: timed out\n', True),
            (state, clean + 'Stopping backend contributions timed out after 30000ms\n', True),
            (state, clean + 'Could not stop contribution\n', True),
            (state, clean + 'Backend root container cleanup failed: unbind failed\n', True),
            (state, '>>> Stopping backend contributions...\n', True),
            (state, clean, False),
            ({**state, 'Error': 'runtime error'}, clean, True),
            ({key: value for key, value in state.items() if key != 'Error'}, clean, True),
            ({**state, 'ExitCode': 0}, clean, True),
        )
        for candidate_state, logs, requested in cases:
            with self.subTest(candidate_state=candidate_state, logs=logs, requested=requested):
                valid, _ = rehearsal.validate_graceful_writer_stop(candidate_state, logs, requested)
                self.assertFalse(valid)

    def test_graceful_stop_requires_complete_log_capture_for_both_streams(self):
        source = SCRIPT.read_text()
        self.assertIn("['docker', 'logs', container]", source)
        self.assertIn("result.returncode != 0", source)
        self.assertIn("result.stdout + '\\n' + result.stderr", source)
        self.assertIn('stop_writer(A)', source)
        self.assertIn('stop_writer(B)', source)

    def test_inspect_not_found_is_distinguished_from_daemon_failure_even_with_empty_array_stdout(self):
        missing = mock.Mock(returncode=1, stdout='[]\n', stderr='Error: No such volume: isolated')
        with mock.patch.object(rehearsal.subprocess, 'run', return_value=missing):
            self.assertFalse(rehearsal.resource_exists('volume', 'isolated'))
        daemon = mock.Mock(returncode=1, stdout='[]\n', stderr='Cannot connect to the Docker daemon')
        with mock.patch.object(rehearsal.subprocess, 'run', return_value=daemon):
            with self.assertRaisesRegex(RuntimeError, 'unexpectedly'):
                rehearsal.resource_exists('volume', 'isolated')

    def test_inspect_success_means_existing_even_when_output_is_empty(self):
        result = mock.Mock(returncode=0, stdout='[]\n', stderr='')
        with mock.patch.object(rehearsal.subprocess, 'run', return_value=result):
            self.assertTrue(rehearsal.resource_exists('network', 'isolated'))

    def test_create_response_contract_requires_nonempty_id_and_201(self):
        self.assertTrue(rehearsal.valid_created_conversation({'status': 201, 'data': {'id': 'c1'}}))
        for response in ({'status': 200, 'data': {'id': 'c1'}}, {'status': 201, 'data': {'id': ''}},
                         {'status': 201, 'data': {}}):
            self.assertFalse(rehearsal.valid_created_conversation(response))

    def test_read_only_sqlite_probe_requires_exact_namespace_row_and_message(self):
        with tempfile.TemporaryDirectory() as directory:
            database_path = pathlib.Path(directory) / 'state.sqlite'
            with sqlite3.connect(database_path) as database:
                database.execute('CREATE TABLE qaap_kv (namespace TEXT, key TEXT, value TEXT)')
                conversation = {
                    'id': 'conversation-1', 'title': rehearsal.FIRST_TURN_TITLE,
                    'messages': [
                        {'id': 'message-1', 'role': 'user', 'clientMessageId': rehearsal.MESSAGE_ID,
                         'content': rehearsal.MESSAGE_CONTENT, 'turnVerdict': {'taskState': 'completed'}},
                        {'id': 'message-2', 'role': 'agent', 'content': rehearsal.MESSAGE_REPLY},
                    ],
                }
                database.execute('INSERT INTO qaap_kv VALUES (?, ?, ?)',
                                 ('agent-conversations.v2', 'conv:conversation-1', json.dumps(conversation)))
                database.execute('INSERT INTO qaap_kv VALUES (?, ?, ?)',
                                 ('agent-conversations', 'conversation-1', '{}'))
            evidence = rehearsal.read_sqlite_conversation_evidence(str(database_path), 'conversation-1')
            self.assertTrue(rehearsal.valid_sqlite_conversation_evidence(evidence, 'conversation-1'))
            self.assertFalse(rehearsal.valid_sqlite_conversation_evidence(evidence, 'another-id'))
            altered = dict(evidence, conversation={**evidence['conversation'], 'title': 'wrong'})
            self.assertFalse(rehearsal.valid_sqlite_conversation_evidence(altered, 'conversation-1'))
            missing_message = dict(evidence, conversation={**evidence['conversation'], 'messages': []})
            self.assertFalse(rehearsal.valid_sqlite_conversation_evidence(missing_message, 'conversation-1'))

    def test_sqlite_probe_uses_prefixed_row_key_and_rejects_duplicate_turn_messages(self):
        source = SCRIPT.read_text()
        self.assertIn("(f'conv:{conversation_id}',)", source)
        self.assertIn(".all('conv:'+id)", source)
        evidence = {'matchingRows': 1, 'conversation': {
            'id': 'c1', 'title': rehearsal.FIRST_TURN_TITLE,
            'messages': [
                {'role': 'user', 'clientMessageId': rehearsal.MESSAGE_ID, 'content': rehearsal.MESSAGE_CONTENT,
                 'turnVerdict': {'taskState': 'completed'}},
                {'role': 'agent', 'content': rehearsal.MESSAGE_REPLY},
                {'role': 'agent', 'content': rehearsal.MESSAGE_REPLY},
            ],
        }}
        self.assertFalse(rehearsal.valid_sqlite_conversation_evidence(evidence, 'c1'))

    def test_api_turn_evidence_requires_derived_title_and_completed_verdict(self):
        response = {'status': 200, 'data': {
            'id': 'c1', 'title': rehearsal.FIRST_TURN_TITLE, 'status': 'idle',
            'messages': [
                {'role': 'user', 'clientMessageId': rehearsal.MESSAGE_ID,
                 'content': rehearsal.MESSAGE_CONTENT, 'turnVerdict': {'taskState': 'completed'}},
                {'role': 'agent', 'content': rehearsal.MESSAGE_REPLY},
            ],
        }}
        self.assertTrue(rehearsal.valid_api_turn_evidence(response, 'c1'))
        old_title = json.loads(json.dumps(response))
        old_title['data']['title'] = rehearsal.CONVERSATION_TITLE
        self.assertFalse(rehearsal.valid_api_turn_evidence(old_title, 'c1'))
        wrong_verdict = json.loads(json.dumps(response))
        wrong_verdict['data']['messages'][0]['turnVerdict']['taskState'] = 'failed'
        self.assertFalse(rehearsal.valid_api_turn_evidence(wrong_verdict, 'c1'))

    def test_handoff_metrics_use_simulated_monotonic_marks_and_report_observed_bounds(self):
        with mock.patch.object(rehearsal.time, 'monotonic', side_effect=[10.0, 10.4, 12.25]):
            last_get = rehearsal.time.monotonic()
            stop_started = rehearsal.time.monotonic()
            first_get = rehearsal.time.monotonic()
        metric = rehearsal.handoff_metrics('A-to-B', last_get, stop_started, first_get)
        self.assertIn('handoff=A-to-B valid_get_interval_ms=2250.0', metric)
        self.assertIn('stop_requested_to_first_valid_get_ms=1850.0', metric)
        self.assertIn('python_time.monotonic', metric)
        self.assertIn('observed_upper_bound', metric)

    def test_rehearsal_cwd_is_a_repository_accepted_by_the_compiled_production_guard(self):
        root_cwd = '/workspace/repos/users/_dev/qaap-bg-rehearsal-test123'
        repository_cwd = root_cwd + '/repo'
        guard = pathlib.Path(__file__).parents[1] / 'packages/qaap-adapters/lib/common/qaap-workspace-container-path.js'
        script = (
            "const g=require(process.argv[1]);"
            "const paths=JSON.parse(process.argv[2]);"
            "process.stdout.write(JSON.stringify(paths.map(cwd=>g.isQaapWorkspaceContainerPath(cwd))))"
        )
        result = subprocess.run(
            ['node', '-e', script, str(guard), json.dumps([root_cwd, repository_cwd])],
            cwd=pathlib.Path(__file__).parents[1], text=True, capture_output=True, check=True,
        )
        self.assertEqual(json.loads(result.stdout), [True, False])
        self.assertEqual(rehearsal.REPO, repository_cwd)

    def test_api_create_uses_verified_repository_cwd(self):
        source = SCRIPT.read_text()
        self.assertIn("'cwd': REPO, 'agent': 'shell'", source)
        self.assertIn('ensure_workspace_cwd(A)', source)
        self.assertIn('ensure_workspace_cwd(B)', source)
        self.assertIn("/qaap-bg-rehearsal-{os.environ[\"QAAP_BG_WRITER_SUFFIX\"]}/repo'", source)

    def test_sqlite_evidence_rejects_old_title_or_noncompleted_verdict(self):
        evidence = {'matchingRows': 1, 'conversation': {
            'id': 'c1', 'title': rehearsal.FIRST_TURN_TITLE,
            'messages': [
                {'role': 'user', 'clientMessageId': rehearsal.MESSAGE_ID,
                 'content': rehearsal.MESSAGE_CONTENT, 'turnVerdict': {'taskState': 'completed'}},
                {'role': 'agent', 'content': rehearsal.MESSAGE_REPLY},
            ],
        }}
        self.assertTrue(rehearsal.valid_sqlite_conversation_evidence(evidence, 'c1'))
        old_title = dict(evidence, conversation={**evidence['conversation'], 'title': rehearsal.CONVERSATION_TITLE})
        self.assertFalse(rehearsal.valid_sqlite_conversation_evidence(old_title, 'c1'))
        wrong_verdict = json.loads(json.dumps(evidence))
        wrong_verdict['conversation']['messages'][0]['turnVerdict']['taskState'] = 'failed'
        self.assertFalse(rehearsal.valid_sqlite_conversation_evidence(wrong_verdict, 'c1'))

    def test_setup_pins_database_to_real_resolver_and_persistent_local_volume(self):
        source = SCRIPT.read_text()
        self.assertIn('resolveQaapSqlitePath', source)
        self.assertIn("'@theia/qaap-persistence/lib/node/qaap-sqlite-store'", source)
        self.assertIn("'--user', '1000:1000'", source)
        self.assertIn("'--tmpfs', '/workspace:rw,nosuid,nodev,size=512m", source)
        self.assertIn("docker('volume', 'create', '--driver', 'local'", source)
        self.assertEqual(source.count("docker('run', '--rm'"), 3)
        self.assertIn("'agent-conversations.v2'", source)
        self.assertIn("'clientMessageId': MESSAGE_ID", source)
        self.assertIn("'PATCH', {'title': UPDATED_TITLE}", source)
        self.assertNotIn('store.set(p.id,conversation)', source)
        self.assertIn("host.get('Tmpfs')", source)
        self.assertIn("ensure_workspace_cwd(B)", source)
        self.assertIn("e.code==='ECONNREFUSED'?0:4", source)

    def test_cleanup_requires_creation_and_exact_owner_label(self):
        self.assertIn("labels.get(RESOURCE_LABEL) == SUFFIX", SCRIPT.read_text())
        with mock.patch.object(rehearsal, 'resource_exists', return_value=True), \
                mock.patch.object(rehearsal, 'owned_resource', return_value=True), \
                mock.patch.object(rehearsal, 'docker') as docker:
            rehearsal.cleanup(False, False, set())
            docker.assert_not_called()

    def test_cleanup_does_not_hide_owned_resource_removal_failure(self):
        with mock.patch.object(rehearsal, 'resource_exists', return_value=True), \
                mock.patch.object(rehearsal, 'owned_resource', return_value=True), \
                mock.patch.object(rehearsal, 'docker', side_effect=RuntimeError('removal failed')):
            with self.assertRaisesRegex(RuntimeError, 'removal failed'):
                rehearsal.cleanup(False, False, {rehearsal.A})

    def test_cleanup_refuses_to_remove_a_resource_without_ownership_label(self):
        with mock.patch.object(rehearsal, 'resource_exists', return_value=True), \
                mock.patch.object(rehearsal, 'owned_resource', return_value=False), \
                mock.patch.object(rehearsal, 'docker') as docker:
            with self.assertRaisesRegex(RuntimeError, 'ownership label'):
                rehearsal.cleanup(False, False, {rehearsal.A})
            docker.assert_not_called()


if __name__ == '__main__':
    unittest.main()
