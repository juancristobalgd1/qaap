"""CLI-level simulated Docker tests for qaap-prewarm-lock.py."""

import contextlib
import importlib.util
import io
import json
import pathlib
import os
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

SCRIPT = pathlib.Path(__file__).with_name('qaap-prewarm-lock.py')
SPEC = importlib.util.spec_from_file_location('prewarm_lock', SCRIPT)
gate = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(gate)
ACTIVE_ID = 'a' * 64
CANDIDATE_ID = 'b' * 64
IMAGE_A = 'sha256:' + 'c' * 64
IMAGE_B = 'sha256:' + 'd' * 64
INODE = '8:99'


def container(cid, running=True, port='4873'):
    state = {'Running': True, 'Status': 'running'} if running else {
        'Running': False, 'Status': 'created', 'StartedAt': '0001-01-01T00:00:00Z'}
    return {'Id': cid, 'Image': IMAGE_A if cid == ACTIVE_ID else IMAGE_B, 'State': state,
            'Config': {'Image': 'qaap:test', 'Env': [
                'QAAP_WRITER_LOCK_FILE=/home/theia/.qaap/writer.lock', 'PORT=' + port]},
            'Mounts': [{'Type': 'bind', 'Source': '/runtime/qaap',
                        'Destination': '/home/theia/.qaap', 'RW': True}]}


def row(**overrides):
    value = {'inode': INODE, 'regular': True, 'cmdline': ['node', gate.BACKEND, '--port=4873'],
             'fdinfo': 'pos:\t0\nflags:\t0100002\nlock:\t1: FLOCK ADVISORY WRITE 123 00:08:99 0 EOF\n',
             'direct_flock_waiter': True}
    value.update(overrides)
    return value


class DockerBoundary:
    """Simulates Docker subprocess results while exercising the real CLI and gate functions."""
    def __init__(self):
        self.containers = {ACTIVE_ID: container(ACTIVE_ID), CANDIDATE_ID: container(CANDIDATE_ID, False)}
        self.schema = {IMAGE_A: '7\n', IMAGE_B: '7\n'}
        self.ports = {ACTIVE_ID: True, CANDIDATE_ID: False}
        self.active_rows = [row(direct_flock_waiter=False)]
        self.candidate_rows = [row()]
        self.fail_proc = False
        self.calls = []

    def __call__(self, args, timeout=10, input_text=None):
        self.calls.append(args)
        if args[:2] == ['docker', 'inspect']:
            cid = args[2]
            return mock.Mock(returncode=0, stdout=json.dumps([self.containers[cid]]), stderr='')
        if args[:3] == ['docker', 'image', 'inspect']:
            image = args[3]
            return mock.Mock(returncode=0, stdout=json.dumps([{
                'Id': image, 'Config': {'Labels': {'org.qaap.writer-lock': '1'}}}]), stderr='')
        if args[:3] == ['docker', 'volume', 'inspect']:
            name = args[3]
            return mock.Mock(returncode=0, stdout=json.dumps([{
                'Name': name, 'Driver': 'local', 'Options': {}}]), stderr='')
        if args[:2] == ['docker', 'exec']:
            cid = args[2]
            if gate.PROC_PROBE_CODE in args:
                if self.fail_proc:
                    return mock.Mock(returncode=1, stdout='', stderr='proc unavailable')
                rows = self.active_rows if cid == ACTIVE_ID else self.candidate_rows
                return mock.Mock(returncode=0, stdout=json.dumps(rows), stderr='')
            if 'python3' in args:
                if '/proc/net/tcp' in args[-2]:
                    state = 'LISTEN' if self.ports[cid] else 'CLOSED'
                    return mock.Mock(returncode=0, stdout=state + '\n', stderr='')
                return mock.Mock(returncode=0, stdout=INODE + '\n', stderr='')
        if args[:2] == ['docker', 'run']:
            image = next(value for value in args if value in (IMAGE_A, IMAGE_B))
            if '--mount' in args:
                return mock.Mock(returncode=0, stdout=INODE + '\n', stderr='')
            return mock.Mock(returncode=0, stdout=self.schema[image], stderr='')
        raise AssertionError('unexpected Docker command: ' + repr(args))


def invoke_cli(fake, mode, candidate_state=None, timeout='1'):
    if candidate_state is not None:
        fake.containers[CANDIDATE_ID]['State'] = candidate_state
    output, errors = io.StringIO(), io.StringIO()
    with mock.patch.object(gate, 'run', side_effect=fake), \
         mock.patch.object(sys, 'argv', [str(SCRIPT), mode, ACTIVE_ID, CANDIDATE_ID] +
                           ([] if timeout is None else ['--timeout', str(timeout)])), \
         contextlib.redirect_stdout(output), contextlib.redirect_stderr(errors):
        code = gate.main()
    return code, output.getvalue(), errors.getvalue()


class PrewarmLockTests(unittest.TestCase):
    def test_real_cli_accepts_switch_capped_and_contract_boundary_timeouts(self):
        for timeout in ('1', '120', None):
            with self.subTest(timeout=timeout):
                fake = DockerBoundary()
                fake.active_rows = [row(direct_flock_waiter=False)]
                code, _, error = invoke_cli(fake, 'compatible', timeout=timeout)
                self.assertEqual((code, error), (0, ''))
        fake = DockerBoundary()
        output, error = io.StringIO(), io.StringIO()
        with mock.patch.object(gate, 'run', side_effect=fake), \
             mock.patch.object(sys, 'argv', [str(SCRIPT), 'compatible', ACTIVE_ID, CANDIDATE_ID, '--timeout', '121']), \
             contextlib.redirect_stdout(output), contextlib.redirect_stderr(error), \
             self.assertRaises(SystemExit) as raised:
            gate.main()
        self.assertEqual(raised.exception.code, 2)
        self.assertIn('between 1 and 120', error.getvalue())

    def run_proc_fixture(self, *, child_target=None, parent_target=None, parent_fd='19', args=None, parent_pid='100', backend=None):
        with tempfile.TemporaryDirectory() as temp:
            root = pathlib.Path(temp)
            lock = root / 'writer.lock'
            lock.write_text('lock')
            other = root / 'other.lock'
            other.write_text('other')
            proc = root / 'proc'
            for pid, cmd, ppid in (
                    ('100', ['node', backend or gate.BACKEND, '--port=4873'], '1'),
                    ('101', args or ['flock', '-x', '-w', '5', '3'], parent_pid)):
                process = proc / pid
                (process / 'fd').mkdir(parents=True)
                (process / 'fdinfo').mkdir()
                (process / 'cmdline').write_bytes(('\0'.join(cmd) + '\0').encode())
                (process / 'stat').write_text(pid + ' (proc) S ' + ppid + ' 0 0')
            parent = proc / '100'
            (parent / 'fd' / parent_fd).symlink_to(other if parent_target == 'other.lock' else (parent_target or lock))
            (parent / 'fdinfo' / parent_fd).write_text('flags:\t0100002\n')
            (parent / 'fd' / '3').symlink_to(other)
            (parent / 'fdinfo' / '3').write_text('flags:\t0100002\n')
            child = proc / '101'
            child_file = child / 'fd' / ((args or ['flock', '-x', '-w', '5', '3'])[-1])
            child_file.symlink_to(other if child_target == 'other.lock' else (child_target or lock))
            (child / 'fdinfo' / child_file.name).write_text('flags:\t0100002\n')
            output = subprocess.run([sys.executable, '-c', gate.PROC_PROBE_CODE,
                                     str(proc), str(lock)], text=True,
                                    capture_output=True, check=True)
            return json.loads(output.stdout)

    def test_real_proc_probe_accepts_different_parent_and_child_fd_numbers(self):
        rows = self.run_proc_fixture()
        self.assertTrue(any(r['direct_flock_waiter'] and r['fd'] == '19' for r in rows))

    def test_real_proc_probe_accepts_bundled_and_unbundled_backend_entries(self):
        for backend in ('src-gen/backend/main.js', 'lib/backend/main.js'):
            rows = self.run_proc_fixture(backend=backend)
            self.assertTrue(any(r['direct_flock_waiter'] and r['fd'] == '19' for r in rows), backend)

    def test_real_proc_probe_rejects_mismatched_inode_parent_and_bad_argv(self):
        self.assertFalse(any(r['direct_flock_waiter'] for r in self.run_proc_fixture(child_target='other.lock')))
        self.assertFalse(any(r['direct_flock_waiter'] for r in self.run_proc_fixture(parent_target='other.lock')))
        self.assertFalse(any(r['direct_flock_waiter'] for r in self.run_proc_fixture(parent_pid='999')))
        for args in (['flock', '-n', '-w', '5', '3'], ['flock', '-x', '-w', '5', '19'],
                     ['flock', '-x', '-w', '5', '3', 'extra']):
            self.assertFalse(any(r['direct_flock_waiter'] for r in self.run_proc_fixture(args=args)))

    def test_write_flock_fdinfo_recognizes_linux_format(self):
        self.assertTrue(gate.linux_fdinfo_has_write_flock('lock:\t1: FLOCK ADVISORY WRITE 10 08:99 0 EOF\n'))
        self.assertFalse(gate.linux_fdinfo_has_write_flock('lock: 1: POSIX ADVISORY WRITE 10 08:99 0 EOF\n'))

    def test_listen_probe_accepts_real_proc_headers_and_rejects_incomplete_data(self):
        tcp = 'sl local_address rem_address st tx_queue rx_queue\n  0: 00000000:1309 00000000:0000 0A 0:0 00:00 0\n'
        tcp6 = 'sl local_address remote_address st tx_queue rx_queue\n  0: 00000000000000000000000000000000:1309 00000000000000000000000000000000:0000 0A 0:0 00:00 0\n'
        for contents in ({'/proc/net/tcp': tcp, '/proc/net/tcp6': tcp6},
                         {'/proc/net/tcp': tcp.replace('rem_address', 'remote_address'), '/proc/net/tcp6': tcp6.replace('remote_address', 'rem_address')}):
            output = io.StringIO()
            with mock.patch('builtins.open', side_effect=lambda path: io.StringIO(contents[path])), \
                 mock.patch.object(sys, 'argv', ['probe', '4873']), contextlib.redirect_stdout(output):
                exec(gate.LISTEN_PROBE_CODE, {})
            self.assertEqual(output.getvalue().strip(), 'LISTEN')
        for bad in (tcp.replace('rem_address', 'missing_address'), tcp.replace('00000000:1309', '00000000:1309 0A')):
            contents = {'/proc/net/tcp': bad, '/proc/net/tcp6': tcp6}
            with mock.patch('builtins.open', side_effect=lambda path: io.StringIO(contents[path])), \
                 mock.patch.object(sys, 'argv', ['probe', '4873']), self.assertRaises(SystemExit):
                exec(gate.LISTEN_PROBE_CODE, {})

    def test_compatible_cli_accepts_created_candidate(self):
        fake = DockerBoundary()
        code, output, errors = invoke_cli(fake, 'compatible')
        self.assertEqual(code, 0, errors)
        self.assertIn('gate passed', output)
        candidate_probes = [call for call in fake.calls if call[:2] == ['docker', 'exec'] and call[2] == CANDIDATE_ID]
        self.assertEqual(candidate_probes, [])

    def test_handoff_cli_accepts_running_candidate_with_closed_port(self):
        fake = DockerBoundary()
        fake.containers[CANDIDATE_ID]['State'] = {'Running': True, 'Status': 'running'}
        fake.candidate_rows = [row()]
        code, output, errors = invoke_cli(fake, 'handoff')
        self.assertEqual(code, 0, errors)
        self.assertIn('gate passed', output)
        listen_calls = [call for call in fake.calls if call[:2] == ['docker', 'exec'] and '/proc/net/tcp' in call[-2]]
        self.assertEqual([call[2] for call in listen_calls], [ACTIVE_ID, CANDIDATE_ID])

    def test_handoff_uses_configured_alternate_port(self):
        fake = DockerBoundary()
        fake.containers[CANDIDATE_ID]['State'] = {'Running': True, 'Status': 'running'}
        for cid in (ACTIVE_ID, CANDIDATE_ID):
            fake.containers[cid]['Config']['Env'][1] = 'PORT=14873'
        fake.active_rows = [row(cmdline=['node', gate.BACKEND, '--port=14873'], direct_flock_waiter=False)]
        fake.candidate_rows = [row(cmdline=['node', 'lib/backend/main.js', '--port=14873'])]
        code, _, errors = invoke_cli(fake, 'handoff')
        self.assertEqual(code, 0, errors)
        listen_calls = [call for call in fake.calls if call[:2] == ['docker', 'exec'] and '/proc/net/tcp' in call[-2]]
        self.assertEqual([call[-1] for call in listen_calls], ['14873', '14873'])

    def test_compatible_preserves_verified_local_volume_identity(self):
        fake = DockerBoundary()
        volume = {'Type': 'volume', 'Name': 'qaap-data', 'Driver': 'local',
                  'Destination': gate.LOCK_ROOT, 'RW': True}
        fake.containers[ACTIVE_ID]['Mounts'] = [volume.copy()]
        fake.containers[CANDIDATE_ID]['Mounts'] = [volume.copy()]
        code, _, errors = invoke_cli(fake, 'compatible')
        self.assertEqual(code, 0, errors)
        volume_checks = [call for call in fake.calls if call[:3] == ['docker', 'volume', 'inspect']]
        self.assertEqual(len(volume_checks), 3)

    def test_cli_rejects_inverted_stages(self):
        fake = DockerBoundary()
        fake.containers[CANDIDATE_ID]['State'] = {'Running': True, 'Status': 'running'}
        code, _, errors = invoke_cli(fake, 'compatible')
        self.assertEqual(code, 1)
        self.assertIn('candidate must remain stopped', errors)
        fake = DockerBoundary()
        code, _, errors = invoke_cli(fake, 'handoff')
        self.assertEqual(code, 1)
        self.assertIn('candidate container must be running', errors)

    def test_cli_rejects_schema_mismatch_and_malformed_schema(self):
        fake = DockerBoundary(); fake.schema[IMAGE_B] = '8\n'
        code, _, errors = invoke_cli(fake, 'compatible')
        self.assertEqual(code, 1); self.assertIn('different SQLite schema', errors)
        fake = DockerBoundary(); fake.schema[IMAGE_B] = '7x\n'
        code, _, errors = invoke_cli(fake, 'compatible')
        self.assertEqual(code, 1); self.assertIn('missing or malformed', errors)
        self.assertTrue(any('--read-only' in call and '--network' in call for call in fake.calls if call[:2] == ['docker', 'run']))

    def test_handoff_rejects_open_candidate_port(self):
        fake = DockerBoundary()
        fake.containers[CANDIDATE_ID]['State'] = {'Running': True, 'Status': 'running'}
        fake.ports[CANDIDATE_ID] = True
        code, _, errors = invoke_cli(fake, 'handoff')
        self.assertEqual(code, 1)
        self.assertIn('already open', errors)
        schema_calls = [call for call in fake.calls if call[:2] == ['docker', 'run'] and '--read-only' in call]
        self.assertEqual(len(schema_calls), 2)

    def test_handoff_rejects_process_inspection_failure_and_missing_active_lock(self):
        fake = DockerBoundary()
        fake.containers[CANDIDATE_ID]['State'] = {'Running': True, 'Status': 'running'}
        fake.fail_proc = True
        code, _, errors = invoke_cli(fake, 'handoff')
        self.assertEqual(code, 1); self.assertIn('unavailable', errors)
        fake = DockerBoundary()
        fake.containers[CANDIDATE_ID]['State'] = {'Running': True, 'Status': 'running'}
        fake.active_rows = [row(fdinfo='')]
        code, _, errors = invoke_cli(fake, 'handoff')
        self.assertEqual(code, 1); self.assertIn('does not hold FLOCK WRITE', errors)

    def test_ids_must_differ(self):
        with self.assertRaisesRegex(gate.GateError, 'must differ'):
            gate.require_distinct_ids(ACTIVE_ID, ACTIVE_ID)


if __name__ == '__main__':
    unittest.main()
