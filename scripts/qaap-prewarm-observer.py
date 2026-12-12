#!/usr/bin/env python3
"""Poll a local HTTPS Qaap readiness route and report only safe measurements."""
from __future__ import annotations

import argparse
import json
import signal
import ssl
import time
import urllib.error
import urllib.request


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--url', required=True)
    parser.add_argument('--interval-ms', type=int, default=100)
    args = parser.parse_args()
    if args.interval_ms < 20:
        parser.error('interval must be at least 20 milliseconds')

    stopped = False

    def stop(_signum: int, _frame: object) -> None:
        nonlocal stopped
        stopped = True

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    context = ssl.create_default_context()
    opener = urllib.request.build_opener(urllib.request.HTTPSHandler(context=context))
    samples = 0
    failures = 0
    maximum_ms = 0.0
    maximum_success_gap_ms = 0.0
    previous_success: float | None = None
    versions: set[str] = set()
    next_at = time.monotonic()
    while not stopped:
        started = time.monotonic()
        try:
            request = urllib.request.Request(args.url, headers={'Accept': 'application/json'})
            with opener.open(request, timeout=2) as response:
                payload = json.loads(response.read(4097).decode('utf-8'))
                if (response.status != 200 or not isinstance(payload, dict) or
                        payload.get('ok') is not True or payload.get('state') != 'serving' or
                        not isinstance(payload.get('build'), str)):
                    failures += 1
                else:
                    versions.add(payload['build'])
                    now = time.monotonic()
                    if previous_success is not None:
                        maximum_success_gap_ms = max(maximum_success_gap_ms,
                                                     (now - previous_success) * 1000)
                    previous_success = now
        except Exception:
            failures += 1
        elapsed_ms = (time.monotonic() - started) * 1000
        maximum_ms = max(maximum_ms, elapsed_ms)
        samples += 1
        next_at += args.interval_ms / 1000
        time.sleep(max(0.0, next_at - time.monotonic()))

    print(json.dumps({'samples': samples, 'failures': failures,
                      'max_latency_ms': round(maximum_ms, 2),
                      'max_success_gap_ms': round(maximum_success_gap_ms, 2),
                      'versions': sorted(versions)}, sort_keys=True))
    return 0 if samples else 1


if __name__ == '__main__':
    raise SystemExit(main())
