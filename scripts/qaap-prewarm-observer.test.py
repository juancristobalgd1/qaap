#!/usr/bin/env python3
"""Deterministic local traffic tests for the real prewarm observer."""
from __future__ import annotations

import http.server
import json
import pathlib
import subprocess
import tempfile
import threading
import time


OBSERVER = pathlib.Path(__file__).with_name('qaap-prewarm-observer.py')
BLUE = 'blue-build'
GREEN = 'green-build'


class Handler(http.server.BaseHTTPRequestHandler):
    response_mode = 'good'
    build = BLUE
    requests = 0
    delay = 0.0

    def do_GET(self) -> None:
        type(self).requests += 1
        if self.delay:
            time.sleep(self.delay)
        if self.response_mode == 'redirect':
            self.send_response(302)
            self.send_header('Location', '/ready')
            self.end_headers()
            return
        if self.response_mode == 'error':
            self.send_response(503)
            self.end_headers()
            self.wfile.write(b'{"payload":"must-not-be-logged"}')
            return
        body = json.dumps({'ok': True, 'state': 'serving', 'build': self.build}).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, _format: str, *_args: object) -> None:
        return

    def handle(self) -> None:
        try:
            super().handle()
        except (BrokenPipeError, ConnectionResetError):
            return


def run_observer(mode: str, build: str = BLUE, phase: str = 'handoffs', samples: int = 3,
                 delay: float = 0.0) -> dict:
    Handler.response_mode = mode
    Handler.build = build
    Handler.delay = delay
    server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    with tempfile.TemporaryDirectory() as directory:
        phase_path = pathlib.Path(directory) / 'phase.json'
        phase_path.write_text(json.dumps({'phase': phase}), encoding='utf-8')
        process = subprocess.Popen(
            ['python3', str(OBSERVER), '--url', f'http://127.0.0.1:{server.server_port}/ready',
            '--phase-file', str(phase_path), '--interval-ms', '20', '--max-samples', str(samples)],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        )
        try:
            stdout, stderr = process.communicate(timeout=9)
        finally:
            if process.poll() is None:
                process.kill()
                process.wait(timeout=3)
            server.shutdown()
            server.server_close()
    assert not stderr, f'observer wrote diagnostics to stderr: {stderr}'
    return json.loads(stdout)


def negative_phase_accepts(result: dict, expected_build: str) -> bool:
    negative = result['phases'].get('negative-rollback-green-only', {})
    return (negative.get('samples', 0) > 0 and negative.get('failures') == 0
            and negative.get('versions') == [expected_build]
            and negative.get('max_latency_ms', 0) <= 5000
            and negative.get('max_success_gap_ms', 0) <= 5000
            and negative.get('timeouts') == 0 and negative.get('http_errors') == 0
            and negative.get('transport_errors') == 0)


def run_phase_transition() -> dict:
    with tempfile.TemporaryDirectory() as directory:
        phase_path = pathlib.Path(directory) / 'phase.json'
        phase_path.write_text(json.dumps({'phase': 'handoffs'}), encoding='utf-8')

        class TransitionHandler(Handler):
            requests = 0
            response_mode = 'good'
            delay = 0.0

            def do_GET(self) -> None:
                # The observer reads the phase before each sequential request. Publish the next
                # phase *during* request two, before its green response can start request three.
                self.build = GREEN if type(self).requests < 2 else BLUE
                if type(self).requests == 1:
                    temporary = phase_path.with_suffix('.tmp')
                    temporary.write_text(json.dumps({'phase': 'return-to-blue'}), encoding='utf-8')
                    temporary.replace(phase_path)
                super().do_GET()

        server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), TransitionHandler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        process = subprocess.Popen(
            ['python3', str(OBSERVER), '--url', f'http://127.0.0.1:{server.server_port}/ready',
             '--phase-file', str(phase_path), '--stop-after-phase', 'return-to-blue', '--interval-ms', '20'],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        )
        try:
            stdout, stderr = process.communicate(timeout=3)
            assert process.returncode == 0, f'observer exited {process.returncode}: {stderr}'
            assert not stderr, f'observer wrote diagnostics to stderr: {stderr}'
            result = json.loads(stdout)
            assert result['phases']['handoffs']['samples'] == 2
            assert result['phases']['handoffs']['versions'] == [GREEN]
            returned = result['phases']['return-to-blue']
            assert returned['samples'] > 0 and returned['failures'] == 0
            assert returned['versions'] == [BLUE]
            return result
        finally:
            if process.poll() is None:
                process.kill()
                process.wait(timeout=3)
            server.shutdown()
            server.server_close()


def main() -> None:
    redirect = run_observer('redirect')
    assert redirect['samples'] > 0 and redirect['http_errors'] > 0
    assert redirect['failures'] == redirect['samples']

    error = run_observer('error')
    assert error['samples'] > 0 and error['http_errors'] > 0
    assert error['failures'] == error['samples']
    assert 'must-not-be-logged' not in json.dumps(error)

    negative_blue = run_observer('good', BLUE, 'negative-rollback-green-only')
    assert not negative_phase_accepts(negative_blue, GREEN)

    negative_green = run_observer('good', GREEN, 'negative-rollback-green-only')
    negative = negative_green['phases']['negative-rollback-green-only']
    assert negative['samples'] > 0 and negative['failures'] == 0
    assert negative['versions'] == [GREEN]
    assert negative_phase_accepts(negative_green, GREEN)

    delayed_green = run_observer('good', GREEN, 'negative-rollback-green-only', samples=1, delay=2.15)
    delayed_phase = delayed_green['phases']['negative-rollback-green-only']
    assert negative_phase_accepts(delayed_green, GREEN), delayed_phase
    assert delayed_phase['slow_over_2s'] == 1 and delayed_phase['max_latency_ms'] > 2000

    delayed_normal = run_observer('good', GREEN, 'handoffs', samples=1, delay=2.3)
    normal_phase = delayed_normal['phases']['handoffs']
    assert normal_phase['timeouts'] == 1 and normal_phase['failures'] == 1

    over_budget = run_observer('good', GREEN, 'negative-rollback-green-only', samples=1, delay=5.2)
    over_phase = over_budget['phases']['negative-rollback-green-only']
    assert not negative_phase_accepts(over_budget, GREEN)
    assert over_phase['timeouts'] == 1 and over_phase['failures'] == 1

    return_blue = run_observer('good', BLUE, 'return-to-blue')
    returned = return_blue['phases']['return-to-blue']
    assert returned['samples'] > 0 and returned['failures'] == 0
    assert returned['versions'] == [BLUE]

    transitioned = run_phase_transition()
    assert transitioned['samples'] > 0

    empty = run_observer('good', samples=0)
    assert empty['samples'] == 0

    invalid_phase = run_observer('good', BLUE, 'partially-written')
    phase_error = invalid_phase['phases']['phase-file-error']
    assert phase_error['samples'] > 0 and phase_error['failures'] == phase_error['samples']
    print('OK: observer rejects redirects/errors, enforces phase-specific timeouts and strict 5 s budgets, checks identities, and reports per-phase latency/errors')


if __name__ == '__main__':
    main()
