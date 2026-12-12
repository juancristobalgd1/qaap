#!/usr/bin/env python3
"""Deterministic setup and validation checks for the Docker real-writer rehearsal."""
import importlib.util
import os
import pathlib
import subprocess
import unittest
from unittest import mock

SCRIPT = pathlib.Path(__file__).with_name('qaap-blue-green-real-writer-rehearsal.py')
with mock.patch.dict(os.environ, {'QAAP_BG_IMAGE': 'test-image', 'QAAP_BG_WRITER_SUFFIX': 'test123'}):
    SPEC = importlib.util.spec_from_file_location('qaap_real_writer_rehearsal', SCRIPT)
    rehearsal = importlib.util.module_from_spec(SPEC)
    SPEC.loader.exec_module(rehearsal)


class RehearsalSetupTest(unittest.TestCase):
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

    def test_setup_pins_database_to_real_resolver_and_persistent_local_volume(self):
        source = SCRIPT.read_text()
        self.assertIn('resolveQaapSqlitePath', source)
        self.assertIn("'@theia/qaap-persistence/lib/node/qaap-sqlite-store'", source)
        self.assertIn("'--user', '1000:1000'", source)
        self.assertIn("'--tmpfs', '/workspace:rw,nosuid,nodev,size=512m", source)
        self.assertIn("docker('volume', 'create', '--driver', 'local'", source)
        self.assertIn("'PATCH', {'title': 'writer B confirmed persistence'}", source)
        self.assertIn("e.code==='ECONNREFUSED'?0:4", source)

    def test_cleanup_requires_creation_and_exact_owner_label(self):
        self.assertIn("labels.get(RESOURCE_LABEL) == SUFFIX", SCRIPT.read_text())
        with mock.patch.object(rehearsal, 'resource_exists', return_value=True), \
                mock.patch.object(rehearsal, 'owned_resource', return_value=True), \
                mock.patch.object(rehearsal, 'docker') as docker:
            rehearsal.cleanup(False, False, set())
            docker.assert_not_called()


if __name__ == '__main__':
    unittest.main()
