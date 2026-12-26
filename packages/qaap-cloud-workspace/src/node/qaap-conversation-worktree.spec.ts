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

    it('commits the fork with the user\'s commit author and committer when the preference is set', async () => {
        const service = Object.assign(buildService(), {
            gitPreferences: { get: () => ({ commitAuthorName: 'Ada Lovelace', commitAuthorEmail: 'ada@example.com' }) },
        });
        const result = await service.apply({ worktreePath, branch, baseCwd: baseRepo, action: 'keep-branch', ownerLogin: 'alice' });
        expect(result).to.deep.equal({ ok: true, branch });
        expect(git(baseRepo, 'log', '-1', '--format=%an <%ae>|%cn <%ce>', branch).trim())
            .to.equal('Ada Lovelace <ada@example.com>|Ada Lovelace <ada@example.com>');
    });

    it('commits the fork as qaap when no commit author is set', async () => {
        const service = Object.assign(buildService(), { gitPreferences: { get: () => ({}) } });
        const result = await service.apply({ worktreePath, branch, baseCwd: baseRepo, action: 'keep-branch', ownerLogin: 'alice' });
        expect(result).to.deep.equal({ ok: true, branch });
        expect(git(baseRepo, 'log', '-1', '--format=%an <%ae>|%cn <%ce>', branch).trim()).to.equal('qaap <qaap@local>|qaap <qaap@local>');
    });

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

    it('also removes a worktree left in the temp-dir root from before the move off the temp dir', async () => {
        const saved = process.env.QAAP_WORKTREES_ROOT;
        // The current root is elsewhere (desktop: ~/.qaap/qaap-worktrees); `root` sits below the temp-dir root.
        process.env.QAAP_WORKTREES_ROOT = path.join(scratch, 'current-worktrees');
        try {
            const legacyRoot = path.join(os.tmpdir(), 'qaap-worktrees', `spec-${path.basename(scratch)}`);
            root = legacyRoot;
            const worktreePath = path.join(legacyRoot, 'beef5678');
            fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
            git(baseRepo, 'worktree', 'add', '-b', 'qaap/worktree/beef5678', worktreePath, 'HEAD');
            const removed = await buildService().removeForDeletedConversation({ worktreePath, branch: 'qaap/worktree/beef5678', baseCwd: baseRepo });
            expect(removed).to.equal(true);
            expect(fs.existsSync(worktreePath)).to.equal(false);
        } finally {
            if (saved === undefined) {
                delete process.env.QAAP_WORKTREES_ROOT;
            } else {
                process.env.QAAP_WORKTREES_ROOT = saved;
            }
        }
    });

    it('keepIfDirty leaves a worktree with uncommitted changes (and its branch) in place, and removes a clean one', async () => {
        const worktreePath = path.join(root, 'dirty123');
        fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
        git(baseRepo, 'worktree', 'add', '-b', 'qaap/worktree/dirty123', worktreePath, 'HEAD');
        fs.writeFileSync(path.join(worktreePath, 'work.txt'), 'unsaved work\n');
        const input = { worktreePath, branch: 'qaap/worktree/dirty123', baseCwd: baseRepo, keepIfDirty: true };
        expect(await buildService().removeForDeletedConversation(input)).to.equal(false);
        expect(fs.existsSync(path.join(worktreePath, 'work.txt'))).to.equal(true);
        expect(git(baseRepo, 'branch', '--list', 'qaap/worktree/dirty123').trim()).to.not.equal('');
        fs.rmSync(path.join(worktreePath, 'work.txt'));
        expect(await buildService().removeForDeletedConversation(input)).to.equal(true);
        expect(fs.existsSync(worktreePath)).to.equal(false);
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

describe('QaapConversationWorktreeService.seedComposerAttachments', function (): void {
    this.timeout(20_000);

    let scratch: string;
    let baseRepo: string;
    let worktreePath: string;
    let limits: { fileBytes: number; totalBytes: number };

    const git = (cwd: string, ...args: string[]): string =>
        execFileSync('git', ['-C', cwd, ...args], {
            encoding: 'utf8',
            env: {
                ...process.env,
                GIT_AUTHOR_NAME: 'seed-spec', GIT_AUTHOR_EMAIL: 'seed@spec',
                GIT_COMMITTER_NAME: 'seed-spec', GIT_COMMITTER_EMAIL: 'seed@spec',
            },
        });

    const buildService = (): QaapConversationWorktreeService => {
        const service = Object.create(QaapConversationWorktreeService.prototype) as QaapConversationWorktreeService;
        Object.assign(service, {
            tenantSpawn: {},
            composerAttachmentLimits: () => limits,
        });
        return service;
    };

    /** Writes `<base>/.qaap-attachments/<id>/<name>` (with the folder's own .gitignore, as the composer does). */
    const attach = (id: string, name: string, content: string | Buffer = `image ${id}`): string => {
        const dir = path.join(baseRepo, '.qaap-attachments', id);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(baseRepo, '.qaap-attachments', '.gitignore'), '*\n');
        fs.writeFileSync(path.join(dir, name), content);
        return `.qaap-attachments/${id}/${name}`;
    };

    const imagePrompt = (relative: string): string => [
        'The user attached the following context with this message. Use it to answer; do not claim nothing was provided.',
        '',
        `### imageContext: ${relative}`,
        `Workspace image attached: ${relative} (image/png).`,
        'Read this file from the workspace if you need visual details.',
        '',
        '---',
        '',
        'What is wrong in this screenshot?',
    ].join('\n');

    const seeded = (relative: string): string => path.join(worktreePath, ...relative.split('/'));

    beforeEach(() => {
        limits = { fileBytes: 1024, totalBytes: 4096 };
        scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-wt-seed-'));
        baseRepo = path.join(scratch, 'base');
        fs.mkdirSync(baseRepo, { recursive: true });
        git(baseRepo, 'init', '-q', '-b', 'main');
        git(baseRepo, 'config', 'core.autocrlf', 'false');
        fs.writeFileSync(path.join(baseRepo, 'README.md'), 'hi\n');
        git(baseRepo, 'add', '.');
        git(baseRepo, 'commit', '-qm', 'init');
        worktreePath = path.join(scratch, 'worktrees', 'seed1234');
        fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
        git(baseRepo, 'worktree', 'add', '-q', '-b', 'qaap/worktree/seed1234', worktreePath, 'HEAD');
    });

    afterEach(() => {
        fs.rmSync(scratch, { recursive: true, force: true });
    });

    it('copies an image and a file attachment into a fresh worktree, git-ignored', async () => {
        const image = attach('a1b2c3d4', 'screen shot.png');
        const file = attach('e5f6a7b8', 'notes.txt', 'some notes');
        const filePrompt = `The user attached the following context with this message.\n\n### file: ${file}\n\`\`\`\nsome notes\n\`\`\`\n\n---\n\nRead it`;

        await buildService().seedComposerAttachments(baseRepo, worktreePath, [imagePrompt(image), filePrompt]);

        expect(fs.readFileSync(seeded(image), 'utf8')).to.equal('image a1b2c3d4');
        expect(fs.readFileSync(seeded(file), 'utf8')).to.equal('some notes');
        expect(fs.readFileSync(path.join(worktreePath, '.qaap-attachments', '.gitignore'), 'utf8')).to.contain('*');
        expect(git(worktreePath, 'status', '--porcelain').trim()).to.equal('');
        // Keep / Merge stage everything: the copies must still never be committed.
        git(worktreePath, 'add', '-A');
        expect(git(worktreePath, 'diff', '--cached', '--name-only').trim()).to.equal('');
    });

    it('is idempotent and resolves attachments from earlier messages', async () => {
        const first = attach('11111111', 'one.png');
        const service = buildService();
        await service.seedComposerAttachments(baseRepo, worktreePath, [imagePrompt(first)]);
        const before = fs.statSync(seeded(first));
        const second = attach('22222222', 'two.png');

        await service.seedComposerAttachments(baseRepo, worktreePath, [imagePrompt(first), 'plain follow-up', imagePrompt(second)]);

        expect(fs.statSync(seeded(first)).ino).to.equal(before.ino);
        expect(fs.readFileSync(seeded(second), 'utf8')).to.equal('image 22222222');
        expect(fs.readdirSync(path.join(worktreePath, '.qaap-attachments', '11111111'))).to.deep.equal(['one.png']);
    });

    it('keeps the newest message\'s attachment when a long history passes the reference cap', async () => {
        limits = { fileBytes: 1024, totalBytes: 1024 * 1024 };
        const history: string[] = [];
        for (let i = 0; i < 70; i++) {
            history.push(imagePrompt(`.qaap-attachments/${String(10000000 + i)}/old.png`));
        }
        const latest = attach('99999999', 'latest.png');

        await buildService().seedComposerAttachments(baseRepo, worktreePath, [...history, imagePrompt(latest)]);

        expect(fs.readFileSync(seeded(latest), 'utf8')).to.equal('image 99999999');
    });

    it('rejects parent segments, absolute paths and paths outside the attachments folder', async () => {
        fs.writeFileSync(path.join(baseRepo, 'secret.txt'), 'secret');
        fs.writeFileSync(path.join(scratch, 'outside.png'), 'outside');
        attach('33333333', 'ok.png');
        const texts = [
            imagePrompt('.qaap-attachments/../secret.txt'),
            imagePrompt('.qaap-attachments/33333333/../../secret.txt'),
            imagePrompt(path.join(scratch, 'outside.png')),
            imagePrompt('/etc/passwd'),
            imagePrompt('src/secret.txt'),
            imagePrompt('.qaap-attachments/33333333/..'),
        ];

        await buildService().seedComposerAttachments(baseRepo, worktreePath, texts);

        expect(fs.existsSync(path.join(worktreePath, '.qaap-attachments'))).to.equal(false);
        expect(fs.existsSync(path.join(worktreePath, 'secret.txt'))).to.equal(false);
    });

    it('never copies through a symlinked source file or attachment folder', async function (): Promise<void> {
        if (process.platform === 'win32') {
            this.skip();
        }
        fs.writeFileSync(path.join(baseRepo, 'secret.txt'), 'secret');
        attach('44444444', 'real.png');
        fs.symlinkSync(path.join(baseRepo, 'secret.txt'), path.join(baseRepo, '.qaap-attachments', '44444444', 'link.png'));
        fs.symlinkSync(baseRepo, path.join(baseRepo, '.qaap-attachments', '55555555'));

        await buildService().seedComposerAttachments(baseRepo, worktreePath, [
            imagePrompt('.qaap-attachments/44444444/link.png'),
            imagePrompt('.qaap-attachments/55555555/secret.txt'),
        ]);

        expect(fs.existsSync(path.join(worktreePath, '.qaap-attachments', '44444444', 'link.png'))).to.equal(false);
        expect(fs.existsSync(path.join(worktreePath, '.qaap-attachments', '55555555'))).to.equal(false);
    });

    it('never copies a hard-linked source', async function (): Promise<void> {
        if (process.platform === 'win32') {
            this.skip();
        }
        fs.writeFileSync(path.join(baseRepo, 'secret.txt'), 'secret');
        attach('45454545', 'real.png');
        fs.linkSync(path.join(baseRepo, 'secret.txt'), path.join(baseRepo, '.qaap-attachments', '45454545', 'hard.png'));

        await buildService().seedComposerAttachments(baseRepo, worktreePath, [imagePrompt('.qaap-attachments/45454545/hard.png')]);

        expect(fs.existsSync(path.join(worktreePath, '.qaap-attachments', '45454545', 'hard.png'))).to.equal(false);
    });

    it('does not copy when the attachments folder itself is a symlink', async function (): Promise<void> {
        if (process.platform === 'win32') {
            this.skip();
        }
        const elsewhere = path.join(scratch, 'elsewhere');
        fs.mkdirSync(path.join(elsewhere, '66666666'), { recursive: true });
        fs.writeFileSync(path.join(elsewhere, '66666666', 'x.png'), 'x');
        fs.symlinkSync(elsewhere, path.join(baseRepo, '.qaap-attachments'));

        await buildService().seedComposerAttachments(baseRepo, worktreePath, [imagePrompt('.qaap-attachments/66666666/x.png')]);

        expect(fs.existsSync(path.join(worktreePath, '.qaap-attachments'))).to.equal(false);
    });

    it('replaces a symlink planted at the destination instead of writing through it', async function (): Promise<void> {
        if (process.platform === 'win32') {
            this.skip();
        }
        const victim = path.join(scratch, 'victim.txt');
        fs.writeFileSync(victim, 'untouched');
        const image = attach('77777777', 'shot.png', 'new image!');
        fs.mkdirSync(path.join(worktreePath, '.qaap-attachments', '77777777'), { recursive: true });
        fs.symlinkSync(victim, seeded(image));

        await buildService().seedComposerAttachments(baseRepo, worktreePath, [imagePrompt(image)]);

        expect(fs.readFileSync(victim, 'utf8')).to.equal('untouched');
        expect(fs.lstatSync(seeded(image)).isSymbolicLink()).to.equal(false);
        expect(fs.readFileSync(seeded(image), 'utf8')).to.equal('new image!');
    });

    it('skips missing sources and files over the size limits without throwing', async () => {
        const big = attach('88888888', 'big.png', Buffer.alloc(2048, 1));
        const fits = attach('99999999', 'fits.png', Buffer.alloc(1000, 2));
        const overTotal = [1, 2, 3, 4].map(index => attach(`aaaa000${index}`, 'part.png', Buffer.alloc(1000, index)));

        await buildService().seedComposerAttachments(baseRepo, worktreePath, [
            ...overTotal.map(imagePrompt),
            imagePrompt(fits),
            imagePrompt(big),
            imagePrompt('.qaap-attachments/deadbeef/missing.png'),
        ]);

        expect(fs.existsSync(seeded(big))).to.equal(false);
        expect(fs.statSync(seeded(fits)).size).to.equal(1000);
        // The 4096-byte budget fits the four newest valid attachments.
        expect(overTotal.filter(relative => fs.existsSync(seeded(relative)))).to.deep.equal(overTotal.slice(1));
    });

    it('never throws when the worktree or the project is gone', async () => {
        const image = attach('bbbbbbbb', 'shot.png');
        await buildService().seedComposerAttachments(baseRepo, path.join(scratch, 'no-such-worktree'), [imagePrompt(image)]);
        await buildService().seedComposerAttachments(path.join(scratch, 'no-such-base'), worktreePath, [imagePrompt(image)]);
        expect(fs.existsSync(path.join(worktreePath, '.qaap-attachments'))).to.equal(false);
    });

    it('does nothing when the conversation runs in the project itself', async () => {
        const image = attach('cccccccc', 'shot.png');
        await buildService().seedComposerAttachments(baseRepo, baseRepo, [imagePrompt(image)]);
        expect(fs.readdirSync(path.join(baseRepo, '.qaap-attachments', 'cccccccc'))).to.deep.equal(['shot.png']);
    });
});

describe('QaapConversationWorktreeService restoreWorktree & removeCleanWorktreeAfterMerge', () => {
    let baseRepo: string;
    let worktreesRoot: string;
    let savedWorktreesRoot: string | undefined;

    function git(cwd: string, ...args: string[]): string {
        return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    }

    function createService(): QaapConversationWorktreeService {
        const service = new QaapConversationWorktreeService();
        Object.assign(service, {
            tenantSpawn: {
                wrapGitForTenant: (cwd: string, args: readonly string[]) => ({
                    file: 'git',
                    args: ['-c', 'core.hooksPath=/dev/null', '-C', cwd, ...args],
                }),
                prepareTenantIsolation: () => undefined,
                provisionTenantDir: (_cwd: string, dir: string) => fs.mkdirSync(dir, { recursive: true }),
            },
        });
        return service;
    }

    beforeEach(() => {
        savedWorktreesRoot = process.env.QAAP_WORKTREES_ROOT;
        worktreesRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-wt-restore-root-'));
        process.env.QAAP_WORKTREES_ROOT = worktreesRoot;
        baseRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-wt-restore-repo-'));
        git(baseRepo, 'init', '-q', '-b', 'main');
        git(baseRepo, 'config', 'user.email', 'test@qaap.local');
        git(baseRepo, 'config', 'user.name', 'Test');
        fs.writeFileSync(path.join(baseRepo, 'README.md'), 'hello\n');
        git(baseRepo, 'add', 'README.md');
        git(baseRepo, 'commit', '-q', '-m', 'init');
    });

    afterEach(() => {
        if (savedWorktreesRoot === undefined) {
            delete process.env.QAAP_WORKTREES_ROOT;
        } else {
            process.env.QAAP_WORKTREES_ROOT = savedWorktreesRoot;
        }
        fs.rmSync(baseRepo, { recursive: true, force: true });
        fs.rmSync(worktreesRoot, { recursive: true, force: true });
    });

    it('recreates a vanished managed worktree from its surviving local branch at the exact commit', async () => {
        const service = createService();
        const created = await service.create(baseRepo, 'alice');
        fs.writeFileSync(path.join(created.worktreePath, 'feature.txt'), 'kept commit\n');
        git(created.worktreePath, 'add', 'feature.txt');
        git(created.worktreePath, 'commit', '-q', '-m', 'feature commit');
        const expectedSha = git(created.worktreePath, 'rev-parse', 'HEAD').trim();

        // Simulate a container redeploy wiping the ephemeral worktree folder.
        fs.rmSync(created.worktreePath, { recursive: true, force: true });
        expect(fs.existsSync(created.worktreePath)).to.equal(false);

        const [first, second] = await Promise.all([
            service.restoreWorktree({
                worktreePath: created.worktreePath,
                branch: created.branch,
                baseCwd: baseRepo,
                ownerLogin: 'alice',
            }),
            service.restoreWorktree({
                worktreePath: created.worktreePath,
                branch: created.branch,
                baseCwd: baseRepo,
                ownerLogin: 'alice',
            }),
        ]);
        expect(first).to.equal('restored');
        expect(second).to.equal('restored');
        // Windows checkouts may convert line endings (core.autocrlf); the content is what matters.
        expect(fs.readFileSync(path.join(created.worktreePath, 'feature.txt'), 'utf8').replace(/\r\n/g, '\n')).to.equal('kept commit\n');
        expect(git(created.worktreePath, 'rev-parse', 'HEAD').trim()).to.equal(expectedSha);

        // A follow-up call hits the fast exists path.
        expect(await service.restoreWorktree({
            worktreePath: created.worktreePath,
            branch: created.branch,
            baseCwd: baseRepo,
            ownerLogin: 'alice',
        })).to.equal('exists');
    });

    it('restores a vanished worktree from refs/remotes/origin/<branch> when the local ref is missing', async () => {
        const service = createService();
        const created = await service.create(baseRepo, 'alice');
        fs.writeFileSync(path.join(created.worktreePath, 'remote.txt'), 'from origin\n');
        git(created.worktreePath, 'add', 'remote.txt');
        git(created.worktreePath, 'commit', '-q', '-m', 'remote commit');
        const sha = git(created.worktreePath, 'rev-parse', 'HEAD').trim();
        git(baseRepo, 'update-ref', `refs/remotes/origin/${created.branch}`, sha);

        fs.rmSync(created.worktreePath, { recursive: true, force: true });
        git(baseRepo, 'worktree', 'prune');
        git(baseRepo, 'branch', '-D', created.branch);

        const result = await service.restoreWorktree({
            worktreePath: created.worktreePath,
            branch: created.branch,
            baseCwd: baseRepo,
            ownerLogin: 'alice',
        });
        expect(result).to.equal('restored');
        // Windows checkouts may convert line endings (core.autocrlf); the content is what matters.
        expect(fs.readFileSync(path.join(created.worktreePath, 'remote.txt'), 'utf8').replace(/\r\n/g, '\n')).to.equal('from origin\n');
    });

    it('recreates a collected worktree from its start point once the branch is gone, and refuses a start point that is not a commit', async () => {
        const service = createService();
        const created = await service.create(baseRepo, 'alice');
        fs.writeFileSync(path.join(created.worktreePath, 'pinned.txt'), 'pinned\n');
        git(created.worktreePath, 'add', 'pinned.txt');
        git(created.worktreePath, 'commit', '-q', '-m', 'pinned commit');
        const pinnedSha = git(created.worktreePath, 'rev-parse', 'HEAD').trim();
        await service.removeForDeletedConversation({ worktreePath: created.worktreePath, branch: created.branch, baseCwd: baseRepo });
        expect(fs.existsSync(created.worktreePath)).to.equal(false);
        expect(git(baseRepo, 'branch', '--list', created.branch).trim()).to.equal('');

        const input = { worktreePath: created.worktreePath, branch: created.branch, baseCwd: baseRepo };
        expect(await service.restoreWorktree({ ...input, startPoint: 'f'.repeat(40) })).to.equal('unavailable');
        expect(await service.restoreWorktree({ ...input, startPoint: '--output=/tmp/qaap-not-a-file' })).to.equal('unavailable');
        expect(await service.restoreWorktree({ ...input, startPoint: pinnedSha })).to.equal('restored');
        expect(git(created.worktreePath, 'rev-parse', 'HEAD').trim()).to.equal(pinnedSha);
        expect(fs.readFileSync(path.join(created.worktreePath, 'pinned.txt'), 'utf8').replace(/\r\n/g, '\n')).to.equal('pinned\n');
    });

    it('removes a clean worktree only when local HEAD is included in mergedHeadSha and preserves dirty or ahead trees', async () => {
        const service = createService();
        const dirty = await service.create(baseRepo, 'alice');
        const dirtySha = git(dirty.worktreePath, 'rev-parse', 'HEAD').trim();
        fs.writeFileSync(path.join(dirty.worktreePath, 'uncommitted.txt'), 'wip\n');
        expect(await service.removeCleanWorktreeAfterMerge({
            worktreePath: dirty.worktreePath,
            branch: dirty.branch,
            baseCwd: baseRepo,
            mergedHeadSha: dirtySha,
        })).to.equal('dirty');
        expect(fs.existsSync(dirty.worktreePath)).to.equal(true);

        // Clean tree with a newer local commit NOT included in the merged PR head must be preserved.
        const ahead = await service.create(baseRepo, 'alice');
        const mergedSha = git(ahead.worktreePath, 'rev-parse', 'HEAD').trim();
        fs.writeFileSync(path.join(ahead.worktreePath, 'extra.txt'), 'unpushed commit\n');
        git(ahead.worktreePath, 'add', 'extra.txt');
        git(ahead.worktreePath, 'commit', '-q', '-m', 'local commit after push');
        expect(await service.removeCleanWorktreeAfterMerge({
            worktreePath: ahead.worktreePath,
            branch: ahead.branch,
            baseCwd: baseRepo,
            mergedHeadSha: mergedSha,
        })).to.equal('dirty');
        expect(fs.existsSync(ahead.worktreePath)).to.equal(true);

        // Clean tree whose HEAD matches mergedHeadSha is removed cleanly.
        const clean = await service.create(baseRepo, 'alice');
        const cleanSha = git(clean.worktreePath, 'rev-parse', 'HEAD').trim();
        expect(await service.removeCleanWorktreeAfterMerge({
            worktreePath: clean.worktreePath,
            branch: clean.branch,
            baseCwd: baseRepo,
            mergedHeadSha: cleanSha,
        })).to.equal('removed');
        expect(fs.existsSync(clean.worktreePath)).to.equal(false);
    });

    it('CoW-seeds gitignored node_modules when lockfiles match on darwin, skips when unignored or disabled or lockfile differs', async () => {
        const previousFlag = process.env.QAAP_WORKTREE_COW_DEPS;
        try {
            delete process.env.QAAP_WORKTREE_COW_DEPS;
            fs.writeFileSync(path.join(baseRepo, '.gitignore'), 'node_modules/\n');
            fs.writeFileSync(path.join(baseRepo, 'package-lock.json'), '{"lockfileVersion":3}\n');
            git(baseRepo, 'add', '.gitignore', 'package-lock.json');
            git(baseRepo, 'commit', '-q', '-m', 'add gitignore and lockfile');
            fs.mkdirSync(path.join(baseRepo, 'node_modules', 'demo-pkg'), { recursive: true });
            fs.writeFileSync(path.join(baseRepo, 'node_modules', 'demo-pkg', 'index.js'), 'module.exports = 1;\n');

            const service = createService();
            const created = await service.create(baseRepo, 'alice');
            if (process.platform === 'darwin') {
                expect(fs.existsSync(path.join(created.worktreePath, 'node_modules', 'demo-pkg', 'index.js'))).to.equal(true);
                // Worktree must stay clean because node_modules is gitignored.
                expect(git(created.worktreePath, 'status', '--porcelain').trim()).to.equal('');
            }

            // Explicit opt-out skips CoW seeding even on darwin.
            process.env.QAAP_WORKTREE_COW_DEPS = '0';
            const optOut = await service.create(baseRepo, 'alice');
            expect(fs.existsSync(path.join(optOut.worktreePath, 'node_modules'))).to.equal(false);
            delete process.env.QAAP_WORKTREE_COW_DEPS;

            // Lockfile mismatch in baseCwd working tree skips CoW seeding.
            fs.writeFileSync(path.join(baseRepo, 'package-lock.json'), '{"lockfileVersion":3,"dirty":true}\n');
            const mismatch = await service.create(baseRepo, 'alice');
            expect(fs.existsSync(path.join(mismatch.worktreePath, 'node_modules'))).to.equal(false);
        } finally {
            if (previousFlag === undefined) {
                delete process.env.QAAP_WORKTREE_COW_DEPS;
            } else {
                process.env.QAAP_WORKTREE_COW_DEPS = previousFlag;
            }
        }
    });

    it('CoW-seeds the nested node_modules of npm workspaces, and nothing without a lockfile', async function (): Promise<void> {
        if (process.platform !== 'darwin') {
            this.skip();
        }
        fs.writeFileSync(path.join(baseRepo, '.gitignore'), 'node_modules/\n');
        fs.writeFileSync(path.join(baseRepo, 'package.json'), '{"workspaces":["packages/*"]}\n');
        fs.mkdirSync(path.join(baseRepo, 'packages', 'a', 'node_modules', 'dep'), { recursive: true });
        fs.writeFileSync(path.join(baseRepo, 'packages', 'a', 'package.json'), '{}\n');
        fs.mkdirSync(path.join(baseRepo, 'node_modules', 'dep'), { recursive: true });
        git(baseRepo, 'add', '.');
        git(baseRepo, 'commit', '-q', '-m', 'workspaces without lockfile');
        const service = createService();
        const unverified = await service.create(baseRepo, 'alice');
        expect(fs.existsSync(path.join(unverified.worktreePath, 'node_modules'))).to.equal(false);

        fs.writeFileSync(path.join(baseRepo, 'package-lock.json'), JSON.stringify({
            lockfileVersion: 3, packages: { '': {}, 'packages/a': {}, 'node_modules/dep': {}, 'packages/a/node_modules/dep': {} }
        }));
        git(baseRepo, 'add', '.');
        git(baseRepo, 'commit', '-q', '-m', 'lockfile');
        const seeded = await service.create(baseRepo, 'alice');
        expect(fs.existsSync(path.join(seeded.worktreePath, 'node_modules', 'dep'))).to.equal(true);
        expect(fs.existsSync(path.join(seeded.worktreePath, 'packages', 'a', 'node_modules', 'dep'))).to.equal(true);
    });

    it('keeps tracked node_modules of the worktree when the source checkout has none', async () => {
        const tracked = path.join(baseRepo, 'node_modules', 'vendored', 'index.js');
        fs.mkdirSync(path.dirname(tracked), { recursive: true });
        fs.writeFileSync(tracked, 'module.exports = 1;\n');
        fs.writeFileSync(path.join(baseRepo, 'package-lock.json'), '{"lockfileVersion":3}\n');
        git(baseRepo, 'add', '-f', '.');
        git(baseRepo, 'commit', '-q', '-m', 'vendored dependencies');
        fs.rmSync(path.join(baseRepo, 'node_modules'), { recursive: true });
        const created = await createService().create(baseRepo, 'alice');
        expect(fs.existsSync(path.join(created.worktreePath, 'node_modules', 'vendored', 'index.js'))).to.equal(true);
        expect(git(created.worktreePath, 'status', '--porcelain').trim()).to.equal('');
    });
});
