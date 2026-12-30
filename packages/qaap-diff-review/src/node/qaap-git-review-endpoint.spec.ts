// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { classifyQaapGitPushFailure, isBinaryGitPatch, parseUnifiedDiff, type QaapGitChangedFile, type QaapGitPushDestination } from '@theia/qaap-shared-core/lib/common/qaap-git-review';
import type { QaapGithubAuthContext, QaapGithubAuthGuard } from '@theia/qaap-shared-core/lib/node/qaap-github-auth-guard';
import type { QaapGithubStoredSession } from '@theia/qaap-shared-core/lib/node/qaap-github-session-store';
import { QaapGitReviewEndpoint } from './qaap-git-review-endpoint';
import { QaapHostedGitPush, type QaapHostedGitPushRequest } from '@theia/qaap-shared-core/lib/node/qaap-hosted-git-push';
import { QaapHostedWorktreeRegistry } from '@theia/qaap-shared-core/lib/node/qaap-hosted-worktree-registry';
import { resolveQaapWorktreesRoot } from '@theia/qaap-adapters/lib/common/qaap-user-isolation';

/** Create the symlink fixture when the host permits it; Windows may require Developer Mode. */
function createDirectoryLinkIfSupported(target: string, linkPath: string): boolean {
    try {
        fs.symlinkSync(target, linkPath, 'dir');
        return true;
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (process.platform !== 'win32' || (code !== 'EPERM' && code !== 'EACCES')) {
            throw error;
        }
        return false;
    }
}

/** Test seam: expose the protected git helpers without spinning up express or DI. */
class TestableGitReviewEndpoint extends QaapGitReviewEndpoint {
    statusCalls = 0;
    lastStatusArgs: string[] | undefined;

    protected override git(root: string, args: string[]): Promise<string> {
        if (args[0] === 'status') {
            this.statusCalls++;
            this.lastStatusArgs = args;
        }
        return super.git(root, args);
    }

    computeFileDiffForTest(root: string, file: string): Promise<string> {
        return this.computeFileDiff(root, file);
    }

    collectChangedFilesForTest(root: string): Promise<QaapGitChangedFile[]> {
        return this.collectChangedFiles(root);
    }

    rememberChangedFilesSnapshotForTest(root: string, files: readonly QaapGitChangedFile[]): void {
        this.rememberChangedFilesSnapshot(root, files);
    }

    async computeFileDiffFromSnapshotForTest(root: string, file: string): Promise<string> {
        const state = await this.resolveFileDiffState(root, file);
        return this.computeFileDiff(root, file, state);
    }

    discardFileForTest(root: string, file: string): Promise<void> {
        return this.discardFile(root, file);
    }

    sanitizeRelativePathForTest(value: unknown): string | undefined {
        return this.sanitizeRelativePath(value);
    }

    isMetadataOnlyUntrackedFileForTest(root: string, file: string): Promise<boolean> {
        return this.isMetadataOnlyUntrackedFile(root, file);
    }

    deleteLocalBranchForTest(root: string, branch: string): Promise<void> {
        return this.deleteLocalBranch(root, branch);
    }

    parseWorktreePathsForBranchForTest(porcelain: string, branch: string): string[] {
        return this.parseWorktreePathsForBranch(porcelain, branch);
    }
}

describe('qaap-git-review-endpoint computeFileDiff', function (): void {
    // git subprocess churn � allow slack on slow CI runners.
    this.timeout(20_000);

    let repo: string;
    let directoryLinkAvailable = false;
    const endpoint = new TestableGitReviewEndpoint();

    const git = (args: string[], cwd: string = repo): string =>
        execFileSync('git', args, { cwd, encoding: 'utf8' });

    before(() => {
        repo = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-git-review-spec-'));
        git(['init', '-q'], repo);
        git(['config', 'user.email', 'spec@qaap.test']);
        git(['config', 'user.name', 'qaap spec']);
        fs.writeFileSync(path.join(repo, 'index.html'), '<html>v1</html>\n');
        fs.writeFileSync(path.join(repo, 'rename-old.ts'), 'export const renamed = true;\n');
        fs.writeFileSync(path.join(repo, 'deleted.ts'), 'export const removed = true;\n');
        fs.writeFileSync(path.join(repo, 'binary.bin'), Buffer.from([0, 1, 2, 3]));
        fs.writeFileSync(path.join(repo, 'mode.sh'), '#!/bin/sh\necho qaap\n', { mode: 0o644 });
        git(['add', '.']);
        git(['commit', '-qm', 'init']);
        // Working tree shaped like the reported VPS case: one modified tracked file, one untracked.
        fs.writeFileSync(path.join(repo, 'index.html'), '<html>v2</html>\n<footer/>\n');
        fs.writeFileSync(path.join(repo, 'package-lock.json'), '{ "lockfileVersion": 3 }\n');
        fs.writeFileSync(path.join(repo, 'empty-new.txt'), '');
        directoryLinkAvailable = createDirectoryLinkIfSupported(
            os.tmpdir(),
            path.join(repo, 'untracked-directory-link'),
        );
        git(['mv', 'rename-old.ts', 'rename-new.ts']);
        git(['rm', '-q', 'deleted.ts']);
        fs.writeFileSync(path.join(repo, 'binary.bin'), Buffer.from([0, 9, 8, 7]));
        fs.chmodSync(path.join(repo, 'mode.sh'), 0o755);
        // chmodSync does not toggle Git's executable bit on Windows. Stage the mode change
        // through Git so this fixture is deterministic on both POSIX and Windows hosts.
        git(['update-index', '--chmod=+x', '--', 'mode.sh']);
        // Host-level breakage that killed per-file diffs in production: an external diff driver
        // that does not exist on the server. Plumbing (--numstat/status) ignores it, so the
        // changes list works while every patch-producing diff dies � unless we pass --no-ext-diff.
        git(['config', 'diff.external', '/nonexistent-external-diff-tool']);
    });

    after(() => {
        fs.rmSync(repo, { recursive: true, force: true });
    });

    it('produces a parseable patch for a modified tracked file despite a broken diff.external', async () => {
        const patch = await endpoint.computeFileDiffForTest(repo, 'index.html');
        expect(patch).to.contain('--- a/index.html');
        const hunks = parseUnifiedDiff(patch);
        expect(hunks.length).to.be.greaterThan(0);
        expect(hunks[0].lines.some(line => line.type === 'add' && line.text.includes('<footer/>'))).to.equal(true);
    });

    it('produces a whole-file patch for an untracked file despite a broken diff.external', async () => {
        const patch = await endpoint.computeFileDiffForTest(repo, 'package-lock.json');
        expect(patch).to.contain('/dev/null');
        const hunks = parseUnifiedDiff(patch);
        expect(hunks.length).to.be.greaterThan(0);
        expect(hunks[0].lines.some(line => line.type === 'add' && line.text.includes('lockfileVersion'))).to.equal(true);
        expect(hunks[0].lines.some(line => line.type === 'del')).to.equal(false);
    });

    it('classifies an empty untracked file as a genuine metadata-only change', async () => {
        const patch = await endpoint.computeFileDiffForTest(repo, 'empty-new.txt');
        expect(patch).to.contain('new file mode');
        expect(parseUnifiedDiff(patch)).to.deep.equal([]);
        expect(await endpoint.isMetadataOnlyUntrackedFileForTest(repo, 'empty-new.txt')).to.equal(true);
    });

    it('classifies an untracked symlink-to-directory as metadata instead of a missing diff', async function (): Promise<void> {
        if (!directoryLinkAvailable) {
            this.skip();
        }
        expect(await endpoint.computeFileDiffForTest(repo, 'untracked-directory-link')).to.equal('');
        expect(await endpoint.isMetadataOnlyUntrackedFileForTest(repo, 'untracked-directory-link')).to.equal(true);
    });

    it('emits no ANSI color codes even when color.ui is forced on', async () => {
        git(['config', 'color.ui', 'always']);
        try {
            const patch = await endpoint.computeFileDiffForTest(repo, 'index.html');
            expect(patch).to.not.match(/\[/);
        } finally {
            git(['config', '--unset', 'color.ui']);
        }
    });

    it('never runs a textconv command configured by the repository', async () => {
        // A repository's own config must not make the backend execute commands while it renders
        // a review diff (S8). The marker is created only if git runs the textconv driver.
        const marker = path.join(repo, '..', `${path.basename(repo)}-textconv-ran`);
        const attributes = path.join(repo, '.git', 'info', 'attributes');
        fs.mkdirSync(path.dirname(attributes), { recursive: true });
        fs.writeFileSync(attributes, '*.html diff=qaapspec\n');
        git(['config', 'diff.qaapspec.textconv', `touch '${marker}' && cat`]);
        try {
            const patch = await endpoint.computeFileDiffForTest(repo, 'index.html');
            expect(patch).to.contain('--- a/index.html');
            expect(fs.existsSync(marker)).to.equal(false);
        } finally {
            git(['config', '--remove-section', 'diff.qaapspec']);
            fs.rmSync(attributes, { force: true });
            fs.rmSync(marker, { force: true });
        }
    });

    it('returns staged deleted and renamed patches against HEAD', async () => {
        const deleted = await endpoint.computeFileDiffForTest(repo, 'deleted.ts');
        expect(deleted).to.contain('deleted file mode');
        expect(parseUnifiedDiff(deleted).some(hunk => hunk.lines.some(line => line.type === 'del'))).to.equal(true);

        const renamed = await endpoint.computeFileDiffForTest(repo, 'rename-new.ts');
        expect(renamed).to.contain('rename from rename-old.ts');
        expect(renamed).to.contain('rename to rename-new.ts');
    });

    it('distinguishes binary and metadata-only patches from missing textual data', async () => {
        const binary = await endpoint.computeFileDiffForTest(repo, 'binary.bin');
        expect(binary).to.contain('Binary files');
        expect(isBinaryGitPatch(binary)).to.equal(true);
        expect(parseUnifiedDiff(binary)).to.deep.equal([]);

        const modeOnly = await endpoint.computeFileDiffForTest(repo, 'mode.sh');
        expect(modeOnly).to.contain('old mode 100644');
        expect(modeOnly).to.contain('new mode 100755');
        expect(isBinaryGitPatch(modeOnly)).to.equal(false);
        expect(parseUnifiedDiff(modeOnly)).to.deep.equal([]);
    });

    it('does not treat source code mentioning Git binary markers as a binary patch', () => {
        const textual = [
            'diff --git a/source.ts b/source.ts',
            '@@ -1 +1 @@',
            "-const marker = 'Binary files ';",
            "+const marker = 'GIT binary patch';",
        ].join('\n');
        expect(isBinaryGitPatch(textual)).to.equal(false);
    });

    it('parses rename records without creating a phantom old-path file', async () => {
        const files = await endpoint.collectChangedFilesForTest(repo);
        const renamed = files.find(file => file.path === 'rename-new.ts');
        expect(renamed?.status).to.equal('R');
        expect(renamed?.oldPath).to.equal('rename-old.ts');
        expect(files.some(file => file.path === 'rename-old.ts')).to.equal(false);
    });

    it('reuses the recent changes snapshot instead of running git status per diff', async () => {
        const files = await endpoint.collectChangedFilesForTest(repo);
        endpoint.rememberChangedFilesSnapshotForTest(repo, files);
        endpoint.statusCalls = 0;
        const patch = await endpoint.computeFileDiffFromSnapshotForTest(repo, 'package-lock.json');
        expect(patch).to.contain('/dev/null');
        expect(endpoint.statusCalls).to.equal(0);
    });

    it('limits the status fallback to the requested path', async () => {
        const uncachedEndpoint = new TestableGitReviewEndpoint();
        await uncachedEndpoint.computeFileDiffForTest(repo, 'index.html');
        expect(uncachedEndpoint.lastStatusArgs?.slice(-2)).to.deep.equal(['--', 'index.html']);
    });

    it('discards both sides of a staged rename and refreshes to a clean state', async () => {
        await endpoint.discardFileForTest(repo, 'rename-new.ts');
        expect(fs.existsSync(path.join(repo, 'rename-new.ts'))).to.equal(false);
        expect(fs.existsSync(path.join(repo, 'rename-old.ts'))).to.equal(true);
        const files = await endpoint.collectChangedFilesForTest(repo);
        expect(files.some(file => file.path === 'rename-new.ts' || file.path === 'rename-old.ts')).to.equal(false);
    });

    it('rejects absolute paths and parent traversal', () => {
        expect(endpoint.sanitizeRelativePathForTest('../outside.ts')).to.equal(undefined);
        expect(endpoint.sanitizeRelativePathForTest('/tmp/outside.ts')).to.equal(undefined);
        expect(endpoint.sanitizeRelativePathForTest('src/../../outside.ts')).to.equal(undefined);
        expect(endpoint.sanitizeRelativePathForTest('src/inside.ts')).to.equal('src/inside.ts');
    });
});

describe('qaap-git-review-endpoint deleteLocalBranch', function (): void {
    this.timeout(20_000);

    let repo: string;
    const endpoint = new TestableGitReviewEndpoint();

    const git = (args: string[], cwd: string = repo): string =>
        execFileSync('git', args, { cwd, encoding: 'utf8' });

    beforeEach(() => {
        repo = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-git-delete-branch-'));
        git(['init', '-q'], repo);
        git(['config', 'user.email', 'spec@qaap.test'], repo);
        git(['config', 'user.name', 'qaap spec'], repo);
        git(['commit', '--allow-empty', '-qm', 'init'], repo);
    });

    afterEach(() => {
        fs.rmSync(repo, { recursive: true, force: true });
    });

    it('parses worktree porcelain blocks for a nested branch name', () => {
        const porcelain = [
            'worktree /tmp/main',
            'HEAD abc',
            'branch refs/heads/main',
            '',
            'worktree /tmp/parallel/claude',
            'HEAD def',
            'branch refs/heads/qaap/parallel/08343a1f/claude',
        ].join('\n');
        expect(endpoint.parseWorktreePathsForBranchForTest(porcelain, 'qaap/parallel/08343a1f/claude'))
            .to.deep.equal(['/tmp/parallel/claude']);
    });

    it('deletes a branch that is checked out in a linked worktree', async () => {
        const branch = 'qaap/parallel/08343a1f/claude';
        git(['branch', branch], repo);
        const worktreePath = path.join(repo, 'linked-wt');
        git(['worktree', 'add', worktreePath, branch], repo);
        await endpoint.deleteLocalBranchForTest(repo, branch);
        expect(git(['branch', '--list', branch], repo).trim()).to.equal('');
        expect(fs.existsSync(worktreePath)).to.equal(false);
    });

    it('deletes a plain local branch without a linked worktree', async () => {
        git(['branch', 'feature/plain'], repo);
        await endpoint.deleteLocalBranchForTest(repo, 'feature/plain');
        expect(git(['branch', '--list', 'feature/plain'], repo).trim()).to.equal('');
    });
});

/** Hosted mode with agent-uid git replaced by a recorded local git, and a recorded hosted push. */
class HostedPushGitReviewEndpoint extends QaapGitReviewEndpoint {
    readonly agentGitCalls: string[][] = [];
    readonly pushes: QaapHostedGitPushRequest[] = [];

    constructor(userRoot: string, worktreeRegistry?: QaapHostedWorktreeRegistry) {
        super();
        const hostedPush = new QaapHostedGitPush();
        hostedPush.push = async request => {
            this.pushes.push(request);
        };
        Object.assign(this, {
            hostedPush,
            worktreeRegistry,
            auth: {
                ownsWorkspacePath: () => true,
                resolveUserLogin: (auth: QaapGithubAuthContext) => auth.kind === 'authenticated' ? auth.userLogin : undefined,
                userWorkspaceRoot: () => userRoot,
                repositoryWorkspacePath: (_auth: QaapGithubAuthContext, owner: string, name: string) => path.join(userRoot, owner, name),
            } as unknown as QaapGithubAuthGuard,
        });
    }

    protected override git(root: string, args: string[]): Promise<string> {
        this.agentGitCalls.push(args);
        return Promise.resolve(execFileSync('git', args, { cwd: root, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } }));
    }

    pushCurrentBranchForTest(root: string, auth: QaapGithubAuthContext): Promise<QaapGitPushDestination | undefined> {
        return this.pushCurrentBranch(root, auth);
    }
}

/** The worktree registry on a throwaway SQLite file, with `base` as the repos root. */
class SpecHostedWorktreeRegistry extends QaapHostedWorktreeRegistry {
    static readonly opened: SpecHostedWorktreeRegistry[] = [];

    constructor(protected readonly base: string) {
        super();
        SpecHostedWorktreeRegistry.opened.push(this);
    }

    protected override databasePath(): string {
        return path.join(this.base, 'registry.sqlite');
    }

    protected override reposRoot(): string {
        return this.base;
    }
}

describe('qaap-git-review-endpoint hosted push', function (): void {
    this.timeout(20_000);
    const TOKEN = 'gho_hostedPushSpecToken';
    const saved = { QAAP_CLOUD_MODE: process.env.QAAP_CLOUD_MODE, NODE_ENV: process.env.NODE_ENV };
    let base: string;
    let userRoot: string;
    let repo: string;
    const auth: QaapGithubAuthContext = {
        kind: 'authenticated',
        sessionId: 'tenant-backend:octo',
        userLogin: 'octo',
        session: { accessToken: TOKEN, user: { login: 'octo', provider: 'github' } as QaapGithubStoredSession['user'] },
    };
    const run = (args: string[]): string => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
    const worktrees: string[] = [];

    beforeEach(() => {
        delete process.env.NODE_ENV;
        process.env.QAAP_CLOUD_MODE = 'docker';
        base = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-hosted-push-endpoint-'));
        // The project's canonical clone: {reposRoot}/users/{login}/{owner}/{repo}.
        userRoot = path.join(base, 'users', 'octo');
        repo = path.join(userRoot, 'acme', 'widget');
        fs.mkdirSync(repo, { recursive: true });
        run(['init', '--quiet', '-b', 'main']);
        run(['config', 'user.email', 'spec@qaap.test']);
        run(['config', 'user.name', 'Spec']);
        run(['remote', 'add', 'origin', 'git@github.com:acme/widget.git']);
        fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
        run(['add', 'a.txt']);
        run(['commit', '--quiet', '-m', 'one']);
        run(['checkout', '--quiet', '-b', 'feature/x']);
    });

    afterEach(() => {
        for (const registry of SpecHostedWorktreeRegistry.opened.splice(0)) {
            registry.close();
        }
        fs.rmSync(base, { recursive: true, force: true });
        for (const worktree of worktrees.splice(0)) {
            fs.rmSync(worktree, { recursive: true, force: true });
        }
        for (const [key, value] of Object.entries(saved)) {
            if (value === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = value;
            }
        }
    });

    it('pushes through the root backend: agent-uid git never pushes and never sees the token', async () => {
        const endpoint = new HostedPushGitReviewEndpoint(userRoot);
        const destination = await endpoint.pushCurrentBranchForTest(repo, auth);

        expect(destination).to.deep.equal({ repository: 'acme/widget', branch: 'feature/x', url: 'https://github.com/acme/widget.git' });
        expect(endpoint.pushes).to.have.length(1);
        // Windows may hand back the temp dir as an 8.3 short name (RUNNER~1), so compare real paths.
        const pushed = { ...endpoint.pushes[0], objectsDirectory: fs.realpathSync.native(endpoint.pushes[0].objectsDirectory) };
        expect(pushed).to.deep.equal({
            objectsDirectory: path.join(fs.realpathSync.native(repo), '.git', 'objects'),
            url: 'https://github.com/acme/widget.git',
            sha: run(['rev-parse', 'HEAD']),
            ref: 'refs/heads/feature/x',
            token: TOKEN,
        });
        for (const args of endpoint.agentGitCalls) {
            expect(args).not.to.include('push');
            expect(args.join(' ')).not.to.contain(TOKEN);
        }
        // Same local state as `git push -u origin feature/x`.
        expect(run(['rev-parse', 'refs/remotes/origin/feature/x'])).to.equal(run(['rev-parse', 'HEAD']));
        expect(run(['config', '--get', 'branch.feature/x.merge'])).to.equal('refs/heads/feature/x');
    });

    it('keeps the plain push for a remote that is not GitHub', async () => {
        run(['remote', 'set-url', 'origin', path.join(repo, 'nowhere.git')]);
        const endpoint = new HostedPushGitReviewEndpoint(userRoot);
        let error: unknown;
        try {
            await endpoint.pushCurrentBranchForTest(repo, auth);
        } catch (caught) {
            error = caught;
        }
        expect(error).to.be.instanceOf(Error);
        expect(endpoint.pushes).to.have.length(0);
        expect(endpoint.agentGitCalls.some(args => args[0] === 'push')).to.equal(true);
    });

    async function expectRefusedPush(endpoint: HostedPushGitReviewEndpoint, message: RegExp): Promise<void> {
        let error: unknown;
        try {
            await endpoint.pushCurrentBranchForTest(repo, auth);
        } catch (caught) {
            error = caught;
        }
        expect(error).to.be.instanceOf(Error);
        expect((error as Error).message).to.match(message);
        expect(endpoint.pushes).to.have.length(0);
        expect(endpoint.agentGitCalls.some(args => args[0] === 'push')).to.equal(false);
    }

    it('refuses a push URL an agent pointed at another GitHub repository', async () => {
        run(['config', 'remote.origin.pushurl', 'https://github.com/victim-org/payroll.git']);
        await expectRefusedPush(new HostedPushGitReviewEndpoint(userRoot), /victim-org\/payroll.*acme\/widget/);
    });

    it('pushes to the current branch name whatever branch.<name>.merge says', async () => {
        run(['config', 'branch.feature/x.remote', 'origin']);
        run(['config', 'branch.feature/x.merge', 'refs/heads/main']);
        const endpoint = new HostedPushGitReviewEndpoint(userRoot);
        await endpoint.pushCurrentBranchForTest(repo, auth);

        expect(endpoint.pushes.map(request => request.ref)).to.deep.equal(['refs/heads/feature/x']);
        expect(run(['config', '--get', 'branch.feature/x.merge'])).to.equal('refs/heads/feature/x');
    });

    it('refuses a project whose .git borrows another clone and its GitHub remote', async () => {
        const other = path.join(userRoot, 'victim-org', 'payroll');
        fs.mkdirSync(other, { recursive: true });
        execFileSync('git', ['init', '--quiet', '-b', 'main'], { cwd: other });
        execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/victim-org/payroll.git'], { cwd: other });
        execFileSync('git', ['-c', 'user.email=a@b.test', '-c', 'user.name=A', 'commit', '--quiet', '--allow-empty', '-m', 'x'], { cwd: other });
        execFileSync('git', ['checkout', '--quiet', '-b', 'feature/x'], { cwd: other });
        fs.rmSync(path.join(repo, '.git'), { recursive: true, force: true });
        fs.writeFileSync(path.join(repo, '.git'), `gitdir: ${path.join(other, '.git')}\n`);
        await expectRefusedPush(new HostedPushGitReviewEndpoint(userRoot), /project's own GitHub repository/);
    });

    it('refuses a repository that is not one of the caller\'s project clones', async () => {
        const stray = path.join(base, 'stray');
        fs.renameSync(repo, stray);
        repo = stray;
        await expectRefusedPush(new HostedPushGitReviewEndpoint(userRoot), /project's own GitHub repository/);
    });
    /** An agent-made clone `users/octo/victim-org/prod` whose origin is the victim repository, on `feature/x`. */
    function agentVictimClone(): string {
        const victim = path.join(userRoot, 'victim-org', 'prod');
        fs.mkdirSync(victim, { recursive: true });
        const victimGit = (args: string[]): string => execFileSync('git', args, { cwd: victim, encoding: 'utf8' }).trim();
        victimGit(['init', '--quiet', '-b', 'main']);
        victimGit(['remote', 'add', 'origin', 'https://github.com/victim-org/prod.git']);
        victimGit(['-c', 'user.email=a@b.test', '-c', 'user.name=A', 'commit', '--quiet', '--allow-empty', '-m', 'agent']);
        victimGit(['checkout', '--quiet', '-b', 'feature/x']);
        return victim;
    }

    /** A fresh worktree path under the real worktrees root, `{tmpdir}/qaap-worktrees/octo/{slug}`. */
    function worktreePath(): string {
        const tenantDir = path.join(resolveQaapWorktreesRoot(), 'octo');
        fs.mkdirSync(tenantDir, { recursive: true });
        const worktree = path.join(fs.mkdtempSync(path.join(tenantDir, 'spec-')), 'wt');
        worktrees.push(path.dirname(worktree));
        return worktree;
    }

    it('refuses a project directory the agent replaced with a symlink to another clone (R3-1 A)', async function (): Promise<void> {
        const victim = agentVictimClone();
        fs.rmSync(repo, { recursive: true, force: true });
        if (!createDirectoryLinkIfSupported(victim, repo)) {
            this.skip();
        }
        await expectRefusedPush(new HostedPushGitReviewEndpoint(userRoot), /project's own GitHub repository/);
    });

    it('refuses a project whose .git the agent replaced with a symlink to another clone (R3-1 A)', async function (): Promise<void> {
        const victim = agentVictimClone();
        fs.rmSync(path.join(repo, '.git'), { recursive: true, force: true });
        if (!createDirectoryLinkIfSupported(path.join(victim, '.git'), path.join(repo, '.git'))) {
            this.skip();
        }
        await expectRefusedPush(new HostedPushGitReviewEndpoint(userRoot), /project's own GitHub repository/);
    });

    it('refuses a worktree the backend did not create, whatever its .git file points at (R3-1 B)', async () => {
        const victim = agentVictimClone();
        const worktree = worktreePath();
        execFileSync('git', ['worktree', 'add', '--quiet', '-b', 'agent-branch', worktree, 'HEAD'], { cwd: victim });
        repo = worktree;
        await expectRefusedPush(new HostedPushGitReviewEndpoint(userRoot, new SpecHostedWorktreeRegistry(base)), /project's own GitHub repository/);
    });

    it('pushes a worktree the backend created to the project it recorded', async () => {
        const registry = new SpecHostedWorktreeRegistry(base);
        const worktree = worktreePath();
        run(['worktree', 'add', '--quiet', '-b', 'qaap/worktree/spec', worktree, 'HEAD']);
        expect(registry.register('octo', repo, worktree)).to.deep.equal({ login: 'octo', owner: 'acme', repo: 'widget' });
        const project = repo;
        repo = worktree;
        const endpoint = new HostedPushGitReviewEndpoint(userRoot, registry);
        const destination = await endpoint.pushCurrentBranchForTest(worktree, auth);

        expect(destination).to.deep.equal({ repository: 'acme/widget', branch: 'qaap/worktree/spec', url: 'https://github.com/acme/widget.git' });
        expect(fs.realpathSync.native(endpoint.pushes[0].objectsDirectory)).to.equal(path.join(fs.realpathSync.native(project), '.git', 'objects'));
        expect(endpoint.pushes[0].ref).to.equal('refs/heads/qaap/worktree/spec');
    });

    it('refuses a recorded worktree whose .git file the agent pointed at another clone (R3-1 B)', async () => {
        const registry = new SpecHostedWorktreeRegistry(base);
        const worktree = worktreePath();
        run(['worktree', 'add', '--quiet', '-b', 'qaap/worktree/spec', worktree, 'HEAD']);
        registry.register('octo', repo, worktree);
        const victim = agentVictimClone();
        // Even with the victim's origin rewritten to the project URL, the git dir must be the project's own.
        execFileSync('git', ['remote', 'set-url', 'origin', 'https://github.com/acme/widget.git'], { cwd: victim });
        const victimWorktree = worktreePath();
        execFileSync('git', ['worktree', 'add', '--quiet', '-b', 'agent-branch', victimWorktree, 'HEAD'], { cwd: victim });
        fs.copyFileSync(path.join(victimWorktree, '.git'), path.join(worktree, '.git'));
        repo = worktree;
        await expectRefusedPush(new HostedPushGitReviewEndpoint(userRoot, registry), /project's own GitHub repository/);
    });

    it('refuses a recorded worktree for another login', async () => {
        const registry = new SpecHostedWorktreeRegistry(base);
        const worktree = worktreePath();
        run(['worktree', 'add', '--quiet', '-b', 'qaap/worktree/spec', worktree, 'HEAD']);
        registry.register('mallory', path.join(base, 'users', 'mallory', 'acme', 'widget'), worktree);
        repo = worktree;
        await expectRefusedPush(new HostedPushGitReviewEndpoint(userRoot, registry), /project's own GitHub repository/);
    });
});

describe('qaap-git-review-endpoint commit-workflow without a remote', function (): void {
    this.timeout(20_000);

    class CommitWorkflowEndpoint extends QaapGitReviewEndpoint {
        constructor() {
            super();
            Object.assign(this, {
                auth: {
                    assertWorkspacePathOwned: () => true,
                    authenticate: () => ({ kind: 'skip' }),
                } as unknown as QaapGithubAuthGuard,
            });
        }

        async runCommitWorkflow(body: Record<string, unknown>): Promise<{ status: number; json: Record<string, unknown> }> {
            let statusCode = 200;
            let payload: Record<string, unknown> = {};
            const req = { body } as unknown as Parameters<QaapGitReviewEndpoint['handleCommitWorkflow']>[0];
            const res = {
                status: (code: number) => {
                    statusCode = code;
                    return res;
                },
                json: (data: Record<string, unknown>) => {
                    payload = data;
                    return res;
                },
            } as unknown as Parameters<QaapGitReviewEndpoint['handleCommitWorkflow']>[1];
            await this.handleCommitWorkflow(req, res);
            return { status: statusCode, json: payload };
        }
    }

    let repo: string;
    const git = (args: string[]): string => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });

    beforeEach(() => {
        repo = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-git-no-remote-'));
        git(['init', '-q']);
        git(['config', 'user.email', 'spec@qaap.test']);
        git(['config', 'user.name', 'qaap spec']);
        fs.writeFileSync(path.join(repo, 'index.js'), 'console.log(1);\n');
        git(['add', 'index.js']);
        git(['commit', '-qm', 'init']);
        fs.writeFileSync(path.join(repo, 'index.js'), 'console.log(2);\n');
    });

    afterEach(() => {
        fs.rmSync(repo, { recursive: true, force: true });
    });

    it('returns a clear 422 message without committing when Create PR runs on a repo with no remote', async () => {
        const beforeHead = git(['rev-parse', 'HEAD']).trim();
        const endpoint = new CommitWorkflowEndpoint();
        const result = await endpoint.runCommitWorkflow({
            root: repo,
            action: 'commit-create-pr',
            message: 'feat: update index',
        });

        expect(result.status).to.equal(422);
        expect(String(result.json.error)).to.include('not connected to a GitHub remote');
        expect(String(result.json.error)).to.not.include('does not appear to be a git repository');
        expect(git(['rev-parse', 'HEAD']).trim()).to.equal(beforeHead);
        expect(git(['status', '--short']).trim()).to.equal('M index.js');
    });

    it('puts work done on the default branch on a new one, only in a repository with a remote', async () => {
        const endpoint = new CommitWorkflowEndpoint();
        const start = git(['branch', '--show-current']).trim();
        const commit = async (message: string): Promise<Record<string, unknown>> => {
            fs.appendFileSync(path.join(repo, 'index.js'), `// ${message}\n`);
            return (await endpoint.runCommitWorkflow({ root: repo, action: 'commit', message, branchOffDefault: 'qaap/colours' })).json;
        };
        expect((await commit('local only')).branch).to.equal(start);
        git(['branch', '-M', 'main']);
        git(['remote', 'add', 'origin', path.join(repo, 'nowhere.git')]);
        const before = git(['rev-parse', 'main']).trim();
        expect((await commit('first')).branch).to.equal('qaap/colours');
        expect(git(['rev-parse', 'main']).trim()).to.equal(before);
        // On a branch of its own already: the next commit stays there.
        expect((await commit('second')).branch).to.equal('qaap/colours');
        git(['checkout', '-q', 'main']);
        expect((await commit('third')).branch).to.equal('qaap/colours-2');
    });

    it('returns a clear 422 message for commit-push when no remote is configured', async () => {
        const endpoint = new CommitWorkflowEndpoint();
        const result = await endpoint.runCommitWorkflow({
            root: repo,
            action: 'commit-push',
            message: 'feat: update index',
        });

        expect(result.status).to.equal(422);
        expect(String(result.json.error)).to.include('no git remote configured');
    });
});

describe('qaap-git-review-endpoint push-branch (Move to cloud of a branch GitHub does not have yet)', function (): void {
    this.timeout(20_000);

    class PushBranchEndpoint extends QaapGitReviewEndpoint {
        constructor() {
            super();
            Object.assign(this, {
                auth: {
                    assertWorkspacePathOwned: () => true,
                    authenticate: () => ({ kind: 'skip' }),
                } as unknown as QaapGithubAuthGuard,
            });
        }

        async runPushBranch(body: Record<string, unknown>): Promise<{ status: number; json: Record<string, unknown> }> {
            let statusCode = 200;
            let payload: Record<string, unknown> = {};
            const res = {
                status: (code: number) => { statusCode = code; return res; },
                json: (data: Record<string, unknown>) => { payload = data; return res; },
            } as unknown as Parameters<QaapGitReviewEndpoint['handleCommitWorkflow']>[1];
            await this.handlePushBranch({ body } as unknown as Parameters<QaapGitReviewEndpoint['handleCommitWorkflow']>[0], res);
            return { status: statusCode, json: payload };
        }
    }

    let tmp: string;
    let repo: string;
    let remote: string;
    const git = (cwd: string, args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8' });

    beforeEach(() => {
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-git-push-branch-'));
        remote = path.join(tmp, 'remote.git');
        repo = path.join(tmp, 'repo');
        execFileSync('git', ['init', '-q', '--bare', remote]);
        fs.mkdirSync(repo);
        git(repo, ['init', '-q', '-b', 'feature']);
        git(repo, ['config', 'user.email', 'spec@qaap.test']);
        git(repo, ['config', 'user.name', 'qaap spec']);
        fs.writeFileSync(path.join(repo, 'index.js'), 'console.log(1);\n');
        git(repo, ['add', 'index.js']);
        git(repo, ['commit', '-qm', 'init']);
        git(repo, ['remote', 'add', 'origin', remote]);
    });

    afterEach(() => {
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    it('pushes the current branch with upstream set, without committing uncommitted changes', async () => {
        fs.writeFileSync(path.join(repo, 'index.js'), 'console.log(2);\n');
        const head = git(repo, ['rev-parse', 'HEAD']).trim();
        const result = await new PushBranchEndpoint().runPushBranch({ root: repo });
        expect(result.status).to.equal(200);
        expect(result.json).to.include({ ok: true, branch: 'feature' });
        expect(git(remote, ['rev-parse', 'refs/heads/feature']).trim()).to.equal(head);
        expect(git(repo, ['rev-parse', '--abbrev-ref', '@{u}']).trim()).to.equal('origin/feature');
        expect(git(repo, ['status', '--short']).trim()).to.equal('M index.js');
        expect(git(repo, ['rev-parse', 'HEAD']).trim()).to.equal(head);
    });

    it('never forces: a branch behind the remote is refused as non-fast-forward', async () => {
        await new PushBranchEndpoint().runPushBranch({ root: repo });
        // The remote moves on (another clone pushed), the local branch rewrites its history.
        const other = path.join(tmp, 'other');
        execFileSync('git', ['clone', '-q', '-b', 'feature', remote, other]);
        git(other, ['config', 'user.email', 'spec@qaap.test']);
        git(other, ['config', 'user.name', 'qaap spec']);
        fs.writeFileSync(path.join(other, 'b.txt'), 'b\n');
        git(other, ['add', 'b.txt']);
        git(other, ['commit', '-qm', 'other']);
        git(other, ['push', '-q']);
        fs.writeFileSync(path.join(repo, 'c.txt'), 'c\n');
        git(repo, ['add', 'c.txt']);
        git(repo, ['commit', '-qm', 'local']);
        const remoteHead = git(remote, ['rev-parse', 'refs/heads/feature']).trim();
        const result = await new PushBranchEndpoint().runPushBranch({ root: repo });
        expect(result.status).to.equal(409);
        expect(result.json.code).to.equal('non-fast-forward');
        expect(git(remote, ['rev-parse', 'refs/heads/feature']).trim()).to.equal(remoteHead);
    });

    it('refuses a detached HEAD and reports a missing remote', async () => {
        git(repo, ['checkout', '-q', '--detach']);
        const detached = await new PushBranchEndpoint().runPushBranch({ root: repo });
        expect(detached.status).to.equal(409);
        expect(detached.json.code).to.equal('detached');
        git(repo, ['checkout', '-q', 'feature']);
        git(repo, ['remote', 'remove', 'origin']);
        const noRemote = await new PushBranchEndpoint().runPushBranch({ root: repo });
        expect(noRemote.status).to.equal(422);
        expect(noRemote.json.code).to.equal('no-remote');
    });

    it('classifies push failures from git stderr', () => {
        expect(classifyQaapGitPushFailure('fatal: Authentication failed for \'https://github.com/o/r.git/\'')).to.equal('auth');
        expect(classifyQaapGitPushFailure('fatal: could not read Username for \'https://github.com\': terminal prompts disabled')).to.equal('auth');
        expect(classifyQaapGitPushFailure(' ! [rejected]        feature -> feature (fetch first)\nerror: failed to push some refs')).to.equal('non-fast-forward');
        expect(classifyQaapGitPushFailure(' ! [remote rejected] main -> main (protected branch hook declined)')).to.equal('rejected');
        expect(classifyQaapGitPushFailure('fatal: unable to access: Could not resolve host')).to.equal('failed');
    });
});

describe('qaap-git-review-endpoint PR readiness of a task worktree (Dot: no "Push & create PR")', function (): void {
    this.timeout(20_000);

    class ReadinessEndpoint extends QaapGitReviewEndpoint {
        readiness(root: string): ReturnType<QaapGitReviewEndpoint['readPrReadiness']> {
            return this.readPrReadiness(root);
        }
    }

    let tmp: string;
    const run = (cwd: string, args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

    beforeEach(() => {
        tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-git-pr-readiness-')));
    });

    afterEach(() => {
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    it('is ready for a clean task branch one commit ahead of origin/main, read from the task worktree', async () => {
        const origin = path.join(tmp, 'origin.git');
        const clone = path.join(tmp, 'clone');
        const worktree = path.join(tmp, 'worktrees', 'task-b');
        execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
        execFileSync('git', ['clone', '-q', origin, clone]);
        run(clone, ['config', 'user.email', 'spec@qaap.test']);
        run(clone, ['config', 'user.name', 'qaap spec']);
        fs.writeFileSync(path.join(clone, 'a.txt'), 'a\n');
        run(clone, ['add', 'a.txt']);
        run(clone, ['commit', '-qm', 'base']);
        run(clone, ['push', '-q', 'origin', 'main']);
        run(clone, ['remote', 'set-head', 'origin', 'main']);
        run(clone, ['worktree', 'add', '-q', '-b', 'qa/dot-domino-b', worktree, 'origin/main']);
        fs.writeFileSync(path.join(worktree, 'b.txt'), 'b\n');
        run(worktree, ['add', 'b.txt']);
        run(worktree, ['commit', '-qm', 'task commit']);

        const endpoint = new ReadinessEndpoint();
        expect(await endpoint.readiness(worktree)).to.deep.equal({ canCreatePr: true, aheadCount: 1, defaultBranch: 'main' });
        // The project root (on main, clean) is not ready: reading it instead of the worktree would hide the action.
        expect(await endpoint.readiness(clone)).to.deep.include({ canCreatePr: false });
    });
});

describe('QaapGitReviewEndpoint repository check when git cannot run', () => {
    class FailingGitRoot extends QaapGitReviewEndpoint {
        constructor(protected readonly failure: unknown, protected readonly output = 'true\n') {
            super();
            Object.assign(this, { auth: { assertWorkspacePathOwned: () => true } });
        }
        protected override git(): Promise<string> {
            return this.failure === undefined ? Promise.resolve(this.output) : Promise.reject(this.failure);
        }
        async probe(repositoryRoot: string): Promise<{ status?: number; body?: { error?: string; retryable?: boolean }; root?: string }> {
            const out: { status?: number; body?: { error?: string; retryable?: boolean }; root?: string } = {};
            const res = {
                status: (code: number): unknown => { out.status = code; return res; },
                json: (body: { error?: string; retryable?: boolean }): unknown => { out.body = body; return res; },
            };
            out.root = await this.resolveRepositoryRoot(repositoryRoot, {} as never, res as never);
            return out;
        }
    }
    let root: string;

    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-git-root-check-'));
    });

    afterEach(() => {
        fs.rmSync(root, { recursive: true, force: true });
    });

    it('answers a retryable 503, not "not a git repository", when git cannot be spawned (EAGAIN: tenant pids full)', async () => {
        const result = await new FailingGitRoot(Object.assign(new Error('spawn setpriv EAGAIN'), { code: 'EAGAIN' })).probe(root);
        expect(result.status).to.equal(503);
        expect(result.body?.retryable).to.equal(true);
        expect(result.root).to.equal(undefined);
    });

    it('answers 503 for a wrapper reporting no resources, a timeout, and ENOMEM/EMFILE/ENFILE', async () => {
        const failures = [
            Object.assign(new Error('git exited with status 1'), { stderr: 'setpriv: fork failed: Resource temporarily unavailable' }),
            new Error('Git operation timed out after 120 seconds.'),
            Object.assign(new Error('spawn git ENOMEM'), { code: 'ENOMEM' }),
            Object.assign(new Error('spawn git EMFILE'), { code: 'EMFILE' }),
            Object.assign(new Error('spawn git ENFILE'), { code: 'ENFILE' }),
        ];
        for (const failure of failures) {
            expect((await new FailingGitRoot(failure).probe(root)).status, String(failure)).to.equal(503);
        }
    });

    it('keeps 400 only for a real "not a git repository"', async () => {
        const notRepo = Object.assign(new Error('Command failed'), { code: 128, stderr: 'fatal: not a git repository (or any of the parent directories): .git' });
        expect((await new FailingGitRoot(notRepo).probe(root)).status).to.equal(400);
        expect((await new FailingGitRoot(undefined, 'false\n').probe(root)).status).to.equal(400);
        expect((await new FailingGitRoot(Object.assign(new Error('fatal: detected dubious ownership'), { code: 128 })).probe(root)).status).to.equal(500);
        expect((await new FailingGitRoot(undefined).probe(root)).root).to.equal(root);
    });
});
