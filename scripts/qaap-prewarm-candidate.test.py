#!/usr/bin/env python3
"""Deterministic unit tests for qaap-prewarm-candidate (no Docker daemon)."""
import importlib.util
import json
import os
import unittest


MODULE_PATH = os.path.join(os.path.dirname(__file__), 'qaap-prewarm-candidate.py')
SPEC = importlib.util.spec_from_file_location('qaap_prewarm_candidate', MODULE_PATH)
module = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(module)

ACTIVE_ID = 'a' * 64
ROLLBACK_ID = 'b' * 64
CANDIDATE_ID = 'c' * 64
PROJECT = 'qaap-prod'
IMAGE_ID = 'sha256:' + 'd' * 64
LOCK = '/home/theia/.qaap/state/writer.lock'


def container(ident, project, service, *, status='running', image=IMAGE_ID,
              lock=LOCK, mounts=None, networks=None):
    return {
        'Id': ident,
        'Image': image,
        'Config': {
            'Image': image,
            'Labels': {
                'com.docker.compose.project': project,
                'com.docker.compose.service': service,
            },
            'Env': ([f'{module.LOCK_ENV}={lock}'] if lock is not None else []),
        },
        'State': {'Status': status},
        'HostConfig': {'RestartPolicy': {'Name': 'no'}, 'PortBindings': {}},
        'Mounts': mounts if mounts is not None else [
            {'Destination': '/home/theia/.qaap', 'Type': 'bind',
             'Source': '/srv/qaap/auth', 'RW': True},
            {'Destination': '/workspace', 'Type': 'bind',
             'Source': '/srv/qaap/workspace', 'RW': True},
        ],
        'NetworkSettings': {'Networks': networks if networks is not None else {
            'qaap-prod_default': {'NetworkID': 'e' * 64, 'Aliases': ['theia']},
        }},
    }


class FakeDocker:
    def __init__(self, state, env=None):
        self.shared = state
        self.env = env

    def run(self, args, *, check=True):
        if args[:2] == ['image', 'inspect']:
            return json.dumps([{'Id': IMAGE_ID, 'Config': {'Labels': {
                'org.qaap.writer-lock': '1'}}}])
        if args[:2] == ['network', 'inspect']:
            ident = args[2]
            network = self.shared.get('networks', {}).get(ident)
            if network is None:
                network = {'Id': 'f' * 64, 'Name': f'{PROJECT}-qaap-prewarm-{self.shared["idle_service"]}', 'Internal': True, 'Labels': {
                'com.docker.compose.project': PROJECT,
                'com.docker.compose.network': f'qaap-prewarm-{self.shared["idle_service"]}',
                }, 'Containers': {CANDIDATE_ID: {}}}
            return json.dumps([network])
        if args[:3] == ['network', 'ls', '-q']:
            return '\n'.join(self.shared.get('network_ids', ['f' * 64]))
        if args[0] == 'inspect':
            ident = args[1]
            if ident not in self.shared['containers']:
                raise module.PrewarmError('not found')
            return json.dumps([self.shared['containers'][ident]])
        if args[0] == 'ps':
            prefix = 'label=com.docker.compose.service='
            service = next(item[len(prefix):] for item in args if item.startswith(prefix))
            return '\n'.join(self.shared['service_ids'].get(service, []))
        if args[0] == 'rm':
            self.shared.setdefault('removed', []).append(args[1])
            self.shared['containers'].pop(args[1], None)
            for ids in self.shared['service_ids'].values():
                if args[1] in ids: ids.remove(args[1])
            return ''
        raise AssertionError(args)

    def inspect(self, ident):
        return json.loads(self.run(['inspect', ident]))[0]

    def inspect_network(self, ident):
        return json.loads(self.run(['network', 'inspect', ident]))[0]

    def compose(self, args):
        if args[-3:] == ['config', '--format', 'json']:
            service = self.shared['idle_service']
            config = {'name': PROJECT, 'services': {service: {
                'image': self.shared.get('image_ref', IMAGE_ID), 'restart': 'no', 'ports': [], 'depends_on': {},
                'environment': {module.LOCK_ENV: self.shared['candidate_lock']},
                'networks': {f'qaap-prewarm-{service}': {}},
            }}, 'networks': {f'qaap-prewarm-{service}': {'internal': True, 'name': f'{PROJECT}-qaap-prewarm-{service}'}}}
            return json.dumps(config)
        if 'up' in args:
            self.shared['create_args'] = args
            service = self.shared['idle_service']
            self.shared['containers'][CANDIDATE_ID] = container(
                CANDIDATE_ID, PROJECT, service, status='created',
                lock=self.shared['candidate_lock'], networks={
                f'{PROJECT}-qaap-prewarm-{service}': {
                        'NetworkID': '', 'Aliases': [],
                    },
                })
            self.shared['service_ids'].setdefault(service, []).append(CANDIDATE_ID)
            return ''
        raise AssertionError(args)


def factory(state):
    return lambda env=None: FakeDocker(state, env)


class PrewarmCandidateTests(unittest.TestCase):
    def setup_state(self, active_service, idle_service, *, lock=LOCK,
                    idle_rows=None, candidate_lock=LOCK):
        active = container(ACTIVE_ID, PROJECT, active_service, lock=lock)
        rows = {ACTIVE_ID: active}
        ids = []
        if idle_rows:
            for ident, status in idle_rows:
                rows[ident] = container(ident, PROJECT, idle_service,
                                        status=status, lock=candidate_lock)
                ids.append(ident)
        return {
            'containers': rows,
            'service_ids': {idle_service: ids},
            'active_service': active_service,
            'idle_service': idle_service,
            'candidate_lock': candidate_lock,
        }

    def invoke(self, state, idle_service):
        return module.run_candidate(ACTIVE_ID, PROJECT, idle_service, IMAGE_ID,
                                    docker_factory=factory(state))

    def test_both_color_directions_and_removes_stopped_leftovers(self):
        for active_service, idle_service in (
                ('theia', 'theia-green'), ('theia-green', 'theia')):
            with self.subTest(active=active_service, idle=idle_service):
                state = self.setup_state(active_service, idle_service,
                                         idle_rows=[(ROLLBACK_ID, 'exited')])
                result = self.invoke(state, idle_service)
                self.assertEqual(result, CANDIDATE_ID)
                self.assertNotIn(ROLLBACK_ID, state['containers'])
                self.assertEqual(state['removed'], [ROLLBACK_ID])
                self.assertEqual(state['service_ids'][idle_service], [CANDIDATE_ID])
                self.assertEqual(state['containers'][ACTIVE_ID]['State']['Status'], 'running')
                self.assertEqual(state['containers'][CANDIDATE_ID]['State']['Status'], 'created')
                args = state['create_args']
                self.assertIn('--no-recreate', args)
                self.assertIn('--no-deps', args)
                self.assertIn('--no-start', args)
                self.assertIn('--no-build', args)
                self.assertIn('--pull', args)
                self.assertIn('never', args)
                self.assertIn('up', args)
                self.assertNotIn('create', args)
                self.assertEqual(args, [
                    '-p', PROJECT, '--profile', 'green', 'up', '--no-start',
                    '--no-deps', '--no-build', '--pull', 'never', '--no-recreate',
                    '--scale', f'{idle_service}=1', idle_service,
                ])
                self.assertIn('--profile', args)
                self.assertIn('green', args)

    def test_empty_network_id_resolves_exact_association_with_both_colors_present(self):
        state = self.setup_state('theia-green', 'theia')
        state['network_ids'] = ['1' * 64, '2' * 64]
        state['networks'] = {
            '1' * 64: {'Id': '1' * 64, 'Name': f'{PROJECT}-qaap-prewarm-theia',
                       'Internal': True, 'Labels': {
                           'com.docker.compose.project': PROJECT,
                           'com.docker.compose.network': 'qaap-prewarm-theia'},
                       'Containers': {CANDIDATE_ID: {}}},
            '2' * 64: {'Id': '2' * 64, 'Name': f'{PROJECT}-qaap-prewarm-theia-green',
                       'Internal': True, 'Labels': {
                           'com.docker.compose.project': PROJECT,
                           'com.docker.compose.network': 'qaap-prewarm-theia-green'},
                       'Containers': {}},
        }
        self.assertEqual(self.invoke(state, 'theia'), CANDIDATE_ID)

    def test_empty_network_id_rejects_missing_or_ambiguous_exact_network(self):
        for network_names in ([], [f'{PROJECT}-qaap-prewarm-theia-green'],
                              [f'{PROJECT}-qaap-prewarm-theia'] * 2):
            with self.subTest(network_names=network_names):
                state = self.setup_state('theia-green', 'theia')
                ids = [str(index) * 64 for index in range(1, len(network_names) + 1)]
                state['network_ids'] = ids
                state['networks'] = {
                    ident: {'Id': ident, 'Name': name, 'Internal': True, 'Labels': {
                        'com.docker.compose.project': PROJECT,
                        'com.docker.compose.network': 'qaap-prewarm-theia'},
                        'Containers': {CANDIDATE_ID: {}}}
                    for ident, name in zip(ids, network_names)
                }
                with self.assertRaises(module.PrewarmError):
                    self.invoke(state, 'theia')
                self.assertNotIn(CANDIDATE_ID, state['containers'])

    def test_empty_network_id_rejects_wrong_network_association_key(self):
        state = self.setup_state('theia-green', 'theia')
        original_compose = FakeDocker.compose

        def wrong_association(fake, args):
            result = original_compose(fake, args)
            if 'up' in args:
                row = fake.shared['containers'][CANDIDATE_ID]['NetworkSettings']['Networks'].pop(
                    f'{PROJECT}-qaap-prewarm-theia')
                fake.shared['containers'][CANDIDATE_ID]['NetworkSettings']['Networks'][
                    f'{PROJECT}-qaap-prewarm-theia-green'] = row
            return result

        class WrongAssociationDocker(FakeDocker):
            compose = wrong_association

        with self.assertRaises(module.PrewarmError):
            module.run_candidate(ACTIVE_ID, PROJECT, 'theia', IMAGE_ID,
                                 docker_factory=lambda env=None: WrongAssociationDocker(state, env))
        self.assertNotIn(CANDIDATE_ID, state['containers'])

    def test_orphans_of_failed_runs_are_all_removed_before_creating(self):
        orphans = [(ROLLBACK_ID, 'exited'), ('9' * 64, 'created'), ('8' * 64, 'dead')]
        state = self.setup_state('theia', 'theia-green', idle_rows=orphans)
        self.assertEqual(self.invoke(state, 'theia-green'), CANDIDATE_ID)
        self.assertEqual(sorted(state['removed']), sorted(i for i, _ in orphans))
        self.assertEqual(state['service_ids']['theia-green'], [CANDIDATE_ID])

    def test_failed_validation_removes_the_replica_compose_created(self):
        state = self.setup_state('theia', 'theia-green')
        original_compose = FakeDocker.compose

        def bad_mounts(fake, args):
            result = original_compose(fake, args)
            if 'up' in args:
                fake.shared['containers'][CANDIDATE_ID]['Mounts'][0]['Source'] = '/different'
            return result

        class BadMountDocker(FakeDocker):
            compose = bad_mounts

        with self.assertRaises(module.PrewarmError):
            module.run_candidate(ACTIVE_ID, PROJECT, 'theia-green', IMAGE_ID,
                                 docker_factory=lambda env=None: BadMountDocker(state, env))
        self.assertNotIn(CANDIDATE_ID, state['containers'])
        self.assertEqual(state['service_ids']['theia-green'], [])

    def test_cleanup_only_removes_stopped_idle_containers_and_refuses_live(self):
        state = self.setup_state('theia', 'theia-green',
                                 idle_rows=[(ROLLBACK_ID, 'exited'), ('9' * 64, 'created')])
        removed = module.cleanup_idle(ACTIVE_ID, PROJECT, 'theia-green', docker_factory=factory(state))
        self.assertEqual(sorted(removed), sorted([ROLLBACK_ID, '9' * 64]))
        self.assertIn(ACTIVE_ID, state['containers'])
        state = self.setup_state('theia', 'theia-green', idle_rows=[(ROLLBACK_ID, 'running')])
        with self.assertRaises(module.PrewarmError):
            module.cleanup_idle(ACTIVE_ID, PROJECT, 'theia-green', docker_factory=factory(state))
        self.assertIn(ROLLBACK_ID, state['containers'])
        state = self.setup_state('theia', 'theia-green', idle_rows=[(ROLLBACK_ID, 'exited')])
        state['containers'][ACTIVE_ID]['State']['Status'] = 'exited'
        with self.assertRaises(module.PrewarmError):  # never clean while the opposite color is down
            module.cleanup_idle(ACTIVE_ID, PROJECT, 'theia-green', docker_factory=factory(state))
        self.assertIn(ROLLBACK_ID, state['containers'])

    def test_rejects_active_without_writer_lock(self):
        state = self.setup_state('theia', 'theia-green', lock=None)
        with self.assertRaises(module.PrewarmError):
            self.invoke(state, 'theia-green')
        self.assertNotIn(CANDIDATE_ID, state['containers'])

    def test_rejects_live_idle_service(self):
        state = self.setup_state('theia', 'theia-green',
                                 idle_rows=[(ROLLBACK_ID, 'running')])
        with self.assertRaises(module.PrewarmError):
            self.invoke(state, 'theia-green')
        self.assertNotIn(CANDIDATE_ID, state['containers'])

    def test_rejects_lock_conflict(self):
        state = self.setup_state('theia', 'theia-green', candidate_lock='/other/lock')
        with self.assertRaises(module.PrewarmError):
            self.invoke(state, 'theia-green')
        self.assertNotIn(CANDIDATE_ID, state['containers'])

    def test_rejects_incomplete_active_id_and_mutable_image(self):
        state = self.setup_state('theia', 'theia-green')
        with self.assertRaises(module.PrewarmError):
            module.run_candidate('a' * 12, PROJECT, 'theia-green', IMAGE_ID,
                                 docker_factory=factory(state))
        with self.assertRaises(module.PrewarmError):
            module.run_candidate(ACTIVE_ID, PROJECT, 'theia-green', 'qaap:latest',
                                 docker_factory=factory(state))
        self.assertNotIn(CANDIDATE_ID, state['containers'])

    def test_rejects_mount_mismatch_after_create(self):
        state = self.setup_state('theia', 'theia-green')
        original_compose = FakeDocker.compose

        def altered_compose(fake, args):
            result = original_compose(fake, args)
            if 'up' in args:
                fake.shared['containers'][CANDIDATE_ID]['Mounts'][0]['Source'] = '/different'
            return result

        class BadMountDocker(FakeDocker):
            compose = altered_compose

        with self.assertRaises(module.PrewarmError):
            module.run_candidate(ACTIVE_ID, PROJECT, 'theia-green', IMAGE_ID,
                                 docker_factory=lambda env=None: BadMountDocker(state, env))

    def test_rejects_candidate_started_by_compose(self):
        state = self.setup_state('theia', 'theia-green')
        original_compose = FakeDocker.compose

        def started_compose(fake, args):
            result = original_compose(fake, args)
            if 'up' in args:
                fake.shared['containers'][CANDIDATE_ID]['State']['Status'] = 'running'
            return result

        class StartedDocker(FakeDocker):
            compose = started_compose

        with self.assertRaises(module.PrewarmError):
            module.run_candidate(ACTIVE_ID, PROJECT, 'theia-green', IMAGE_ID,
                                 docker_factory=lambda env=None: StartedDocker(state, env))


if __name__ == '__main__':
    unittest.main()
