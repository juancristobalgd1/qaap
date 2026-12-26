// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { QaapDefaultBranchSyncPreference } from '@theia/qaap-shared-core/lib/common/qaap-default-branch-sync';
import { QaapDefaultBranchSyncPreferenceStore } from './qaap-default-branch-sync-preference-store';
import { QaapDefaultBranchSyncService } from './qaap-default-branch-sync-service';

describe('QaapDefaultBranchSyncService', function (): void {
    this.timeout(30_000);

    let scratch: string;
    let origin: string;
    let clone: string;
    let other: string;
    let runningCwds: string[];

    const git = (cwd: string, ...args: string[]): string =>
        execFileSync('git', ['-C', cwd, ...args], {
            encoding: 'utf8',
            env: {
                ...process.env,
                GIT_AUTHOR_NAME: 'sync-spec', GIT_AUTHOR_EMAIL: 'sync@spec',
                GIT_COMMITTER_NAME: 'sync-spec', GIT_COMMITTER_EMAIL: 'sync@spec',
            },
        }).trim();

    const norm = (p: string | undefined): string => {
        const real = fs.realpathSync.native(p!);
        return process.platform === 'win32' ? real.toLowerCase() : real;
    };

    const commit = (repo: string, file: string, content = 'x\n'): void => {
        fs.writeFileSync(path.join(repo, file), content);
        git(repo, 'add', '.');
        git(repo, 'commit', '-qm', `add ${file}`);
    };

    /** Pushes `count` commits to origin/master from the second clone. */
    const pushUpstream = (count: number): void => {
        for (let i = 0; i < count; i++) {
            commit(other, `up-${Date.now()}-${i}.txt`);
        }
        git(other, 'push', '-q', 'origin', 'master');
    };

    const buildService = (): QaapDefaultBranchSyncService => {
        const service = Object.create(QaapDefaultBranchSyncService.prototype) as QaapDefaultBranchSyncService;
        const prefs: Record<string, QaapDefaultBranchSyncPreference> = {};
        let autoSyncAll = true;
        const store = {
            get: (_login: string | undefined, key: string) => prefs[key] ?? {},
            update: () => ({}),
            list: () => [],
            getAutoSyncAll: () => autoSyncAll,
            setAutoSyncAll: (_login: string | undefined, value: boolean) => { autoSyncAll = value; return value; },
        } as unknown as QaapDefaultBranchSyncPreferenceStore;
        Object.assign(service, {
            tenantSpawn: {
                wrapGitForTenant: (cwd: string, args: readonly string[]) => ({ file: 'git', args: ['-C', cwd, ...args] }),
                prepareTenantIsolation: () => undefined,
            },
            preferences: store,
            taskRunner: { tasks: { values: () => runningCwds.map(cwd => ({ state: 'running', cwd })) } },
            fetchTtlMs: 0,
            chatReadDeadlineMs: 8000,
            lastFetches: new Map(),
            pendingFetches: new Map(),
        });
        return service;
    };

    beforeEach(() => {
        runningCwds = [];
        scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-dbs-')));
        origin = path.join(scratch, 'origin.git');
        const seed = path.join(scratch, 'seed');
        clone = path.join(scratch, 'clone');
        other = path.join(scratch, 'other');
        execFileSync('git', ['init', '-q', '--bare', '-b', 'master', origin]);
        fs.mkdirSync(seed);
        git(seed, 'init', '-q', '-b', 'master');
        git(seed, 'config', 'core.autocrlf', 'false');
        commit(seed, 'README.md', 'hi\n');
        git(seed, 'remote', 'add', 'origin', origin);
        git(seed, 'push', '-q', 'origin', 'master');
        for (const target of [clone, other]) {
            execFileSync('git', ['clone', '-q', '-c', 'core.autocrlf=false', origin, target]);
        }
    });

    afterEach(() => {
        fs.rmSync(scratch, { recursive: true, force: true });
    });

    describe('automatic branch for a new chat', () => {
        const prepare = (isolated = false, busy = (): boolean => false) =>
            buildService().prepareChatBranch(clone, 'u', undefined, isolated, busy);
        const branch = (): string => git(clone, 'branch', '--show-current');

        beforeEach(() => {
            git(clone, 'switch', '-qc', 'previous');
            commit(clone, 'previous.txt');
            git(clone, 'push', '-qu', 'origin', 'previous');
        });

        it('switches a published task and fast-forwards, ignoring only .qaap state', async () => {
            fs.mkdirSync(path.join(clone, '.qaap'));
            fs.writeFileSync(path.join(clone, '.qaap', 'preview.json'), '{}');
            pushUpstream(1);
            expect(await prepare()).to.deep.equal({ offline: false, startedFrom: 'master' });
            expect(branch()).to.equal('master');
            expect(git(clone, 'rev-parse', 'HEAD')).to.equal(git(other, 'rev-parse', 'HEAD'));
            expect(fs.readFileSync(path.join(clone, '.qaap', 'preview.json'), 'utf8')).to.equal('{}');
        });

        for (const kind of ['unstaged', 'staged', 'untracked', 'editor config']) {
            it(`leaves the branch, index and files intact for ${kind} changes`, async () => {
                const file = kind === 'editor config' ? '.theia/settings.json' : kind === 'untracked' ? 'new' : 'README.md';
                const target = path.join(clone, file);
                fs.mkdirSync(path.dirname(target), { recursive: true });
                fs.writeFileSync(target, 'local');
                if (kind === 'staged') {
                    git(clone, 'add', file);
                }
                const index = git(clone, 'ls-files', '-s');
                expect(await prepare()).to.equal(undefined);
                expect(branch()).to.equal('previous');
                expect(git(clone, 'ls-files', '-s')).to.equal(index);
                expect(fs.readFileSync(target, 'utf8')).to.equal('local');
            });
        }

        it('asks on an unpublished commit even when an older tip was pushed', async () => {
            commit(clone, 'private');
            expect(await prepare()).to.equal(undefined);
            expect(branch()).to.equal('previous');
        });

        it('recognizes a merged tip without local remote-tracking refs', async () => {
            git(other, 'fetch', '-q', 'origin');
            git(other, 'merge', '--ff-only', 'origin/previous');
            git(other, 'push', '-q', 'origin', 'master');
            git(clone, 'remote', 'remove', 'origin');
            git(clone, 'remote', 'add', 'origin', origin);
            expect(await prepare()).to.deep.equal({ offline: false, startedFrom: 'master' });
            expect(branch()).to.equal('master');
        });

        it('accepts a squash-merged PR only at the exact local tip', async () => {
            const service = buildService();
            const merged = git(clone, 'rev-parse', 'HEAD');
            Object.assign(service, {
                chatBranchPulls: async () => [{ number: 1, merged_at: '2026-01-01', head: { sha: merged }, base: { ref: 'master' } }],
                runFetch: async (_cwd: string, _login: string, _token: string, _remote: string, name: string) => name === 'master',
            });
            const start = () => service.prepareChatBranch(clone, 'u', 'test', false, () => false);
            expect(await start()).to.deep.equal({ offline: false, startedFrom: 'master' });
            expect(branch()).to.equal('master');
            git(clone, 'switch', '-q', 'previous');
            commit(clone, 'after-merge');
            expect(await start()).to.equal(undefined);
            expect(branch()).to.equal('previous');
        });

        for (const diverged of [false, true]) {
            it(`preserves the local default commit (diverged: ${diverged})`, async () => {
                git(clone, 'switch', '-q', 'master');
                commit(clone, 'local');
                const local = git(clone, 'rev-parse', 'HEAD');
                git(clone, 'switch', '-q', 'previous');
                if (diverged) {
                    pushUpstream(1);
                }
                expect((await prepare(true))?.base).to.equal(local);
                expect(branch()).to.equal('previous');
                await prepare();
                expect(branch()).to.equal('master');
                expect(git(clone, 'rev-parse', 'HEAD')).to.equal(local);
            });
        }

        it('uses the local default and reports an unreachable remote', async () => {
            git(clone, 'remote', 'set-url', 'origin', path.join(scratch, 'missing'));
            expect(await prepare()).to.deep.equal({ offline: true, startedFrom: 'master' });
            expect(branch()).to.equal('master');
        });

        it('isolates from the updated default when a task is running or starts during preparation', async () => {
            pushUpstream(1);
            const base = git(other, 'rev-parse', 'HEAD');
            runningCwds = [clone];
            expect(await prepare()).to.deep.equal({ base, offline: false });
            runningCwds = [];
            let checks = 0;
            expect(await prepare(false, () => ++checks > 2)).to.deep.equal({ base, offline: false });
            expect(branch()).to.equal('previous');
        });

        it('reuses a recent status fetch and refreshes it after the TTL', async () => {
            const service = buildService();
            Object.assign(service, { fetchTtlMs: 60_000 });
            await service.status(clone, 'u');
            const local = git(clone, 'rev-parse', 'master');
            pushUpstream(1);
            const start = () => service.prepareChatBranch(clone, 'u', undefined, true, () => false);
            expect((await start())?.base).to.equal(local);
            Object.assign(service, { fetchTtlMs: 0 });
            expect((await start())?.base).to.equal(git(other, 'rev-parse', 'HEAD'));
        });

        it('gives reads and remote queries eight seconds', () => {
            expect(new QaapDefaultBranchSyncService()['chatReadDeadlineMs']).to.equal(8000);
        });

        it('waits for a slow switch past the read deadline', async () => {
            const service = buildService();
            service['chatReadDeadlineMs'] = 2000;
            const run: QaapDefaultBranchSyncService['mutatingGit'] = service['mutatingGit'].bind(service);
            Object.assign(service, {
                mutatingGit: async (...args: Parameters<typeof run>): Promise<string> => {
                    if (args[1][0] === 'switch') {
                        expect(args[3]).to.equal(40_000);
                        await new Promise(resolve => setTimeout(resolve, 2100));
                    }
                    return run(...args);
                },
            });
            const result = await service.prepareChatBranch(clone, 'u', undefined, false, () => false);
            expect(result).to.deep.equal({ offline: false, startedFrom: 'master' });
            expect(branch()).to.equal('master');
        });

        it('times out a pending fetch without allowing a late switch', async () => {
            const service = buildService();
            service['chatReadDeadlineMs'] = 2000;
            let finish: ((ok: boolean) => void) | undefined;
            Object.assign(service, { runFetch: () => new Promise<boolean>(resolve => { finish = resolve; }) });
            const start = Date.now();
            const result = await service.prepareChatBranch(clone, 'u', undefined, false, () => false);
            expect(Date.now() - start).to.be.within(1900, 4000);
            expect(result?.offline).to.equal(true);
            expect(finish).to.be.a('function');
            finish!(true);
            await new Promise(resolve => setImmediate(resolve));
            expect(branch()).to.equal('previous');
        });

        it('ignores untracked Node compile caches but protects other files in the same directory', async () => {
            const cache = path.join(clone, 'packages', 'app', 'node-compile-cache', 'v22.23.3-x64-9de703df-1001');
            fs.mkdirSync(cache, { recursive: true });
            fs.writeFileSync(path.join(cache, '00bf0630'), 'cache');
            expect((await prepare())?.startedFrom).to.equal('master');
            expect((await prepare())?.startedFrom).to.equal(undefined);
            fs.writeFileSync(path.join(cache, 'notes.txt'), 'user');
            expect((await prepare())?.dirty?.total).to.equal(1);
        });

        it('pins the updated default for an isolated retry without touching the dirty tree', async () => {
            pushUpstream(1);
            fs.writeFileSync(path.join(clone, 'README.md'), 'private');
            const result = await prepare(true);
            expect(result?.base).to.equal(git(other, 'rev-parse', 'HEAD'));
            expect(branch()).to.equal('previous');
            expect(fs.readFileSync(path.join(clone, 'README.md'), 'utf8')).to.equal('private');
        });
    });

    it('carries the global switch (default on) in the status', async () => {
        const service = buildService();
        expect((await service.status(clone, 'u')).autoSyncAll).to.equal(true);
        service.setAutoSyncAll('u', false);
        expect((await service.status(clone, 'u')).autoSyncAll).to.equal(false);
        expect(service.getAutoSyncAll('u')).to.equal(false);
    });

    it('reports behind N after upstream commits and up-to-date once synced', async () => {
        const service = buildService();
        expect((await service.status(clone, 'u')).state).to.equal('up-to-date');
        pushUpstream(2);
        const status = await service.status(clone, 'u');
        expect(status).to.include({ state: 'behind', behind: 2, ahead: 0, defaultBranch: 'master' });
        expect(norm(status.checkedOutIn)).to.equal(norm(clone));
    });

    it('fast-forwards the checked-out, clean default branch', async () => {
        pushUpstream(3);
        const result = await buildService().sync(clone, 'u');
        expect(result).to.include({ state: 'up-to-date', synced: true, syncedCommits: 3 });
        expect(git(clone, 'rev-parse', 'master')).to.equal(git(origin, 'rev-parse', 'master'));
    });

    it('moves refs/heads/master with update-ref when it is not checked out, leaving HEAD and the tree alone', async () => {
        git(clone, 'checkout', '-q', '-b', 'feature');
        commit(clone, 'wip.txt');
        fs.writeFileSync(path.join(clone, 'wip.txt'), 'dirty\n');
        const headBefore = git(clone, 'rev-parse', 'HEAD');
        pushUpstream(2);
        const result = await buildService().sync(clone, 'u');
        expect(result).to.include({ state: 'up-to-date', synced: true, syncedCommits: 2 });
        expect(git(clone, 'rev-parse', 'master')).to.equal(git(origin, 'rev-parse', 'master'));
        expect(git(clone, 'rev-parse', 'HEAD')).to.equal(headBefore);
        expect(git(clone, 'symbolic-ref', '--short', 'HEAD')).to.equal('feature');
        expect(fs.readFileSync(path.join(clone, 'wip.txt'), 'utf8')).to.equal('dirty\n');
    });

    it('does not sync a dirty checked-out default branch', async () => {
        fs.writeFileSync(path.join(clone, 'README.md'), 'edited\n');
        pushUpstream(1);
        const before = git(clone, 'rev-parse', 'master');
        const result = await buildService().sync(clone, 'u');
        expect(result.state).to.equal('dirty');
        expect(result.synced).to.equal(undefined);
        expect(git(clone, 'rev-parse', 'master')).to.equal(before);
        expect(fs.readFileSync(path.join(clone, 'README.md'), 'utf8').replace(/\r\n/g, '\n')).to.equal('edited\n');
    });

    it('leaves a diverged default branch untouched', async () => {
        commit(clone, 'local.txt');
        pushUpstream(1);
        const before = git(clone, 'rev-parse', 'master');
        const result = await buildService().sync(clone, 'u');
        expect(result).to.include({ state: 'diverged', ahead: 1, behind: 1 });
        expect(git(clone, 'rev-parse', 'master')).to.equal(before);
    });

    it('fast-forwards in the linked worktree that has master while the main checkout is elsewhere', async () => {
        git(clone, 'checkout', '-q', '-b', 'feature');
        const linked = path.join(scratch, 'linked');
        git(clone, 'worktree', 'add', '-q', linked, 'master');
        pushUpstream(1);
        const status = await buildService().status(clone, 'u');
        expect(status.state).to.equal('behind');
        expect(norm(status.checkedOutIn)).to.equal(norm(linked));
        const result = await buildService().sync(clone, 'u');
        expect(result).to.include({ state: 'up-to-date', synced: true, projectLabel: path.basename(clone) });
        expect(git(linked, 'rev-parse', 'HEAD')).to.equal(git(origin, 'rev-parse', 'master'));
        expect(git(clone, 'symbolic-ref', '--short', 'HEAD')).to.equal('feature');
    });

    it('resolves a linked worktree cwd to the source project', async () => {
        const linked = path.join(scratch, 'linked');
        git(clone, 'worktree', 'add', '-q', '-b', 'task', linked);
        pushUpstream(1);
        const status = await buildService().status(linked, 'u');
        expect(status.state).to.equal('behind');
        expect(status.projectLabel).to.equal(path.basename(clone));
        expect(norm(status.checkedOutIn)).to.equal(norm(clone));
    });

    it('does not sync while an agent turn runs in the checked-out worktree', async () => {
        pushUpstream(1);
        runningCwds = [clone];
        const before = git(clone, 'rev-parse', 'master');
        const result = await buildService().sync(clone, 'u');
        expect(result.state).to.equal('busy');
        expect(git(clone, 'rev-parse', 'master')).to.equal(before);
    });

    it('reports no-remote for a repository without remotes', async () => {
        const lonely = path.join(scratch, 'lonely');
        fs.mkdirSync(lonely);
        git(lonely, 'init', '-q', '-b', 'master');
        commit(lonely, 'a.txt');
        expect((await buildService().status(lonely, 'u')).state).to.equal('no-remote');
    });

    it('reports unavailable outside a git repository', async () => {
        const plain = path.join(scratch, 'plain');
        fs.mkdirSync(plain);
        expect((await buildService().status(plain, 'u')).state).to.equal('unavailable');
    });

    describe('under Docker tenant isolation (git prints worker paths)', () => {
        before(function (): void {
            // Docker tenant isolation only exists on Linux hosts; the simulated `/workspace` mount cannot
            // stand in for a Windows drive path, so these cases are meaningless on win32.
            if (process.platform === 'win32') {
                this.skip();
            }
        });
        const buildContainerService = (): QaapDefaultBranchSyncService => {
            const service = buildService() as unknown as { tenantSpawn: Record<string, unknown>; git: (cwd: string, args: string[], neutral?: boolean) => Promise<string> };
            const realGit = service.git.bind(service);
            service.tenantSpawn.resolveTenantWorkerMountPairs = () => [{ root: scratch, mount: '/workspace' }];
            // The worker sees the tenant repos root (here `scratch`) as `/workspace`.
            service.git = async (cwd, args, neutral) => {
                const out = await realGit(cwd, args, neutral);
                return args[0] === 'worktree' ? out.split(scratch).join('/workspace') : out;
            };
            return service as unknown as QaapDefaultBranchSyncService;
        };

        it('translates mainCwd and checkedOutIn back to backend paths and still sees the remote', async () => {
            pushUpstream(1);
            const status = await buildContainerService().status(clone, 'u');
            expect(status.state).to.equal('behind');
            expect(norm(status.checkedOutIn)).to.equal(norm(clone));
        });

        it('fast-forwards the checkout through the translated path', async () => {
            pushUpstream(2);
            const result = await buildContainerService().sync(clone, 'u');
            expect(result).to.include({ synced: true, state: 'up-to-date' });
        });

        it('never touches a default-branch checkout it cannot map', async () => {
            pushUpstream(1);
            const service = buildContainerService() as unknown as { tenantSpawn: Record<string, unknown> };
            service.tenantSpawn.resolveTenantWorkerMountPairs = () => [{ root: scratch, mount: '/nowhere' }];
            const before = git(clone, 'rev-parse', 'master');
            const result = await (service as unknown as QaapDefaultBranchSyncService).sync(clone, 'u');
            expect(result.state).to.equal('unavailable');
            expect(git(clone, 'rev-parse', 'master')).to.equal(before);
        });
    });
});
