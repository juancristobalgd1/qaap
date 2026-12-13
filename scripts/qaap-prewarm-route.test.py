#!/usr/bin/env python3
"""Faithful deterministic tests: no Docker daemon and no network access."""
import copy
import importlib.util
import json
import pathlib
import socket
import sys
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
import subprocess
import unittest
from unittest import mock

SOURCE = pathlib.Path(__file__).with_name('qaap-prewarm-route.py')
SPEC = importlib.util.spec_from_file_location('prewarm_route', SOURCE)
route = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(route)
local_socket_api = route.Docker._local_socket_api

PROJECT = 'qaap-prod'
NETWORK = 'qaap-prod_default'
NET_ID = 'f' * 64
SHA = 'a' * 12
IDS = {name: char * 64 for name, char in [('caddy', '1'), ('old', '2'), ('new', '3'), ('search', '4')]}


def container(ident, service, running=True, networks=None, project=PROJECT):
    return {'Id': ident,
            'Config': {'Labels': {'com.docker.compose.project': project, 'com.docker.compose.service': service}},
            'State': {'Running': running, 'Paused': False, 'Restarting': False,
                      'Status': 'running' if running else 'exited'},
            'NetworkSettings': {'Networks': networks or {}}}


def endpoint(name, aliases=(), dns=()):
    return {'NetworkID': NET_ID, 'EndpointID': name + '-endpoint', 'Name': '/' + name,
            'Aliases': list(aliases), 'DNSNames': list(dns)}


class FakeDocker:
    def __init__(self, active_service='theia', candidate_service='theia-green', running_candidate=False):
        self.auto_restore_on_start = True
        self.containers = {
            IDS['caddy']: container(IDS['caddy'], 'caddy', networks={NETWORK: endpoint('caddy')}),
            IDS['old']: container(IDS['old'], active_service, networks={NETWORK: endpoint('theia', ('theia',), ('theia',))}),
            IDS['new']: container(IDS['new'], candidate_service, running=running_candidate,
                                  networks={'qaap-prod_prewarm': {'NetworkID': 'e' * 64, 'Aliases': ['candidate']}}),
            IDS['search']: container(IDS['search'], 'searxng', networks={NETWORK: endpoint('searxng', ('searxng',))}),
        }
        self.net = {'Id': NET_ID, 'Name': NETWORK,
                    'Labels': {'com.docker.compose.project': PROJECT},
                    'Containers': {IDS['caddy']: {'Name': 'caddy', 'Aliases': ['caddy'], 'DNSNames': ['caddy']},
                                   IDS['old']: {'Name': 'theia', 'Aliases': ['theia'], 'DNSNames': ['theia']},
                                   IDS['search']: {'Name': 'searxng', 'Aliases': ['searxng'], 'DNSNames': ['searxng']}}}
        self.calls = []

    def container(self, ident):
        if ident not in self.containers:
            raise route.RouteError('unknown container')
        return self.containers[ident]

    def network(self, name):
        if name != NETWORK:
            raise route.RouteError('unknown network')
        return self.net

    def run(self, *args):
        self.calls.append(args)
        if args[:2] == ('network', 'connect'):
            alias_args = []
            index = 2
            while args[index] == '--alias':
                alias_args.append(args[index + 1])
                index += 2
            network, ident = args[index:index + 2]
            network = NETWORK if network == NET_ID else network
            names = alias_args or [ident]
            service_name = self.containers[ident]['Config']['Labels']['com.docker.compose.service']
            self.net['Containers'][ident] = {'Name': service_name, 'Aliases': names, 'DNSNames': names}
            self.containers[ident]['NetworkSettings']['Networks'][network] = endpoint(service_name, names, names)
        elif args[:2] == ('network', 'disconnect'):
            _, _, network, ident = args
            self.net['Containers'].pop(ident, None)
            self.containers[ident]['NetworkSettings']['Networks'].pop(network, None)
        elif args[0] == 'start':
            ident = args[1]
            self.containers[ident]['State']['Running'] = True
            self.containers[ident]['State']['Status'] = 'running'
            saved = self.containers[ident]['NetworkSettings']['Networks'].get(NETWORK)
            if saved is not None and self.auto_restore_on_start:
                names = saved.get('Aliases', [])
                self.net['Containers'][ident] = {'Name': saved.get('Name', 'theia'), 'Aliases': names,
                                                 'DNSNames': saved.get('DNSNames', [])}
                saved['EndpointID'] = ident[:12] + '-reopened'
        return ''


def args(command, old=IDS['old'], new=IDS['new']):
    return route.parser().parse_args([command, '--project', PROJECT, '--network', NETWORK,
                                      '--caddy', IDS['caddy'], '--active', old, '--candidate', new,
                                      '--version-url', 'https://qaap.example/qaap/api/health?probe=ready', '--sha', SHA])


class RouteTest(unittest.TestCase):
    def test_private_wait_mode_eof_and_invalid_signal_exit_before_docker(self):
        command = [sys.executable, str(route.__file__), 'attach', '--project', 'prod', '--network', NETWORK,
                   '--caddy', IDS['caddy'], '--active', IDS['old'], '--candidate', IDS['new'], '--_wait-for-switch']
        for signal in ('', 'wrong\n'):
            with self.subTest(signal=signal):
                result = subprocess.run(command, input=signal, text=True, capture_output=True, timeout=3)
                self.assertEqual(result.returncode, 2)
                self.assertEqual(result.stdout.strip(), 'QAAP_ROUTE_ARMED')
                self.assertNotIn('Docker', result.stderr)

    def setUp(self):
        # All ordinary Docker() instances are CLI-only; tests can never touch
        # the machine's Docker socket even when one is installed and running.
        patcher = mock.patch.object(route.Docker, '_local_socket_api', return_value=(None, None))
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_local_socket_selection_is_conservative(self):
        cases = [
            ({'DOCKER_HOST': 'tcp://remote:2376'}, False),
            ({'DOCKER_CONTEXT': 'production'}, False),
            ({'DOCKER_CONFIG': '/custom/docker'}, False),
            ({'DOCKER_TLS_VERIFY': '1'}, False),
            ({'DOCKER_HOST': 'unix:///var/run/docker.sock'}, True),
            ({}, True),
        ]
        with tempfile.TemporaryDirectory() as home:
            docker_dir = pathlib.Path(home) / '.docker'
            docker_dir.mkdir()
            with mock.patch.object(route.Path, 'home', return_value=pathlib.Path(home)), mock.patch.object(route.sys, 'platform', 'linux'):
                for env, expected in cases:
                    with self.subTest(env=env), mock.patch.dict(route.os.environ, env, clear=True):
                        if expected:
                            self.assertEqual(local_socket_api(), ('/var/run/docker.sock', None))
                        else:
                            self.assertEqual(local_socket_api(), (None, None))
                (docker_dir / 'config.json').write_text('{"currentContext":"remote"}', encoding='utf-8')
                with mock.patch.dict(route.os.environ, {}, clear=True):
                    self.assertEqual(local_socket_api(), (None, None))

    def test_socket_reads_use_temporary_unix_engine_and_validate_identity(self):
        calls = []
        ident = 'a' * 64

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                calls.append(self.path)
                if self.path == '/version':
                    payload = {'ApiVersion': '1.46'}
                elif self.path == f'/v1.46/containers/{ident}/json':
                    payload = {'Id': ident, 'State': {'Running': True}}
                else:
                    payload = {'Id': 'b' * 64}
                body = json.dumps(payload).encode()
                self.send_response(200)
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *_args):
                pass

        class UnixHTTPServer(HTTPServer):
            address_family = socket.AF_UNIX

        with tempfile.TemporaryDirectory() as directory:
            path = str(pathlib.Path(directory) / 'docker.sock')
            server = UnixHTTPServer(path, Handler)
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                with mock.patch.object(route.Docker, '_local_socket_api', return_value=(path, None)):
                    client = route.Docker()
                self.assertEqual(client.containers([ident])[ident]['Id'], ident)
                self.assertEqual(calls, ['/version', f'/v1.46/containers/{ident}/json'])
                with self.assertRaisesRegex(route.RouteError, '^Could not inspect requested containers$'):
                    client.containers(['c' * 64])
            finally:
                server.shutdown()
                server.server_close()
                thread.join(timeout=2)

    def test_socket_http_error_is_closed_and_does_not_fall_back_to_cli(self):
        client = route.Docker()
        client.socket_path = '/tmp/not-a-docker-socket'
        client.api_version = '1.46'
        with mock.patch.object(client, 'run') as cli:
            with self.assertRaisesRegex(route.RouteError, '^Docker Engine read failed or timed out$'):
                client.container('a' * 64)
            cli.assert_not_called()

    def test_socket_transport_is_selected_once_before_concurrent_reads(self):
        calls = []
        first, second = 'a' * 64, 'b' * 64

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                calls.append(self.path)
                payload = {'ApiVersion': '1.46'} if self.path == '/version' else {'Id': self.path.split('/')[3]}
                body = json.dumps(payload).encode()
                self.send_response(200)
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *_args):
                pass

        class UnixHTTPServer(HTTPServer):
            address_family = socket.AF_UNIX

        with tempfile.TemporaryDirectory() as directory:
            path = str(pathlib.Path(directory) / 'docker.sock')
            server = UnixHTTPServer(path, Handler)
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                with mock.patch.object(route.Docker, '_local_socket_api', return_value=(path, None)):
                    client = route.Docker()
                results = route.fetch_all(lambda: client.container(first), lambda: client.container(second))
                self.assertEqual([item['Id'] for item in results], [first, second])
                self.assertEqual(calls.count('/version'), 1)
                self.assertTrue(all(call.startswith('/v1.46/containers/') for call in calls[1:]))
            finally:
                server.shutdown()
                server.server_close()
                thread.join(timeout=2)

    def test_cli_inspections_require_exact_container_and_network_identity(self):
        client = route.Docker()
        with mock.patch.object(client, 'run', return_value=json.dumps([{'Id': 'b' * 64}])):
            with self.assertRaisesRegex(route.RouteError, '^Could not inspect requested container$'):
                client.container('a' * 64)
        with mock.patch.object(client, 'run', return_value=json.dumps([{'Id': 'a' * 64}])):
            with self.assertRaisesRegex(route.RouteError, '^Could not inspect requested network$'):
                client.network('qaap_default')

    def test_socket_network_name_is_encoded_and_response_identity_is_exact(self):
        client = route.Docker()
        client.socket_path = '/tmp/fake-docker.sock'
        client.api_version = '1.46'
        with mock.patch.object(client, '_socket_get', return_value={'Name': 'qaap/prod', 'Id': 'a' * 64}) as get:
            self.assertEqual(client.network('qaap/prod')['Name'], 'qaap/prod')
            get.assert_called_once_with('/networks/qaap%2Fprod')
        with mock.patch.object(client, '_socket_get', return_value={'Name': 'other', 'Id': 'a' * 64}):
            with self.assertRaisesRegex(route.RouteError, '^Could not inspect requested network$'):
                client.network('qaap/prod')

    def test_engine_mutations_require_exact_success_status_and_payload(self):
        calls = []

        class Handler(BaseHTTPRequestHandler):
            status = 200
            drop = False

            def do_POST(self):
                length = int(self.headers.get('Content-Length', '0'))
                payload = self.rfile.read(length) if length else b''
                calls.append((self.path, payload))
                if self.drop:
                    self.connection.shutdown(socket.SHUT_RDWR)
                    self.connection.close()
                    return
                self.send_response(self.status)
                self.send_header('Content-Length', '0')
                self.end_headers()

            def log_message(self, *_args):
                pass

        class UnixHTTPServer(HTTPServer):
            address_family = socket.AF_UNIX

        with tempfile.TemporaryDirectory() as directory:
            path = str(pathlib.Path(directory) / 'docker.sock')
            server = UnixHTTPServer(path, Handler)
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                client = route.Docker(timeout=1)
                client.socket_path = path
                client.api_version = '1.46'
                Handler.status = 204
                client.stop_container('a' * 64, 20)
                self.assertEqual(calls[-1], ('/v1.46/containers/' + 'a' * 64 + '/stop?t=20', b''))

                Handler.status = 200
                client.connect_container('b' * 64, 'c' * 64, 'theia')
                self.assertEqual(calls[-1], ('/v1.46/networks/' + 'b' * 64 + '/connect',
                                             b'{"Container":"' + b'c' * 64 + b'","EndpointConfig":{"Aliases":["theia"]}}'))

                for status, operation in ((304, lambda: client.stop_container('a' * 64, 20)),
                                          (500, lambda: client.connect_container('b' * 64, 'c' * 64, 'theia'))):
                    Handler.status = status
                    with self.subTest(status=status), self.assertRaisesRegex(route.RouteError, '^Docker Engine mutation was not confirmed$'):
                        operation()

                Handler.drop = True
                with self.assertRaisesRegex(route.MutationUncertain, '^Docker Engine mutation result is uncertain$'):
                    client.stop_container('a' * 64, 20)

                with mock.patch.object(client, '_socket_mutation') as request:
                    for operation in (lambda: client.stop_container('abbreviated', 20),
                                      lambda: client.stop_container('a' * 64, 19),
                                      lambda: client.connect_container('b' * 64, 'c' * 64, 'wrong')):
                        with self.assertRaises(route.RouteError):
                            operation()
                    request.assert_not_called()
            finally:
                server.shutdown()
                server.server_close()
                thread.join(timeout=2)

    def test_restart_policy_update_posts_only_policy_and_requires_clean_complete_response(self):
        calls = []

        class Handler(BaseHTTPRequestHandler):
            status = 200
            response_body = b'{"Warnings":null}'
            truncated = False

            def do_POST(self):
                length = int(self.headers.get('Content-Length', '0'))
                payload = self.rfile.read(length)
                calls.append((self.command, self.path, json.loads(payload)))
                self.send_response(self.status)
                self.send_header('Content-Length', str(len(self.response_body) + int(self.truncated)))
                if self.truncated:
                    self.send_header('Connection', 'close')
                self.end_headers()
                self.wfile.write(self.response_body)

            def log_message(self, *_args):
                pass

        class UnixHTTPServer(HTTPServer):
            address_family = socket.AF_UNIX

        with tempfile.TemporaryDirectory() as directory:
            path = str(pathlib.Path(directory) / 'docker.sock')
            server = UnixHTTPServer(path, Handler)
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                client = route.Docker(timeout=1)
                client.socket_path = path
                client.api_version = '1.46'
                ident = 'a' * 64
                client.update_restart_policy(ident, 'on-failure', 3)
                self.assertEqual(calls[-1], ('POST', f'/v1.46/containers/{ident}/update',
                                             {'RestartPolicy': {'Name': 'on-failure', 'MaximumRetryCount': 3}}))
                for status, body, truncated, uncertain in (
                        (500, b'{}', False, False),
                        (200, b'{"Warnings":["warning"]}', False, False),
                        (200, b'{broken', False, True),
                        (200, b'{"Warnings":', False, True),
                        # The bytes form valid JSON, but the advertised entity is incomplete.
                        (200, b'{"Warnings":null}', True, True)):
                    Handler.status, Handler.response_body, Handler.truncated = status, body, truncated
                    count = len(calls)
                    with self.subTest(status=status, body=body, truncated=truncated):
                        error = route.MutationUncertain if uncertain else route.RouteError
                        with self.assertRaises(error):
                            client.update_restart_policy(ident, 'always', 0)
                    self.assertEqual(len(calls), count + 1)
                count = len(calls)
                for name, retries in [('no', 0), ('always', -1), ('on-failure', True), ('always', 1)]:
                    with self.assertRaises(route.RouteError):
                        client.update_restart_policy(ident, name, retries)
                self.assertEqual(len(calls), count)
            finally:
                server.shutdown()
                server.server_close()
                thread.join(timeout=2)

    def test_api_version_override_and_non_linux_always_select_cli(self):
        for env in ({'DOCKER_API_VERSION': '1.46'}, {'DOCKER_API_VERSION': 'https://evil'}):
            with mock.patch.dict(route.os.environ, env, clear=True):
                self.assertEqual(local_socket_api(), (None, None))
        with mock.patch.object(route.sys, 'platform', 'darwin'), mock.patch.dict(route.os.environ, {}, clear=True):
            self.assertEqual(local_socket_api(), (None, None))

    def test_docker_cli_inspect_batches_are_bounded_and_identity_checked(self):
        client = route.Docker()
        identities = [f'{index:064x}' for index in range(130)]
        calls = []

        def run(command, **kwargs):
            calls.append(command)
            batch = command[2:]
            return subprocess.CompletedProcess(command, 0, json.dumps([{'Id': ident} for ident in batch]), '')

        with mock.patch.object(route.subprocess, 'run', side_effect=run):
            inspected = client.containers(identities)
        self.assertEqual(list(inspected), identities)
        self.assertEqual([len(call) - 2 for call in calls], [64, 64, 2])
        self.assertTrue(all(call[:2] == ['docker', 'inspect'] for call in calls))

    def test_docker_cli_inspect_batch_rejects_ambiguous_results_without_leaking_output(self):
        client = route.Docker()
        ids = ['a' * 64, 'b' * 64]
        for payload in ([{'Id': ids[0]}, {'Id': ids[0]}], [{'Id': ids[0]}], [{'Id': 'c' * 64}, {'Id': ids[1]}]):
            with self.subTest(payload=payload), mock.patch.object(
                    route.subprocess, 'run', return_value=subprocess.CompletedProcess(
                        ['docker', 'inspect'], 0, json.dumps(payload), '')):
                with self.assertRaisesRegex(route.RouteError, '^Could not inspect requested containers$'):
                    client.containers(ids)

    def test_docker_cli_inspect_batch_rejects_duplicate_request_and_cli_failure(self):
        client = route.Docker()
        with self.assertRaises(route.RouteError):
            client.containers(['a' * 64, 'a' * 64])
        failure = subprocess.CalledProcessError(1, ['docker', 'inspect'], stderr='secret daemon detail')
        with mock.patch.object(route.subprocess, 'run', side_effect=failure):
            with self.assertRaisesRegex(route.RouteError, '^Docker command failed or timed out$'):
                client.containers(['a' * 64])

    def test_preflight_has_caddy_searxng_neighbor_and_waiting_candidate(self):
        docker = FakeDocker()
        route.preflight(args('preflight'), docker)
        self.assertEqual(docker.calls, [])
        self.assertEqual(set(docker.net['Containers']), {IDS['caddy'], IDS['old'], IDS['search']})

    def test_both_service_directions_complete_handoff_and_idempotency(self):
        for old_service, new_service in [('theia', 'theia-green'), ('theia-green', 'theia')]:
            with self.subTest(old=old_service):
                d = FakeDocker(old_service, new_service, running_candidate=True)
                d.containers[IDS['old']]['State']['Running'] = False
                d.containers[IDS['old']]['State']['Status'] = 'exited'
                d.net['Containers'].pop(IDS['old'])
                d.containers[IDS['old']]['NetworkSettings']['Networks'].pop(NETWORK)
                route.attach(args('attach'), d)
                before = len(d.calls)
                route.attach(args('attach'), d)
                self.assertEqual(len(d.calls), before)
                self.assertEqual(len([v for v in d.net['Containers'].values() if 'theia' in route.endpoint_names(v)]), 1)
                self.assertIn(('network', 'connect', '--alias', 'theia', NET_ID, IDS['new']), d.calls)

    def test_attach_rejects_stopped_endpoint_without_mutating(self):
        d = FakeDocker(running_candidate=True)
        d.containers[IDS['old']]['State']['Running'] = False
        d.containers[IDS['old']]['State']['Status'] = 'exited'
        with self.assertRaises(route.RouteError):
            route.attach(args('attach'), d)
        self.assertEqual(d.calls, [])

    def test_rollback_stops_candidate_restores_active_and_is_idempotent(self):
        d = FakeDocker(running_candidate=False)
        d.containers[IDS['old']]['State']['Running'] = False
        d.containers[IDS['old']]['State']['Status'] = 'exited'
        d.net['Containers'].pop(IDS['old'])
        d.containers[IDS['old']]['NetworkSettings']['Networks'][NETWORK]['EndpointID'] = ''
        d.net['Containers'][IDS['new']] = {'Name': 'theia-green', 'Aliases': ['theia'], 'DNSNames': ['theia']}
        d.containers[IDS['new']]['NetworkSettings']['Networks'][NETWORK] = endpoint('theia-green', ('theia',), ('theia',))
        d.containers[IDS['new']]['NetworkSettings']['Networks'][NETWORK]['EndpointID'] = ''
        d.net['Containers'].pop(IDS['new'])
        route.rollback(args('rollback'), d)
        self.assertEqual(d.calls[0], ('start', IDS['old']))
        self.assertEqual(len(d.calls), 1)
        self.assertTrue(d.containers[IDS['old']]['State']['Running'])
        count = len(d.calls)
        route.rollback(args('rollback'), d)
        self.assertEqual(len(d.calls), count)

    def test_rollback_connects_by_network_id_when_start_does_not_restore_saved_attachment(self):
        d = FakeDocker(running_candidate=False)
        d.auto_restore_on_start = False
        d.containers[IDS['old']]['State']['Running'] = False
        d.containers[IDS['old']]['State']['Status'] = 'exited'
        d.net['Containers'].pop(IDS['old'])
        d.containers[IDS['old']]['NetworkSettings']['Networks'][NETWORK]['EndpointID'] = ''
        d.net['Containers'][IDS['new']] = {'Name': 'theia-green', 'Aliases': ['theia'], 'DNSNames': ['theia']}
        d.containers[IDS['new']]['NetworkSettings']['Networks'][NETWORK] = endpoint('theia-green', ('theia',), ('theia',))
        d.containers[IDS['new']]['NetworkSettings']['Networks'][NETWORK]['EndpointID'] = ''
        d.net['Containers'].pop(IDS['new'])
        route.rollback(args('rollback'), d)
        self.assertEqual(d.calls, [('start', IDS['old']), ('network', 'connect', '--alias', 'theia', NET_ID, IDS['old'])])

    def test_rollback_rejects_running_candidate_before_mutation(self):
        d = FakeDocker(running_candidate=True)
        with self.assertRaises(route.RouteError):
            route.rollback(args('rollback'), d)
        self.assertEqual(d.calls, [])

    def test_identity_state_and_network_checks_apply_to_all_modes(self):
        for command in ('preflight', 'attach', 'verify', 'rollback'):
            for mutate in (
                lambda d: d.containers[IDS['old']].__setitem__('Id', '2' * 63),
                lambda d: d.containers[IDS['caddy']]['State'].pop('Running'),
                lambda d: d.containers[IDS['new']]['Config']['Labels'].__setitem__('com.docker.compose.project', 'other'),
                lambda d: d.net['Labels'].__setitem__('com.docker.compose.project', 'other'),
            ):
                d = FakeDocker(running_candidate=False)
                mutate(d)
                with self.subTest(command=command, mutate=mutate), self.assertRaises(route.RouteError):
                    {'preflight': route.preflight, 'attach': route.attach, 'verify': route.verify, 'rollback': route.rollback}[command](args(command), d)
                self.assertEqual(d.calls, [])

    def test_rejects_duplicate_alias_and_competitor_even_if_foreign(self):
        d = FakeDocker()
        d.net['Containers'][IDS['search']]['Aliases'].append('theia')
        with self.assertRaises(route.RouteError):
            route.preflight(args('preflight'), d)
        d = FakeDocker()
        foreign = '5' * 64
        d.containers[foreign] = container(foreign, 'intruder', networks={NETWORK: endpoint('intruder')}, project='other')
        d.net['Containers'][foreign] = {'Name': 'intruder', 'Aliases': ['theia'], 'DNSNames': []}
        with self.assertRaises(route.RouteError):
            route.preflight(args('preflight'), d)

    def test_rejects_ambiguous_endpoint_metadata_before_mutation(self):
        d = FakeDocker(running_candidate=True)
        d.containers[IDS['old']]['State']['Running'] = False
        d.containers[IDS['old']]['State']['Status'] = 'exited'
        d.net['Containers'][IDS['search']]['DNSNames'] = None
        with self.assertRaises(route.RouteError):
            route.attach(args('attach'), d)
        self.assertEqual(d.calls, [])

    def test_foreign_container_inspect_alias_is_checked_when_network_inspect_only_has_name(self):
        d = FakeDocker()
        foreign = '5' * 64
        d.containers[foreign] = container(foreign, 'intruder', networks={NETWORK: endpoint('intruder', ('TheIa',))}, project='other')
        d.net['Containers'][foreign] = {'Name': 'intruder'}
        with self.assertRaises(route.RouteError):
            route.preflight(args('preflight'), d)

    def test_saved_stopped_attachment_is_reconnected_once_without_disconnect(self):
        d = FakeDocker(running_candidate=True)
        d.containers[IDS['old']]['State']['Running'] = False
        d.containers[IDS['old']]['State']['Status'] = 'exited'
        d.net['Containers'].pop(IDS['old'])
        old_ep = d.containers[IDS['old']]['NetworkSettings']['Networks'][NETWORK]
        old_ep['EndpointID'] = ''
        route.attach(args('attach'), d)
        self.assertEqual([call for call in d.calls if call[:2] == ('network', 'connect')],
                         [('network', 'connect', '--alias', 'theia', NET_ID, IDS['new'])])
        self.assertFalse(any(call[:2] == ('network', 'disconnect') for call in d.calls))

    def test_case_variant_alias_in_live_inventory_is_rejected(self):
        d = FakeDocker(running_candidate=True)
        d.containers[IDS['old']]['State']['Running'] = False
        d.containers[IDS['old']]['State']['Status'] = 'exited'
        d.net['Containers'].pop(IDS['old'])
        d.containers[IDS['old']]['NetworkSettings']['Networks'][NETWORK]['EndpointID'] = ''
        d.net['Containers'][IDS['search']]['Aliases'] = ['TheIa']
        with self.assertRaises(route.RouteError):
            route.attach(args('attach'), d)
        self.assertEqual(d.calls, [])

    def test_inactive_saved_attachment_is_allowed_but_inventory_membership_is_not(self):
        d = FakeDocker(running_candidate=True)
        d.containers[IDS['old']]['State']['Running'] = False
        d.containers[IDS['old']]['State']['Status'] = 'exited'
        d.containers[IDS['old']]['NetworkSettings']['Networks'][NETWORK]['EndpointID'] = ''
        d.net['Containers'].pop(IDS['old'])
        route.attach(args('attach'), d)
        self.assertEqual(len([call for call in d.calls if call[:2] == ('network', 'connect')]), 1)

        d = FakeDocker(running_candidate=True)
        d.containers[IDS['old']]['State']['Running'] = False
        d.containers[IDS['old']]['State']['Status'] = 'exited'
        d.containers[IDS['old']]['NetworkSettings']['Networks'][NETWORK]['EndpointID'] = ''
        with self.assertRaises(route.RouteError):
            route.attach(args('attach'), d)
        self.assertEqual(d.calls, [])

    def test_endpoint_id_alone_is_live_even_when_network_inventory_omits_container(self):
        d = FakeDocker(running_candidate=True)
        d.containers[IDS['old']]['State']['Running'] = False
        d.containers[IDS['old']]['State']['Status'] = 'exited'
        d.net['Containers'].pop(IDS['old'])
        with self.assertRaises(route.RouteError):
            route.attach(args('attach'), d)
        self.assertEqual(d.calls, [])

    def test_inventory_change_before_connect_is_rejected(self):
        d = FakeDocker(running_candidate=True)
        d.containers[IDS['old']]['State']['Running'] = False
        d.containers[IDS['old']]['State']['Status'] = 'exited'
        d.net['Containers'].pop(IDS['old'])
        d.containers[IDS['old']]['NetworkSettings']['Networks'].pop(NETWORK)
        original_network = d.network
        calls = 0

        def changing_inventory(name):
            nonlocal calls
            calls += 1
            if calls == 2:
                d.net['Containers'][IDS['old']] = {'Name': 'theia', 'Aliases': ['theia'], 'DNSNames': ['theia']}
            return original_network(name)

        d.network = changing_inventory
        with self.assertRaises(route.RouteError):
            route.attach(args('attach'), d)
        self.assertFalse(any(call[:2] == ('network', 'connect') for call in d.calls))

    def test_attach_rejects_paused_or_restarting_containers_and_accepts_exited_old(self):
        for role, field in [('old', 'Paused'), ('old', 'Restarting'), ('new', 'Paused'), ('new', 'Restarting')]:
            d = FakeDocker(running_candidate=True)
            d.containers[IDS['old']]['State']['Running'] = False
            d.containers[IDS['old']]['State']['Status'] = 'exited'
            d.net['Containers'].pop(IDS['old'])
            d.containers[IDS['old']]['NetworkSettings']['Networks'].pop(NETWORK)
            d.containers[IDS[role]]['State'][field] = True
            with self.subTest(role=role, state=field), self.assertRaises(route.RouteError):
                route.attach(args('attach'), d)
            self.assertEqual(d.calls, [])

    def test_network_id_change_before_connect_is_rejected(self):
        d = FakeDocker(running_candidate=True)
        d.containers[IDS['old']]['State']['Running'] = False
        d.containers[IDS['old']]['State']['Status'] = 'exited'
        d.net['Containers'].pop(IDS['old'])
        d.containers[IDS['old']]['NetworkSettings']['Networks'].pop(NETWORK)
        original_network = d.network
        calls = 0
        def changing_network(name):
            nonlocal calls
            calls += 1
            if calls > 1:
                d.net['Id'] = 'a' * 64
            return original_network(name)
        d.network = changing_network
        with self.assertRaises(route.RouteError):
            route.attach(args('attach'), d)

    def test_network_id_change_after_connect_is_rejected(self):
        d = FakeDocker(running_candidate=True)
        d.containers[IDS['old']]['State']['Running'] = False
        d.containers[IDS['old']]['State']['Status'] = 'exited'
        d.net['Containers'].pop(IDS['old'])
        d.containers[IDS['old']]['NetworkSettings']['Networks'].pop(NETWORK)
        original_run = d.run

        def changing_network_id(*command):
            result = original_run(*command)
            if command[:2] == ('network', 'connect'):
                d.net['Id'] = 'a' * 64
            return result

        d.run = changing_network_id
        with self.assertRaises(route.RouteError):
            route.attach(args('attach'), d)
        self.assertEqual(len([call for call in d.calls if call[:2] == ('network', 'connect')]), 1)

    def test_verify_requires_expected_topology_and_exact_ready_json(self):
        d = FakeDocker(running_candidate=True)
        d.containers[IDS['old']]['State']['Running'] = False
        d.containers[IDS['old']]['State']['Status'] = 'exited'
        d.net['Containers'].pop(IDS['old'])
        d.containers[IDS['old']]['NetworkSettings']['Networks'].pop(NETWORK)
        d.net['Containers'][IDS['new']] = {'Name': 'theia-green', 'Aliases': ['theia'], 'DNSNames': ['theia']}
        d.containers[IDS['new']]['NetworkSettings']['Networks'][NETWORK] = endpoint('theia-green', ('theia',), ('theia',))
        with mock.patch.object(route, 'tls_ready') as check:
            route.verify(args('verify'), d)
            check.assert_called_once_with('https://qaap.example/qaap/api/health?probe=ready', SHA, 15)

    def test_tls_ready_checks_tls_redirect_status_and_json(self):
        class Response:
            status = 200
            def __init__(self, payload, status=200): self.payload, self.status = payload, status
            def __enter__(self): return self
            def __exit__(self, *_): return False
            def read(self, _): return json.dumps(self.payload).encode()
        class Opener:
            def __init__(self, response): self.response = response
            def open(self, *_args, **_kwargs): return self.response
        good = {'ok': True, 'state': 'serving', 'build': SHA}
        with mock.patch.object(route.urllib.request, 'build_opener', return_value=Opener(Response(good))):
            route.tls_ready('https://qaap.example/health', SHA, 2)
        for response in (Response({'ok': True, 'state': 'serving', 'build': 'b' * 12}),
                         Response({'ok': True, 'state': 'starting', 'build': SHA}),
                         Response(good, status=503)):
            with mock.patch.object(route.urllib.request, 'build_opener', return_value=Opener(response)), self.assertRaises(route.RouteError):
                route.tls_ready('https://qaap.example/health', SHA, 2)
        with self.assertRaises(route.RouteError):
            route.tls_ready('http://qaap.example/health', SHA, 2)
        with mock.patch.object(route.urllib.request, 'build_opener', side_effect=route.RouteError('redirect')):
            with self.assertRaises(route.RouteError):
                route.tls_ready('https://qaap.example/health', SHA, 2)


if __name__ == '__main__':
    unittest.main()
