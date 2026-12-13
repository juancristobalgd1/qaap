#!/usr/bin/env python3
"""Create one stopped, isolated Compose replica for a Qaap blue/green handoff.

Contract: pass the complete ID of the running color, its Compose project, the
opposite (idle) service name (``theia`` or ``theia-green``), and a locally
available immutable ``sha256:…`` image ID. The updater's Compose context is
inherited from ``COMPOSE_FILE`` (including its rootless override) and the
project's normal ``.env``. Compose is run with profile ``green`` and a
temporary override: the requested image is pinned, build/restart/dependencies
and published ports are disabled, and the service joins only an internal
prewarm network. The ordinary service environment and mounts remain in force.

The requested service must be opposite the active container, in the same
project, and have a compatible writer-lock path and identical shared mounts.
Stopped leftovers of the idle service (a failed earlier candidate, or a color
retired by an old release) are removed first, so the idle service never holds
more than the one new replica; a live or transitional one is refused. The new
container must be a single replica left in ``created`` state, use the exact
image ID, and carry the expected project and service labels; if validation
fails after Compose created it, it is removed again. Nothing is ever started.
On success stdout is exactly the complete new container ID; diagnostics contain
no resolved config or environment values.

``--cleanup-only`` removes just the stopped idle-service containers (used after
a failed run); it needs ``--active-id``, ``--project`` and ``--idle-service``.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shlex
import subprocess
import sys
import tempfile
from pathlib import PurePosixPath
from typing import Any, Sequence


CONTAINER_ID = re.compile(r'[0-9a-f]{64}\Z')
IMAGE_ID = re.compile(r'sha256:[0-9a-f]{64}\Z')
IMAGE_DIGEST_REF = re.compile(r'[^\s"\'`]+@sha256:[0-9a-f]{64}\Z')
SERVICES = {'theia', 'theia-green'}
LOCK_ENV = 'QAAP_WRITER_LOCK_FILE'


class PrewarmError(Exception):
    """An invariant could not be proven safely."""


SECRET_ASSIGNMENT = re.compile(r'(?i)([\w.-]*(?:secret|token|passw(?:or)?d|key|credential|auth)[\w.-]*)\s*[=:]\s*\S+')
URL_CREDENTIALS = re.compile(r'(://[^\s/:@]+):[^\s/@]+@')


def failure_detail(command: Sequence[str], returncode: int, stderr: str) -> str:
    """Build a failure message with the failing command and the redacted last 20 stderr lines."""
    tail = [line for line in stderr.splitlines() if line.strip()][-20:]
    lines = [SECRET_ASSIGNMENT.sub(r'\1=<redacted>', URL_CREDENTIALS.sub(r'\1:<redacted>@', line)) for line in tail]
    detail = '\n'.join(lines) if lines else '(no stderr)'
    return f'Docker command failed (exit {returncode}): {shlex.join(command)}\n{detail}'


class Docker:
    def __init__(self, env: dict[str, str] | None = None):
        self.env = env

    def run(self, args: Sequence[str], *, check: bool = True) -> str:
        try:
            result = subprocess.run(['docker', *args], text=True, capture_output=True,
                                    timeout=30, check=False, env=self.env)
        except (OSError, subprocess.SubprocessError) as exc:
            raise PrewarmError('Docker command failed or timed out') from exc
        if check and result.returncode:
            # Stdout is never included. Stderr is limited to its last lines and redacted, because Compose errors can echo env values.
            raise PrewarmError(failure_detail(['docker', *args], result.returncode, result.stderr))
        return result.stdout.strip()

    def inspect(self, ident: str) -> dict[str, Any]:
        try:
            rows = json.loads(self.run(['inspect', ident]))
            if not isinstance(rows, list) or len(rows) != 1 or rows[0].get('Id') != ident:
                raise ValueError()
            return rows[0]
        except (ValueError, TypeError, json.JSONDecodeError) as exc:
            raise PrewarmError('requested container identity is missing or ambiguous') from exc

    def inspect_network(self, ident: str) -> dict[str, Any]:
        try:
            rows = json.loads(self.run(['network', 'inspect', ident]))
            if not isinstance(rows, list) or len(rows) != 1 or rows[0].get('Id') != ident:
                raise ValueError()
            return rows[0]
        except (ValueError, TypeError, json.JSONDecodeError) as exc:
            raise PrewarmError('prewarm network identity is missing or ambiguous') from exc

    def compose(self, args: Sequence[str]) -> str:
        return self.run(['compose', *args])


def labels(container: dict[str, Any]) -> dict[str, Any]:
    value = ((container.get('Config') or {}).get('Labels'))
    return value if isinstance(value, dict) else {}


def env_map(container: dict[str, Any]) -> dict[str, str]:
    result: dict[str, str] = {}
    for row in ((container.get('Config') or {}).get('Env') or []):
        if isinstance(row, str) and '=' in row:
            key, value = row.split('=', 1)
            result[key] = value
    return result


def configured_environment(service: dict[str, Any]) -> dict[str, str]:
    value = service.get('environment') or {}
    if isinstance(value, dict):
        return {key: str(item) for key, item in value.items() if item is not None}
    if isinstance(value, list):
        return dict(item.split('=', 1) for item in value if isinstance(item, str) and '=' in item)
    raise PrewarmError('resolved Compose environment is ambiguous')


def require_identity(container: dict[str, Any], ident: str, project: str,
                     service: str) -> None:
    if not CONTAINER_ID.fullmatch(ident) or container.get('Id') != ident:
        raise PrewarmError('container ID must be the exact full ID requested')
    lab = labels(container)
    if (lab.get('com.docker.compose.project') != project or
            lab.get('com.docker.compose.service') != service):
        raise PrewarmError('container project or service identity does not match')


def state(container: dict[str, Any]) -> str:
    value = (container.get('State') or {}).get('Status')
    if value not in {'created', 'running', 'paused', 'restarting', 'removing',
                     'exited', 'dead'}:
        raise PrewarmError('container state is missing or ambiguous')
    return value


def mount_signature(container: dict[str, Any]) -> tuple[tuple[str, str, str, bool], ...]:
    mounts = container.get('Mounts')
    if not isinstance(mounts, list):
        raise PrewarmError('container mount inventory is ambiguous')
    signature: list[tuple[str, str, str, bool]] = []
    destinations: set[str] = set()
    for mount in mounts:
        if not isinstance(mount, dict):
            raise PrewarmError('container mount inventory is ambiguous')
        destination = mount.get('Destination')
        kind = mount.get('Type')
        source = mount.get('Source') if kind == 'bind' else mount.get('Name')
        rw = mount.get('RW')
        if (not isinstance(destination, str) or not destination.startswith('/') or
                destination in destinations or kind not in {'bind', 'volume', 'tmpfs'} or
                not isinstance(source, str) or type(rw) is not bool):
            raise PrewarmError('container mount identity is incomplete or ambiguous')
        destinations.add(destination)
        signature.append((destination, kind, source, rw))
    return tuple(sorted(signature))


def parse_ids(output: str) -> list[str]:
    ids = [row for row in output.splitlines() if row]
    if any(not CONTAINER_ID.fullmatch(value) for value in ids) or len(ids) != len(set(ids)):
        raise PrewarmError('Compose container inventory is ambiguous')
    return ids


def service_ids(docker: Docker, service: str, project: str) -> list[str]:
    raw = docker.run(['ps', '-aq', '--no-trunc', '--filter',
                      f'label=com.docker.compose.project={project}', '--filter',
                      f'label=com.docker.compose.service={service}', '--filter',
                      'label=com.docker.compose.oneoff=False'])
    return parse_ids(raw)


def remove_stopped_idle(docker: Docker, project: str, idle_service: str) -> list[str]:
    """Remove every stopped container of the idle service; refuse live/transitional ones."""
    removed: list[str] = []
    for ident in service_ids(docker, idle_service, project):
        row = docker.inspect(ident)
        require_identity(row, ident, project, idle_service)
        if state(row) in {'running', 'paused', 'restarting', 'removing'}:
            raise PrewarmError('idle service already has a live or transitional container')
        docker.run(['rm', ident])
        removed.append(ident)
    return removed


def discard_created(docker: Docker, project: str, idle_service: str) -> None:
    """Best effort: remove replicas Compose left in `created` state after a failed run."""
    try:
        for ident in service_ids(docker, idle_service, project):
            if state(docker.inspect(ident)) == 'created':
                docker.run(['rm', ident], check=False)
    except PrewarmError:
        pass


def network_key_for(service: str) -> str:
    # Compose matches an existing network by its project + network-key labels, NOT by its name. Both colors used to
    # share the key `qaap-prewarm` with a different `name`, so preparing one color made Compose "recreate" (remove)
    # the other color's network, which fails with "has active endpoints" while the daemon still lists the stopped
    # container's endpoint. One key per color keeps the two networks unrelated to each other.
    return f'qaap-prewarm-{service}'


def safe_config(docker: Docker, service: str, project: str, image_ref: str,
                network_name: str) -> None:
    network_key = network_key_for(service)
    # Compose's resolved config stays in-process and is never printed or logged.
    try:
        value = json.loads(docker.compose(['-p', project, '--profile', 'green',
                                           'config', '--format', 'json']))
        if value.get('name') != project:
            raise ValueError()
        target = value['services'][service]
        environment = configured_environment(target)
        if environment.get(LOCK_ENV) in (None, ''):
            raise ValueError()
        if target.get('image') != image_ref or target.get('restart') != 'no':
            raise ValueError()
        if target.get('ports') not in (None, []):
            raise ValueError()
        if target.get('depends_on') not in (None, {}, []):
            raise ValueError()
        if target.get('container_name'):
            raise ValueError()
        networks = target.get('networks')
        if not isinstance(networks, dict) or set(networks) != {network_key}:
            raise ValueError()
        network = value.get('networks', {}).get(network_key, {})
        if network.get('internal') is not True or network.get('name') != network_name:
            raise ValueError()
    except (KeyError, TypeError, ValueError, json.JSONDecodeError) as exc:
        raise PrewarmError('resolved Compose candidate config failed safety checks') from exc


def override_text(service: str, image_ref: str, network_name: str) -> str:
    # Compose merge tags are required so inherited ports, dependencies, and networks
    # cannot survive the isolated preparation override.
    return (f'services:\n'
            f'  {service}:\n'
            f'    image: {image_ref}\n'
            f'    build: !reset null\n'
            f'    restart: "no"\n'
            f'    ports: !reset []\n'
            f'    depends_on: !reset []\n'
            f'    networks: !override\n'
            f'      {network_key_for(service)}: {{}}\n'
            f'networks:\n'
            f'  {network_key_for(service)}:\n'
            f'    internal: true\n'
            f'    name: {network_name}\n'
            f'    labels:\n'
            f'      qaap.prewarm: "true"\n')


def compose_env_with_override(path: str) -> dict[str, str]:
    env = os.environ.copy()
    current = env.get('COMPOSE_FILE', '')
    if current:
        files = current.split(os.pathsep)
        for base, overrides in (
                ('compose.yaml', ('compose.override.yaml', 'compose.override.yml')),
                ('compose.yml', ('compose.override.yaml', 'compose.override.yml')),
                ('docker-compose.yaml', ('docker-compose.override.yaml', 'docker-compose.override.yml')),
                ('docker-compose.yml', ('docker-compose.override.yaml', 'docker-compose.override.yml'))):
            if base in files:
                files.extend(name for name in overrides if os.path.isfile(name) and name not in files)
        env['COMPOSE_FILE'] = os.pathsep.join([*files, path])
    else:
        # Preserve default file discovery by naming the discovered base file.
        # Compose automatically merges docker-compose.override.yml only when it
        # discovers the default docker-compose.yml. Make both discovered files
        # explicit so appending our override does not drop the user's override.
        base = next((name for name in ('compose.yaml', 'compose.yml',
                                       'docker-compose.yaml', 'docker-compose.yml')
                     if os.path.isfile(name)), None)
        if not base:
            raise PrewarmError('Compose file context could not be identified')
        files = [base]
        override_candidates = ({'compose.yaml': ('compose.override.yaml', 'compose.override.yml'),
                                'compose.yml': ('compose.override.yaml', 'compose.override.yml'),
                                'docker-compose.yaml': ('docker-compose.override.yaml', 'docker-compose.override.yml'),
                                'docker-compose.yml': ('docker-compose.override.yaml', 'docker-compose.override.yml')})[base]
        files.extend(name for name in override_candidates if os.path.isfile(name))
        env['COMPOSE_FILE'] = os.pathsep.join([*files, path])
    return env


def network_ids(container: dict[str, Any]) -> set[str]:
    networks = ((container.get('NetworkSettings') or {}).get('Networks'))
    if not isinstance(networks, dict):
        raise PrewarmError('container network inventory is ambiguous')
    ids: set[str] = set()
    for item in networks.values():
        if not isinstance(item, dict) or not isinstance(item.get('NetworkID', ''), str):
            raise PrewarmError('container network identity is ambiguous')
        if item.get('NetworkID'):
            ids.add(item['NetworkID'])
    return ids


def run_candidate(active_id: str, project: str, idle_service: str, image_id: str,
                  docker_factory=Docker) -> str:
    if idle_service not in SERVICES or not project or any(c.isspace() for c in project):
        raise PrewarmError('project and idle service are invalid')
    if not CONTAINER_ID.fullmatch(active_id):
        raise PrewarmError('active container ID must be complete')
    if not IMAGE_ID.fullmatch(image_id):
        raise PrewarmError('image must be an immutable sha256 ID')
    active_service = 'theia-green' if idle_service == 'theia' else 'theia'

    active_docker = docker_factory()
    active = active_docker.inspect(active_id)
    require_identity(active, active_id, project, active_service)
    if state(active) != 'running':
        raise PrewarmError('active container must be running')
    active_env = env_map(active)
    lock_path = active_env.get(LOCK_ENV, '')
    if (not lock_path.startswith('/home/theia/.qaap/') or lock_path.endswith('/') or
            PurePosixPath(lock_path).as_posix() != lock_path):
        raise PrewarmError('active container has no canonical writer lock')
    active_mounts = mount_signature(active)

    image = json.loads(active_docker.run(['image', 'inspect', image_id]))
    if not isinstance(image, list) or len(image) != 1 or image[0].get('Id') != image_id:
        raise PrewarmError('immutable candidate image is unavailable or ambiguous')
    image_labels = ((image[0].get('Config') or {}).get('Labels') or {})
    if image_labels.get('org.qaap.writer-lock') != '1':
        raise PrewarmError('candidate image is not writer-lock compatible')

    configured_image = os.environ.get('QAAP_THEIA_IMAGE', '')
    image_ref = configured_image if configured_image else image_id
    if configured_image and not IMAGE_DIGEST_REF.fullmatch(configured_image):
        raise PrewarmError('configured Theia image must be an immutable digest reference')
    if configured_image:
        resolved = json.loads(active_docker.run(['image', 'inspect', configured_image]))
        if not isinstance(resolved, list) or len(resolved) != 1 or resolved[0].get('Id') != image_id:
            raise PrewarmError('configured Theia digest does not resolve to the validated image ID')
    network_name = f'{project}-qaap-prewarm-{idle_service}'
    with tempfile.TemporaryDirectory(prefix='qaap-prewarm-') as tmp:
        override = os.path.join(tmp, 'compose.prewarm.override.yml')
        with open(override, 'w', encoding='utf-8') as stream:
            stream.write(override_text(idle_service, image_ref, network_name))
        docker = docker_factory(compose_env_with_override(override))
        safe_config(docker, idle_service, project, image_ref, network_name)
        # Confirm effective lock env matches active without exposing config values.
        config = json.loads(docker.compose(['-p', project, '--profile', 'green',
                                            'config', '--format', 'json']))
        if config.get('name') != project:
            raise PrewarmError('resolved Compose project differs from requested project')
        candidate_env = configured_environment(config['services'][idle_service])
        if candidate_env.get(LOCK_ENV) != lock_path:
            raise PrewarmError('candidate writer lock differs from active container')

        remove_stopped_idle(docker, project, idle_service)
        before_ids = service_ids(docker, idle_service, project)
        if before_ids:
            raise PrewarmError('idle service still has containers after cleanup')
        try:
            # --no-recreate keeps Compose from touching anything that survived; with the idle
            # service empty this is one replica.
            docker.compose(['-p', project, '--profile', 'green', 'up', '--no-start',
                            '--no-deps', '--no-build', '--pull', 'never', '--no-recreate',
                            '--scale', f'{idle_service}=1', idle_service])
            after_ids = service_ids(docker, idle_service, project)
            new_ids = list(after_ids)
            if len(new_ids) != 1 or len(after_ids) != 1:
                raise PrewarmError('Compose did not create exactly one candidate replica')
            candidate_id = new_ids[0]
            candidate = docker.inspect(candidate_id)
            require_identity(candidate, candidate_id, project, idle_service)
            if state(candidate) != 'created':
                raise PrewarmError('candidate was not left in created state')
            if candidate.get('Image') != image_id or (candidate.get('Config') or {}).get('Image') != image_ref:
                raise PrewarmError('candidate does not use the exact requested image ID')
            if mount_signature(candidate) != active_mounts:
                raise PrewarmError('candidate shared mounts differ from active container')
            if env_map(candidate).get(LOCK_ENV) != lock_path:
                raise PrewarmError('candidate writer lock differs from active container')
            actual_env = env_map(candidate)
            if any(actual_env.get(key) != value for key, value in candidate_env.items()):
                raise PrewarmError('candidate environment differs from resolved Compose config')
            host_config = candidate.get('HostConfig') or {}
            if ((host_config.get('RestartPolicy') or {}).get('Name') not in ('no', '') or
                    host_config.get('PortBindings') not in (None, {})):
                raise PrewarmError('candidate has a restart policy or published ports')
            if network_ids(candidate) & network_ids(active):
                raise PrewarmError('candidate shares a network with the active container')
            candidate_networks = (candidate.get('NetworkSettings') or {}).get('Networks')
            if not isinstance(candidate_networks, dict) or len(candidate_networks) != 1:
                raise PrewarmError('candidate must have only the dedicated prewarm network')
            network_row = next(iter(candidate_networks.values()))
            if network_row.get('NetworkID'):
                network = docker.inspect_network(network_row['NetworkID'])
            else:
                # Docker's name filter is substring based, so inspect every result
                # and resolve only the exact network name.
                if list(candidate_networks) != [network_name]:
                    raise PrewarmError('candidate prewarm network association is missing or ambiguous')
                listed_ids = docker.run(['network', 'ls', '-q', '--no-trunc',
                                         '--filter', f'name={network_name}']).splitlines()
                if (not listed_ids or any(not CONTAINER_ID.fullmatch(ident) for ident in listed_ids) or
                        len(listed_ids) != len(set(listed_ids))):
                    raise PrewarmError('candidate prewarm network name is missing or ambiguous')
                exact_networks = []
                for ident in listed_ids:
                    inspected = docker.inspect_network(ident)
                    if inspected.get('Name') == network_name:
                        exact_networks.append(inspected)
                if len(exact_networks) != 1:
                    raise PrewarmError('candidate prewarm network name is missing or ambiguous')
                network = exact_networks[0]
            network_labels = network.get('Labels') or {}
            endpoints = network.get('Containers') or {}
            if (network.get('Name') != network_name or network.get('Internal') is not True or
                    network_labels.get('com.docker.compose.project') != project or
                    network_labels.get('com.docker.compose.network') != network_key_for(idle_service) or
                    not isinstance(endpoints, dict) or not set(endpoints).issubset(after_ids)):
                raise PrewarmError('candidate network is not an isolated project prewarm network')
            current_active = active_docker.inspect(active_id)
            if (current_active.get('Id') != active_id or state(current_active) != 'running' or
                    current_active.get('Image') != active.get('Image')):
                raise PrewarmError('active container changed during candidate preparation')
            return candidate_id
        except Exception:
            # Never leave a half-validated replica behind (it would pin the rejected image).
            discard_created(docker, project, idle_service)
            raise


def cleanup_idle(active_id: str, project: str, idle_service: str, docker_factory=Docker) -> list[str]:
    """Remove the idle color's stopped containers, only while the opposite color is running."""
    if idle_service not in SERVICES or not CONTAINER_ID.fullmatch(active_id):
        raise PrewarmError('project, idle service and complete active ID are required')
    active_service = 'theia-green' if idle_service == 'theia' else 'theia'
    docker = docker_factory()
    active = docker.inspect(active_id)
    require_identity(active, active_id, project, active_service)
    if state(active) != 'running':
        raise PrewarmError('active container must be running')
    return remove_stopped_idle(docker, project, idle_service)


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--active-id', required=True)
    parser.add_argument('--project', required=True)
    parser.add_argument('--idle-service', required=True, choices=sorted(SERVICES))
    parser.add_argument('--image-id')
    parser.add_argument('--cleanup-only', action='store_true',
                        help='remove stopped idle-service containers and exit (after a failed run)')
    args = parser.parse_args(argv)
    try:
        if args.cleanup_only:
            cleanup_idle(args.active_id, args.project, args.idle_service)
            return 0
        if not args.image_id:
            parser.error('--image-id is required unless --cleanup-only')
        candidate_id = run_candidate(args.active_id, args.project, args.idle_service,
                                     args.image_id)
    except (PrewarmError, json.JSONDecodeError, KeyError, TypeError) as exc:
        print(f'qaap-prewarm-candidate: {exc}', file=sys.stderr)
        return 1
    print(candidate_id)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
