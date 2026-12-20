// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { EventEmitter } from 'events';
import * as sinon from 'sinon';
import { buildQaapPreviewProcessEnv, buildQaapPreviewScriptCommand, QaapPreviewSupervisor, redactQaapPreviewLogText } from './qaap-preview-supervisor';
import { QaapEnvVarInjection } from './env-vars/qaap-env-var-injection';

function errnoError(code: string): NodeJS.ErrnoException {
    return Object.assign(new Error(code), { code });
}

describe('buildQaapPreviewScriptCommand', () => {
    it('runs Windows package-manager shims through cmd.exe', () => {
        const command = buildQaapPreviewScriptCommand('pnpm', 'dev', 'win32');

        expect(command.command.toLowerCase()).to.match(/(?:cmd\.exe|\\cmd)$/);
        expect(command.args).to.deep.equal(['/d', '/s', '/c', 'pnpm run dev']);
    });

    it('keeps POSIX package-manager startup as shell-free argv', () => {
        expect(buildQaapPreviewScriptCommand('pnpm', 'dev', 'linux')).to.deep.equal({
            command: 'pnpm',
            args: ['run', 'dev'],
        });
    });
});

describe('buildQaapPreviewProcessEnv', () => {
    it('pins the supervised dev server to its reserved port like the frontend bootstrap', () => {
        const env = buildQaapPreviewProcessEnv({ PATH: '/bin', NODE_OPTIONS: '--max-old-space-size=512' }, 5174);

        expect(env.PATH).to.equal('/bin');
        expect(env.PORT).to.equal('5174');
        expect(env.QAAP_PREVIEW_PORT).to.equal('5174');
        expect(env.BROWSER).to.equal('none');
        const [kept, preload] = env.NODE_OPTIONS!.split(' ');
        expect(kept).to.equal('--max-old-space-size=512');
        const source = Buffer.from(preload.replace('--import=data:text/javascript;base64,', ''), 'base64').toString('utf8');
        expect(source).to.contain('QAAP_PREVIEW_PORT');
        expect(source).to.contain('--strictPort');
    });

    it('strips every inherited QAAP_* variable so only QAAP_PREVIEW_PORT reaches the dev server', () => {
        const env = buildQaapPreviewProcessEnv({
            PATH: '/bin',
            QAAP_PREVIEW_BASE_DOMAIN: 'qaap.example.com',
            QAAP_SKIP_AUTH: 'false',
            QAAP_SQLITE_STORE_PATH: '/host/.qaap/store.sqlite',
            QAAP_TASK_TOKEN: 'secret-task-token',
            qaap_cloud_mode: '1',
            QAAP_PREVIEW_PORT: '9999',
        }, 5174);

        const qaapKeys = Object.keys(env).filter(key => /^QAAP_/i.test(key));
        expect(qaapKeys).to.deep.equal(['QAAP_PREVIEW_PORT']);
        expect(env.QAAP_PREVIEW_PORT).to.equal('5174');
        expect(env.PATH).to.equal('/bin');
        expect(env.PORT).to.equal('5174');
        expect(JSON.stringify(env)).to.not.contain('secret-task-token');
    });

    it('does not mutate the base env it was given', () => {
        const base = { QAAP_SKIP_AUTH: 'false', KEEP: 'yes' };
        buildQaapPreviewProcessEnv(base, 5174);
        expect(base).to.deep.equal({ QAAP_SKIP_AUTH: 'false', KEEP: 'yes' });
    });
});

describe('QaapPreviewSupervisor shutdown', () => {
    class TestSupervisor extends QaapPreviewSupervisor {
        addLiveChild(key: string): void {
            // Signals go to the process group (-pid) through process.kill, not to child.kill.
            const child = { pid: 53001, exitCode: null };
            this.records.set(key, { key, child } as never);
        }
        cleanup(): void {
            this.registerCleanup();
        }
    }

    it('leaves SIGINT/SIGTERM to Theia graceful shutdown instead of exiting the process', () => {
        const before = { sigint: process.listenerCount('SIGINT'), sigterm: process.listenerCount('SIGTERM') };
        const exitListeners = process.listeners('exit');
        const supervisor = new TestSupervisor();
        supervisor.cleanup();
        try {
            expect(process.listenerCount('SIGINT')).to.equal(before.sigint);
            expect(process.listenerCount('SIGTERM')).to.equal(before.sigterm);
        } finally {
            for (const listener of process.listeners('exit')) {
                if (!exitListeners.includes(listener)) {
                    process.removeListener('exit', listener);
                }
            }
        }
    });

    it('kills live dev servers from onStop', () => {
        const killStub = sinon.stub(process, 'kill').returns(true);
        try {
            const supervisor = new TestSupervisor();
            supervisor.addLiveChild('preview-a');
            supervisor.onStop();
            expect(killStub.calledWith(-53001, 'SIGTERM')).to.equal(true);
        } finally {
            killStub.restore();
        }
    });
});

describe('QaapPreviewSupervisor lifecycle', () => {
    class FakeDevServer extends EventEmitter {
        exitCode: number | null = null;
        readonly stdout = null;
        readonly stderr = null;
        constructor(readonly pid: number) {
            super();
        }
    }

    /** Exposes the seams the lifecycle specs drive: the spawn call and the registry records. */
    class LifecycleSupervisor extends QaapPreviewSupervisor {
        spawnArgvPreparedAsync: sinon.SinonStub;
        constructor(spawn: sinon.SinonStub) {
            super();
            this.spawnArgvPreparedAsync = spawn;
            (this as unknown as { tenantSpawn: unknown }).tenantSpawn = {
                resolveProcessEnv: (): NodeJS.ProcessEnv => ({}),
                resolveSpawnIdentity: (): undefined => undefined,
                spawnArgvPreparedAsync: spawn,
            };
            // Keeps the process-exit hook out of the test process.
            this.cleanupRegistered = true;
        }
        recordOf(key: string): unknown {
            return this.records.get(key);
        }
        pendingCount(): number {
            return this.pendingStarts.size;
        }
        shortenShutdownTimeouts(): void {
            Object.assign(this, { retireTimeoutMs: 20, killTimeoutMs: 20 });
        }
    }

    const LAUNCH = { command: 'node', args: ['-e', '0'] };
    const IDENTITY = { previewId: 'p-live', workspaceId: 'w', projectId: 'pr', conversationId: 'c' } as never;
    let processKill: sinon.SinonStub;
    let consoleWarn: sinon.SinonStub;

    beforeEach(() => {
        processKill = sinon.stub(process, 'kill');
        consoleWarn = sinon.stub(console, 'warn');
    });

    afterEach(() => {
        processKill.restore();
        consoleWarn.restore();
    });

    async function startedSupervisor(pid: number): Promise<{ supervisor: LifecycleSupervisor; child: FakeDevServer }> {
        const child = new FakeDevServer(pid);
        const spawn = sinon.stub().resolves(child);
        const supervisor = new LifecycleSupervisor(spawn);
        await supervisor.start('/repo', 5173, IDENTITY, LAUNCH);
        return { supervisor, child };
    }

    it('keeps the record and its port when the dev server could not be signalled', async () => {
        const { supervisor } = await startedSupervisor(52001);
        processKill.throws(errnoError('EPERM'));

        expect(supervisor.stop('p-live')).to.equal(false);

        expect(supervisor.recordOf('p-live')).to.not.equal(undefined);
    });

    it('retires the record at once when the dev server is already gone (ESRCH)', async () => {
        const { supervisor } = await startedSupervisor(52002);
        processKill.throws(errnoError('ESRCH'));

        expect(supervisor.stop('p-live')).to.equal(false);

        expect(supervisor.recordOf('p-live')).to.equal(undefined);
    });

    it('holds the record until the child reports its exit, then retires it without restarting', async () => {
        const { supervisor, child } = await startedSupervisor(52003);
        processKill.returns(true);

        expect(supervisor.stop('p-live')).to.equal(true);
        expect(supervisor.recordOf('p-live')).to.not.equal(undefined);

        child.exitCode = 0;
        child.emit('exit', 0, null);

        expect(supervisor.recordOf('p-live')).to.equal(undefined);
        expect(supervisor.spawnArgvPreparedAsync.calledOnce).to.equal(true);
    });

    it('reuses the spawn in flight for a concurrent start of the same preview', async () => {
        const child = new FakeDevServer(52004);
        let release!: (value: FakeDevServer) => void;
        const spawn = sinon.stub().returns(new Promise<FakeDevServer>(resolve => { release = resolve; }));
        const supervisor = new LifecycleSupervisor(spawn);

        const first = supervisor.start('/repo', 5173, IDENTITY, LAUNCH);
        const second = supervisor.start('/repo', 5173, IDENTITY, LAUNCH);
        release(child);

        expect(await first).to.equal('starting');
        expect(await second).to.equal('starting');
        expect(spawn.calledOnce).to.equal(true);
        expect(supervisor.pendingCount()).to.equal(0);
    });

    it('start after stop waits for the stopping child to exit and spawns a fresh one', async () => {
        const first = new FakeDevServer(52005);
        const second = new FakeDevServer(52006);
        const spawn = sinon.stub();
        spawn.onFirstCall().resolves(first);
        spawn.onSecondCall().resolves(second);
        const supervisor = new LifecycleSupervisor(spawn);
        await supervisor.start('/repo', 5173, IDENTITY, LAUNCH);
        processKill.returns(true);
        expect(supervisor.stop('p-live')).to.equal(true);

        let settled = false;
        const restarted = supervisor.start('/repo', 5173, IDENTITY, LAUNCH).then(status => {
            settled = true;
            return status;
        });
        await new Promise(resolve => setImmediate(resolve));
        expect(settled).to.equal(false);
        expect(spawn.calledOnce).to.equal(true);

        first.emit('exit', null, 'SIGTERM');

        expect(await restarted).to.equal('starting');
        expect(spawn.calledTwice).to.equal(true);
        expect((supervisor.recordOf('p-live') as { child?: unknown }).child).to.equal(second);
    });

    it('start after stop kills a child that ignores SIGTERM, then spawns', async () => {
        const first = new FakeDevServer(52007);
        const second = new FakeDevServer(52008);
        const spawn = sinon.stub();
        spawn.onFirstCall().resolves(first);
        spawn.onSecondCall().resolves(second);
        const supervisor = new LifecycleSupervisor(spawn);
        supervisor.shortenShutdownTimeouts();
        await supervisor.start('/repo', 5173, IDENTITY, LAUNCH);
        // SIGTERM is ignored; SIGKILL ends the child the way the kernel would.
        processKill.callsFake((_pid: number, signal?: string | number): boolean => {
            if (signal === 'SIGKILL') {
                Object.assign(first, { signalCode: 'SIGKILL' });
                first.emit('exit', null, 'SIGKILL');
            }
            return true;
        });
        expect(supervisor.stop('p-live')).to.equal(true);

        expect(await supervisor.start('/repo', 5173, IDENTITY, LAUNCH)).to.equal('starting');

        expect(processKill.calledWith(-52007, 'SIGKILL')).to.equal(true);
        expect(spawn.calledTwice).to.equal(true);
    });

    it('refuses the restart while a child that ignores SIGKILL is still alive', async () => {
        const first = new FakeDevServer(52009);
        const spawn = sinon.stub().resolves(first);
        const supervisor = new LifecycleSupervisor(spawn);
        supervisor.shortenShutdownTimeouts();
        await supervisor.start('/repo', 5173, IDENTITY, LAUNCH);
        processKill.returns(true);
        expect(supervisor.stop('p-live')).to.equal(true);

        let message = '';
        try {
            await supervisor.start('/repo', 5173, IDENTITY, LAUNCH);
        } catch (error) {
            message = error instanceof Error ? error.message : String(error);
        }

        expect(message).to.equal('Preview p-live is still shutting down.');
        expect(spawn.calledOnce).to.equal(true);
    });

    it('does not auto-restart a deliberately stopped preview, even when it dies from the stop signal', async () => {
        const child = new FakeDevServer(52010);
        const spawn = sinon.stub().resolves(child);
        const supervisor = new LifecycleSupervisor(spawn);
        await supervisor.start('/repo', 5173, IDENTITY, LAUNCH);
        processKill.returns(true);
        const clock = sinon.useFakeTimers();
        try {
            expect(supervisor.stop('p-live')).to.equal(true);
            child.emit('exit', null, 'SIGTERM');
            await clock.tickAsync(5000);

            expect(spawn.calledOnce).to.equal(true);
            expect(supervisor.recordOf('p-live')).to.equal(undefined);
        } finally {
            clock.restore();
        }
    });
});

describe('QaapPreviewSupervisor start options (agent previews)', () => {
    class StreamingDevServer extends EventEmitter {
        exitCode: number | null = null;
        readonly stdout = new EventEmitter();
        readonly stderr = new EventEmitter();
        constructor(readonly pid: number) {
            super();
        }
    }

    class OptionsSupervisor extends QaapPreviewSupervisor {
        constructor(readonly spawn: sinon.SinonStub, sandbox?: { appliesTo: () => boolean; wrapArgv: (...args: unknown[]) => Promise<{ command: string; args: string[] }> }) {
            super();
            (this as unknown as { tenantSpawn: unknown }).tenantSpawn = {
                resolveProcessEnv: (_cwd: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => env,
                resolveSpawnIdentity: (): undefined => undefined,
                spawnArgvPreparedAsync: spawn,
            };
            if (sandbox) {
                (this as unknown as { desktopSandbox: unknown }).desktopSandbox = sandbox;
            }
            this.cleanupRegistered = true;
        }
    }

    const IDENTITY = { previewId: 'p-agent', workspaceId: 'w', projectId: 'pr', conversationId: 'c' } as never;
    const LAUNCH = { command: 'npm', args: ['run', 'start'] };
    let clock: sinon.SinonFakeTimers;
    let processKill: sinon.SinonStub;

    beforeEach(() => {
        clock = sinon.useFakeTimers();
        processKill = sinon.stub(process, 'kill');
    });

    afterEach(() => {
        clock.restore();
        processKill.restore();
    });

    it('starts detached with the extra app env and keeps the full output in the log ring', async () => {
        const child = new StreamingDevServer(61001);
        const spawn = sinon.stub().resolves(child);
        const supervisor = new OptionsSupervisor(spawn);
        await supervisor.start('/repo', 4100, IDENTITY, LAUNCH, { detached: true, extraEnv: { API_URL: 'http://api' } });
        const [command, args, options] = spawn.firstCall.args as [string, string[], { env: NodeJS.ProcessEnv; detached?: boolean }];
        expect(command).to.equal('npm');
        expect(args).to.deep.equal(['run', 'start']);
        expect(options.env.API_URL).to.equal('http://api');
        expect(options.env.PORT).to.equal('4100');
        expect(options.detached).to.equal(process.platform !== 'win32' ? true : undefined);
        child.stdout.emit('data', Buffer.from('listening on 4100\n'));
        child.stderr.emit('data', Buffer.from('deprecation warning\n'));
        child.emit('exit', 1, null);
        const lines = supervisor.logOf('p-agent')!.tail(10).map(line => `${line.stream}:${line.text}`);
        expect(lines).to.deep.equal(['stdout:listening on 4100', 'stderr:deprecation warning', 'qaap:[qaap] the dev server exited (code 1).']);
        expect(supervisor.describe('p-agent')?.launch).to.deep.equal(LAUNCH);
    });

    it('injects the owner\'s environment variables into the dev server, under the env the supervisor pins', async () => {
        const resolveStub = sinon.stub().callsFake(async (owner: string, scope: string | undefined) => owner === 'alice'
            ? { MY_VAR: scope === 'github:acme/web' ? 'project' : 'all', PORT: '1', NODE_ENV: 'production' }
            : {});
        const injection = new QaapEnvVarInjection();
        Object.assign(injection, { store: { resolve: resolveStub } });
        const run = async (owner: string): Promise<NodeJS.ProcessEnv> => {
            const spawn = sinon.stub().resolves(new StreamingDevServer(61010));
            const supervisor = new OptionsSupervisor(spawn);
            Object.assign(supervisor, { userEnvVars: injection });
            await supervisor.start('/workspace/repos/users/alice/acme/web', 4101, { previewId: 'p-agent', workspaceId: 'w', projectId: 'pr', conversationId: 'c', ownerLogin: owner } as never, LAUNCH, {});
            return (spawn.firstCall.args as [string, string[], { env: NodeJS.ProcessEnv }])[2].env;
        };
        const aliceEnv = await run('alice');
        expect(aliceEnv.MY_VAR).to.equal('project');
        expect(aliceEnv.PORT).to.equal('4101');
        expect(aliceEnv.NODE_ENV).to.equal('development');
        expect(resolveStub.firstCall.args).to.deep.equal(['alice', 'github:acme/web']);
        const bobEnv = await run('bob');
        expect(bobEnv.MY_VAR).to.equal(undefined);
        expect(resolveStub.secondCall.args).to.deep.equal(['bob', 'github:acme/web']);
    });

    it('does not restart a crash with autoRestart "never" until switched to bounded', async () => {
        const first = new StreamingDevServer(61002);
        const second = new StreamingDevServer(61003);
        const spawn = sinon.stub();
        spawn.onFirstCall().resolves(first);
        spawn.onSecondCall().resolves(second);
        const supervisor = new OptionsSupervisor(spawn);
        await supervisor.start('/repo', 4100, IDENTITY, LAUNCH, { autoRestart: 'never' });
        first.emit('exit', 1, null);
        await clock.tickAsync(5000);
        expect(spawn.callCount).to.equal(1);

        await supervisor.start('/repo', 4100, IDENTITY, LAUNCH, { autoRestart: 'never' });
        supervisor.setAutoRestart('p-agent', 'bounded');
        second.emit('exit', 1, null);
        await clock.tickAsync(5000);
        expect(spawn.callCount).to.equal(3);
    });

    it('wraps the dev server in the desktop Seatbelt sandbox when the worktree is sandboxed', async () => {
        const child = new StreamingDevServer(61004);
        const spawn = sinon.stub().resolves(child);
        const wrapArgv = sinon.stub().callsFake(async (command: string, args: string[]) => ({ command: '/usr/bin/sandbox-exec', args: ['-p', 'PROFILE', command, ...args] }));
        const supervisor = new OptionsSupervisor(spawn, { appliesTo: () => true, wrapArgv });
        await supervisor.start('/wt', 4100, IDENTITY, LAUNCH);
        expect(spawn.firstCall.args[0]).to.equal('/usr/bin/sandbox-exec');
        expect(spawn.firstCall.args[1]).to.deep.equal(['-p', 'PROFILE', 'npm', 'run', 'start']);
        expect(wrapArgv.firstCall.args[2]).to.equal('/wt');
    });

    it('fails closed when the Seatbelt wrap is unavailable', async () => {
        const spawn = sinon.stub();
        const supervisor = new OptionsSupervisor(spawn, { appliesTo: () => true, wrapArgv: async () => { throw new Error('sandbox-exec missing'); } });
        expect(await supervisor.start('/wt', 4100, IDENTITY, LAUNCH)).to.equal('exited');
        expect(spawn.called).to.equal(false);
        expect(supervisor.logOf('p-agent')!.tail(5).map(line => line.text).join('\n')).to.include('sandbox-exec missing');
    });
    it('logs one process exited warning with the exit code and the last output line', async () => {
        const warn = sinon.stub(console, 'warn');
        try {
            const child = new StreamingDevServer(61002);
            const spawn = sinon.stub().resolves(child);
            const supervisor = new OptionsSupervisor(spawn);
            await supervisor.start('/repo', 4100, IDENTITY, LAUNCH, { detached: true });
            child.stderr.emit('data', Buffer.from('\u001b[31mError: port busy token=abc123\n'));
            child.emit('exit', 3, null);
            child.emit('close', 3, null);
            const calls = warn.getCalls().filter(call => call.args[0] === '[qaap-preview] process exited');
            expect(calls).to.have.length(1);
            const payload = calls[0].args[1];
            expect(payload).to.include({ previewId: 'p-agent', pid: 61002, exitCode: 3, command: 'npm run start' });
            expect(payload.signal).to.equal(undefined);
            expect(payload.lastOutput).to.contain('Error: port busy token=<redacted>');
            expect(payload.lastOutput).not.to.contain('abc123');
            expect(payload.hint).to.equal(undefined);
        } finally {
            warn.restore();
        }
    });

    it('adds the SIGKILL hint when a killed dev server printed nothing', async () => {
        const warn = sinon.stub(console, 'warn');
        try {
            const child = new StreamingDevServer(61003);
            const spawn = sinon.stub().resolves(child);
            const supervisor = new OptionsSupervisor(spawn);
            await supervisor.start('/repo', 4101, IDENTITY, LAUNCH);
            child.emit('exit', null, 'SIGKILL');
            const payload = warn.getCalls().find(call => call.args[0] === '[qaap-preview] process exited')!.args[1];
            expect(payload.hint).to.equal('killed (SIGKILL): likely out of memory or killed by the supervisor');
        } finally {
            warn.restore();
        }
    });

    it('redacts token, password and Authorization values from log text', () => {
        expect(redactQaapPreviewLogText('GET /?token=abc&x=1 Authorization: Bearer abcdefghijk password=hunter2')).to.equal(
            'GET /?token=<redacted>&x=1 Authorization: <redacted> password=<redacted>');
    });
});

describe('QaapPreviewSupervisor restore plan (rememberLaunch)', () => {
    afterEach(() => {
        sinon.restore();
    });

    class RememberSupervisor extends QaapPreviewSupervisor {
        restoreEnabled = true;
        protected override isRestoreEnabled(): boolean {
            return this.restoreEnabled;
        }
        remember(options: Parameters<QaapPreviewSupervisor['start']>[4]): void {
            this.rememberLaunch('key', { previewId: 'p1', projectId: 'proj', ownerLogin: 'alice' } as never, '/work/app', 4100,
                { command: 'npm', args: ['run', 'dev', '--port', '{{PORT}}'] }, options ?? {});
        }
    }

    function fakeStore(): { save: sinon.SinonSpy; remove: sinon.SinonSpy } {
        return { save: sinon.spy(), remove: sinon.spy() };
    }

    function supervisorWith(store: ReturnType<typeof fakeStore>, enabled: boolean): RememberSupervisor {
        const supervisor = new RememberSupervisor();
        supervisor.restoreEnabled = enabled;
        Object.assign(supervisor, { restoreStore: store });
        return supervisor;
    }

    it('writes nothing when restore is off', () => {
        const store = fakeStore();
        supervisorWith(store, false).remember({});

        expect(store.save.called).to.equal(false);
        expect(store.remove.called).to.equal(false);
    });

    it('saves the launch plan with the original save time when the restore service restarts a child', () => {
        const store = fakeStore();
        supervisorWith(store, true).remember({ restoredSavedAt: 5_000 });

        expect(store.save.calledOnce).to.equal(true);
        expect(store.save.firstCall.args[0]).to.deep.include({
            previewId: 'p1',
            ownerLogin: 'alice',
            cwd: '/work/app',
            port: 4100,
            command: 'npm',
            args: ['run', 'dev', '--port', '4100'],
            savedAt: 5_000,
        });
        expect(store.save.firstCall.args[0]).to.not.have.property('extraEnv');
    });

    it('stamps a fresh launch with the current time when no save time is given', () => {
        const store = fakeStore();
        const before = Date.now();
        supervisorWith(store, true).remember({});

        expect(store.save.firstCall.args[0].savedAt).to.be.within(before, Date.now());
    });

    it('never stores a child started with extra env, and drops an older entry for its preview', () => {
        const store = fakeStore();
        supervisorWith(store, true).remember({ extraEnv: { API_TOKEN: 'secret' } });

        expect(store.save.called).to.equal(false);
        expect(store.remove.calledOnceWith('p1')).to.equal(true);
    });
});
