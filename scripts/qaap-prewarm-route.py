#!/usr/bin/env python3
"""Safely transfer the Compose DNS alias ``theia`` between the two real services.

The caller supplies the full immutable container IDs for ``--active`` and
``--candidate``; the former must be ``theia`` and the latter ``theia-green`` or
vice versa, in the same project and Caddy network. The network is expected to
be the Compose default network, which normally also contains Caddy and SearXNG.
Only endpoints advertising the reserved DNS name ``theia`` are routing
competitors; unrelated neighbors are valid.

Integration contract: initially start the candidate on an isolated network (or
with the Compose network disabled) while retaining the same shared storage and
required outbound connectivity. Compose must not independently attach it to the
Caddy network before handoff. After restart/recreation, the integrator must
again ensure isolation before running attach, since a manual network connection
is not persisted in Compose's desired state. The candidate must be alive before
attach so it can be connected; rollback starts the previous container before
reconnecting it when its saved network attachment is absent. This tool never
removes containers/networks or disconnects unrelated endpoints.

The public readiness URL must be HTTPS with valid system-trusted TLS, no
redirect, HTTP 200, and JSON exactly identifying ``ok: true``,
``state: "serving"``, and the expected build SHA. Production SHAs are 12
hexadecimal characters; longer 40-character test SHAs are also accepted.
"""
from __future__ import annotations

import argparse
import http.client
import json
import os
import re
import socket
import ssl
import subprocess
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
import sys
import urllib.parse
import urllib.request
from typing import Any


class RouteError(Exception):
    pass


class MutationUncertain(RouteError):
    """A mutation may have reached Engine but its response was not confirmed."""


class Docker:
    INSPECT_BATCH_SIZE = 64
    LOCAL_SOCKET = '/var/run/docker.sock'
    MAX_RESPONSE_BYTES = 4 * 1024 * 1024
    uncertain_error_type = MutationUncertain

    def __init__(self, timeout: int = 15) -> None:
        self.timeout = timeout
        self.socket_path, self.api_version = self._local_socket_api()
        # Resolve the transport before callers fan out read-only inspections.
        # A failed or ambiguous version probe pins this instance to the CLI.
        self._initialize_socket_api()

    @staticmethod
    def _local_socket_api() -> tuple[str | None, str | None]:
        """Use the local Engine only when standard CLI selection is unambiguous.

        Context metadata other than the built-in default, custom Docker config
        directories, TLS settings and non-local hosts are intentionally left to
        the CLI. This avoids changing contexts or guessing which daemon CLI uses.
        """
        env = os.environ
        if not sys.platform.startswith('linux'):
            return None, None
        if 'DOCKER_API_VERSION' in env:
            return None, None
        if env.get('DOCKER_CONFIG') or any(env.get(name) for name in (
                'DOCKER_TLS', 'DOCKER_TLS_VERIFY', 'DOCKER_CERT_PATH')):
            return None, None
        context = env.get('DOCKER_CONTEXT')
        if context and context != 'default':
            return None, None
        host = env.get('DOCKER_HOST')
        config_path = Path.home() / '.docker' / 'config.json'
        if config_path.exists():
            try:
                config = json.loads(config_path.read_text(encoding='utf-8'))
                if not isinstance(config, dict):
                    return None, None
                configured_context = config.get('currentContext', 'default')
            except (OSError, ValueError, AttributeError):
                return None, None
            if configured_context not in ('', 'default'):
                return None, None
        if host is not None and host != 'unix:///var/run/docker.sock':
            return None, None
        if host is not None and context:
            # Docker gives DOCKER_CONTEXT precedence; only the recognized
            # built-in context is safe to map without invoking CLI discovery.
            return None, None
        return Docker.LOCAL_SOCKET, env.get('DOCKER_API_VERSION')

    def _socket_get(self, path: str, timeout: float | None = None) -> Any:
        if not self.socket_path or (path != '/version' and not self.api_version):
            raise RouteError('Docker Engine socket is not available')
        request_timeout = self.timeout if timeout is None else max(0.001, timeout)
        connection = http.client.HTTPConnection('localhost', timeout=request_timeout)
        try:
            connection.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            connection.sock.settimeout(request_timeout)
            connection.sock.connect(self.socket_path)
            api_path = path if path == '/version' else f'/v{self.api_version}{path}'
            connection.request('GET', api_path)
            response = connection.getresponse()
            body = response.read(self.MAX_RESPONSE_BYTES + 1)
            if len(body) > self.MAX_RESPONSE_BYTES:
                raise RouteError('Docker Engine response is too large')
            if response.status != 200:
                raise RouteError('Docker Engine read failed')
            return json.loads(body)
        except RouteError:
            raise
        except (OSError, http.client.HTTPException, ValueError, TypeError) as exc:
            raise RouteError('Docker Engine read failed or timed out') from exc
        finally:
            connection.close()

    def _socket_mutation(self, path: str, payload: dict[str, Any] | None,
                         expected_status: int) -> bytes:
        """Issue one Engine mutation. An uncertain result is never retried."""
        if not self.socket_path or not self.api_version:
            raise RouteError('Docker Engine socket is not available')
        connection = http.client.HTTPConnection('localhost', timeout=self.timeout)
        body = None if payload is None else json.dumps(payload, separators=(',', ':'))
        headers = {} if body is None else {'Content-Type': 'application/json'}
        try:
            connection.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            connection.sock.settimeout(self.timeout)
            connection.sock.connect(self.socket_path)
            connection.request('POST', f'/v{self.api_version}{path}', body=body, headers=headers)
            response = connection.getresponse()
            if response.status != expected_status:
                raise RouteError('Docker Engine mutation was not confirmed')
            if expected_status == 204:
                # RFC 9110 forbids a body for 204. Do not wait for or parse one.
                return b''
            length = response.getheader('Content-Length')
            if length is None or not re.fullmatch(r'\d+', length):
                raise MutationUncertain('Docker Engine mutation response length is uncertain')
            size = int(length)
            if size > self.MAX_RESPONSE_BYTES:
                raise RouteError('Docker Engine mutation response is too large')
            response_body = response.read(size)
            if len(response_body) != size:
                raise MutationUncertain('Docker Engine mutation response was truncated')
            return response_body
        except MutationUncertain:
            raise
        except RouteError:
            raise
        except (OSError, http.client.HTTPException, ValueError, TypeError) as exc:
            raise MutationUncertain('Docker Engine mutation result is uncertain') from exc
        finally:
            connection.close()

    def stop_container(self, ident: str, grace_seconds: int) -> None:
        if not re.fullmatch(r'[0-9a-f]{64}', ident) or grace_seconds != 20:
            raise RouteError('Docker Engine stop arguments are invalid')
        self._socket_mutation(f'/containers/{ident}/stop?t=20', None, 204)

    def connect_container(self, network_id: str, ident: str, alias: str) -> None:
        if (not re.fullmatch(r'[0-9a-f]{64}', network_id)
                or not re.fullmatch(r'[0-9a-f]{64}', ident) or alias != 'theia'):
            raise RouteError('Docker Engine network arguments are invalid')
        self._socket_mutation(f'/networks/{network_id}/connect',
                              {'Container': ident, 'EndpointConfig': {'Aliases': ['theia']}}, 200)

    def update_restart_policy(self, ident: str, name: str, retry_count: int) -> None:
        """Set only RestartPolicy through one bounded Engine API request."""
        if (not re.fullmatch(r'[0-9a-f]{64}', ident)
                or name not in ('always', 'unless-stopped', 'on-failure')
                or type(retry_count) is not int or retry_count < 0
                or (name != 'on-failure' and retry_count != 0)):
            raise RouteError('Docker Engine restart policy arguments are invalid')
        payload = {'RestartPolicy': {'Name': name, 'MaximumRetryCount': retry_count}}
        response_body = self._socket_mutation(f'/containers/{ident}/update', payload, 200)
        try:
            result = json.loads(response_body)
            if (not isinstance(result, dict) or set(result) != {'Warnings'}
                    or result['Warnings'] not in (None, [])):
                raise RouteError('Docker Engine mutation response was not clean')
        except MutationUncertain:
            raise
        except RouteError:
            raise
        except (ValueError, TypeError) as exc:
            raise MutationUncertain('Docker Engine mutation result is uncertain') from exc

    def _initialize_socket_api(self) -> None:
        if not self.socket_path or self.api_version:
            return
        try:
            version = self._socket_get('/version')
            api = version.get('ApiVersion') if isinstance(version, dict) else None
            if not isinstance(api, str) or not re.fullmatch(r'(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)', api):
                raise ValueError('invalid Engine API version')
            self.api_version = api
        except (RouteError, ValueError, AttributeError):
            # A local socket that cannot be positively identified does not
            # receive reads; use the normal CLI path instead.
            self.socket_path = None
            self.api_version = None

    def run(self, *args: str) -> str:
        try:
            result = subprocess.run(['docker', *args], check=True, capture_output=True,
                                    text=True, timeout=self.timeout)
        except (subprocess.SubprocessError, OSError) as exc:
            raise RouteError('Docker command failed or timed out') from exc
        return result.stdout.strip()

    def container(self, ident: str, timeout: float | None = None) -> dict[str, Any]:
        if not re.fullmatch(r'[0-9a-f]{64}', ident):
            raise RouteError('Container ID must be the exact full ID requested')
        if self.socket_path:
            result = self._socket_get(f'/containers/{ident}/json', timeout)
            if not isinstance(result, dict) or result.get('Id') != ident:
                raise RouteError('Could not inspect requested container')
            return result
        try:
            result = json.loads(self.run('inspect', ident))
            if not isinstance(result, list) or len(result) != 1 or not isinstance(result[0], dict) or result[0].get('Id') != ident:
                raise ValueError('ambiguous container inspect')
            return result[0]
        except (ValueError, IndexError, KeyError, TypeError) as exc:
            raise RouteError('Could not inspect requested container') from exc

    def containers(self, identities: list[str]) -> dict[str, dict[str, Any]]:
        """Freshly inspect containers in bounded CLI batches, keyed by immutable ID."""
        if len(identities) != len(set(identities)):
            raise RouteError('Container inspect request is ambiguous')
        if self.socket_path:
            if any(not re.fullmatch(r'[0-9a-f]{64}', ident) for ident in identities):
                raise RouteError('Container ID must be the exact full ID requested')
            result: dict[str, dict[str, Any]] = {}
            for ident in identities:
                container = self._socket_get(f'/containers/{ident}/json')
                if not isinstance(container, dict) or container.get('Id') != ident:
                    raise RouteError('Could not inspect requested containers')
                result[ident] = container
            return result
        result: dict[str, dict[str, Any]] = {}
        for offset in range(0, len(identities), self.INSPECT_BATCH_SIZE):
            batch = identities[offset:offset + self.INSPECT_BATCH_SIZE]
            try:
                inspected = json.loads(self.run('inspect', *batch))
                if not isinstance(inspected, list) or len(inspected) != len(batch):
                    raise ValueError('ambiguous container inspect batch')
                for container in inspected:
                    ident = container.get('Id') if isinstance(container, dict) else None
                    if ident not in batch or ident in result:
                        raise ValueError('unexpected container identity in inspect batch')
                    result[ident] = container
                if any(ident not in result for ident in batch):
                    raise ValueError('missing container identity in inspect batch')
            except (ValueError, TypeError, AttributeError) as exc:
                raise RouteError('Could not inspect requested containers') from exc
        return result

    def network(self, name: str) -> dict[str, Any]:
        if not isinstance(name, str) or not name or '\x00' in name:
            raise RouteError('Could not inspect requested network')
        if self.socket_path:
            result = self._socket_get(f'/networks/{urllib.parse.quote(name, safe="")}')
            if not isinstance(result, dict) or (result.get('Name') != name and result.get('Id') != name):
                raise RouteError('Could not inspect requested network')
            return result
        try:
            result = json.loads(self.run('network', 'inspect', name))
            if not isinstance(result, list) or len(result) != 1 or not isinstance(result[0], dict) or (result[0].get('Name') != name and result[0].get('Id') != name):
                raise ValueError('ambiguous network inspect')
            return result[0]
        except (ValueError, IndexError, KeyError, TypeError) as exc:
            raise RouteError('Could not inspect requested network') from exc


def fetch_all(*calls: Any) -> list[Any]:
    """Run independent read-only Docker inspections concurrently; results keep call order, the first error wins.

    Each `docker inspect` costs one CLI exec (tens of ms on a busy VPS) and the attach/verify path issues about twenty
    of them while the site is down, so overlapping them shortens the outage without skipping any check.
    """
    if len(calls) == 1:
        return [calls[0]()]
    with ThreadPoolExecutor(max_workers=len(calls)) as pool:
        futures = [pool.submit(call) for call in calls]
        return [future.result() for future in futures]


def labels(container: dict[str, Any]) -> dict[str, str]:
    value = container.get('Config', {}).get('Labels')
    return value if isinstance(value, dict) else {}


def check_container(container: dict[str, Any], project: str, service: str, ident: str) -> None:
    actual = container.get('Id')
    if not isinstance(actual, str) or not re.fullmatch(r'[0-9a-f]{64}', actual) or actual != ident:
        raise RouteError('Container ID must be the exact full ID requested')
    lab = labels(container)
    if lab.get('com.docker.compose.project') != project or lab.get('com.docker.compose.service') != service:
        raise RouteError('Container is not the expected Compose project/service')
    if type(container.get('State', {}).get('Running')) is not bool:
        raise RouteError('Container running state is ambiguous')


def endpoint_names(endpoint: dict[str, Any]) -> set[str]:
    names: set[str] = set()
    for key in ('Aliases', 'DNSNames'):
        values = endpoint.get(key, [])
        if not isinstance(values, list) or any(not isinstance(value, str) for value in values):
            raise RouteError('Network endpoint DNS metadata is ambiguous')
        names.update(values)
    name = endpoint.get('Name')
    if name is not None:
        if not isinstance(name, str):
            raise RouteError('Network endpoint name is ambiguous')
        names.add(name.lstrip('/'))
    return names


def container_network(container: dict[str, Any], network: dict[str, Any]) -> dict[str, Any] | None:
    attached = container.get('NetworkSettings', {}).get('Networks')
    if not isinstance(attached, dict):
        raise RouteError('Container network attachments are ambiguous')
    matches = [endpoint for endpoint in attached.values()
               if isinstance(endpoint, dict) and endpoint.get('NetworkID') == network.get('Id')]
    if len(matches) > 1:
        raise RouteError('Container has ambiguous attachment to requested network')
    return matches[0] if matches else None


def active_endpoint(endpoint: dict[str, Any] | None) -> bool:
    if endpoint is None:
        return False
    endpoint_id = endpoint.get('EndpointID', '')
    if not isinstance(endpoint_id, str):
        raise RouteError('Container endpoint identity is ambiguous')
    return bool(endpoint_id)


def assert_network(net: dict[str, Any], project: str) -> None:
    if not isinstance(net.get('Id'), str) or not re.fullmatch(r'[0-9a-f]{64}', net['Id']):
        raise RouteError('Network ID is missing or ambiguous')
    if net.get('Labels', {}).get('com.docker.compose.project') != project:
        raise RouteError('Network is not owned by the requested Compose project')


def running(container: dict[str, Any]) -> bool:
    state = container.get('State', {}).get('Running')
    if type(state) is not bool:
        raise RouteError('Container running state is ambiguous')
    return state


def require_running(container: dict[str, Any], description: str) -> None:
    state = container.get('State', {})
    if state.get('Running') is not True or state.get('Paused') is True or state.get('Restarting') is True or state.get('Status') != 'running':
        raise RouteError(f'{description} must be in the running state')


def require_stopped(container: dict[str, Any], description: str) -> None:
    state = container.get('State', {})
    if state.get('Running') is not False or state.get('Paused') is True or state.get('Restarting') is True or state.get('Status') != 'exited':
        raise RouteError(f'{description} must be stopped (exited)')


def inspect_endpoints(net: dict[str, Any], docker: Docker, project: str) -> tuple[dict[str, dict[str, Any]], list[str]]:
    raw = net.get('Containers')
    if not isinstance(raw, dict):
        raise RouteError('Network endpoint list is ambiguous')
    endpoints: dict[str, dict[str, Any]] = {}
    owners: list[str] = []
    for endpoint_id, metadata in raw.items():
        if not isinstance(endpoint_id, str) or not re.fullmatch(r'[0-9a-f]{64}', endpoint_id) or not isinstance(metadata, dict):
            raise RouteError('Network endpoint identity is ambiguous')
    if raw:
        batch_inspect = getattr(docker, 'containers', None)
        inspected = (batch_inspect(list(raw)) if callable(batch_inspect) else
                     {ident: docker.container(ident) for ident in raw})
    else:
        inspected = {}
    for endpoint_id, metadata in raw.items():
        container = inspected[endpoint_id]
        if container.get('Id') != endpoint_id:
            raise RouteError('Network endpoint inspect returned a different container')
        names = endpoint_names(metadata)
        attached = container_network(container, net)
        if attached is None or not active_endpoint(attached):
            raise RouteError('Network inventory and container attachment disagree')
        if attached is not None:
            names.update(endpoint_names(attached))
        if any(value.casefold() == 'theia' for value in names):
            owners.append(endpoint_id)
        endpoints[endpoint_id] = container
    return endpoints, owners


def require_unique_owner(net: dict[str, Any], docker: Docker, project: str, owner: str | None) -> None:
    endpoints, owners = inspect_endpoints(net, docker, project)
    expected = [] if owner is None else [owner]
    if owners != expected:
        raise RouteError('Network alias theia has unexpected or ambiguous owners')
    if owner is not None and owner not in endpoints:
        raise RouteError('Expected alias owner is missing from network endpoints')


def assert_inventory(args: argparse.Namespace, docker: Docker, before: dict[str, Any]) -> dict[str, Any]:
    after, caddy = fetch_all(lambda: docker.network(args.network), lambda: docker.container(args.caddy))
    assert_network(after, args.project)
    if after['Id'] != before['Id']:
        raise RouteError('Network ID changed during route operation')
    check_container(caddy, args.project, 'caddy', args.caddy)
    caddy_ep = container_network(caddy, after)
    try:
        require_running(caddy, 'Caddy')
    except RouteError as exc:
        raise RouteError('Caddy must remain alive and attached to the requested network') from exc
    if not active_endpoint(caddy_ep) or args.caddy not in after.get('Containers', {}):
        raise RouteError('Caddy must remain alive and attached to the requested network')
    return after


def assert_inventory_unchanged(args: argparse.Namespace, docker: Docker, before: dict[str, Any],
                               inventory_snapshot: str) -> dict[str, Any]:
    after = assert_inventory(args, docker, before)
    if json.dumps(after.get('Containers'), sort_keys=True) != inventory_snapshot:
        raise RouteError('Network endpoint inventory changed before route mutation')
    return after


def tls_ready(url: str, expected: str, timeout: int) -> None:
    if not url.startswith('https://'):
        raise RouteError('Readiness URL must use HTTPS')
    request = urllib.request.Request(url, headers={'Accept': 'application/json'})
    opener = urllib.request.build_opener(urllib.request.HTTPSHandler(context=ssl.create_default_context()), NoRedirect())
    try:
        with opener.open(request, timeout=timeout) as response:
            if response.status != 200:
                raise RouteError('Public readiness endpoint did not return HTTP 200')
            payload = json.loads(response.read(4097).decode('utf-8'))
            if not isinstance(payload, dict) or payload.get('ok') is not True or payload.get('state') != 'serving' or payload.get('build') != expected:
                raise RouteError('Public readiness endpoint returned unexpected state or build SHA')
    except RouteError:
        raise
    except Exception as exc:
        raise RouteError('Public HTTPS readiness verification failed') from exc


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req: Any, fp: Any, code: int, msg: str, headers: Any, newurl: str) -> None:
        raise RouteError('Public readiness endpoint redirected')


def role_containers(args: argparse.Namespace, docker: Docker) -> tuple[dict[str, Any], dict[str, Any], dict[str, Any], dict[str, Any]]:
    if args.active == args.candidate:
        raise RouteError('Active and candidate container IDs must differ')
    batch_inspect = getattr(docker, 'containers', None)
    if callable(batch_inspect):
        containers, net = fetch_all(lambda: batch_inspect([args.caddy, args.active, args.candidate]),
                                    lambda: docker.network(args.network))
        caddy, active, candidate = (containers[ident] for ident in (args.caddy, args.active, args.candidate))
    else:
        caddy, active, candidate, net = fetch_all(
            lambda: docker.container(args.caddy), lambda: docker.container(args.active),
            lambda: docker.container(args.candidate), lambda: docker.network(args.network))
    check_container(caddy, args.project, 'caddy', args.caddy)
    active_service = labels(active).get('com.docker.compose.service')
    candidate_service = labels(candidate).get('com.docker.compose.service')
    if (active_service, candidate_service) not in (('theia', 'theia-green'), ('theia-green', 'theia')):
        raise RouteError('Active and candidate must be distinct theia/theia-green services')
    check_container(active, args.project, active_service, args.active)
    check_container(candidate, args.project, candidate_service, args.candidate)
    assert_network(net, args.project)
    caddy_ep = container_network(caddy, net)
    try:
        require_running(caddy, 'Caddy')
    except RouteError as exc:
        raise RouteError('Caddy must be alive and attached to the requested network') from exc
    if not active_endpoint(caddy_ep) or args.caddy not in net.get('Containers', {}):
        raise RouteError('Caddy must be alive and attached to the requested network')
    return caddy, active, candidate, net


def preflight(args: argparse.Namespace, docker: Docker) -> None:
    _, active, candidate, net = role_containers(args, docker)
    require_running(active, 'Active Theia')
    if container_network(active, net) is None:
        raise RouteError('Active Theia is not attached to the requested network')
    if container_network(candidate, net) is not None:
        raise RouteError('Prewarm candidate is not isolated from Caddy network')
    require_unique_owner(net, docker, args.project, args.active)


def attach(args: argparse.Namespace, docker: Docker) -> None:
    _, active, candidate, net = role_containers(args, docker)
    inventory_snapshot = json.dumps(net.get('Containers'), sort_keys=True)
    require_stopped(active, 'Previous Theia')
    require_running(candidate, 'Candidate')
    active_ep = container_network(active, net)
    candidate_ep = container_network(candidate, net)
    if active_endpoint(active_ep):
        raise RouteError('Stopped previous service still has a live network endpoint')
    if candidate_ep is not None:
        require_unique_owner(net, docker, args.project, args.candidate)
        if not active_endpoint(candidate_ep) or not any(name.casefold() == 'theia' for name in endpoint_names(candidate_ep)):
            raise RouteError('Candidate network attachment lacks alias theia')
        after = assert_inventory(args, docker, net)
        require_unique_owner(after, docker, args.project, args.candidate)
        return
    if args.active in net.get('Containers', {}) or active_endpoint(active_ep):
        raise RouteError('Stopped previous service still has a live network endpoint')
    require_unique_owner(net, docker, args.project, None)
    assert_inventory_unchanged(args, docker, net, inventory_snapshot)
    if getattr(docker, 'socket_path', None):
        docker.connect_container(net['Id'], args.candidate, 'theia')
    else:
        docker.run('network', 'connect', '--alias', 'theia', net['Id'], args.candidate)
    after = assert_inventory(args, docker, net)
    endpoint = container_network(docker.container(args.candidate), after)
    require_unique_owner(after, docker, args.project, args.candidate)
    if endpoint is None or not any(name.casefold() == 'theia' for name in endpoint_names(endpoint)):
        raise RouteError('Post-attach topology verification failed')


def verify(args: argparse.Namespace, docker: Docker) -> None:
    _, active, candidate, net = role_containers(args, docker)
    require_stopped(active, 'Previous Theia')
    require_running(candidate, 'Candidate')
    if active_endpoint(container_network(active, net)) or not active_endpoint(container_network(candidate, net)):
        raise RouteError('Candidate network topology is not the completed handoff')
    require_unique_owner(net, docker, args.project, args.candidate)
    endpoint = container_network(candidate, net)
    if endpoint is None or not any(name.casefold() == 'theia' for name in endpoint_names(endpoint)):
        raise RouteError('Candidate lacks theia DNS alias')
    assert_inventory(args, docker, net)
    tls_ready(args.version_url, args.sha, args.timeout)


def rollback(args: argparse.Namespace, docker: Docker) -> None:
    _, active, candidate, net = role_containers(args, docker)
    require_stopped(candidate, 'Candidate')
    active_ep = container_network(active, net)
    candidate_ep = container_network(candidate, net)
    inventory = net.get('Containers')
    if not isinstance(inventory, dict):
        raise RouteError('Network endpoint list is ambiguous')
    if args.candidate in inventory:
        raise RouteError('Stopped candidate still has a live network endpoint')
    if active_endpoint(candidate_ep):
        raise RouteError('Stop candidate and clear its live endpoint before rollback')
    if active_endpoint(active_ep) and active_endpoint(candidate_ep):
        raise RouteError('Ambiguous rollback topology has both services attached')
    if active_endpoint(active_ep):
        require_unique_owner(net, docker, args.project, args.active)
        if not running(active):
            docker.run('start', args.active)
        after = assert_inventory(args, docker, net)
        require_unique_owner(after, docker, args.project, args.active)
        return
    require_unique_owner(net, docker, args.project, None)
    if not running(active):
        docker.run('start', args.active)
    # Docker may restore the saved endpoint and aliases as part of start.
    after = assert_inventory(args, docker, net)
    restored = container_network(docker.container(args.active), after)
    if not active_endpoint(restored):
        inventory_snapshot = json.dumps(after.get('Containers'), sort_keys=True)
        assert_inventory_unchanged(args, docker, after, inventory_snapshot)
        docker.run('network', 'connect', '--alias', 'theia', after['Id'], args.active)
        after = assert_inventory(args, docker, net)
        restored = container_network(docker.container(args.active), after)
    if not active_endpoint(restored):
        raise RouteError('Rollback did not restore the previous network attachment')
    require_unique_owner(after, docker, args.project, args.active)
    if not any(n.casefold() == 'theia' for n in endpoint_names(restored)):
        raise RouteError('Rollback did not restore the theia DNS alias')


def parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description=__doc__)
    sub = p.add_subparsers(dest='command', required=True)
    for command in ('preflight', 'attach', 'verify', 'rollback'):
        q = sub.add_parser(command)
        q.add_argument('--project', required=True)
        q.add_argument('--network', required=True)
        q.add_argument('--caddy', required=True, help='full Caddy container ID')
        q.add_argument('--active', required=True, help='full previous Theia container ID')
        q.add_argument('--candidate', required=True, help='full prewarmed Theia container ID')
        q.add_argument('--timeout', type=int, default=15, help='Docker/HTTPS command timeout seconds')
        q.add_argument('--version-url', help='public HTTPS readiness URL')
        q.add_argument('--sha', help='expected build SHA (12 or 40 hexadecimal characters)')
        q.add_argument('--_wait-for-switch', action='store_true', help=argparse.SUPPRESS)
    return p


def main(argv: list[str] | None = None, docker: Docker | None = None) -> int:
    args = parser().parse_args(argv)
    if args.timeout < 1:
        print('ERROR: timeout must be positive', file=sys.stderr)
        return 2
    if args.command == 'verify' and (not args.version_url or not args.sha or not re.fullmatch(r'[0-9a-fA-F]{12}|[0-9a-fA-F]{40}', args.sha)):
        print('ERROR: verify requires --version-url and a 12- or 40-character hexadecimal --sha', file=sys.stderr)
        return 2
    if args._wait_for_switch:
        import select
        print('QAAP_ROUTE_ARMED', flush=True)
        ready, _, _ = select.select([sys.stdin], [], [], 180)
        if not ready or sys.stdin.readline(32) != 'QAAP_ROUTE_GO\n':
            return 2
    docker = docker or Docker(args.timeout)
    try:
        {'preflight': preflight, 'attach': attach, 'verify': verify, 'rollback': rollback}[args.command](args, docker)
    except RouteError as exc:
        print(f'ERROR: {exc}', file=sys.stderr)
        return 1
    print(f'OK: {args.command}')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
