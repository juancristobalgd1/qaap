// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { spawn, spawnSync } from 'child_process';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Emitter } from '@theia/core/lib/common/event';
import {
    QAAP_INSTALL_LOCK_BUSY_EXIT_CODE,
    guardQaapInstallCommand,
} from '@theia/qaap-shared-core/lib/common/qaap-project-install-lock';
import type { QaapAgentBackgroundJob } from '@theia/qaap-shared-core/lib/common/qaap-agent-background-job';
import type { QaapAgentConversation } from '../common/qaap-agent-conversation';
import {
    QaapAgentBackgroundJobService,
    type QaapAgentBackgroundJobChild,
    type QaapAgentBackgroundJobSpawnRequest,
    type QaapAgentBackgroundJobSpawned,
} from './qaap-agent-background-job-service';
import { QaapProjectInstallLockReader } from './qaap-project-install-lock-reader';

const posix = process.platform !== 'win32';

/** Writes a lock as the shell guard would: `<lock>/owner` = `<pid> <host id> <holder>`. */
function writeLock(lockPath: string, owner: string, ageMs = 0): void {
    fs.mkdirSync(lockPath, { recursive: true });
    const ownerPath = path.join(lockPath, 'owner');
    fs.writeFileSync(ownerPath, owner);
    if (ageMs) {
        const at = new Date(Date.now() - ageMs);
        fs.utimesSync(ownerPath, at, at);
        fs.utimesSync(lockPath, at, at);
    }
}

class HostIdReader extends QaapProjectInstallLockReader {
    localHostId(): string {
        return this.hostId();
    }
}

/** A pid that certainly exited. */
function deadPid(): number {
    const child = spawnSync(process.execPath, ['-e', '']);
    return child.pid!;
}

class FakeChild extends EventEmitter {
    readonly stdout = new EventEmitter();
    readonly stderr = new EventEmitter();
    constructor(readonly pid: number) {
        super();
    }
}

class LockTestJobService extends QaapAgentBackgroundJobService {
    spawned: QaapAgentBackgroundJobSpawnRequest[] = [];
    baseDir = '';

    protected override async spawnJob(request: QaapAgentBackgroundJobSpawnRequest): Promise<QaapAgentBackgroundJobSpawned> {
        this.spawned.push(request);
        return { child: new FakeChild(5000 + this.spawned.length) as unknown as QaapAgentBackgroundJobChild };
    }

    protected override logBaseDir(): string {
        return this.baseDir;
    }

    protected override schedule(): { cancel(): void } {
        return { cancel: () => undefined };
    }
}

function createService(cwd: string): LockTestJobService {
    const conv: QaapAgentConversation = {
        id: 'conv-a', cwd, agentId: 'claude', ownerLogin: 'alice', title: 'Install', status: 'idle',
        createdAt: 1, updatedAt: 1, interactionModeId: 'agent', messages: [],
    };
    const conversations = new Map([[conv.id, conv]]);
    const store = {
        conversations,
        onDidChange: new Emitter().event,
        whenReady: async () => undefined,
        get: (id: string) => conversations.get(id),
        recordBackgroundJobs: (id: string, mutate: (jobs: readonly QaapAgentBackgroundJob[]) => readonly QaapAgentBackgroundJob[]) => {
            const current = conversations.get(id)!;
            conversations.set(id, { ...current, backgroundJobs: [...mutate(current.backgroundJobs ?? [])] });
        },
    };
    const service = new LockTestJobService();
    service.baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-bg-lock-logs-'));
    Object.assign(service, {
        store,
        tenantSpawn: { agentSandboxFor: () => undefined, isContainerIsolationEnabled: () => false, resolveSpawnIdentity: () => ({}) },
    });
    return service;
}

describe('qaap project install lock', () => {
    let repo: string;
    let lockPath: string;
    const reader = new HostIdReader();
    const cleanup: string[] = [];

    beforeEach(() => {
        repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-install-lock-')));
        fs.mkdirSync(path.join(repo, '.git'));
        fs.mkdirSync(path.join(repo, 'packages', 'web'), { recursive: true });
        lockPath = path.join(repo, '.git', 'qaap-install.lock');
        cleanup.push(repo);
    });
    afterEach(() => {
        for (const dir of cleanup.splice(0)) {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    describe('reader', () => {
        it('locates the lock in the git dir of the repo or task worktree, else in the cwd', () => {
            expect(reader.lockPathFor(path.join(repo, 'packages', 'web'))).to.equal(lockPath);
            const worktree = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-install-lock-wt-')));
            cleanup.push(worktree);
            fs.mkdirSync(path.join(repo, '.git', 'worktrees', 'task-1'), { recursive: true });
            fs.writeFileSync(path.join(worktree, '.git'), `gitdir: ${path.join(repo, '.git', 'worktrees', 'task-1')}\n`);
            expect(reader.lockPathFor(worktree)).to.equal(path.join(repo, '.git', 'worktrees', 'task-1', 'qaap-install.lock'));
            const plain = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-install-lock-plain-')));
            cleanup.push(plain);
            if (!fs.existsSync(path.join(path.dirname(plain), '.git'))) {
                expect(reader.lockPathFor(plain)).to.equal(path.join(plain, '.qaap-install.lock'));
            }
        });

        it('reports a live lock with its holder, also while the owner file is not written yet', () => {
            expect(reader.activeLock(repo)).to.equal(undefined);
            writeLock(lockPath, `${process.pid} ${reader.localHostId()} bootstrap\n`);
            expect(reader.activeLock(path.join(repo, 'packages', 'web'))).to.deep.include({ holder: 'bootstrap', pid: process.pid });
            fs.rmSync(path.join(lockPath, 'owner'));
            expect(reader.activeLock(repo)).to.deep.equal({ lockPath });
        });

        it('ignores a stale lock: dead pid on this host, or not refreshed for minutes', () => {
            writeLock(lockPath, `${deadPid()} ${reader.localHostId()} bootstrap\n`);
            expect(reader.activeLock(repo)).to.equal(undefined);
            // A pid from another host/sandbox is not checked here, only its heartbeat.
            writeLock(lockPath, `${deadPid()} other-host/pid:[1] qaaq-bg\n`);
            expect(reader.activeLock(repo)).to.deep.include({ holder: 'qaaq-bg' });
            writeLock(lockPath, `${process.pid} other-host/pid:[1] qaaq-bg\n`, 5 * 60_000);
            expect(reader.activeLock(repo)).to.equal(undefined);
        });
    });

    describe('qaaq-bg start', () => {
        let service: LockTestJobService;
        beforeEach(() => {
            service = createService(repo);
            cleanup.push(service.baseDir);
        });
        const start = (command: string, cwd = repo): Promise<QaapAgentBackgroundJob> =>
            service.start({ conversationId: 'conv-a', cwd }, command);

        it('refuses an install while the bootstrap installs in the same project, with a message for the agent', async () => {
            writeLock(lockPath, `${process.pid} ${reader.localHostId()} bootstrap\n`);
            let error: { status?: number; message?: string } | undefined;
            try {
                await start('npm install', path.join(repo, 'packages', 'web'));
            } catch (e) {
                error = e as typeof error;
            }
            expect(error?.status).to.equal(409);
            expect(error?.message).to.equal('Qaap is already installing dependencies in this project (bootstrap). '
                + 'Wait for it to finish; you will see node_modules/.bin when it is done — do not start another install.');
            expect(service.spawned).to.have.length(0);
            expect(service.list('conv-a')).to.have.length(0);
        });

        it('allows an install when none runs, holding the lock while it runs', async () => {
            const job = await start('pnpm install');
            expect(job).to.deep.include({ command: 'pnpm install', state: 'running' });
            expect(service.spawned[0].command).to.contain('qaap-install.lock').and.contain('\npnpm install\n').and.contain(' qaaq-bg" > ');
        });

        it('ignores a stale lock left by a killed install (dead pid)', async () => {
            writeLock(lockPath, `${deadPid()} ${reader.localHostId()} bootstrap\n`);
            await start('npm ci');
            expect(service.spawned).to.have.length(1);
        });

        it('does not touch non-install commands, even while an install runs', async () => {
            writeLock(lockPath, `${process.pid} ${reader.localHostId()} bootstrap\n`);
            await start('npm run dev');
            await start('npx vitest run');
            expect(service.spawned.map(request => request.command)).to.deep.equal(['npm run dev', 'npx vitest run']);
        });
    });

    (posix ? describe : describe.skip)('shell guard (real /bin/sh)', function (): void {
        this.timeout(20_000);
        const run = (command: string, cwd: string): Promise<{ code: number | null; output: string }> => new Promise(resolve => {
            const child = spawn('/bin/sh', ['-c', command], { cwd });
            let output = '';
            child.stdout.on('data', chunk => { output += chunk; });
            child.stderr.on('data', chunk => { output += chunk; });
            child.on('exit', code => resolve({ code, output }));
        });

        it('refuses a second install while the first holds the lock, and releases the lock when it ends', async () => {
            const cwd = path.join(repo, 'packages', 'web');
            const first = run(guardQaapInstallCommand('sleep 1; echo first-done', 'wait', 'bootstrap'), cwd);
            for (let i = 0; i < 50 && !fs.existsSync(path.join(lockPath, 'owner')); i++) {
                await new Promise(resolve => setTimeout(resolve, 20));
            }
            expect(fs.readFileSync(path.join(lockPath, 'owner'), 'utf8')).to.match(/^\d+ \S+ bootstrap\n$/);
            const second = await run(guardQaapInstallCommand('echo second-ran', 'refuse', 'qaaq-bg'), repo);
            expect(second.code).to.equal(QAAP_INSTALL_LOCK_BUSY_EXIT_CODE);
            expect(second.output).to.contain('Qaap is already installing dependencies in this project (bootstrap).').and.not.contain('second-ran');
            const done = await first;
            expect(done.code).to.equal(0);
            expect(done.output).to.contain('first-done');
            expect(fs.existsSync(lockPath)).to.equal(false);
        });

        it('keeps the command exit status, takes over a dead holder\'s lock, and the bootstrap waits then skips a finished install', async () => {
            const failed = await run(guardQaapInstallCommand('exit 3', 'refuse', 'qaaq-bg'), repo);
            expect(failed.code).to.equal(3);
            expect(fs.existsSync(lockPath)).to.equal(false);

            writeLock(lockPath, `${deadPid()} ${reader.localHostId()} qaaq-bg\n`);
            const takeover = await run(guardQaapInstallCommand('echo took-over', 'refuse', 'qaaq-bg'), repo);
            expect(takeover.code).to.equal(0);
            expect(takeover.output).to.contain('took-over');

            const agent = run(guardQaapInstallCommand('sleep 1; mkdir -p node_modules/.bin', 'refuse', 'qaaq-bg'), repo);
            for (let i = 0; i < 50 && !fs.existsSync(path.join(lockPath, 'owner')); i++) {
                await new Promise(resolve => setTimeout(resolve, 20));
            }
            const bootstrap = await run(guardQaapInstallCommand('echo bootstrap-installed', 'wait', 'bootstrap'), repo);
            expect((await agent).code).to.equal(0);
            expect(bootstrap.code).to.equal(0);
            expect(bootstrap.output).to.contain('Waiting for another dependency install in this project (qaaq-bg)')
                .and.contain('dependencies are in place').and.not.contain('bootstrap-installed');
            expect(fs.existsSync(lockPath)).to.equal(false);
        });

        it('installs without the lock instead of spinning when a stale lock cannot be removed', async function (): Promise<void> {
            if (typeof process.getuid === 'function' && process.getuid() === 0) {
                this.skip(); // root removes anything: the unremovable case cannot be built.
            }
            // A stale lock another uid left behind: simulated with a read-only subdirectory rm -rf cannot empty.
            writeLock(lockPath, '1 other-host qaaq-bg\n', 10 * 60_000);
            const sealed = path.join(lockPath, 'sealed');
            fs.mkdirSync(sealed);
            fs.writeFileSync(path.join(sealed, 'f'), '');
            const at = new Date(Date.now() - 10 * 60_000);
            fs.utimesSync(path.join(sealed, 'f'), at, at);
            fs.utimesSync(sealed, at, at);
            fs.chmodSync(sealed, 0o555);
            fs.utimesSync(lockPath, at, at);
            try {
                const started = Date.now();
                const result = await run(guardQaapInstallCommand('echo installed-anyway', 'refuse', 'qaaq-bg'), repo);
                expect(result.code).to.equal(0);
                expect(result.output).to.contain('could not remove the stale install lock').and.contain('installed-anyway');
                expect(Date.now() - started).to.be.below(5_000);
            } finally {
                fs.chmodSync(sealed, 0o755);
                fs.rmSync(lockPath, { recursive: true, force: true });
            }
        });
    });
});
