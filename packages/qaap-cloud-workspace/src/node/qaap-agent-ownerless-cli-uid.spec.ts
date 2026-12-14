// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { QaapAgentTaskRunnerContext } from './qaap-agent-task-runner-context';
import { QaapAgentTaskRunner } from './qaap-agent-task-runner';
import { logDetectedAgentsExtracted } from './qaap-agent-task-runner-render2';
import { buildQaapOwnerlessAgentInvocation, type QaapOwnerlessAgentRunAs } from './qaap-agent-task-runner-utils';
import {
    clearNativeAgentModelCache,
    prepareNativeAgentModels,
    setNativeModelCatalogStoreDirForTests,
    setOwnerlessNativeModelDiscoveryPolicy,
    type NativeModelDiscoverySpawn,
} from './qaap-agent-native-models';

/**
 * Release gate (deploy of 90c063d): no pi|qaiq|claude|codex|opencode process may run as the backend uid where
 * agents drop privileges. Specs cannot switch uid: they assert the identity each run is given.
 */
const posixIt = process.platform === 'win32' ? it.skip : it;

const DROPPED: QaapOwnerlessAgentRunAs = { env: { PATH: '/usr/bin', HOME: '/tmp/qaap-agent-home' }, identity: { uid: 1001, gid: 1001 } };
const AS_BACKEND: QaapOwnerlessAgentRunAs = { env: { PATH: '/usr/bin' } };

/** A runner without DI whose owner-less policy and `setpriv` are fixed by the test. */
/** `false`: no trusted setpriv on this host. */
function runnerWith(runAs: QaapOwnerlessAgentRunAs, setpriv: string | false = '/usr/bin/setpriv'): QaapAgentTaskRunner {
    const runner = Object.create(QaapAgentTaskRunner.prototype) as QaapAgentTaskRunner;
    Object.assign(runner, {
        ownerlessAgentRunAs: () => runAs,
        ownerlessSetpriv: () => setpriv || undefined,
        probedAgentBins: new Set<string>(),
    });
    return runner;
}

/** argv after setpriv's `--`, without the optional coreutils `timeout -k 2 <s>` wrapper. */
function commandAfterDrop(args: readonly string[]): string[] {
    const command = args.slice(args.indexOf('--') + 1);
    return /(^|\/)timeout$/.test(command[0] ?? '') ? command.slice(4) : command;
}

describe('owner-less agent CLI runs never use the backend uid where agents drop privileges', () => {

    describe('buildQaapOwnerlessAgentInvocation', () => {
        it('does not run at all where the CLI must not run here', () => {
            expect(buildQaapOwnerlessAgentInvocation('claude', ['auth', 'status'], undefined, 5_000)).to.equal(undefined);
        });

        it('keeps the command unchanged without a privilege drop (desktop/local)', () => {
            expect(buildQaapOwnerlessAgentInvocation('claude', ['auth', 'status'], AS_BACKEND, 5_000)).to.deep.equal({ file: 'claude', args: ['auth', 'status'] });
        });

        it('drops to the agent uid/gid with setpriv from /, the CLI last', () => {
            const invocation = buildQaapOwnerlessAgentInvocation('opencode', ['models'], DROPPED, 5_000, () => '/usr/bin/setpriv')!;
            expect(invocation.file).to.equal('/usr/bin/setpriv');
            expect(invocation.args.slice(0, 6)).to.deep.equal(['--reuid', '1001', '--regid', '1001', '--clear-groups', '--']);
            expect(commandAfterDrop(invocation.args)).to.deep.equal(['opencode', 'models']);
            expect(invocation.cwd).to.equal('/');
        });

        it('fails closed without a trusted setpriv', () => {
            expect(buildQaapOwnerlessAgentInvocation('opencode', ['models'], DROPPED, 5_000, () => undefined)).to.equal(undefined);
        });
    });

    describe('model listing without an owner (runner spawner)', () => {
        it('runs as the backend, unchanged, without a drop', () => {
            const spawn = runnerWith(AS_BACKEND).nativeModelDiscoverySpawner()('grok', ['models']);
            expect(spawn).to.include({ file: 'grok' });
            expect(spawn?.args).to.deep.equal(['models']);
        });

        it('runs as the agent uid in the agent HOME when agents drop privileges', () => {
            const spawn = runnerWith(DROPPED).nativeModelDiscoverySpawner()('claude', ['-p']) as NativeModelDiscoverySpawn;
            expect(spawn.file).to.equal('/usr/bin/setpriv');
            expect(spawn.args.slice(0, 4)).to.deep.equal(['--reuid', '1001', '--regid', '1001']);
            expect(commandAfterDrop(spawn.args)).to.deep.equal(['claude', '-p']);
            expect(spawn.cwd).to.equal('/');
            expect(spawn.env?.HOME).to.equal('/tmp/qaap-agent-home');
        });

        it('skips the CLI (curated catalog) where it must not run here or no setpriv exists', () => {
            expect(runnerWith(undefined).nativeModelDiscoverySpawner()('agy', ['models'])).to.equal(undefined);
            expect(runnerWith(DROPPED, false).nativeModelDiscoverySpawner()('cursor-agent', ['models'])).to.equal(undefined);
        });

        it('installs no policy spawner for desktop/local, so the cold-cache refresh keeps running as before', () => {
            const runner = runnerWith(AS_BACKEND) as unknown as { ownerlessNativeModelDiscoverySpawner(): unknown };
            expect(runner.ownerlessNativeModelDiscoverySpawner()).to.equal(undefined);
            const dropped = runnerWith(DROPPED) as unknown as { ownerlessNativeModelDiscoverySpawner(): unknown };
            expect(dropped.ownerlessNativeModelDiscoverySpawner()).to.be.a('function');
        });
    });

    describe('cold-cache refresh without a spawner (native models policy)', () => {
        let restore: () => void = () => undefined;
        let sandbox: string;
        let previousStoreDir: string | undefined;
        beforeEach(() => {
            sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-ownerless-catalog-'));
            previousStoreDir = setNativeModelCatalogStoreDirForTests(sandbox);
            clearNativeAgentModelCache();
        });
        afterEach(() => {
            restore();
            clearNativeAgentModelCache();
            setNativeModelCatalogStoreDirForTests(previousStoreDir);
            fs.rmSync(sandbox, { recursive: true, force: true });
        });

        it('runs each owner-less listing through the runner policy, and its skip answers the curated catalog', async () => {
            const asked: string[] = [];
            restore = setOwnerlessNativeModelDiscoveryPolicy(() => (bin, args) => {
                asked.push([bin, ...args].join(' '));
                return undefined;
            });
            const models = await prepareNativeAgentModels('grok');
            expect(asked).to.deep.equal(['grok models']);
            expect(models.length).to.be.greaterThan(0);
        });
    });

    describe('sign-in probe without an owner', () => {
        const probeState = (runner: QaapAgentTaskRunner, agentId: string): Promise<string> => (runner as unknown as {
            probeAgentConnectionState(agentId: string, bin: string, ownerLogin?: string): Promise<string>;
        }).probeAgentConnectionState(agentId, agentId, undefined);

        it('answers unknown without running anything where it must not run here or cannot drop', async () => {
            expect(await probeState(runnerWith(undefined), 'claude')).to.equal('unknown');
            expect(await probeState(runnerWith(DROPPED, false), 'codex')).to.equal('unknown');
        });

        posixIt('runs the probe through setpriv as the agent uid/gid', async () => {
            const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-ownerless-probe-'));
            const record = path.join(dir, 'argv');
            const fakeSetpriv = path.join(dir, 'setpriv');
            // Stands in for setpriv: records its argv and answers like a signed-in `claude auth status`.
            fs.writeFileSync(fakeSetpriv, `#!/bin/sh\nprintf '%s\\n' "$@" > '${record}'\necho '{"loggedIn":true}'\n`);
            fs.chmodSync(fakeSetpriv, 0o755);
            try {
                expect(await probeState(runnerWith(DROPPED, fakeSetpriv), 'claude')).to.equal('connected');
                const argv = fs.readFileSync(record, 'utf8').trim().split('\n');
                expect(argv.slice(0, 6)).to.deep.equal(['--reuid', '1001', '--regid', '1001', '--clear-groups', '--']);
                expect(argv.join(' ')).to.contain('claude');
            } finally {
                fs.rmSync(dir, { recursive: true, force: true });
            }
        });
    });

    describe('qaiq diagnostics', () => {
        it('does not run qaiq --version at boot where agents drop privileges', () => {
            let resolved = false;
            const ctx = {
                detectedAgents: new Map([['qaiq', {}]]),
                mayRunOwnerlessAgentCliAsBackend: () => false,
            } as unknown as QaapAgentTaskRunnerContext;
            const original = console.log;
            console.log = (): void => undefined;
            try {
                logDetectedAgentsExtracted(ctx, () => { resolved = true; return '/usr/local/bin/qaiq'; });
            } finally {
                console.log = original;
            }
            expect(resolved).to.equal(false);
        });

        it('answers the warm-up qaiq probe from the binary alone where agents drop privileges', () => {
            const runner = runnerWith(DROPPED);
            expect(runner.probeAgentBinOnce('qaiq', () => '/usr/local/bin/qaiq')).to.equal(true);
            expect(runner.probeAgentBinOnce('qaiq', () => undefined)).to.equal(false);
            expect((runner as unknown as { probedAgentBins: Set<string> }).probedAgentBins.size).to.equal(0);
        });

        it('reports a drop-free backend as allowed to run owner-less CLIs itself', () => {
            expect(runnerWith(AS_BACKEND).mayRunOwnerlessAgentCliAsBackend()).to.equal(true);
            expect(runnerWith(DROPPED).mayRunOwnerlessAgentCliAsBackend()).to.equal(false);
            expect(runnerWith(undefined).mayRunOwnerlessAgentCliAsBackend()).to.equal(false);
        });
    });
});
