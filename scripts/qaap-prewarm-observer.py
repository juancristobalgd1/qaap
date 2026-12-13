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

VALID_PHASES = {'default', 'handoffs', 'negative-rollback-green-only', 'return-to-blue'}


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req: urllib.request.Request, fp: object, code: int,
                         msg: str, headers: object, newurl: str) -> None:
        return None


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--url', required=True)
    parser.add_argument('--interval-ms', type=int, default=100)
    parser.add_argument('--phase-file')
    parser.add_argument('--max-samples', type=int)
    parser.add_argument('--stop-after-phase')
    parser.add_argument('--rollback-request-timeout', type=int, default=5,
                        help='seconds one request may wait during the negative rollback phase (documented Caddy budget)')
    args = parser.parse_args()
    if args.interval_ms < 20:
        parser.error('interval must be at least 20 milliseconds')
    if args.max_samples is not None and args.max_samples < 0:
        parser.error('max samples must be non-negative')
    if args.stop_after_phase is not None and args.stop_after_phase not in VALID_PHASES:
        parser.error('stop-after-phase must be a valid phase')
    if args.stop_after_phase and not args.phase_file:
        parser.error('--stop-after-phase requires --phase-file')

    stopped = False

    def stop(_signum: int, _frame: object) -> None:
        nonlocal stopped
        stopped = True

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    context = ssl.create_default_context()
    opener = urllib.request.build_opener(urllib.request.HTTPSHandler(context=context), NoRedirect())
    samples = 0
    failures = 0
    timeouts = 0
    http_errors = 0
    transport_errors = 0
    maximum_ms = 0.0
    maximum_success_gap_ms = 0.0
    previous_success: float | None = None
    versions: set[str] = set()
    phase_stats: dict[str, dict[str, object]] = {}
    active_phase = 'default'
    next_at = time.monotonic()
    while not stopped and (args.max_samples is None or samples < args.max_samples):
        if args.phase_file:
            try:
                with open(args.phase_file, encoding='utf-8') as stream:
                    phase_value = json.load(stream)['phase']
                if not isinstance(phase_value, str) or phase_value not in VALID_PHASES:
                    raise ValueError('invalid phase')
                active_phase = phase_value
            except (OSError, ValueError, KeyError, TypeError):
                active_phase = 'phase-file-error'
        phase = phase_stats.setdefault(active_phase, {
            'samples': 0, 'failures': 0, 'versions': set(), 'timeouts': 0,
            'http_errors': 0, 'transport_errors': 0, 'slow_over_2s': 0,
            'max_latency_ms': 0.0, 'max_success_gap_ms': 0.0,
        })
        started = time.monotonic()
        request_timeout = args.rollback_request_timeout if active_phase == 'negative-rollback-green-only' else 2
        if active_phase == 'phase-file-error':
            failures += 1
            phase['failures'] = int(phase['failures']) + 1
        else:
            try:
                request = urllib.request.Request(args.url, headers={'Accept': 'application/json'})
                with opener.open(request, timeout=request_timeout) as response:
                    payload = json.loads(response.read(4097).decode('utf-8'))
                    if (response.status != 200 or not isinstance(payload, dict) or
                            payload.get('ok') is not True or payload.get('state') != 'serving' or
                            not isinstance(payload.get('build'), str)):
                        failures += 1
                        phase['failures'] = int(phase['failures']) + 1
                    else:
                        versions.add(payload['build'])
                        phase['versions'].add(payload['build'])  # type: ignore[union-attr]
                        now = time.monotonic()
                        if previous_success is not None:
                            gap_ms = (now - previous_success) * 1000
                            maximum_success_gap_ms = max(maximum_success_gap_ms, gap_ms)
                            phase['max_success_gap_ms'] = max(float(phase['max_success_gap_ms']), gap_ms)
                        previous_success = now
            except urllib.error.HTTPError as exc:
                failures += 1
                http_errors += 1
                # Keep a bounded trace of the status (never the body) and whether the backend's own not-serving
                # answer (Retry-After) or the proxy refused it, so a failed rehearsal says which side failed.
                events = phase.setdefault('http_error_events', [])
                if isinstance(events, list) and len(events) < 20:
                    events.append({'status': exc.code, 'at_unix_ms': int(time.time() * 1000),
                                   'retry_after': exc.headers.get('Retry-After') is not None if exc.headers else False})
                phase['http_errors'] = int(phase['http_errors']) + 1
                phase['failures'] = int(phase['failures']) + 1
            except (TimeoutError, urllib.error.URLError) as exc:
                failures += 1
                if isinstance(exc, TimeoutError) or isinstance(getattr(exc, 'reason', None), TimeoutError):
                    timeouts += 1
                else:
                    transport_errors += 1
                    phase['transport_errors'] = int(phase['transport_errors']) + 1
                if isinstance(exc, TimeoutError) or isinstance(getattr(exc, 'reason', None), TimeoutError):
                    phase['timeouts'] = int(phase['timeouts']) + 1
                phase['failures'] = int(phase['failures']) + 1
            except Exception:
                failures += 1
                transport_errors += 1
                phase['transport_errors'] = int(phase['transport_errors']) + 1
                phase['failures'] = int(phase['failures']) + 1
        phase['samples'] = int(phase['samples']) + 1
        elapsed_ms = (time.monotonic() - started) * 1000
        maximum_ms = max(maximum_ms, elapsed_ms)
        phase['max_latency_ms'] = max(float(phase['max_latency_ms']), elapsed_ms)
        if elapsed_ms > 2000:
            phase['slow_over_2s'] = int(phase['slow_over_2s']) + 1
        samples += 1
        if active_phase == args.stop_after_phase:
            break
        next_at += args.interval_ms / 1000
        time.sleep(max(0.0, next_at - time.monotonic()))

    print(json.dumps({'samples': samples, 'failures': failures,
                      'max_latency_ms': maximum_ms,
                      'max_success_gap_ms': maximum_success_gap_ms,
                      'timeouts': timeouts, 'http_errors': http_errors,
                      'transport_errors': transport_errors,
                      'versions': sorted(versions),
                      'phases': {name: {**{key: value for key, value in values.items() if key != 'versions'},
                                        'versions': sorted(values['versions'])}
                                 for name, values in phase_stats.items()}}, sort_keys=True))
    return 0 if samples else 1


if __name__ == '__main__':
    raise SystemExit(main())
