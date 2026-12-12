"""Executable fixtures for the real prewarm shutdown verifier."""

import importlib.util
import pathlib
import unittest

SCRIPT = pathlib.Path(__file__).with_name('qaap-prewarm-shutdown.py')
SPEC = importlib.util.spec_from_file_location('prewarm_shutdown', SCRIPT)
gate = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(gate)

GOOD_STATE = {'Status': 'exited', 'Running': False, 'ExitCode': 1, 'OOMKilled': False, 'Error': ''}
GOOD_LOG = 'Starting backend application\n>>> Stopping backend contributions...\n<<< All backend contributions have been stopped.\n'


class ShutdownTests(unittest.TestCase):
    def test_informational_timeout_parameter_is_accepted(self):
        log = 'Starting backend application with option --timeout=5000\n' + GOOD_LOG
        self.assertEqual(gate.validate(GOOD_STATE, log), [])

    def test_actual_shutdown_timeout_is_rejected(self):
        log = GOOD_LOG + 'Backend contributions cleanup failed: Stopping backend contributions timed out after 5000ms\n'
        self.assertIn(('contribution-cleanup', 4), gate.validate(GOOD_STATE, log))
        self.assertIn(('shutdown-timeout', 4), gate.validate(GOOD_STATE, log))

    def test_timeout_unbind_and_cleanup_errors_after_marker_are_rejected(self):
        log = GOOD_LOG + 'Backend root container cleanup failed: Container unbind timed out after 5000ms\n'
        failures = gate.validate(GOOD_STATE, log)
        self.assertIn(('root-container-cleanup', 4), failures)
        self.assertIn(('shutdown-timeout', 4), failures)

    def test_contribution_error_after_last_marker_is_rejected(self):
        failures = gate.validate(GOOD_STATE, GOOD_LOG + 'Could not stop contribution\n')
        self.assertIn(('contribution-stop', 4), failures)

    def test_requires_ordered_unique_markers(self):
        failures = gate.validate(GOOD_STATE, '<<< All backend contributions have been stopped.\n>>> Stopping backend contributions...\n')
        self.assertIn(('shutdown-marker-order', 2), failures)

    def test_rejects_bad_exit_and_oom(self):
        state = dict(GOOD_STATE, ExitCode=0, OOMKilled=True)
        self.assertIn(('exit-code', 1), gate.validate(state, GOOD_LOG))
        self.assertIn(('oom-state', 1), gate.validate(state, GOOD_LOG))


if __name__ == '__main__':
    unittest.main()
