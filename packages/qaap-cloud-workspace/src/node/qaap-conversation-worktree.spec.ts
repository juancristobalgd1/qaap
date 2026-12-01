// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { resolveQaapWorktreesRoot } from '@theia/qaap-adapters/lib/common/qaap-user-isolation';
import { QaapConversationWorktreeApplyResult, QaapConversationWorktreeService } from './qaap-conversation-worktree';

describe('QaapConversationWorktreeService.apply', function (): void {
    this.timeout(20_000);

    let scratch: string;
    let baseRepo: string;
    let worktreePath: string;
    let branch: string;

    const git = (cwd: string, ...args: string[]): string =>
        execFileSync('git', ['-C', cwd, ...args], {
            encoding: 'utf8',
            env: {
                ...process.env,
                GIT_AUTHOR_NAME: 'apply-spec', GIT_AUTHOR_EMAIL: 'apply@spec',
                GIT_COMMITTER_NAME: 'apply-spec', GIT_COMMITTER_EMAIL: 'apply@spec',
            },
        });

    const buildService = (): QaapConversationWorktreeService => {
        const service = Object.create(QaapConversationWorktreeService.prototype) as QaapConversationWorktreeService;
        Object.assign(service, {
            tenantSpawn: {
                wrapGitForTenant: (cwd: string, args: readonly string[]) => ({
                    file: 'git',
                    args: ['-c', 'core.hooksPath=/dev/null', '-C', cwd, ...args],
                }),
                prepareTenantIsolation: () => undefined,
                provisionTenantDir: (_cwd: string, target: string) => fs.mkdirSync(target, { recursive: true }),
            },
        });
        return service;
    };

    beforeEach(() => {
        scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-wt-apply-'));
        baseRepo = path.join(scratch, 'base');
        fs.mkdirSync(baseRepo, { recursive: true });
        git(baseRepo, 'init', '-q', '-b', 'main');
        git(baseRepo, 'config', 'core.autocrlf', 'false');
        fs.writeFileSync(path.join(baseRepo, 'README.md'), 'hi\n');
        git(baseRepo, 'add', '.');
        git(baseRepo, 'commit', '-qm', 'init');
        branch = 'qaap/worktree/abcd1234';
        worktreePath = path.join(scratch, 'worktrees', 'abcd1234');
        fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
        git(baseRepo, 'worktree', 'add', '-b', branch, worktreePath, 'HEAD');
        fs.writeFileSync(path.join(worktreePath, 'fork.txt'), 'from fork\n');
    });

    afterEach(() => {
        fs.rmSync(scratch, { recursive: true, force: true });
    });

    it('keep-branch commits dirty files, drops the worktree, and keeps the branch', async () => {
        const result = await buildService().apply({
            worktreePath,
            branch,
            baseCwd: baseRepo,
            action: 'keep-branch',
        });
        expect(result).to.deep.equal({ ok: true, branch });
        expect(fs.existsSync(worktreePath)).to.equal(false);
        expect(git(baseRepo, 'branch', '--list', branch)).to.contain('abcd1234');
        expect(git(baseRepo, 'log', '-1', '--pretty=%s', branch)).to.contain('qaap: parallel fork');
        expect(git(baseRepo, 'show', `${branch}:fork.txt`).replaceAll('\r\n', '\n')).to.equal('from fork\n');
        expect(fs.existsSync(path.join(baseRepo, 'fork.txt'))).to.equal(false);
    });

    const read = (file: string): string => fs.readFileSync(file, 'utf8').replaceAll('\r\n', '\n');
    const head = (): string => git(baseRepo, 'rev-parse', 'HEAD').trim();
    const worktreeCount = (): number => git(baseRepo, 'worktree', 'list', '--porcelain').split('\n').filter(line => line.startsWith('worktree ')).length;
    const merge = (service = buildService()): Promise<QaapConversationWorktreeApplyResult> => service.apply({ worktreePath, branch, baseCwd: baseRepo, action: 'merge' });

    /** Refusals change nothing: base HEAD, the thread worktree and its branch stay, no integration worktree is left. */
    const expectUntouched = (baseHead: string): void => {
        expect(head()).to.equal(baseHead);
        expect(git(baseRepo, 'symbolic-ref', '--short', '-q', 'HEAD').trim()).to.equal('main');
        expect(fs.existsSync(path.join(baseRepo, 'fork.txt'))).to.equal(false);
        expect(fs.existsSync(worktreePath)).to.equal(true);
        expect(git(baseRepo, 'branch', '--list', branch)).to.contain('abcd1234');
        expect(worktreeCount()).to.equal(2);
    };

    it('creates a fresh task at remote HEAD while preserving the source checkout and existing task edits', async () => {
        const remote = path.join(scratch, 'remote.git');
        git(scratch, 'init', '--bare', '-q', '-b', 'release', remote);
        git(baseRepo, 'remote', 'add', 'origin', remote);
        git(baseRepo, 'push', '-q', 'origin', 'HEAD:refs/heads/release');
        git(baseRepo, 'fetch', '-q', 'origin');
        const stale = head();
        git(baseRepo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/release');
        const writer = path.join(scratch, 'writer');
        git(scratch, 'clone', '-q', remote, writer);
        fs.writeFileSync(path.join(writer, 'remote.txt'), 'updated remotely\n');
        git(writer, 'add', 'remote.txt');
        git(writer, 'commit', '-qm', 'remote update');
        git(writer, 'push', '-q', 'origin', 'HEAD');
        const remoteHead = git(writer, 'rev-parse', 'HEAD').trim();

        fs.writeFileSync(path.join(baseRepo, 'README.md'), 'local uncommitted edit\n');
        const service = Object.assign(buildService(), {
            tenantWorktreePath: (_owner: string, slug: string) => path.join(scratch, 'task-worktrees', slug),
        });
        const task = await service.create(baseRepo, undefined, {});

        expect(git(task.worktreePath, 'rev-parse', 'HEAD').trim()).to.equal(remoteHead);
        expect(read(path.join(task.worktreePath, 'README.md'))).to.equal('hi\n');
        expect(read(path.join(baseRepo, 'README.md'))).to.equal('local uncommitted edit\n');
        expect(read(path.join(worktreePath, 'fork.txt'))).to.equal('from fork\n');
        expect(head()).to.equal(stale);
        expect(git(baseRepo, 'for-each-ref', 'refs/qaap/task-base')).to.equal('');
    });

    it('uses a selected remote branch or an explicit local base and surfaces a failed refresh', async () => {
        const remote = path.join(scratch, 'remote.git');
        git(scratch, 'init', '--bare', '-q', '-b', 'main', remote);
        git(baseRepo, 'remote', 'add', 'origin', remote);
        git(baseRepo, 'branch', 'local-base');
        const localBase = head();
        git(baseRepo, 'commit', '--allow-empty', '-qm', 'selected branch commit');
        git(baseRepo, 'push', '-q', 'origin', 'HEAD:refs/heads/feature/selected');
        const remoteBase = head();
        const service = Object.assign(buildService(), {
            tenantWorktreePath: (_owner: string, slug: string) => path.join(scratch, 'task-worktrees', slug),
        });

        const selected = await service.create(baseRepo, undefined, { ref: 'feature/selected' });
        expect(git(selected.worktreePath, 'rev-parse', 'HEAD').trim()).to.equal(remoteBase);

        fs.rmSync(remote, { recursive: true, force: true });
        const failed = await Promise.allSettled([service.create(baseRepo, undefined, { ref: 'feature/selected' })]);
        expect(failed[0]).to.include({ status: 'rejected' });
        if (failed[0].status === 'rejected') {
            expect(failed[0].reason.message).to.include('Could not resolve the latest task base');
        }

        const local = await service.create(baseRepo, undefined, { ref: 'refs/heads/local-base' });
        expect(git(local.worktreePath, 'rev-parse', 'HEAD').trim()).to.equal(localBase);
    });

    it('starts a task from local HEAD when no base is selected and the remote fetch fails', async () => {
        const remote = path.join(scratch, 'remote.git');
        git(scratch, 'init', '--bare', '-q', '-b', 'main', remote);
        git(baseRepo, 'remote', 'add', 'origin', remote);
        git(baseRepo, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
        git(baseRepo, 'fetch', '-q', 'origin');
        git(baseRepo, 'commit', '--allow-empty', '-qm', 'unpushed local commit');
        const localHead = head();
        fs.rmSync(remote, { recursive: true, force: true });
        const service = Object.assign(buildService(), {
            tenantWorktreePath: (_owner: string, slug: string) => path.join(scratch, 'task-worktrees', slug),
        });
        const task = await service.create(baseRepo, undefined, {});
        expect(git(task.worktreePath, 'rev-parse', 'HEAD').trim()).to.equal(localHead);
        expect(git(baseRepo, 'for-each-ref', 'refs/qaap/task-base')).to.equal('');
    });

    describe('task base fetch placement', () => {
        const saved = { QAAP_TENANT_BACKEND_MODE: process.env.QAAP_TENANT_BACKEND_MODE, QAAP_CLOUD_MODE: process.env.QAAP_CLOUD_MODE, NODE_ENV: process.env.NODE_ENV };
        afterEach(() => {
            for (const [key, value] of Object.entries(saved)) {
                if (value === undefined) {
                    delete process.env[key];
                } else {
                    process.env[key] = value;
                }
            }
        });

        /** A service whose sealed GitHub fetch is recorded; the "GitHub" base is a local commit written into the task ref. */
        const sealedService = (calls: string[]): QaapConversationWorktreeService => Object.assign(buildService(), {
            tenantWorktreePath: (_owner: string, slug: string) => path.join(scratch, 'task-worktrees', slug),
            hostedProjects: { resolve: async () => ({ owner: 'acme', repo: 'widget', objectsDirectory: path.join(baseRepo, '.git', 'objects') }) },
            github: {
                fetchHostedTaskBase: async (_project: unknown, login: string, token: string | undefined, _ref: string | undefined, destinationRef: string) => {
                    calls.push(`${login}:${token}`);
                    git(baseRepo, 'update-ref', destinationRef, 'HEAD');
                    return 'main';
                },
            },
        });

        it('uses the sealed GitHub fetch in a per-tenant backend', async () => {
            process.env.QAAP_TENANT_BACKEND_MODE = '1';
            process.env.QAAP_CLOUD_MODE = 'local';
            process.env.NODE_ENV = 'development';
            const calls: string[] = [];
            const task = await sealedService(calls).create(baseRepo, 'octo', { token: 'gho_token' });
            expect(calls).to.deep.equal(['octo:gho_token']);
            expect(git(task.worktreePath, 'rev-parse', 'HEAD').trim()).to.equal(head());
        });

        it('keeps the plain remote fetch in local development', async () => {
            delete process.env.QAAP_TENANT_BACKEND_MODE;
            process.env.QAAP_CLOUD_MODE = 'local';
            process.env.NODE_ENV = 'development';
            const calls: string[] = [];
            await sealedService(calls).create(baseRepo, 'octo', { token: 'gho_token' });
            expect(calls).to.deep.equal([]);
        });
    });

    it('uses committed local HEAD for a project without a remote', async () => {
        const service = Object.assign(buildService(), {
            tenantWorktreePath: (_owner: string, slug: string) => path.join(scratch, 'task-worktrees', slug),
        });
        const local = await service.create(baseRepo, undefined, {});
        expect(git(local.worktreePath, 'rev-parse', 'HEAD').trim()).to.equal(head());
    });

    it('merge lands the fork on the checked-out branch through an integration worktree and deletes the worktree branch', async () => {
        const result = await merge();
        expect(result).to.deep.equal({ ok: true, branch });
        expect(fs.existsSync(worktreePath)).to.equal(false);
        expect(git(baseRepo, 'branch', '--list', branch).trim()).to.equal('');
        expect(read(path.join(baseRepo, 'fork.txt'))).to.equal('from fork\n');
        expect(git(baseRepo, 'symbolic-ref', '--short', 'HEAD').trim()).to.equal('main');
        expect(git(baseRepo, 'rev-list', '--parents', '-n', '1', 'HEAD').trim().split(' ')).to.have.length(3);
        expect(git(baseRepo, 'status', '--porcelain').trim()).to.equal('');
        expect(worktreeCount()).to.equal(1);
    });

    it('a conflicting merge reports the conflicted files and changes nothing', async () => {
        fs.writeFileSync(path.join(baseRepo, 'README.md'), 'base\n');
        git(baseRepo, 'commit', '-qam', 'base edit');
        fs.writeFileSync(path.join(worktreePath, 'README.md'), 'fork\n');
        const baseHead = head();
        const result = await merge();
        expect(result.ok).to.equal(false);
        expect(result.reason).to.equal('conflict');
        expect(result.conflicts).to.deep.equal(['README.md']);
        expectUntouched(baseHead);
        expect(read(path.join(baseRepo, 'README.md'))).to.equal('base\n');
        expect(git(baseRepo, 'status', '--porcelain').trim()).to.equal('');
    });

    it('refuses when the target branch moves before the fast-forward lands', async () => {
        const service = buildService();
        let movedHead = '';
        const mutatingGit = (QaapConversationWorktreeService.prototype as unknown as {
            mutatingGit(cwd: string, args: string[]): Promise<string>;
        }).mutatingGit;
        Object.assign(service, {
            mutatingGit: async (cwd: string, args: string[]): Promise<string> => {
                if (args[0] === 'merge' && args[1] === '--ff-only') {
                    fs.writeFileSync(path.join(baseRepo, 'late.txt'), 'late\n');
                    git(baseRepo, 'add', 'late.txt');
                    git(baseRepo, 'commit', '-qm', 'late commit');
                    movedHead = head();
                }
                return mutatingGit.call(service, cwd, args);
            },
        });
        const result = await merge(service);
        expect(result.ok).to.equal(false);
        expect(result.reason).to.equal('target-moved');
        expectUntouched(movedHead);
    });

    it('refuses when uncommitted changes in the base tree would be overwritten, keeping them', async () => {
        fs.writeFileSync(path.join(worktreePath, 'README.md'), 'fork\n');
        fs.writeFileSync(path.join(baseRepo, 'README.md'), 'local edit\n');
        const baseHead = head();
        const result = await merge();
        expect(result.ok).to.equal(false);
        expect(result.reason).to.equal('local-changes');
        expectUntouched(baseHead);
        expect(read(path.join(baseRepo, 'README.md'))).to.equal('local edit\n');
    });

    it('lands while preserving uncommitted changes to files the merge does not touch', async () => {
        fs.writeFileSync(path.join(baseRepo, 'README.md'), 'local edit\n');
        fs.writeFileSync(path.join(baseRepo, 'scratch.txt'), 'untracked\n');
        const result = await merge();
        expect(result).to.deep.equal({ ok: true, branch });
        expect(read(path.join(baseRepo, 'fork.txt'))).to.equal('from fork\n');
        expect(read(path.join(baseRepo, 'README.md'))).to.equal('local edit\n');
        expect(read(path.join(baseRepo, 'scratch.txt'))).to.equal('untracked\n');
    });

    it('refuses on a detached HEAD without changing anything', async () => {
        git(baseRepo, 'checkout', '-q', '--detach');
        const baseHead = head();
        const result = await merge();
        expect(result.ok).to.equal(false);
        expect(result.reason).to.equal('detached');
        expect(head()).to.equal(baseHead);
        expect(fs.existsSync(path.join(baseRepo, 'fork.txt'))).to.equal(false);
        expect(git(baseRepo, 'branch', '--list', branch)).to.contain('abcd1234');
        expect(worktreeCount()).to.equal(2);
    });

    it('none discards the worktree and branch without touching the base tree', async () => {
        const result = await buildService().apply({
            worktreePath,
            branch,
            baseCwd: baseRepo,
            action: 'none',
        });
        expect(result).to.deep.equal({ ok: true, branch });
        expect(fs.existsSync(worktreePath)).to.equal(false);
        expect(git(baseRepo, 'branch', '--list', branch).trim()).to.equal('');
        expect(fs.existsSync(path.join(baseRepo, 'fork.txt'))).to.equal(false);
    });
});

describe('QaapConversationWorktreeService.removeForDeletedConversation', function (): void {
    this.timeout(20_000);

    let scratch: string;
    let baseRepo: string;
    let root: string;
    const git = (cwd: string, ...args: string[]): string => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });

    const buildService = (): QaapConversationWorktreeService => {
        const service = Object.create(QaapConversationWorktreeService.prototype) as QaapConversationWorktreeService;
        Object.assign(service, {
            tenantSpawn: {
                wrapGitForTenant: (cwd: string, args: readonly string[]) => ({ file: 'git', args: ['-c', 'core.hooksPath=/dev/null', '-C', cwd, ...args] }),
                prepareTenantIsolation: () => undefined,
            },
        });
        return service;
    };

    beforeEach(() => {
        scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-wt-remove-'));
        root = path.join(resolveQaapWorktreesRoot(), `spec-${path.basename(scratch)}`);
        baseRepo = path.join(scratch, 'base');
        fs.mkdirSync(baseRepo, { recursive: true });
        git(baseRepo, 'init', '-q', '-b', 'main');
        git(baseRepo, 'config', 'user.email', 'a@b');
        git(baseRepo, 'config', 'user.name', 'a');
        fs.writeFileSync(path.join(baseRepo, 'README.md'), 'hi\n');
        git(baseRepo, 'add', '.');
        git(baseRepo, 'commit', '-qm', 'init');
    });

    afterEach(() => {
        fs.rmSync(root, { recursive: true, force: true });
        fs.rmSync(scratch, { recursive: true, force: true });
    });

    it('removes the worktree and its branch', async () => {
        const worktreePath = path.join(root, 'abcd1234');
        fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
        git(baseRepo, 'worktree', 'add', '-b', 'qaap/worktree/abcd1234', worktreePath, 'HEAD');
        const removed = await buildService().removeForDeletedConversation({ worktreePath, branch: 'qaap/worktree/abcd1234', baseCwd: baseRepo });
        expect(removed).to.equal(true);
        expect(fs.existsSync(worktreePath)).to.equal(false);
        expect(git(baseRepo, 'branch', '--list', 'qaap/worktree/abcd1234').trim()).to.equal('');
    });

    it('refuses paths outside the worktrees root, the base checkout, and non-qaap branches', async () => {
        const service = buildService();
        const outside = path.join(scratch, 'outside');
        fs.mkdirSync(outside);
        const attempt = (worktreePath: string, branch = 'qaap/worktree/x'): Promise<boolean> =>
            service.removeForDeletedConversation({ worktreePath, branch, baseCwd: baseRepo });
        expect(await attempt(outside)).to.equal(false);
        expect(await attempt(baseRepo)).to.equal(false);
        expect(await attempt(root)).to.equal(false);
        expect(await attempt(path.dirname(root))).to.equal(false);
        expect(await attempt(path.join(root, '..', '..', 'outside'))).to.equal(false);
        const inside = path.join(root, 'abcd1234');
        fs.mkdirSync(inside, { recursive: true });
        expect(await attempt(inside, 'main')).to.equal(false);
        expect(fs.existsSync(outside)).to.equal(true);
        expect(fs.existsSync(baseRepo)).to.equal(true);
        expect(fs.existsSync(inside)).to.equal(true);
    });
});

describe('QaapConversationWorktreeService.previewVersion', function (): void {
    this.timeout(20_000);

    let scratch: string;
    const git = (cwd: string, ...args: string[]): string =>
        execFileSync('git', ['-C', cwd, ...args], {
            encoding: 'utf8',
            env: {
                ...process.env,
                GIT_AUTHOR_NAME: 'version-spec', GIT_AUTHOR_EMAIL: 'version@spec',
                GIT_COMMITTER_NAME: 'version-spec', GIT_COMMITTER_EMAIL: 'version@spec',
            },
        });

    const buildService = (): QaapConversationWorktreeService => {
        const service = Object.create(QaapConversationWorktreeService.prototype) as QaapConversationWorktreeService;
        Object.assign(service, {
            tenantSpawn: {
                wrapGitForTenant: (cwd: string, args: readonly string[]) => ({
                    file: 'git',
                    args: ['-c', 'core.hooksPath=/dev/null', '-C', cwd, ...args],
                }),
                prepareTenantIsolation: () => undefined,
            },
        });
        return service;
    };

    beforeEach(() => {
        scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-wt-version-'));
    });

    afterEach(() => {
        fs.rmSync(scratch, { recursive: true, force: true });
    });

    it('reports the checked-out branch and how many default-branch commits it is behind', async () => {
        const remote = path.join(scratch, 'remote.git');
        const baseRepo = path.join(scratch, 'base');
        const writer = path.join(scratch, 'writer');
        git(scratch, 'init', '--bare', '-q', '-b', 'master', remote);
        fs.mkdirSync(baseRepo, { recursive: true });
        git(baseRepo, 'init', '-q', '-b', 'main');
        fs.writeFileSync(path.join(baseRepo, 'README.md'), 'hi\n');
        git(baseRepo, 'add', '.');
        git(baseRepo, 'commit', '-qm', 'init');
        git(baseRepo, 'remote', 'add', 'origin', remote);
        git(baseRepo, 'push', '-q', 'origin', 'HEAD:refs/heads/master');
        git(baseRepo, 'checkout', '-q', '-b', 'old');
        const oldHead = git(baseRepo, 'rev-parse', 'HEAD').trim();
        git(scratch, 'clone', '-q', remote, writer);
        for (let index = 1; index <= 3; index++) {
            fs.writeFileSync(path.join(writer, `remote-${index}.txt`), `${index}\n`);
            git(writer, 'add', '.');
            git(writer, 'commit', '-qm', `remote ${index}`);
        }
        git(writer, 'push', '-q', 'origin', 'HEAD:refs/heads/master');
        git(baseRepo, 'fetch', '-q', 'origin');

        const version = await buildService().previewVersion(baseRepo);
        expect(version).to.deep.equal({
            branch: 'old',
            revision: oldHead,
            source: 'workspace',
            defaultBranch: 'master',
            behindBy: 3,
        });
    });

    it('omits the default-branch fields when the project has no remote', async () => {
        const baseRepo = path.join(scratch, 'base');
        fs.mkdirSync(baseRepo, { recursive: true });
        git(baseRepo, 'init', '-q', '-b', 'main');
        fs.writeFileSync(path.join(baseRepo, 'README.md'), 'hi\n');
        git(baseRepo, 'add', '.');
        git(baseRepo, 'commit', '-qm', 'init');
        const revision = git(baseRepo, 'rev-parse', 'HEAD').trim();

        const version = await buildService().previewVersion(baseRepo);
        expect(version).to.deep.equal({ branch: 'main', revision, source: 'workspace' });
        expect(version).to.not.have.property('defaultBranch');
        expect(version).to.not.have.property('behindBy');
    });
});
