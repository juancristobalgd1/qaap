#!/usr/bin/env python3
"""Focused regression coverage for the Blue-Green candidate environment."""

import importlib.util
import base64
import hashlib
import hmac
import json
import os
import pathlib
import shutil
import subprocess
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from unittest import mock


SCRIPT = pathlib.Path(__file__).with_name('qaap-blue-green.py')
SPEC = importlib.util.spec_from_file_location('qaap_blue_green', SCRIPT)
assert SPEC is not None and SPEC.loader is not None
qaap_blue_green = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(qaap_blue_green)


class CandidateEnvironmentTest(unittest.TestCase):
    def test_real_provider_command_and_reader_count_temp_fs_snapshots(self) -> None:
        captured: dict[str, str] = {}
        evidence = {
            'ok': True, 'conversations': 2, 'persistent': True, 'turns': 1,
            'activeTurnCountedOnce': True, 'rejectedMessageUnpersisted': True,
            'turnCompletedOnce': True, 'retryExecutedOnce': True,
        }
        with mock.patch.object(qaap_blue_green.subprocess, 'run', return_value=mock.Mock(
            returncode=0, stdout=json.dumps(evidence), stderr='')) as run:
            qaap_blue_green.rehearse_backend_admission(
                'candidate', 4873, 'generation', 'build', 'secret-token', 'caddy', '8080')
        generated = run.call_args.args[0][-1]
        lines = generated.splitlines()
        captured['first'] = next(line for line in lines if line.startswith('const firstCommand='))
        captured['retry'] = next(line for line in lines if line.startswith('const retryCommand='))
        reader_start = generated.index('const readProviderRuns=')
        reader_end = generated.index('\n};', reader_start) + 3
        captured['reader'] = generated[reader_start:reader_end]

        node = shutil.which('node')
        if not node:
            self.skipTest('Node.js is required to execute the generated provider fragment')
        with tempfile.TemporaryDirectory(prefix='qaap-bg-provider-snapshot-') as directory:
            harness = f'''const fs=require('fs');
const {{execFileSync}}=require('child_process');
const runFile={json.dumps(str(pathlib.Path(directory) / 'runs'))};
const startFile={json.dumps(str(pathlib.Path(directory) / 'started'))};
const releaseFile={json.dumps(str(pathlib.Path(directory) / 'release'))};
let stage='test';let observedStatus='none';
const assertCode=(ok,code,obtained)=>{{if(!ok)throw new Error(code+':'+obtained);}};
fs.writeFileSync(releaseFile,'release');
{captured['first']}
execFileSync('/bin/sh',['-lc',firstCommand]);
{captured['retry']}
execFileSync('/bin/sh',['-lc',retryCommand]);
{captured['reader']}
assertCode(readProviderRuns(runFile,'first')===1,'one-active','count=1');
assertCode(readProviderRuns(runFile,'retry')===1,'one-retry','count=1');
const snapshot=fs.readFileSync(runFile,'utf8');
fs.writeFileSync(runFile,snapshot+'first\\n');
assertCode(readProviderRuns(runFile,'first')===2,'duplicate','count=2');
fs.writeFileSync(runFile,'');
assertCode(readProviderRuns(runFile,'first')===0,'zero','count=0');
fs.writeFileSync(runFile,'first\\nextra\\n');
try{{readProviderRuns(runFile,'first');throw new Error('malformed marker accepted');}}
catch(error){{assertCode(error.message.endsWith('provider-run-marker-malformed'),'malformed','line-count=2');}}
process.stdout.write(JSON.stringify({{active:1,retry:1,duplicate:2,zero:0,malformedLines:2}}));
'''
            result = subprocess.run([node, '-e', harness], check=False, text=True,
                                    stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=10)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout), {
            'active': 1, 'retry': 1, 'duplicate': 2, 'zero': 0, 'malformedLines': 2,
        })

    def test_admission_rehearsal_checks_expected_ids_and_active_turn_state(self) -> None:
        evidence = {
            'ok': True, 'conversations': 2, 'persistent': True, 'turns': 1,
            'activeTurnCountedOnce': True, 'rejectedMessageUnpersisted': True,
            'turnCompletedOnce': True, 'retryExecutedOnce': True,
        }
        with mock.patch.object(qaap_blue_green.subprocess, 'run', return_value=mock.Mock(
            returncode=0, stdout=json.dumps(evidence), stderr='')) as run:
            qaap_blue_green.rehearse_backend_admission(
                'candidate', 4873, 'generation', 'build', 'secret-token', 'caddy', '8080')
        script = run.call_args.args[0][-1]
        self.assertIn("rowsById.has(beforeConv.id)&&rowsById.has(afterConv.id)", script)
        self.assertIn("rowsById.get(beforeConv.id).status==='streaming'", script)
        self.assertIn("rowsById.get(afterConv.id).status==='idle'", script)
        self.assertIn("activeConversation.messages.length===1", script)
        self.assertIn("last.activeTurns===0&&last.conversationHttp===200", script)
        self.assertIn("message.clientMessageId===expected.clientMessageId", script)
        self.assertIn("taskStates.every(state=>state==='completed')", script)
        self.assertEqual(script.count('waitForSuccessfulTurn(beforeConv.id,'), 2)

    def test_settlement_wait_validates_real_two_turn_sequence_and_rejects_invalid_snapshots(self) -> None:
        with mock.patch.object(qaap_blue_green.subprocess, 'run', return_value=mock.Mock(
            returncode=0, stdout=json.dumps({
                'ok': True, 'conversations': 2, 'persistent': True, 'turns': 1,
                'activeTurnCountedOnce': True, 'rejectedMessageUnpersisted': True,
                'turnCompletedOnce': True, 'retryExecutedOnce': True,
            }), stderr='')) as run:
            qaap_blue_green.rehearse_backend_admission(
                'candidate', 4873, 'generation', 'build', 'secret-token', 'caddy', '8080')
        script = run.call_args.args[0][-1]
        start = script.index('const persistenceReady=')
        end = script.index('\nconst key=', start)
        helper = script[start:end]
        harness = f'''let stage='test';let observedResult;let observedStatus='200';
const p={{port:4873}};const snapshots=[];let index=0;let drainIndex=0;let drainStates=[];let activeTurns=0;
const ready={{rowsReady:true,storageUnavailable:false,writeFailed:false,debouncePending:false,queuedWrites:0,unsavedRows:0,streamingConversations:0,pending:false}};
const request=async()=>({{status:200,body:JSON.stringify({{activeTurns:0,drainEvidence:{{persistence:drainStates[Math.min(drainIndex++,drainStates.length-1)]}}}})}});
const decode=result=>JSON.parse(result.body);
const getConversation=async()=>({{status:200,body:JSON.stringify(snapshots[Math.min(index++,snapshots.length-1)]||{{}})}});
const waitFor=async(predicate)=>{{for(let i=0;i<8;i++){{if(await predicate())return;}}throw Error('timed out');}};
{helper}
(async()=>{{
 const first={{clientMessageId:'first-id',reply:'first reply'}};
 const second={{clientMessageId:'second-id',reply:'second reply'}};
 const user=(clientMessageId,taskState)=>({{id:'server-'+clientMessageId,clientMessageId,role:'user',...(taskState?{{turnVerdict:{{taskState}}}}:{{}})}});
 const agent=content=>({{id:'agent-'+content,role:'agent',content}});
 drainStates=[{{...ready,debouncePending:true}},ready];
 snapshots.push({{status:'streaming',messages:[user('first-id')]}});
 snapshots.push({{status:'idle',messages:[user('first-id','completed'),agent('first reply')]}});
 await waitForSuccessfulTurn('conversation',[first],'first turn');
 if(index!==2)throw Error('did not wait through first-turn persistence skew');
 index=0;snapshots.length=0;drainIndex=0;drainStates=[{{...ready,storageUnavailable:true}},{{...ready,writeFailed:true}},ready];
 snapshots.push({{status:'idle',messages:[{{id:'server-first',role:'user',turnVerdict:{{taskState:'completed'}}}},agent('first reply')]}});
 await waitForSuccessfulTurn('conversation',[{{userMessageId:'server-first',reply:'first reply'}}],'server id fallback');
 if(drainIndex!==3)throw Error('did not wait through persistence error recovery');
 index=0;snapshots.length=0;drainIndex=0;drainStates=[{{...ready,queuedWrites:'0'}}];
 try{{await waitForSuccessfulTurn('conversation',[{{userMessageId:'server-first',reply:'first reply'}}],'malformed persistence');throw Error('malformed persistence accepted');}}catch(error){{if(error.message==='malformed persistence accepted')throw error;}}
 index=0;snapshots.length=0;drainIndex=0;drainStates=[{{...ready,queuedWrites:1}},ready];
 snapshots.push({{status:'idle',messages:[{{id:'server-first',role:'user',turnVerdict:{{taskState:'completed'}}}},agent('first reply')]}});
 await waitForSuccessfulTurn('conversation',[{{userMessageId:'server-first',reply:'first reply'}}],'queued write recovery');
 index=0;snapshots.length=0;drainIndex=0;drainStates=[ready];
 snapshots.push({{status:'streaming',messages:[user('first-id','completed'),agent('first reply'),user('second-id')]}});
 snapshots.push({{status:'idle',messages:[user('first-id','completed'),agent('first reply'),user('second-id','completed'),agent('second reply')]}});
 await waitForSuccessfulTurn('conversation',[first,second],'retry turn');
 if(index!==2)throw Error('did not wait for the full retry sequence');
 const reject=async(messages,label)=>{{index=0;snapshots.length=0;snapshots.push({{status:'idle',messages}});try{{await waitForSuccessfulTurn('conversation',[first,second],label);throw Error(label+' accepted');}}catch(error){{if(error.message===label+' accepted')throw error;}}}};
 await reject([user('first-id','completed'),agent('first reply'),user('second-id','completed'),user('second-id','completed'),agent('second reply')],'duplicate user');
 await reject([user('first-id','completed'),agent('first reply'),user('second-id','completed'),agent('wrong reply')],'wrong response');
 await reject([user('first-id','completed'),agent('first reply'),user('second-id','failed'),agent('second reply')],'failed task');
 process.stdout.write(JSON.stringify({{firstTurnPolls:2,retryTurnPolls:2,duplicateRejected:true,wrongResponseRejected:true,failedTaskRejected:true}}));
}})().catch(error=>{{process.stderr.write(error.stack);process.exitCode=1;}});
'''
        node = shutil.which('node')
        self.assertIsNotNone(node, 'Node.js is required to execute the real settlement helper')
        result = subprocess.run([node, '-e', harness], check=False,
                                text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=10)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout), {
            'firstTurnPolls': 2, 'retryTurnPolls': 2, 'duplicateRejected': True,
            'wrongResponseRejected': True, 'failedTaskRejected': True,
        })

    def test_admission_rehearsal_failure_diagnostic_is_classified_and_sanitized(self) -> None:
        with mock.patch.object(qaap_blue_green.subprocess, 'run', return_value=mock.Mock(
            returncode=1,
            stdout='',
            stderr=json.dumps({
                'diagnostic': 'backend-admission-rehearsal',
                'stage': '/qaap/api/agent-conversations',
                'errorType': 'Error',
                'expected': 'accepted-conversation-identifiers-mismatch',
                'obtained': 'HTTP 200',
            }),
        )):
            with self.assertRaisesRegex(
                qaap_blue_green.DeployError,
                'stage=/qaap/api/agent-conversations; type=Error; expected=accepted-conversation-identifiers-mismatch; obtained=HTTP 200',
            ) as error:
                qaap_blue_green.rehearse_backend_admission(
                    'candidate', 4873, 'generation', 'build', 'secret-token', 'caddy', '8080')
        self.assertNotIn('secret-token', str(error.exception))

    def test_rehearsal_flag_supplies_only_inert_local_auth_configuration(self) -> None:
        self.assertEqual(qaap_blue_green.rehearsal_oauth_args({'QAAP_BG_REHEARSAL': '1'}), [
            '--env', 'QAAP_GITHUB_CLIENT_ID=qaap-blue-green-smoke',
            '--env', 'QAAP_GITHUB_CLIENT_SECRET=not-a-real-secret',
            '--env', 'QAAP_OAUTH_PUBLIC_URL=http://127.0.0.1:4874',
            '--env', 'NODE_ENV=development',
            '--env', 'QAAP_CLOUD_MODE=local',
            '--env', 'QAAP_SKIP_AUTH=true',
        ])

    def test_production_candidate_gets_no_rehearsal_credentials(self) -> None:
        self.assertEqual(qaap_blue_green.rehearsal_oauth_args({
            'QAAP_GITHUB_CLIENT_ID': 'production-client',
            'QAAP_GITHUB_CLIENT_SECRET': 'production-secret',
            'QAAP_OAUTH_PUBLIC_URL': 'https://qaap.example',
        }), [])

    def test_candidate_generation_is_instance_scoped_and_fence_is_rehearsal_only(self) -> None:
        script = SCRIPT.read_text()
        self.assertIn("--env', 'QAAP_BG_ENABLE_ADMISSION_FENCE=1'", script)
        self.assertIn("f'QAAP_BG_GENERATION={name}'", script)
        self.assertIn("secrets.token_urlsafe(32)", script)
        self.assertIn("f'QAAP_BG_ADMISSION_TOKEN={admission_token}'", script)
        self.assertFalse(qaap_blue_green.RETIREMENT_ADMISSION_FENCING_AVAILABLE)

    def test_candidate_admission_token_is_redacted_from_command_failures(self) -> None:
        secret = 'temporary-rehearsal-secret'
        failed = mock.Mock(returncode=1, stderr=f'bad value {secret}')
        with mock.patch.object(qaap_blue_green.subprocess, 'run', return_value=failed):
            with self.assertRaises(qaap_blue_green.DeployError) as error:
                qaap_blue_green.run('docker', 'run', '--env', f'QAAP_BG_ADMISSION_TOKEN={secret}')
        self.assertNotIn(secret, str(error.exception))
        self.assertIn('QAAP_BG_ADMISSION_TOKEN=<redacted>', str(error.exception))

    def test_drain_evidence_requires_complete_integer_counts(self) -> None:
        self.assertTrue(qaap_blue_green.empty_drain_evidence({
            'ready': True, 'frontendConnections': 0, 'activeTurns': 0,
            'activeConnections': 0, 'activeRequests': 0, 'build': 'old-version',
            'drainEvidence': {'persistence': {'rowsReady': True, 'storageUnavailable': False,
                'writeFailed': False, 'debouncePending': False, 'queuedWrites': 0,
                'unsavedRows': 0, 'streamingConversations': 0, 'pending': False}},
            'turnCoverage': 'complete', 'retirementAuthorized': True,
            'tenantCoverage': 'complete', 'tenantInventoryCount': 0, 'tenantProbeResults': 0,
            'tenantBusyCount': 0, 'tenantRunningTasks': 0, 'tenantActiveConnections': 0,
            'tenantActiveRequests': 0, 'tenantObservedActiveTurns': 0,
        }, 'old-version'))
        for incomplete in (
            None, {}, {'ready': False, 'frontendConnections': 0, 'activeTurns': 0},
            {'ready': True, 'frontendConnections': 0},
            {'ready': True, 'frontendConnections': False, 'activeTurns': 0},
            {'ready': True, 'frontendConnections': 1, 'activeTurns': 0},
            {'ready': True, 'frontendConnections': 0, 'activeTurns': 1},
            {'ready': True, 'frontendConnections': 0, 'activeTurns': 0,
             'drainEvidence': {'persistence': {'rowsReady': True}}},
        ):
            self.assertFalse(qaap_blue_green.empty_drain_evidence(incomplete), repr(incomplete))

    def test_typed_persistence_evidence_requires_ready_idle_store_state(self) -> None:
        ready = {'rowsReady': True, 'storageUnavailable': False, 'writeFailed': False,
                 'debouncePending': False, 'queuedWrites': 0, 'unsavedRows': 0,
                 'streamingConversations': 0, 'pending': False}
        self.assertTrue(qaap_blue_green.persistence_evidence_ready({'persistence': ready}))
        for change in ({'rowsReady': False}, {'storageUnavailable': True}, {'writeFailed': True},
                       {'debouncePending': True}, {'queuedWrites': 1}, {'unsavedRows': 1},
                       {'streamingConversations': 1}, {'pending': True}, {'queuedWrites': False}):
            self.assertFalse(qaap_blue_green.persistence_evidence_ready(
                {'persistence': {**ready, **change}}), repr(change))
        for malformed in (None, {}, {'persistence': None}, {'persistence': []}):
            self.assertFalse(qaap_blue_green.persistence_evidence_ready(malformed), repr(malformed))

    def test_command_timeout_is_fail_closed(self) -> None:
        with mock.patch.object(qaap_blue_green.subprocess, 'run', side_effect=qaap_blue_green.subprocess.TimeoutExpired('docker', 5)):
            with self.assertRaisesRegex(qaap_blue_green.DeployError, 'command timed out'):
                qaap_blue_green.run('docker', 'exec', 'candidate', 'node', '-e', 'probe', timeout=5)


class TenantActivityCoverageTest(unittest.TestCase):
    @staticmethod
    def tenant(login: str, container_id: str | None = None, running: bool = True) -> dict:
        return {
            'Id': container_id or f'id-{login}', 'Name': f'/{login}-backend',
            'Config': {'Labels': {
                'com.qaap.managed': 'true', 'com.qaap.namespace': '',
                'com.qaap.tenant-backend': 'true', 'com.qaap.tenant-login': login,
            }, 'Env': ['QAAP_TENANT_BACKEND_SECRET=' + ('x' * 40), 'PORT=4873']},
            'State': {'Running': running, 'Paused': False},
        }

    @staticmethod
    def status(**changes: object) -> dict:
        return {
            'busy': False, 'runningTasks': 0, 'connectionCoverage': 'observed',
            'activeConnections': 0, 'activeRequests': 0, 'observedActiveTurns': 0,
            'turnSourceCoverage': 'observed', **changes,
        }

    def test_inventory_distinguishes_confirmed_empty_from_unavailable(self) -> None:
        with mock.patch.object(qaap_blue_green, 'run', return_value=''):
            self.assertEqual(qaap_blue_green.tenant_inventory(), ({}, True))
        with mock.patch.object(qaap_blue_green, 'run', side_effect=qaap_blue_green.DeployError('daemon unavailable')):
            self.assertEqual(qaap_blue_green.tenant_inventory(), ({}, False))

    def test_multiple_tenants_aggregate_activity_and_exclude_probe_socket(self) -> None:
        records = [self.tenant('alice'), self.tenant('bob')]
        with mock.patch.object(qaap_blue_green, 'run', side_effect=['id-alice\nid-bob', json.dumps(records),
                                                                     'id-alice\nid-bob', json.dumps(records)]), \
                mock.patch.object(qaap_blue_green, 'probe_tenant', side_effect=[
                    self.status(activeConnections=0, activeRequests=0),
                    self.status(busy=True, runningTasks=1, activeConnections=2,
                                activeRequests=1, observedActiveTurns=1),
                ]):
            sample = qaap_blue_green.tenant_activity_snapshot()
        self.assertEqual(sample['tenantCoverage'], 'complete')
        self.assertEqual(sample['tenantInventoryCount'], 2)
        self.assertEqual(sample['tenantBusyCount'], 1)
        self.assertEqual(sample['tenantActiveConnections'], 2)
        self.assertEqual(sample['tenantActiveRequests'], 1)
        self.assertEqual(sample['tenantObservedActiveTurns'], 1)

    def test_missing_probe_and_timeout_are_incomplete(self) -> None:
        record = self.tenant('alice')
        for result in (None, self.status(activeConnections=None)):
            with self.subTest(result=result), \
                    mock.patch.object(qaap_blue_green, 'run', side_effect=['id-alice', json.dumps([record]),
                                                                           'id-alice', json.dumps([record])]), \
                    mock.patch.object(qaap_blue_green, 'probe_tenant', return_value=result):
                self.assertEqual(qaap_blue_green.tenant_activity_snapshot()['tenantCoverage'], 'unknown')

    def test_signed_probe_runs_inside_tenant_over_loopback(self) -> None:
        tenant = {'id': 'container-id', 'secret': 's' * 40, 'port': '4873'}
        with mock.patch.object(qaap_blue_green.time, 'time', return_value=123.456), \
                mock.patch.object(qaap_blue_green.subprocess, 'run', return_value=mock.Mock(
                    returncode=0, stdout=json.dumps(self.status()), stderr='')) as command:
            result = qaap_blue_green.probe_tenant(tenant, 'alice')
        self.assertEqual(result, self.status())
        args, kwargs = command.call_args
        self.assertEqual(args[0][:4], ['docker', 'exec', '-i', 'container-id'])
        self.assertEqual(args[0][4:6], ['node', '-e'])
        payload = json.loads(kwargs['input'])
        issued_at = 123456
        signature = hmac.new(tenant['secret'].encode(),
                              f'busy-probe\0alice\0{issued_at}'.encode(), hashlib.sha256).digest()
        expected = f'{issued_at}.' + base64.urlsafe_b64encode(signature).decode().rstrip('=')
        self.assertEqual(payload, {'port': 4873, 'token': expected})
        self.assertIn("host:'127.0.0.1'", args[0][6])
        self.assertIn("path:'/qaap/api/cloud/runtime/busy'", args[0][6])

    def test_changing_inventory_identity_is_incomplete(self) -> None:
        before = self.tenant('alice')
        after = self.tenant('alice', 'replacement-id')
        with mock.patch.object(qaap_blue_green, 'run', side_effect=['id-alice', json.dumps([before]),
                                                                     'replacement-id', json.dumps([after])]), \
                mock.patch.object(qaap_blue_green, 'probe_tenant', return_value=self.status()):
            self.assertEqual(qaap_blue_green.tenant_activity_snapshot()['tenantCoverage'], 'unknown')

    def test_coverage_recovers_after_a_busy_sample_settles(self) -> None:
        record = self.tenant('alice')
        inventory = ['id-alice', json.dumps([record])] * 4
        active = self.status(busy=True, runningTasks=1, observedActiveTurns=1)
        with mock.patch.object(qaap_blue_green, 'run', side_effect=inventory), \
                mock.patch.object(qaap_blue_green, 'probe_tenant', side_effect=[active, self.status()]):
            first = qaap_blue_green.tenant_activity_snapshot()
            recovered = qaap_blue_green.tenant_activity_snapshot()
        self.assertEqual(first['tenantCoverage'], 'complete')
        self.assertEqual(first['tenantRunningTasks'], 1)
        self.assertEqual(recovered['tenantCoverage'], 'complete')
        self.assertEqual(recovered['tenantRunningTasks'], 0)


class ManagedCaddyRouteTest(unittest.TestCase):
    def test_isolated_smoke_sites_both_disable_automatic_https(self) -> None:
        source = pathlib.Path(__file__).resolve().parent / 'qaap-blue-green-smoke-test.sh'
        script = source.read_text()
        self.assertIn('http://:$PORT {', script)
        self.assertIn('http://witness.local:$PORT {', script)

    def test_checked_in_multisite_template_uses_supported_managed_seam(self) -> None:
        source = pathlib.Path(__file__).resolve().parents[1] / 'deploy/caddy/Caddyfile'
        with tempfile.TemporaryDirectory() as directory:
            path = pathlib.Path(directory) / 'Caddyfile'
            original = source.read_text()
            path.write_text(original)
            qaap_blue_green.replace_managed_upstream(path, 'candidate:4874', 'theia:4873')
            self.assertEqual(path.read_text(), original.replace(
                'reverse_proxy theia:{$THEIA_PORT:4873} {',
                'reverse_proxy candidate:4874 {', 1))

    def test_only_managed_upstream_changes_and_multisite_config_survives(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = pathlib.Path(directory) / 'Caddyfile'
            original = ('(qaap_app) {\n    header X-Content-Type-Options nosniff\n'
                        '    # QAAP_BLUE_GREEN_MANAGED_UPSTREAM\n'
                        '    reverse_proxy old:4873 {\n        lb_try_duration 60s\n'
                        '        stream_close_delay 5m\n    }\n}\n'
                        'qaap.example {\n    reverse_proxy qaap_app\n}\n'
                        'witness.example {\n    header X-Witness stable\n'
                        '    respond "witness-stable"\n}\n')
            path.write_text(original)
            qaap_blue_green.replace_managed_upstream(path, 'candidate:4874', 'old:4873')
            self.assertEqual(path.read_text(), original.replace(
                'reverse_proxy old:4873 {', 'reverse_proxy candidate:4874 {'))

    def test_missing_ambiguous_drift_and_wrong_destination_fail_closed(self) -> None:
        cases = [
            'reverse_proxy old:4873 {\n',
            '# QAAP_BLUE_GREEN_MANAGED_UPSTREAM\nreverse_proxy old:4873 {\n'
            '# QAAP_BLUE_GREEN_MANAGED_UPSTREAM\nreverse_proxy old:4873 {\n',
            '# QAAP_BLUE_GREEN_MANAGED_UPSTREAM\nreverse_proxy drift:4873 {\n',
            '# QAAP_BLUE_GREEN_MANAGED_UPSTREAM\nreverse_proxy other:4873 {\n',
        ]
        for content in cases:
            with self.subTest(content=content), tempfile.TemporaryDirectory() as directory:
                path = pathlib.Path(directory) / 'Caddyfile'
                path.write_text(content)
                with self.assertRaises(qaap_blue_green.DeployError):
                    qaap_blue_green.replace_managed_upstream(path, 'candidate:4874', 'old:4873')
                self.assertEqual(path.read_text(), content)

    def test_replace_preserves_mode_and_recovery_is_idempotent(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = pathlib.Path(directory) / 'Caddyfile'
            path.write_text('# QAAP_BLUE_GREEN_MANAGED_UPSTREAM\nreverse_proxy old:4873 {\n}\n')
            path.chmod(0o640)
            journal = {'phase': 'switching', 'previous_upstream': 'old:4873',
                       'candidate_upstream': 'candidate:4874'}
            with mock.patch.object(qaap_blue_green, 'caddy_reload') as reload_caddy:
                with mock.patch.object(qaap_blue_green, 'effective_upstream', return_value='old:4873'):
                    qaap_blue_green.recover_route(path, journal, 'test-caddy')
                    reload_caddy.assert_not_called()
                qaap_blue_green.replace_managed_upstream(path, 'candidate:4874', 'old:4873')
                with mock.patch.object(qaap_blue_green, 'effective_upstream', side_effect=[
                        'old:4873', 'old:4873', 'candidate:4874', 'old:4873']):
                    qaap_blue_green.recover_route(path, journal, 'test-caddy')
                    reload_caddy.assert_called_once_with(path, 'test-caddy')
            self.assertEqual(path.stat().st_mode & 0o777, 0o640)
            self.assertEqual(qaap_blue_green.managed_upstream(path), 'old:4873')

    def test_recovery_reloads_when_file_is_previous_but_live_caddy_is_candidate(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = pathlib.Path(directory) / 'Caddyfile'
            path.write_text('# QAAP_BLUE_GREEN_MANAGED_UPSTREAM\nreverse_proxy old:4873 {\n}\n')
            journal = {'phase': 'switching', 'previous_upstream': 'old:4873',
                       'candidate_upstream': 'candidate:4874'}
            with mock.patch.object(qaap_blue_green, 'caddy_reload') as reload_caddy, \
                    mock.patch.object(qaap_blue_green, 'effective_upstream', side_effect=[
                        'candidate:4874', 'old:4873']):
                qaap_blue_green.recover_route(path, journal, 'test-caddy')
                reload_caddy.assert_called_once_with(path, 'test-caddy')
            self.assertEqual(qaap_blue_green.managed_upstream(path), 'old:4873')

    def test_recovery_uses_exact_loaded_destination_and_rejects_third_live_route(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = pathlib.Path(directory) / 'Caddyfile'
            content = '# QAAP_BLUE_GREEN_MANAGED_UPSTREAM\nreverse_proxy old:4873 {\n}\n'
            path.write_text(content)
            journal = {'phase': 'switching', 'previous_upstream': 'old:4873',
                       'candidate_upstream': 'candidate:4874'}
            with mock.patch.object(qaap_blue_green, 'caddy_reload') as reload_caddy, \
                    mock.patch.object(qaap_blue_green, 'effective_upstream', return_value='old:4873'):
                qaap_blue_green.recover_route(path, journal, 'test-caddy')
                reload_caddy.assert_not_called()
            with mock.patch.object(qaap_blue_green, 'caddy_reload') as reload_caddy, \
                    mock.patch.object(qaap_blue_green, 'effective_upstream', return_value='operator:4873'):
                with self.assertRaises(qaap_blue_green.DeployError):
                    qaap_blue_green.recover_route(path, journal, 'test-caddy')
                reload_caddy.assert_not_called()
            self.assertEqual(path.read_text(), content)

    def test_recovery_rejects_third_destination_without_overwriting(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = pathlib.Path(directory) / 'Caddyfile'
            content = '# QAAP_BLUE_GREEN_MANAGED_UPSTREAM\nreverse_proxy operator:4873 {\n}\n'
            path.write_text(content)
            journal = {'phase': 'switching', 'previous_upstream': 'old:4873',
                       'candidate_upstream': 'candidate:4874'}
            with mock.patch.object(qaap_blue_green, 'caddy_reload') as reload_caddy:
                with self.assertRaises(qaap_blue_green.DeployError):
                    qaap_blue_green.recover_route(path, journal, 'test-caddy')
                reload_caddy.assert_not_called()
            self.assertEqual(path.read_text(), content)

    def test_recovery_keeps_failure_journal_when_post_reload_route_proof_fails(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = pathlib.Path(directory) / 'Caddyfile'
            path.write_text('# QAAP_BLUE_GREEN_MANAGED_UPSTREAM\nreverse_proxy old:4873 {\n}\n')
            journal = {'phase': 'switching', 'previous_upstream': 'old:4873',
                       'candidate_upstream': 'candidate:4874'}
            with mock.patch.object(qaap_blue_green, 'caddy_reload'), \
                    mock.patch.object(qaap_blue_green, 'effective_upstream', side_effect=[
                        'candidate:4874', 'operator:4999']):
                with self.assertRaises(qaap_blue_green.DeployError):
                    qaap_blue_green.recover_route(path, journal, 'test-caddy')
            self.assertEqual(qaap_blue_green.managed_upstream(path), 'old:4873')

    def test_preparing_recovery_never_inspects_or_reloads_route(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = pathlib.Path(directory) / 'Caddyfile'
            journal = {'phase': 'preparing'}
            with mock.patch.object(qaap_blue_green, 'confirm_previous_route') as confirm, \
                    mock.patch.object(qaap_blue_green, 'recover_route') as recover:
                qaap_blue_green.recover_pending_route(path, journal, 'test-caddy')
                confirm.assert_called_once_with(path, journal, 'test-caddy')
                recover.assert_not_called()


class CaddyRouteObservationTest(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.path = pathlib.Path(self.temp.name) / 'Caddyfile'
        self.path.write_text('# QAAP_BLUE_GREEN_MANAGED_UPSTREAM\nreverse_proxy old:4873 {\n'
                             ' lb_try_duration 60s\n lb_try_interval 250ms\n}\n')
        self.managed = {'handler': 'reverse_proxy', 'upstreams': [{'dial':
            'qaap-managed-route-identity.invalid:65535'}], 'load_balancing': {
                'try_duration': 60000000000, 'try_interval': 250000000}}

    def tearDown(self) -> None:
        self.temp.cleanup()

    def observe(self, loaded_route: dict, adapted_route: dict | None = None,
                shared_destination_site: bool = False) -> str:
        route = adapted_route or self.managed
        adapted_routes = [{'handle': [route]}]
        loaded_routes = [{'handle': [loaded_route]}]
        adapted_servers = {'srv0': {'routes': adapted_routes}}
        loaded_servers = {'srv0': {'routes': loaded_routes}}
        if shared_destination_site:
            adapted_servers['srv1'] = {'routes': [{'handle': [route]}]}
            loaded_copy = json.loads(json.dumps(loaded_route))
            loaded_servers['srv1'] = {'routes': [{'handle': [loaded_copy]}]}
        adapted = {'apps': {'http': {'servers': adapted_servers}}}
        calls: list[tuple[str, ...]] = []

        def fake_run(*args: str, **_: object) -> str:
            calls.append(args)
            if any('2019/config/apps/http/servers' in arg for arg in args):
                return json.dumps(loaded_servers)
            if 'adapt' in args:
                return json.dumps(adapted)
            return ''

        with mock.patch.object(qaap_blue_green, 'run', side_effect=fake_run):
            result = qaap_blue_green.effective_upstream('caddy-test', ('old:4873',), self.path)
        self.assertTrue(any('container:caddy-test' in args for args in calls))
        self.assertFalse(any('-p' in args for args in calls))
        return result

    def test_identity_survives_shared_destination_numeric_durations_and_same_build(self) -> None:
        loaded = json.loads(json.dumps(self.managed))
        loaded['upstreams'][0]['dial'] = 'old:4873'
        loaded['load_balancing'] = {'try_duration': 60000000000, 'try_interval': 250000000}
        self.assertEqual(self.observe(loaded, shared_destination_site=True), 'old:4873')

    def test_rejects_third_destination_and_multiple_dials(self) -> None:
        for upstreams in ([{'dial': 'unexpected:4873'}],
                          [{'dial': 'old:4873'}, {'dial': 'unexpected:4873'}]):
            with self.subTest(upstreams=upstreams):
                loaded = json.loads(json.dumps(self.managed))
                loaded['upstreams'] = upstreams
                with self.assertRaises(qaap_blue_green.DeployError):
                    self.observe(loaded)

    def test_rejects_same_timing_other_host_and_route_drift(self) -> None:
        loaded = json.loads(json.dumps(self.managed))
        loaded['upstreams'][0]['dial'] = 'old:4873'
        other = json.loads(json.dumps(self.managed))
        other['upstreams'][0]['dial'] = 'old:4873'
        with self.assertRaises(qaap_blue_green.DeployError):
            self.observe(loaded, {'handler': 'subroute', 'routes': [other]})
        drifted = json.loads(json.dumps(loaded))
        drifted['headers'] = {'request': {'set': {'X-Drift': ['yes']}}}
        with self.assertRaises(qaap_blue_green.DeployError):
            self.observe(drifted)

    def test_effective_upstream_is_checked_after_successful_cutover(self) -> None:
        source = (SCRIPT.read_text())
        self.assertIn("effective_upstream(caddy, (candidate_upstream,), caddyfile)", source)


class CandidateRetirementTest(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.root = pathlib.Path(self.temp.name)
        self.state = self.root / 'transaction.json'
        self.caddyfile = self.root / 'Caddyfile'
        self.caddyfile.write_text('reverse_proxy candidate:4874 {\n')
        self.journal = {
            'phase': 'committed', 'previous_upstream': 'old-candidate:4874',
            'candidate_upstream': 'candidate:4874', 'container': 'candidate',
        }
        self.state.write_text(json.dumps(self.journal))
        self.env = mock.patch.dict(os.environ, {
            'QAAP_BG_STATE_FILE': str(self.state),
            'QAAP_BG_CADDYFILE': str(self.caddyfile),
            'QAAP_BG_CADDY_CONTAINER': 'test-caddy',
            'QAAP_BG_RETIRE_CONTAINER': 'old-candidate',
            'QAAP_BG_RETIRE_VERSION': 'old-version',
            'QAAP_BG_RETIRE_NETWORK': 'old-net',
            'QAAP_BG_DRAIN_TIMEOUT_SECONDS': '2',
        })
        self.env.start()

    def tearDown(self) -> None:
        self.env.stop()
        self.temp.cleanup()

    @staticmethod
    def docker_container(running: bool = True) -> str:
        return json.dumps([{
            'Config': {'Labels': {
                'com.qaap.blue-green.candidate': 'true',
                'com.qaap.blue-green.version': 'old-version',
            }},
            'State': {'Running': running},
            'NetworkSettings': {'Networks': {'old-net': {}}},
        }])

    def run_with_evidence(self, samples: list[dict[str, object]]) -> list[tuple[str, ...]]:
        calls: list[tuple[str, ...]] = []
        evidence = iter(samples)
        inspect_count = 0
        network_inspect_count = 0

        def fake_run(*args: str, **_kwargs: object) -> str:
            nonlocal inspect_count, network_inspect_count
            calls.append(args)
            if args[:2] == ('docker', 'inspect'):
                inspect_count += 1
                return self.docker_container(inspect_count == 1)
            if args[:3] == ('docker', 'network', 'inspect'):
                network_inspect_count += 1
                attached = {'old': {'Name': 'old-candidate'}, 'caddy': {'Name': 'test-caddy'}} if network_inspect_count == 1 else {'caddy': {'Name': 'test-caddy'}}
                return json.dumps([{'Labels': {'com.qaap.blue-green.network': 'true'}, 'Containers': attached}])
            if args[:2] == ('docker', 'exec'):
                return json.dumps(next(evidence, samples[-1]))
            return ''

        with mock.patch.object(qaap_blue_green, 'run', side_effect=fake_run), \
                mock.patch.object(qaap_blue_green.time, 'sleep'), \
                mock.patch.object(qaap_blue_green.time, 'monotonic', side_effect=[0, 0, 0, 0, 0, 2]), \
                mock.patch.object(qaap_blue_green, 'RETIREMENT_ADMISSION_FENCING_AVAILABLE', True):
            qaap_blue_green.retire_committed_candidate()
        return calls

    def test_zero_counts_without_admission_authorization_never_stops_candidate(self) -> None:
        empty = {'ready': True, 'frontendConnections': 0, 'activeTurns': 0, 'turnCoverage': 'observed', 'retirementAuthorized': False}
        with self.assertRaisesRegex(qaap_blue_green.DeployError, 'timed out'):
            self.run_with_evidence([empty])
        self.assertEqual(json.loads(self.state.read_text())['phase'], 'committed')

    def test_final_recheck_catches_new_session_and_keeps_candidate(self) -> None:
        empty = self.empty_status()
        busy = {**empty, 'frontendConnections': 1}
        calls: list[tuple[str, ...]] = []

        evidence = iter([empty, empty, busy])

        def fake_run(*args: str, **_kwargs: object) -> str:
            calls.append(args)
            if args[:2] == ('docker', 'inspect'):
                return self.docker_container()
            if args[:3] == ('docker', 'network', 'inspect'):
                return json.dumps([{'Labels': {'com.qaap.blue-green.network': 'true'},
                                    'Containers': {'old': {'Name': 'old-candidate'}, 'caddy': {'Name': 'test-caddy'}}}])
            if args[:2] == ('docker', 'exec'):
                return json.dumps(next(evidence))
            return ''

        with mock.patch.object(qaap_blue_green, 'run', side_effect=fake_run), \
                mock.patch.object(qaap_blue_green.time, 'sleep'):
            with self.assertRaises(qaap_blue_green.DeployError):
                qaap_blue_green.retire_committed_candidate()
        self.assertFalse(any(call[1] == 'stop' for call in calls if len(call) > 1))
        self.assertEqual(json.loads(self.state.read_text())['phase'], 'committed')

    @staticmethod
    def empty_status() -> dict[str, object]:
        return {
            'ready': True, 'frontendConnections': 0, 'activeTurns': 0,
            'activeConnections': 0, 'activeRequests': 0, 'build': 'old-version',
            'turnCoverage': 'complete', 'retirementAuthorized': True,
            'drainEvidence': {'persistence': {'rowsReady': True, 'storageUnavailable': False,
                'writeFailed': False, 'debouncePending': False, 'queuedWrites': 0,
                'unsavedRows': 0, 'streamingConversations': 0, 'pending': False}},
        }

    def test_complete_zero_evidence_gracefully_stops_and_removes_candidate(self) -> None:
        calls = self.run_with_evidence([self.empty_status(), self.empty_status(), self.empty_status()])
        operations = [call[1] for call in calls if len(call) > 1]
        self.assertIn('stop', operations)
        self.assertIn('rm', operations)
        journal = json.loads(self.state.read_text())
        self.assertEqual(journal['phase'], 'retired')
        self.assertEqual(journal['journal_kind'], 'retirement')
        self.assertTrue(qaap_blue_green.empty_drain_evidence(journal['drain_evidence'], 'old-version'), repr(journal['drain_evidence']))
        self.assertEqual(journal['drain_evidence']['samples'], 3)

    def test_wrong_target_identity_fails_before_docker_mutation(self) -> None:
        os.environ['QAAP_BG_RETIRE_CONTAINER'] = 'candidate'
        with mock.patch.object(qaap_blue_green, 'run') as docker:
            with self.assertRaises(qaap_blue_green.DeployError):
                qaap_blue_green.retire_committed_candidate()
        docker.assert_not_called()

    def test_timeout_keeps_container_and_network(self) -> None:
        calls: list[tuple[str, ...]] = []

        def fake_run(*args: str, **_kwargs: object) -> str:
            calls.append(args)
            if args[:2] == ('docker', 'inspect'):
                return self.docker_container()
            if args[:3] == ('docker', 'network', 'inspect'):
                return json.dumps([{'Labels': {'com.qaap.blue-green.network': 'true'},
                                    'Containers': {'old': {'Name': 'old-candidate'}, 'caddy': {'Name': 'test-caddy'}}}])
            if args[:2] == ('docker', 'exec'):
                return json.dumps({'ready': True, 'frontendConnections': 2, 'activeTurns': 0, 'turnCoverage': 'unknown', 'retirementAuthorized': False})
            return ''

        with mock.patch.object(qaap_blue_green, 'run', side_effect=fake_run), \
                mock.patch.object(qaap_blue_green.time, 'sleep'), \
                mock.patch.object(qaap_blue_green.time, 'monotonic', side_effect=[0, 0, 0, 2]), \
                mock.patch.object(qaap_blue_green, 'RETIREMENT_ADMISSION_FENCING_AVAILABLE', True):
            with self.assertRaisesRegex(qaap_blue_green.DeployError, 'timed out'):
                qaap_blue_green.retire_committed_candidate()
        self.assertFalse(any(call[1] in ('stop', 'rm', 'disconnect') for call in calls if len(call) > 1))
        self.assertEqual(json.loads(self.state.read_text())['phase'], 'committed')

    def test_idempotent_retry_accepts_only_confirmed_missing_container(self) -> None:
        self.journal.update({'phase': 'retired', 'retired_container': 'old-candidate'})
        self.state.write_text(json.dumps(self.journal))

        def missing(*_args: str, **_kwargs: object) -> str:
            raise qaap_blue_green.DeployError('command failed: Error: No such object: old-candidate')

        with mock.patch.object(qaap_blue_green, 'run', side_effect=missing):
            with mock.patch.object(qaap_blue_green, 'RETIREMENT_ADMISSION_FENCING_AVAILABLE', True):
                self.assertEqual(qaap_blue_green.retire_committed_candidate(), 0)

    def test_retirement_is_disabled_without_admission_fencing(self) -> None:
        with mock.patch.object(qaap_blue_green, 'run') as docker:
            with self.assertRaisesRegex(qaap_blue_green.DeployError, 'new admissions can be fenced'):
                qaap_blue_green.retire_committed_candidate()
        docker.assert_not_called()


if __name__ == '__main__':
    unittest.main()
