#!/usr/bin/env python3
"""Validate the real Theia SIGTERM shutdown evidence without printing log text."""

import json
import re
import sys
from typing import Any


def validate(state: dict[str, Any], log: str) -> list[tuple[str, int]]:
    lines = log.lower().splitlines()
    count = max(1, len(lines))
    failures: list[tuple[str, int]] = []

    def reject(category: str, line: int = 1) -> None:
        failures.append((category, max(1, line)))

    if state.get('Status') != 'exited' or state.get('Running') is not False:
        reject('container-state')
    if state.get('ExitCode') != 1:
        reject('exit-code')
    if state.get('OOMKilled') is not False:
        reject('oom-state')
    if 'Error' not in state or state.get('Error'):
        reject('docker-error')

    started = [i for i, line in enumerate(lines) if '>>> stopping backend contributions...' in line]
    finished = [i for i, line in enumerate(lines) if '<<< all backend contributions have been stopped.' in line]
    if len(started) != 1:
        reject('shutdown-start-marker', started[0] + 1 if started else 1)
    if len(finished) != 1:
        reject('shutdown-finish-marker', finished[0] + 1 if finished else count)
    if len(started) == 1 and len(finished) == 1 and started[0] >= finished[0]:
        reject('shutdown-marker-order', started[0] + 1)

    patterns = (
        ('contribution-initialize', r'could not initialize contribution'),
        ('contribution-configure', r'could not configure contribution'),
        ('contribution-start', r'could not start contribution'),
        ('contribution-stop', r'could not stop contribution'),
        ('contribution-cleanup', r'backend contributions cleanup failed'),
        ('root-container-cleanup', r'backend root container cleanup failed'),
        ('shutdown-timeout', r'(?:stopping backend contributions|container unbind) timed out after\s+\d+ms'),
        ('uncaught-exception', r'uncaught exception'),
        ('server-bind', r'(?:eaddrinuse|eacces|listen eacces|listen eaddrinuse)'),
    )
    for category, pattern in patterns:
        match = next((i for i, line in enumerate(lines) if re.search(pattern, line)), None)
        if match is not None:
            reject(category, match + 1)
    return failures


def main() -> int:
    try:
        with open(sys.argv[1], encoding='utf-8') as source:
            state = json.load(source)
        with open(sys.argv[2], encoding='utf-8', errors='replace') as source:
            log = source.read()
    except (OSError, ValueError, IndexError):
        print('shutdown evidence: input-invalid at relative position 1/1', file=sys.stderr)
        return 1
    failures = validate(state, log)
    if failures:
        total = max(1, len(log.splitlines()))
        for category, line in failures:
            print(f'shutdown evidence: {category} at relative position {line}/{total}', file=sys.stderr)
        return 1
    print('ok - graceful SIGTERM shutdown verified')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
