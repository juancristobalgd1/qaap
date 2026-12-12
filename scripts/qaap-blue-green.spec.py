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
    def test_forwards_only_configured_oauth_values(self) -> None:
        values = {
            'QAAP_GITHUB_CLIENT_ID': 'smoke-client',
            'QAAP_GITHUB_CLIENT_SECRET': 'smoke-secret',
            'QAAP_OAUTH_PUBLIC_URL': 'http://127.0.0.1:4874',
            'QAAP_SKIP_AUTH': 'true',
            'DATABASE_URL': 'must-not-be-forwarded',
        }

        self.assertEqual(qaap_blue_green.candidate_oauth_args(values), [
            '--env', 'QAAP_GITHUB_CLIENT_ID',
            '--env', 'QAAP_GITHUB_CLIENT_SECRET',
            '--env', 'QAAP_OAUTH_PUBLIC_URL',
        ])

    def test_omits_empty_oauth_values(self) -> None:
        self.assertEqual(qaap_blue_green.candidate_oauth_args({
            'QAAP_GITHUB_CLIENT_ID': '',
            'QAAP_GITHUB_CLIENT_SECRET': '   ',
        }), [])


if __name__ == '__main__':
    unittest.main()
