#!/usr/bin/env python3
"""Focused regression coverage for the Blue-Green candidate environment."""

import importlib.util
import pathlib
import unittest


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


if __name__ == '__main__':
    unittest.main()
