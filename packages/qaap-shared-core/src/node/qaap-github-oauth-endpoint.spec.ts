// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn, type ChildProcess } from 'child_process';
import { QaapGithubOauthEndpoint } from './qaap-github-oauth-endpoint';
import { QaapGithubWorkspaceJobError } from './qaap-github-workspace-jobs';
import { QaapOAuthStateBinding } from './qaap-oauth-state-binding';
import type { QaapProjectSessionSummary } from '@theia/qaap-adapters/lib/common/qaap-github-api-types';
import { QaapPlanRepoLimitError, QaapPlanStorageLimitError } from '@theia/qaap-adapters/lib/common/qaap-billing-quota';
import { resolveUserReposRoot } from '@theia/qaap-adapters/lib/common/qaap-user-isolation';

describe('QaapGithubOauthEndpoint.enrichSessionWithWorkspaceUri', () => {

    let reposRoot: string;
    let endpoint: QaapGithubOauthEndpoint;
    const login = 'alice';

    const session = (patch: Partial<QaapProjectSessionSummary> & { repoKey: string }): QaapProjectSessionSummary => ({
        branch: 'main',
        ...patch,
    });

    const enrich = (input: QaapProjectSessionSummary): QaapProjectSessionSummary =>
        (endpoint as unknown as {
            enrichSessionWithWorkspaceUri(l: string, s: QaapProjectSessionSummary): QaapProjectSessionSummary;
        }).enrichSessionWithWorkspaceUri(login, input);

    beforeEach(() => {
        reposRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-sessions-uri-'));
        endpoint = Object.create(QaapGithubOauthEndpoint.prototype) as QaapGithubOauthEndpoint;
        Object.assign(endpoint, { reposRoot, projectSessions: { isRepositoryRemoved: () => false } });
    });

    afterEach(() => {
        fs.rmSync(reposRoot, { recursive: true, force: true });
    });

    it('attaches the owner clone path as a file: URI when the repository is cloned', () => {
        const clone = path.join(reposRoot, 'users', login, 'octocat', 'hello');
        fs.mkdirSync(clone, { recursive: true });
        const enriched = enrich(session({ repoKey: 'github:octocat/hello' }));
        expect(enriched.workspaceUri).to.match(/^file:\/\//);
        expect(enriched.workspaceUri).to.contain('/users/alice/octocat/hello');
    });

    it('leaves the session untouched when the repository is not cloned yet', () => {
        const input = session({ repoKey: 'github:octocat/uncloned' });
        expect(enrich(input)).to.equal(input);
    });

    it('never enriches non-github repoKeys', () => {
        const input = session({ repoKey: 'ws:file:///workspace/somewhere' });
        expect(enrich(input)).to.equal(input);
    });

    it('preserves an already-present workspaceUri', () => {
        const input = session({ repoKey: 'github:octocat/hello', workspaceUri: 'file:///already/there' });
        expect(enrich(input)).to.equal(input);
    });

    it('scopes the derived path to the SESSION OWNER, not any other user', () => {
        // Same repo cloned by another user must not leak into alice's session.
        fs.mkdirSync(path.join(reposRoot, 'users', 'bob', 'octocat', 'hello'), { recursive: true });
        const enriched = enrich(session({ repoKey: 'github:octocat/hello' }));
        expect(enriched.workspaceUri).to.equal(undefined);
    });
});

describe('QaapGithubOauthEndpoint skip-auth and on-disk clone sessions', () => {

    let reposRoot: string;
    let endpoint: QaapGithubOauthEndpoint;
    const login = '_dev';

    beforeEach(() => {
        reposRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-skip-sessions-'));
        endpoint = Object.create(QaapGithubOauthEndpoint.prototype) as QaapGithubOauthEndpoint;
        Object.assign(endpoint, { reposRoot, projectSessions: { isRepositoryRemoved: () => false } });
    });

    afterEach(() => {
        fs.rmSync(reposRoot, { recursive: true, force: true });
    });

    it('lists cloned owner/repo directories that have a .git dir', () => {
        const clone = path.join(reposRoot, 'users', login, 'antfu-collective', 'vitesse-lite');
        fs.mkdirSync(path.join(clone, '.git'), { recursive: true });
        const listed = (endpoint as unknown as {
            listOnDiskGithubCloneSessions(l: string): QaapProjectSessionSummary[];
        }).listOnDiskGithubCloneSessions(login);
        expect(listed.map(s => s.repoKey)).to.deep.equal(['github:antfu-collective/vitesse-lite']);
    });

    it('does not list a nested folder without .git', () => {
        fs.mkdirSync(path.join(reposRoot, 'users', login, 'antfu-collective', 'not-a-repo'), { recursive: true });
        const listed = (endpoint as unknown as {
            listOnDiskGithubCloneSessions(l: string): QaapProjectSessionSummary[];
        }).listOnDiskGithubCloneSessions(login);
        expect(listed).to.deep.equal([]);
    });

    it('does not leak another user\'s clones into the skip-auth bucket', () => {
        fs.mkdirSync(path.join(reposRoot, 'users', 'alice', 'octocat', 'hello', '.git'), { recursive: true });
        const listed = (endpoint as unknown as {
            listOnDiskGithubCloneSessions(l: string): QaapProjectSessionSummary[];
        }).listOnDiskGithubCloneSessions(login);
        expect(listed).to.deep.equal([]);
    });

    it('merge prefers stored sessions over disk-only rows', () => {
        const clone = path.join(reposRoot, 'users', login, 'typicode', 'json-server');
        fs.mkdirSync(path.join(clone, '.git'), { recursive: true });
        const stored: QaapProjectSessionSummary[] = [{
            repoKey: 'github:typicode/json-server',
            branch: 'master',
            lastTask: 'from-store',
        }];
        const merged = (endpoint as unknown as {
            mergeOnDiskGithubSessions(l: string, s: QaapProjectSessionSummary[]): QaapProjectSessionSummary[];
        }).mergeOnDiskGithubSessions(login, stored);
        expect(merged).to.have.length(1);
        expect(merged[0].branch).to.equal('master');
        expect(merged[0].lastTask).to.equal('from-store');
    });

    /** A linked worktree of `source`, as `git worktree add` (and VS Code's "Git: Create Worktree") writes it. */
    const makeLinkedWorktree = (worktree: string, source: string, id: string): void => {
        fs.mkdirSync(path.join(source, '.git', 'worktrees', id), { recursive: true });
        fs.mkdirSync(worktree, { recursive: true });
        fs.writeFileSync(path.join(worktree, '.git'), `gitdir: ${path.join(source, '.git', 'worktrees', id)}\n`);
    };

    it('never lists an IDE-made linked worktree (a .git file) next to its clone as a project', () => {
        const owner = path.join(reposRoot, 'users', login, 'acme');
        const clone = path.join(owner, 'web');
        fs.mkdirSync(path.join(clone, '.git'), { recursive: true });
        makeLinkedWorktree(path.join(owner, 'QA-R4-pr'), clone, 'QA-R4-pr');
        makeLinkedWorktree(path.join(owner, 'web.worktrees', 'QA-R4-wt'), clone, 'QA-R4-wt');
        const listed = (endpoint as unknown as {
            listOnDiskGithubCloneSessions(l: string): QaapProjectSessionSummary[];
        }).listOnDiskGithubCloneSessions(login);
        expect(listed.map(s => s.repoKey)).to.deep.equal(['github:acme/web']);
    });

    it('drops stored rows of a linked worktree and of a {repo}.worktrees container, and keeps real clones', () => {
        const owner = path.join(reposRoot, 'users', login, 'acme');
        const clone = path.join(owner, 'web');
        fs.mkdirSync(path.join(clone, '.git'), { recursive: true });
        makeLinkedWorktree(path.join(owner, 'QA-R4-pr'), clone, 'QA-R4-pr');
        makeLinkedWorktree(path.join(owner, 'web.worktrees', 'QA-R4-wt'), clone, 'QA-R4-wt');
        // A real repository named `*.worktrees` (it has a `.git` directory) stays.
        fs.mkdirSync(path.join(owner, 'odd.worktrees', '.git'), { recursive: true });
        const stored: QaapProjectSessionSummary[] = [
            { repoKey: 'github:acme/web', branch: 'main' },
            { repoKey: 'github:acme/QA-R4-pr', branch: 'main' },
            { repoKey: 'github:acme/web.worktrees', branch: 'main' },
            { repoKey: 'github:acme/odd.worktrees', branch: 'main' },
            // Not cloned yet: never refused.
            { repoKey: 'github:acme/later', branch: 'main' },
        ];
        const merged = (endpoint as unknown as {
            mergeOnDiskGithubSessions(l: string, s: QaapProjectSessionSummary[]): QaapProjectSessionSummary[];
        }).mergeOnDiskGithubSessions(login, stored);
        expect(merged.map(s => s.repoKey).sort()).to.deep.equal(['github:acme/later', 'github:acme/odd.worktrees', 'github:acme/web']);
    });

    it('refuses to record a session for a linked worktree folder', () => {
        const owner = path.join(reposRoot, 'users', login, 'acme');
        const clone = path.join(owner, 'web');
        fs.mkdirSync(path.join(clone, '.git'), { recursive: true });
        makeLinkedWorktree(path.join(owner, 'QA-R4-pr'), clone, 'QA-R4-pr');
        const upserts: unknown[] = [];
        Object.assign(endpoint, {
            auth: { authenticate: () => ({ kind: 'authenticated' }), resolveUserLogin: () => login },
            projectSessions: {
                isRepositoryRemoved: () => false,
                upsertForUser: (_login: string, row: unknown) => { upserts.push(row); return row; },
            },
        });
        const answers: unknown[] = [];
        const res = { status: () => res, json: (body: unknown) => { answers.push(body); return res; } };
        const upsert = (repoKey: string): void => (endpoint as unknown as {
            handleUpsertProjectSession(req: unknown, res: unknown): void;
        }).handleUpsertProjectSession({ body: { repoKey, branch: 'main' } }, res);
        upsert('github:acme/QA-R4-pr');
        expect(upserts).to.deep.equal([]);
        expect(answers).to.deep.equal([{ session: undefined }]);
        upsert('github:acme/web');
        expect(upserts).to.have.length(1);
    });
});

describe('QaapGithubOauthEndpoint.handleDeleteGithubRepository', () => {

    let reposRoot: string;
    let endpoint: QaapGithubOauthEndpoint;
    const login = 'alice';

    const makeRes = (): { statusCode?: number; body?: unknown; status: (code: number) => { json: (b: unknown) => void }; json: (b: unknown) => void } => {
        const res: {
            statusCode?: number;
            body?: unknown;
            status: (code: number) => { json: (b: unknown) => void };
            json: (b: unknown) => void;
            once: () => void;
        } = {
            once: () => undefined,
            status(code: number) {
                res.statusCode = code;
                return { json: (b: unknown) => { res.body = b; } };
            },
            json(b: unknown) {
                res.statusCode = 200;
                res.body = b;
            },
        };
        return res;
    };

    beforeEach(() => {
        reposRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-delete-repo-'));
        endpoint = Object.create(QaapGithubOauthEndpoint.prototype) as QaapGithubOauthEndpoint;
        Object.assign(endpoint, {
            reposRoot,
            worktreesRoot: path.join(reposRoot, '.worktrees'),
            forgottenRemovals: new Set<string>(),
            auth: {
                authenticate: () => ({ kind: 'authenticated', userLogin: login }),
                resolveUserLogin: () => login,
                logSecurityEvent: () => undefined,
            },
            projectSessions: {
                deleted: [] as Array<{ login: string; repoKey: string }>,
                deleteForUser(user: string, repoKey: string) {
                    this.deleted.push({ login: user, repoKey });
                    return true;
                },
                markRepositoryRemoved: () => undefined,
            },
            portRegistry: {
                listForOwnerUnderRoot: () => [],
                releasePreview: () => true,
            },
            cleanGithubPathSegment: QaapGithubOauthEndpoint.prototype['cleanGithubPathSegment'],
            pathExists: async (target: string) => fs.existsSync(target),
            releasePreviewsForWorkspace: QaapGithubOauthEndpoint.prototype['releasePreviewsForWorkspace'],
        });
    });

    afterEach(() => {
        fs.rmSync(reposRoot, { recursive: true, force: true });
    });

    it('deletes the caller clone and leaves another user\'s clone on disk', async () => {
        const aliceClone = path.join(reposRoot, 'users', login, 'octocat', 'hello');
        const bobClone = path.join(reposRoot, 'users', 'bob', 'octocat', 'hello');
        fs.mkdirSync(path.join(aliceClone, '.git'), { recursive: true });
        fs.writeFileSync(path.join(aliceClone, 'app.js'), 'alice-app');
        fs.mkdirSync(path.join(bobClone, '.git'), { recursive: true });
        fs.writeFileSync(path.join(bobClone, 'app.js'), 'bob-app');
        const res = makeRes();
        await (endpoint as unknown as {
            handleDeleteGithubRepository(req: { params: { owner: string; repo: string } }, response: typeof res): Promise<void>;
        }).handleDeleteGithubRepository({ params: { owner: 'octocat', repo: 'hello' } }, res);
        expect(res.statusCode).to.equal(200);
        expect(fs.existsSync(aliceClone)).to.equal(false);
        expect(fs.existsSync(bobClone)).to.equal(true);
        expect(fs.readFileSync(path.join(bobClone, 'app.js'), 'utf8')).to.equal('bob-app');
        expect((endpoint as unknown as { projectSessions: { deleted: Array<{ login: string; repoKey: string }> } }).projectSessions.deleted)
            .to.deep.equal([{ login, repoKey: 'github:octocat/hello' }]);
    });

    it('rejects invalid repository path segments', async () => {
        const res = makeRes();
        await (endpoint as unknown as {
            handleDeleteGithubRepository(req: { params: { owner: string; repo: string } }, response: typeof res): Promise<void>;
        }).handleDeleteGithubRepository({ params: { owner: '../etc', repo: 'hello' } }, res);
        expect(res.statusCode).to.equal(400);
    });

    it('never treats dot segments as a repository (x/.. would wipe every clone of the caller)', async () => {
        const aliceClone = path.join(reposRoot, 'users', login, 'octocat', 'hello');
        fs.mkdirSync(path.join(aliceClone, '.git'), { recursive: true });
        for (const params of [
            { owner: 'octocat', repo: '..' },
            { owner: 'octocat', repo: '%2E%2E' },
            { owner: '..', repo: '..' },
            { owner: 'octocat', repo: '.' },
        ]) {
            const res = makeRes();
            await (endpoint as unknown as {
                handleDeleteGithubRepository(req: { params: { owner: string; repo: string } }, response: typeof res): Promise<void>;
            }).handleDeleteGithubRepository({ params }, res);
            expect(res.statusCode, JSON.stringify(params)).to.equal(400);
        }
        expect(fs.existsSync(aliceClone)).to.equal(true);
    });

    it('returns 401 and does not delete when the caller is not signed in', async () => {
        const aliceClone = path.join(reposRoot, 'users', login, 'octocat', 'hello');
        fs.mkdirSync(path.join(aliceClone, '.git'), { recursive: true });
        Object.assign(endpoint, {
            auth: {
                authenticate: () => ({ kind: 'unauthorized' }),
                resolveUserLogin: () => undefined,
                logSecurityEvent: () => undefined,
            },
        });
        const res = makeRes();
        await (endpoint as unknown as {
            handleDeleteGithubRepository(req: { params: { owner: string; repo: string } }, response: typeof res): Promise<void>;
        }).handleDeleteGithubRepository({ params: { owner: 'octocat', repo: 'hello' } }, res);
        expect(res.statusCode).to.equal(401);
        expect(fs.existsSync(aliceClone)).to.equal(true);
    });
});

describe('QaapGithubOauthEndpoint plan repo limit', () => {

    it('returns 403 plan_repo_limit with the human message', () => {
        const endpoint = Object.create(QaapGithubOauthEndpoint.prototype) as QaapGithubOauthEndpoint;
        const res: {
            statusCode?: number;
            body?: unknown;
            status: (code: number) => { json: (b: unknown) => void };
        } = {
            status(code: number) {
                res.statusCode = code;
                return { json: (b: unknown) => { res.body = b; } };
            },
        };
        const handled = (endpoint as unknown as {
            respondBillingQuotaError(err: unknown, response: typeof res): boolean;
        }).respondBillingQuotaError(new QaapPlanRepoLimitError('starter', 3), res);
        expect(handled).to.equal(true);
        expect(res.statusCode).to.equal(403);
        expect(res.body).to.deep.include({
            error: 'plan_repo_limit',
            code: 'plan_limit',
            reason: 'repo_limit',
            planId: 'starter',
            limit: 3,
        });
        expect(res.body).not.to.have.property('activeRepositories');
    });

    it('carries the active repositories in the 403 body when the refusal has them', () => {
        const endpoint = Object.create(QaapGithubOauthEndpoint.prototype) as QaapGithubOauthEndpoint;
        const res: {
            statusCode?: number;
            body?: unknown;
            status: (code: number) => { json: (b: unknown) => void };
        } = {
            status(code: number) {
                res.statusCode = code;
                return { json: (b: unknown) => { res.body = b; } };
            },
        };
        (endpoint as unknown as {
            respondBillingQuotaError(err: unknown, response: typeof res): boolean;
        }).respondBillingQuotaError(new QaapPlanRepoLimitError('starter', 3, undefined, ['qaap', 'vyyq']), res);
        expect(res.statusCode).to.equal(403);
        expect(res.body).to.deep.include({ error: 'plan_repo_limit', limit: 3, activeRepositories: ['qaap', 'vyyq'] });
    });
});

describe('QaapGithubOauthEndpoint active repository count', () => {
    let reposRoot: string;

    const makeRepo = (...segments: string[]): void => {
        const gitDir = path.join(reposRoot, 'users', 'alice', ...segments, '.git');
        fs.mkdirSync(path.join(gitDir, 'objects'), { recursive: true });
        fs.mkdirSync(path.join(gitDir, 'refs'), { recursive: true });
        fs.writeFileSync(path.join(gitDir, 'HEAD'), 'ref: refs/heads/main\n');
    };

    beforeEach(() => {
        reposRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-active-repos-'));
    });

    afterEach(() => {
        fs.rmSync(reposRoot, { recursive: true, force: true });
    });

    it('counts GitHub clones but never local projects toward the plan limit', async () => {
        makeRepo('acme', 'web');
        makeRepo('octocat', 'hello');
        makeRepo('local', 'notes');
        makeRepo('local', 'scratch');
        const endpoint = Object.create(QaapGithubOauthEndpoint.prototype) as QaapGithubOauthEndpoint;
        Object.assign(endpoint, { reposRoot });
        const count = await (endpoint as unknown as { countActiveRepos(login: string): Promise<number> }).countActiveRepos('alice');
        expect(count).to.equal(2);
    });

    it('never counts a linked worktree of a clone (a .git file) as another active repository', async () => {
        makeRepo('acme', 'web');
        const source = path.join(reposRoot, 'users', 'alice', 'acme', 'web');
        const worktree = path.join(reposRoot, 'users', 'alice', 'acme', 'QA-R4-pr');
        fs.mkdirSync(path.join(source, '.git', 'worktrees', 'QA-R4-pr'), { recursive: true });
        fs.mkdirSync(worktree, { recursive: true });
        fs.writeFileSync(path.join(worktree, '.git'), `gitdir: ${path.join(source, '.git', 'worktrees', 'QA-R4-pr')}\n`);
        const endpoint = Object.create(QaapGithubOauthEndpoint.prototype) as QaapGithubOauthEndpoint;
        Object.assign(endpoint, { reposRoot });
        const count = await (endpoint as unknown as { countActiveRepos(login: string): Promise<number> }).countActiveRepos('alice');
        expect(count).to.equal(1);
    });

    it('lets a user whose plan is full of local projects still create a GitHub repository', async () => {
        makeRepo('local', 'notes');
        makeRepo('local', 'scratch');
        makeRepo('local', 'third');
        const seen: number[] = [];
        const endpoint = Object.create(QaapGithubOauthEndpoint.prototype) as QaapGithubOauthEndpoint;
        Object.assign(endpoint, {
            reposRoot,
            billingQuota: {
                assertCanAddActiveRepo: async (_login: string, active: number) => {
                    seen.push(active);
                    if (active >= 3) {
                        throw new QaapPlanRepoLimitError('starter', 3);
                    }
                },
            },
        });
        await (endpoint as unknown as { assertBillingAllowsNewRepo(login: string): Promise<void> }).assertBillingAllowsNewRepo('alice');
        expect(seen).to.deep.equal([0]);
    });

    it('lists the owner/repo names counted toward the limit, sorted and without local projects', async () => {
        makeRepo('octocat', 'vyyq');
        makeRepo('acme', 'qaap');
        makeRepo('local', 'notes');
        const endpoint = Object.create(QaapGithubOauthEndpoint.prototype) as QaapGithubOauthEndpoint;
        Object.assign(endpoint, { reposRoot });
        const names = await (endpoint as unknown as { listActiveRepos(login: string): Promise<string[]> }).listActiveRepos('alice');
        expect(names).to.deep.equal(['acme/qaap', 'octocat/vyyq']);
    });

    it('attaches the display names to the repo-limit refusal, with owner/ only where the name is shared', async () => {
        makeRepo('acme', 'qaap');
        makeRepo('octocat', 'qaap');
        makeRepo('octocat', 'vyyq');
        const endpoint = Object.create(QaapGithubOauthEndpoint.prototype) as QaapGithubOauthEndpoint;
        Object.assign(endpoint, {
            reposRoot,
            billingQuota: {
                assertCanAddActiveRepo: async (_login: string, active: number) => {
                    if (active >= 3) {
                        throw new QaapPlanRepoLimitError('starter', 3);
                    }
                },
            },
        });
        let caught: unknown;
        try {
            await (endpoint as unknown as { assertBillingAllowsNewRepo(login: string): Promise<void> }).assertBillingAllowsNewRepo('alice');
        } catch (err) {
            caught = err;
        }
        expect(caught).to.be.instanceOf(QaapPlanRepoLimitError);
        expect((caught as QaapPlanRepoLimitError).limit).to.equal(3);
        expect((caught as QaapPlanRepoLimitError).activeRepositories).to.deep.equal(['acme/qaap', 'octocat/qaap', 'vyyq']);
    });
});

describe('QaapGithubOauthEndpoint plan storage limit', () => {

    it('returns 403 plan_limit with reason storage_limit, like the repo cap', () => {
        const endpoint = Object.create(QaapGithubOauthEndpoint.prototype) as QaapGithubOauthEndpoint;
        const res: {
            statusCode?: number;
            body?: unknown;
            status: (code: number) => { json: (b: unknown) => void };
        } = {
            status(code: number) {
                res.statusCode = code;
                return { json: (b: unknown) => { res.body = b; } };
            },
        };
        const handled = (endpoint as unknown as {
            respondBillingQuotaError(err: unknown, response: typeof res): boolean;
        }).respondBillingQuotaError(new QaapPlanStorageLimitError('starter', 10), res);
        expect(handled).to.equal(true);
        expect(res.statusCode).to.equal(403);
        expect(res.body).to.deep.include({
            error: 'plan_limit',
            code: 'plan_limit',
            reason: 'storage_limit',
            planId: 'starter',
            limit: 10,
        });
    });
});

describe('QaapGithubOauthEndpoint clone-by-URL lookup', () => {

    it('looks up a public repository directly even when the caller is authenticated', async () => {
        const endpoint = Object.create(QaapGithubOauthEndpoint.prototype) as QaapGithubOauthEndpoint;
        const calls: Array<{ accessToken: string | undefined; owner: string; name: string }> = [];
        const repository = {
            id: 1,
            fullName: 'octocat/Hello-World',
            owner: 'octocat',
            name: 'Hello-World',
            cloneUrl: 'https://github.com/octocat/Hello-World.git',
            htmlUrl: 'https://github.com/octocat/Hello-World',
            defaultBranch: 'main',
            private: false,
            updatedAt: new Date().toISOString(),
        };
        const res: {
            statusCode?: number;
            body?: unknown;
            status: (code: number) => { json: (b: unknown) => void };
            json: (b: unknown) => void;
            once: () => void;
        } = {
            once: () => undefined,
            status(code: number) {
                res.statusCode = code;
                return { json: (b: unknown) => { res.body = b; } };
            },
            json(b: unknown) {
                res.statusCode = 200;
                res.body = b;
            },
        };
        Object.assign(endpoint, {
            auth: {
                authenticate: () => ({
                    kind: 'authenticated',
                    userLogin: 'alice',
                    session: { accessToken: 'github-token' },
                }),
            },
            fetchRepositoryForClone: async (accessToken: string | undefined, owner: string, name: string) => {
                calls.push({ accessToken, owner, name });
                return repository;
            },
            ensureRepositoryWorkspace: async () => 'C:\\workspace\\repos\\users\\alice\\octocat\\Hello-World',
            rememberGithubCloneSession: () => undefined,
        });

        await (endpoint as unknown as {
            handleCloneGithubRepository(
                req: { body: { repository: string } },
                response: typeof res,
            ): Promise<void>;
        }).handleCloneGithubRepository({ body: { repository: 'octocat/Hello-World' } }, res);

        expect(res.statusCode).to.equal(200);
        expect(calls).to.deep.equal([{
            accessToken: 'github-token',
            owner: 'octocat',
            name: 'Hello-World',
        }]);
        expect(res.body).to.deep.include({ repository });
    });

    it('refuses a repository named *.worktrees (the IDE worktree folder name) before looking it up', async () => {
        const endpoint = Object.create(QaapGithubOauthEndpoint.prototype) as QaapGithubOauthEndpoint;
        let looked = false;
        const res = {
            statusCode: undefined as number | undefined,
            body: undefined as unknown,
            once: () => undefined,
            status(code: number) {
                res.statusCode = code;
                return { json: (b: unknown) => { res.body = b; } };
            },
        };
        Object.assign(endpoint, {
            auth: { authenticate: () => ({ kind: 'authenticated', userLogin: 'alice', session: { accessToken: 'github-token' } }) },
            fetchRepositoryForClone: async () => { looked = true; return undefined; },
        });
        await (endpoint as unknown as {
            handleCloneGithubRepository(req: { body: { repository: string } }, response: typeof res): Promise<void>;
        }).handleCloneGithubRepository({ body: { repository: 'acme/web.worktrees' } }, res);
        expect(res.statusCode).to.equal(400);
        expect(res.body).to.deep.include({ code: 'reserved_worktrees_name' });
        expect(looked).to.equal(false);
    });

    it('answers 401 session_expired (never 502) when GitHub rejects the stored token during a clone-by-URL', async () => {
        const endpoint = Object.create(QaapGithubOauthEndpoint.prototype) as QaapGithubOauthEndpoint;
        const res = {
            statusCode: undefined as number | undefined,
            body: undefined as Record<string, unknown> | undefined,
            once: () => undefined,
            status(code: number) {
                res.statusCode = code;
                return { json: (b: Record<string, unknown>) => { res.body = b; } };
            },
            json(b: Record<string, unknown>) {
                res.statusCode = 200;
                res.body = b;
            },
        };
        Object.assign(endpoint, {
            auth: { authenticate: () => ({ kind: 'authenticated', userLogin: 'alice', session: { accessToken: 'revoked-token' } }) },
            fetchRepositoryForClone: async () => {
                throw Object.assign(new Error('GitHub repository API failed (401)'), { status: 401 });
            },
            ensureRepositoryWorkspace: async () => { throw new Error('must not clone'); },
        });
        await (endpoint as unknown as {
            handleCloneGithubRepository(req: { body: { repository: string } }, response: typeof res): Promise<void>;
        }).handleCloneGithubRepository({ body: { repository: 'octocat/Hello-World' } }, res);

        expect(res.statusCode).to.equal(401);
        expect(res.body).to.deep.include({ signedIn: false, code: 'session_expired', error: 'GitHub session expired' });
    });

    it('keeps a generic GitHub failure as 502 (only a 401 means the token expired)', async () => {
        const endpoint = Object.create(QaapGithubOauthEndpoint.prototype) as QaapGithubOauthEndpoint;
        const res = {
            statusCode: undefined as number | undefined,
            body: undefined as unknown,
            once: () => undefined,
            status(code: number) {
                res.statusCode = code;
                return { json: (b: unknown) => { res.body = b; } };
            },
        };
        Object.assign(endpoint, {
            auth: { authenticate: () => ({ kind: 'authenticated', userLogin: 'alice', session: { accessToken: 'github-token' } }) },
            fetchRepositoryForClone: async () => {
                throw Object.assign(new Error('GitHub repository API failed (503)'), { status: 503 });
            },
        });
        await (endpoint as unknown as {
            handleCloneGithubRepository(req: { body: { repository: string } }, response: typeof res): Promise<void>;
        }).handleCloneGithubRepository({ body: { repository: 'octocat/Hello-World' } }, res);

        expect(res.statusCode).to.equal(502);
    });
});

describe('QaapGithubOauthEndpoint.githubTokenRejectedJobError', () => {
    it('maps a GitHub 401 in a background import to a session_expired job error, other errors pass through', () => {
        const endpoint = Object.create(QaapGithubOauthEndpoint.prototype) as QaapGithubOauthEndpoint;
        const mapper = endpoint as unknown as {
            githubTokenRejectedJobError(err: unknown, auth: unknown): QaapGithubWorkspaceJobError | undefined;
        };
        const auth = { kind: 'authenticated', userLogin: 'alice', session: { accessToken: 'revoked-token' } };
        const expired = mapper.githubTokenRejectedJobError(Object.assign(new Error('GitHub repository API failed (401)'), { status: 401 }), auth);
        expect(expired).to.be.instanceOf(QaapGithubWorkspaceJobError);
        expect(expired?.code).to.equal('session_expired');
        expect(mapper.githubTokenRejectedJobError(new Error('clone failed'), auth)).to.be.undefined;
    });
});

describe('QaapGithubOauthEndpoint imports need a session', () => {

    interface FakeResponse {
        statusCode?: number;
        body?: unknown;
        once(): void;
        status(code: number): { json(body: unknown): void };
        json(body: unknown): void;
    }

    function fakeResponse(): FakeResponse {
        const res: FakeResponse = {
            once: () => undefined,
            status(code: number) {
                res.statusCode = code;
                return { json: (b: unknown) => { res.body = b; } };
            },
            json(b: unknown) {
                res.statusCode = 200;
                res.body = b;
            },
        };
        return res;
    }

    function anonymousEndpoint(): { endpoint: QaapGithubOauthEndpoint; touched: string[] } {
        const endpoint = Object.create(QaapGithubOauthEndpoint.prototype) as QaapGithubOauthEndpoint;
        const touched: string[] = [];
        Object.assign(endpoint, {
            auth: { authenticate: () => ({ kind: 'unauthorized' }) },
            fetchRepositoryForClone: async () => { touched.push('github'); return { private: false }; },
            ensureRepositoryWorkspace: async () => { touched.push('clone'); return '/workspace/repos/users/_anonymous/o/r'; },
            workspaceJobs: { start: () => { touched.push('job'); return { id: 'x' }; } },
        });
        return { endpoint, touched };
    }

    it('refuses a clone by URL without a session before looking the repository up', async () => {
        const { endpoint, touched } = anonymousEndpoint();
        const res = fakeResponse();
        await (endpoint as unknown as {
            handleCloneGithubRepository(req: { body: { repository: string } }, response: FakeResponse): Promise<void>;
        }).handleCloneGithubRepository({ body: { repository: 'torvalds/linux' } }, res);
        expect(res.statusCode).to.equal(401);
        expect(res.body).to.deep.include({ code: 'github_sign_in_required' });
        expect(touched).to.deep.equal([]);
    });

    for (const body of [{ kind: 'clone', repository: 'torvalds/linux' }, { kind: 'open', owner: 'torvalds', name: 'linux' }]) {
        it(`refuses a background ${body.kind} import without a session and starts no job`, () => {
            const { endpoint, touched } = anonymousEndpoint();
            const res = fakeResponse();
            (endpoint as unknown as {
                handleStartWorkspaceJob(req: { body: unknown; headers: object }, response: FakeResponse): void;
            }).handleStartWorkspaceJob({ body, headers: {} }, res);
            expect(res.statusCode).to.equal(401);
            expect(res.body).to.deep.include({ code: 'github_sign_in_required' });
            expect(touched).to.deep.equal([]);
        });
    }
});

describe('QaapGithubOauthEndpoint repository slot reservation', () => {

    const reposRoot = path.join(os.tmpdir(), 'qaap-slot-reservation-repos');
    const workspace = (login: string, name: string): string => path.join(resolveUserReposRoot(reposRoot, login), 'o', name);

    /** Endpoint whose plan allows `limit` repositories; `onDisk` lists the clones on disk (`owner/repo`) when asked. */
    function endpointWithPlan(limit: number, onDisk: string[] = []): { endpoint: QaapGithubOauthEndpoint; checks: number[]; onDisk: string[] } {
        const endpoint = Object.create(QaapGithubOauthEndpoint.prototype) as QaapGithubOauthEndpoint;
        const checks: number[] = [];
        Object.assign(endpoint, {
            reposRoot,
            listActiveRepos: async () => { await new Promise(resolve => setImmediate(resolve)); return [...onDisk]; },
            billingQuota: {
                assertCanAddActiveRepo: async (_login: string, current: number) => {
                    checks.push(current);
                    if (current >= limit) {
                        throw new QaapPlanRepoLimitError('starter', limit);
                    }
                },
            },
        });
        return { endpoint, checks, onDisk };
    }

    type Reserve = (login: string, target: string) => Promise<() => void>;
    const reserveOf = (endpoint: QaapGithubOauthEndpoint): Reserve =>
        (endpoint as unknown as { reserveNewRepositorySlot: Reserve }).reserveNewRepositorySlot.bind(endpoint);

    it('lets only as many concurrent imports through as the plan has room for', async () => {
        const { endpoint, checks } = endpointWithPlan(3, ['acme/one']);
        const reserve = reserveOf(endpoint);
        const outcomes = await Promise.allSettled(['a', 'b', 'c', 'd'].map(name => reserve('alice', workspace('alice', name))));
        expect(outcomes.map(outcome => outcome.status)).to.deep.equal(['fulfilled', 'fulfilled', 'rejected', 'rejected']);
        expect(checks).to.deep.equal([1, 2, 3, 3], 'each check counts the clones still in flight');
        expect((outcomes[2] as PromiseRejectedResult).reason).to.be.instanceOf(QaapPlanRepoLimitError);
    });

    it('counts a clone once when it is already on disk but still holds its slot (seeding)', async () => {
        const { endpoint, checks, onDisk } = endpointWithPlan(3, ['acme/one']);
        const reserve = reserveOf(endpoint);
        await reserve('alice', workspace('alice', 'seeding'));
        onDisk.push('o/seeding');
        (await reserve('alice', workspace('alice', 'third')))();
        expect(checks).to.deep.equal([1, 2], 'o/seeding is active and pending at once, but counted once');
    });

    it('frees the slot when the clone ends, and keeps users apart', async () => {
        const { endpoint } = endpointWithPlan(1);
        const reserve = reserveOf(endpoint);
        const release = await reserve('alice', workspace('alice', 'a'));
        await reserve('bob', workspace('bob', 'b'));
        let refused = false;
        await reserve('Alice', workspace('alice', 'c')).catch(() => { refused = true; });
        expect(refused, 'the login is compared case-insensitively').to.equal(true);
        release();
        release();
        (await reserve('alice', workspace('alice', 'c')))();
    });

    it('lets a second import of the same repository share its slot', async () => {
        const { endpoint } = endpointWithPlan(1);
        const reserve = reserveOf(endpoint);
        const first = await reserve('alice', workspace('alice', 'a'));
        const second = await reserve('alice', workspace('alice', 'a'));
        first();
        let refused = false;
        await reserve('alice', workspace('alice', 'b')).catch(() => { refused = true; });
        expect(refused, 'the slot stays held while one import of it runs').to.equal(true);
        second();
        (await reserve('alice', workspace('alice', 'b')))();
    });
});

describe('QaapGithubOauthEndpoint clone workspace cleanup', () => {

    it('removes a partial target when git clone fails', async () => {
        const reposRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-clone-cleanup-'));
        const endpoint = Object.create(QaapGithubOauthEndpoint.prototype) as QaapGithubOauthEndpoint;
        Object.assign(endpoint, {
            reposRoot,
            runGit: async (args: string[], _token: string | undefined, cwd: string) => {
                if (args[0] === 'clone') {
                    const destination = path.join(cwd, args[args.length - 1]);
                    fs.mkdirSync(path.join(destination, '.git'), { recursive: true });
                    fs.writeFileSync(path.join(destination, 'partial-pack'), 'incomplete');
                }
                throw new Error('Git operation timed out after 120 seconds');
            },
        });

        try {
            await (endpoint as unknown as {
                ensureRepositoryWorkspace(
                    repository: { owner: string; name: string; cloneUrl: string },
                    accessToken: string | undefined,
                    userLogin: string,
                ): Promise<string>;
            }).ensureRepositoryWorkspace(
                {
                    owner: 'octocat',
                    name: 'Hello-World',
                    cloneUrl: 'https://github.com/octocat/Hello-World.git',
                },
                undefined,
                'alice',
            );
            expect.fail('Expected the clone to fail');
        } catch (err) {
            expect(err).to.be.instanceOf(Error);
            expect((err as Error).message).to.contain('timed out');
        }

        expect(fs.existsSync(path.join(reposRoot, 'users', 'alice', 'octocat', 'Hello-World'))).to.equal(false);
        expect(fs.readdirSync(path.join(reposRoot, 'users', 'alice', 'octocat'))).to.deep.equal([]);
        fs.rmSync(reposRoot, { recursive: true, force: true });
    });

    type WorkspaceEnsurer = {
        ensureRepositoryWorkspace(repository: { owner: string; name: string; cloneUrl: string }, accessToken: undefined, userLogin: string): Promise<string>;
    };
    const helloWorld = { owner: 'octocat', name: 'Hello-World', cloneUrl: 'https://github.com/octocat/Hello-World.git' };

    it('a git that keeps writing after a cancelled clone never creates the repository path', async () => {
        const reposRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-clone-cancel-'));
        const target = path.join(reposRoot, 'users', 'alice', 'octocat', 'Hello-World');
        let lateWrite: (() => void) | undefined;
        const endpoint = Object.create(QaapGithubOauthEndpoint.prototype) as QaapGithubOauthEndpoint;
        Object.assign(endpoint, {
            reposRoot,
            runGit: async (args: string[], _token: string | undefined, cwd: string) => {
                // The killed exec client returns, but git inside the worker still writes its destination later.
                lateWrite = () => fs.mkdirSync(path.join(cwd, args[args.length - 1], '.git'), { recursive: true });
                throw new Error('Git operation cancelled');
            },
        });
        try {
            await (endpoint as unknown as WorkspaceEnsurer).ensureRepositoryWorkspace(helloWorld, undefined, 'alice');
            expect.fail('Expected the clone to fail');
        } catch (err) {
            expect((err as Error).message).to.contain('cancelled');
        }
        lateWrite!();
        expect(fs.existsSync(target)).to.equal(false);
        fs.rmSync(reposRoot, { recursive: true, force: true });
    });

    it('moves a finished clone into a pre-existing empty workspace directory', async () => {
        const reposRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-clone-empty-'));
        const target = path.join(reposRoot, 'users', 'alice', 'octocat', 'Hello-World');
        fs.mkdirSync(target, { recursive: true });
        const endpoint = Object.create(QaapGithubOauthEndpoint.prototype) as QaapGithubOauthEndpoint;
        Object.assign(endpoint, {
            reposRoot,
            projectSessions: { isRepositoryRemoved: () => false },
            runGit: async (args: string[], _token: string | undefined, cwd: string) => {
                if (args[0] === 'clone') {
                    fs.mkdirSync(path.join(cwd, args[args.length - 1], '.git'), { recursive: true });
                    fs.writeFileSync(path.join(cwd, args[args.length - 1], 'README.md'), 'hello');
                } else {
                    throw new Error(`unexpected git ${args.join(' ')}`);
                }
            },
        });
        expect(await (endpoint as unknown as WorkspaceEnsurer).ensureRepositoryWorkspace(helloWorld, undefined, 'alice')).to.equal(target);
        expect(fs.readFileSync(path.join(target, 'README.md'), 'utf8')).to.equal('hello');
        expect(fs.readdirSync(path.dirname(target))).to.deep.equal(['Hello-World']);
        fs.rmSync(reposRoot, { recursive: true, force: true });
    });
});

describe('QaapGithubOauthEndpoint git deadlines', () => {

    function createEndpoint(extra: Record<string, unknown> = {}): QaapGithubOauthEndpoint {
        const endpoint = Object.create(QaapGithubOauthEndpoint.prototype) as QaapGithubOauthEndpoint;
        Object.assign(endpoint, { gitOperationTimeoutMs: 120_000, workspacePrepareTimeoutMs: 150_000, ...extra });
        return endpoint;
    }

    it('shares one deadline between clone and the empty-repository seed', async () => {
        const reposRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-clone-deadline-'));
        const target = path.join(reposRoot, 'users', 'alice', 'octocat', 'empty');
        const deadlines: Array<number | undefined> = [];
        const endpoint = createEndpoint({
            reposRoot,
            runGit: async (args: string[], _token: string | undefined, cwd: string, options?: { deadline?: number }) => {
                deadlines.push(options?.deadline);
                if (args[0] === 'clone') {
                    fs.mkdirSync(path.join(cwd, args[args.length - 1], '.git'), { recursive: true });
                }
            },
        });
        const before = Date.now();
        try {
            await (endpoint as unknown as {
                ensureRepositoryWorkspace(repository: { owner: string; name: string; cloneUrl: string }, token: undefined, login: string): Promise<string>;
            }).ensureRepositoryWorkspace({ owner: 'octocat', name: 'empty', cloneUrl: 'https://github.com/octocat/empty.git' }, undefined, 'alice');
            expect(fs.existsSync(path.join(target, '.git'))).to.equal(true);
            // clone + add + commit + push
            expect(deadlines).to.have.length(4);
            expect(new Set(deadlines).size).to.equal(1);
            expect(deadlines[0]).to.be.within(before + 150_000, Date.now() + 150_000);
        } finally {
            fs.rmSync(reposRoot, { recursive: true, force: true });
        }
    });

    it('fails fast without spawning git once the shared deadline has passed', async () => {
        const endpoint = createEndpoint() as unknown as {
            runLocalGit(cwd: string, args: string[], capture: boolean, options?: { deadline?: number }): Promise<string>;
        };
        let error: unknown;
        try {
            await endpoint.runLocalGit(os.tmpdir(), ['--version'], true, { deadline: Date.now() - 1 });
        } catch (err) {
            error = err;
        }
        expect((error as Error).message).to.contain('timed out');
    });

    it('runs local git with output under the per-operation cap', async () => {
        const endpoint = createEndpoint() as unknown as {
            runLocalGit(cwd: string, args: string[], capture: boolean, options?: { deadline?: number }): Promise<string>;
        };
        expect(await endpoint.runLocalGit(os.tmpdir(), ['--version'], true)).to.contain('git version');
    });

    it('kills a running local git child when the request is closed', async () => {
        const endpoint = createEndpoint() as unknown as {
            runLocalGit(cwd: string, args: string[], capture: boolean, options?: { signal?: AbortSignal }): Promise<string>;
        };
        const controller = new AbortController();
        const pending = endpoint.runLocalGit(os.tmpdir(), ['--version'], true, { signal: controller.signal });
        controller.abort();
        let error: unknown;
        try {
            await pending;
        } catch (err) {
            error = err;
        }
        expect((error as Error).message).to.contain('cancelled');
    });

    it('aborts the workspace signal only when the response closes before it finished', () => {
        const endpoint = createEndpoint() as unknown as { abortOnResponseClose(res: unknown): AbortSignal };
        const listeners: Array<() => void> = [];
        const once = (_event: string, listener: () => void): void => { listeners.push(listener); };
        const signal = endpoint.abortOnResponseClose({ writableFinished: false, once });
        listeners[0]();
        expect(signal.aborted).to.equal(true);
        const finishedSignal = endpoint.abortOnResponseClose({ writableFinished: true, once });
        listeners[1]();
        expect(finishedSignal.aborted).to.equal(false);
    });
});

describe('QaapGithubOauthEndpoint hosted git cancellation (runTenantGit)', () => {
    const children: ChildProcess[] = [];

    afterEach(() => {
        for (const child of children.splice(0)) {
            if (child.exitCode === null && child.signalCode === null) {
                child.kill('SIGKILL');
            }
        }
    });

    function longRunningChild(): ChildProcess {
        const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: ['ignore', 'ignore', 'pipe'] });
        children.push(child);
        return child;
    }

    function exitSignal(child: ChildProcess): Promise<NodeJS.Signals | null> {
        if (child.exitCode !== null || child.signalCode !== null) {
            return Promise.resolve(child.signalCode);
        }
        return new Promise(resolve => child.once('exit', (_code, signal) => resolve(signal)));
    }

    function createHostedEndpoint(spawnPrepared: () => Promise<ChildProcess>): {
        runTenantGit(cwd: string, args: string[], capture: boolean, options?: { signal?: AbortSignal; deadline?: number }): Promise<string>;
    } {
        const endpoint = Object.create(QaapGithubOauthEndpoint.prototype) as QaapGithubOauthEndpoint;
        Object.assign(endpoint, {
            gitOperationTimeoutMs: 60_000,
            tenantProcess: {
                resolveProcessEnv: (_cwd: string, env: NodeJS.ProcessEnv) => env,
                spawnArgvPreparedAsync: spawnPrepared,
            },
        });
        return endpoint as unknown as ReturnType<typeof createHostedEndpoint>;
    }

    async function rejection(promise: Promise<unknown>): Promise<Error> {
        try {
            await promise;
        } catch (err) {
            return err as Error;
        }
        throw new Error('expected a rejection');
    }

    it('kills the running tenant git child when the request is aborted', async () => {
        const child = longRunningChild();
        const endpoint = createHostedEndpoint(async () => child);
        const controller = new AbortController();
        const pending = endpoint.runTenantGit('/workspace', ['fetch'], false, { signal: controller.signal });
        await new Promise(resolve => setImmediate(resolve));
        controller.abort();
        expect((await rejection(pending)).message).to.contain('cancelled');
        expect(await exitSignal(child)).to.equal('SIGTERM');
    });

    it('kills a tenant worker that finishes starting after the request was aborted', async () => {
        let finishStarting!: (child: ChildProcess) => void;
        const endpoint = createHostedEndpoint(() => new Promise<ChildProcess>(resolve => { finishStarting = resolve; }));
        const controller = new AbortController();
        const pending = endpoint.runTenantGit('/workspace', ['clone'], false, { signal: controller.signal });
        controller.abort();
        expect((await rejection(pending)).message).to.contain('cancelled');
        // The worker only now comes up (e.g. slow Docker ensure): it must not run git unsupervised.
        const late = longRunningChild();
        finishStarting(late);
        expect(await exitSignal(late)).to.equal('SIGTERM');
    });

    it('does not start the tenant worker when the request was already aborted', async () => {
        let started = false;
        const endpoint = createHostedEndpoint(async () => {
            started = true;
            return longRunningChild();
        });
        const controller = new AbortController();
        controller.abort();
        expect((await rejection(endpoint.runTenantGit('/workspace', ['fetch'], false, { signal: controller.signal }))).message).to.contain('cancelled');
        expect(started).to.equal(false);
    });
});

describe('QaapGithubOauthEndpoint GitHub credential transport', () => {
    const token = 'ghp_argvLeakCanary123';
    const encoded = Buffer.from(`x-access-token:${token}`).toString('base64');
    let previousCloudMode: string | undefined;
    let previousNodeEnv: string | undefined;

    beforeEach(() => {
        previousCloudMode = process.env.QAAP_CLOUD_MODE;
        previousNodeEnv = process.env.NODE_ENV;
    });

    afterEach(() => {
        const restore = (key: string, value: string | undefined): void => {
            if (value === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = value;
            }
        };
        restore('QAAP_CLOUD_MODE', previousCloudMode);
        restore('NODE_ENV', previousNodeEnv);
    });

    function exitingChild(): ChildProcess {
        return spawn(process.execPath, ['-e', ''], { stdio: ['ignore', 'pipe', 'pipe'] });
    }

    function expectNoToken(argv: readonly string[]): void {
        const joined = argv.join(' ');
        expect(joined).to.not.include(token);
        expect(joined).to.not.include(encoded);
        expect(joined).to.not.include('extraheader');
    }

    it('hosted: tenant git never receives the GitHub token, in argv or env', async () => {
        process.env.QAAP_CLOUD_MODE = 'docker';
        const calls: Array<{ file: string; args: string[]; env: NodeJS.ProcessEnv }> = [];
        const endpoint = Object.create(QaapGithubOauthEndpoint.prototype) as QaapGithubOauthEndpoint;
        Object.assign(endpoint, {
            gitOperationTimeoutMs: 60_000,
            reposRoot: '/workspace/repos',
            tenantProcess: {
                resolveProcessEnv: (_cwd: string, env: NodeJS.ProcessEnv) => env,
                spawnArgvPreparedAsync: async (file: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
                    calls.push({ file, args, env: options.env });
                    return exitingChild();
                },
            },
        });
        const runner = endpoint as unknown as { runGit(args: string[], accessToken: string | undefined, cwd: string): Promise<void> };
        let refused: Error | undefined;
        await runner.runGit(['-C', '/workspace/repos/users/alice/o/r', 'fetch', '--all'], token, '/workspace/repos/users/alice/o/r').catch(err => { refused = err; });
        expect(refused?.message).to.contain('never receives the GitHub token');
        expect(calls).to.have.length(0);

        await runner.runGit(['-C', '/workspace/repos/users/alice/o/r', 'status'], undefined, '/workspace/repos/users/alice/o/r');
        expect(calls).to.have.length(1);
        expectNoToken([calls[0].file, ...calls[0].args, ...Object.values(calls[0].env).map(String)]);
        expect(calls[0].env.GIT_CONFIG_COUNT).to.equal(undefined);
    });

    it('local: passes the auth header through env config, never through the git argv', async () => {
        delete process.env.QAAP_CLOUD_MODE;
        process.env.NODE_ENV = 'test';
        const calls: Array<{ args: readonly string[]; env: NodeJS.ProcessEnv | undefined }> = [];
        const endpoint = Object.create(QaapGithubOauthEndpoint.prototype) as QaapGithubOauthEndpoint;
        Object.assign(endpoint, {
            gitOperationTimeoutMs: 60_000,
            reposRoot: os.tmpdir(),
            spawnLocalGit: (_cwd: string, args: readonly string[], _capture: boolean, env?: NodeJS.ProcessEnv) => {
                calls.push({ args, env });
                return exitingChild();
            },
        });
        const runner = endpoint as unknown as {
            runGit(args: string[], accessToken: string | undefined, cwd: string): Promise<void>;
            runGitOutput(args: string[], cwd: string): Promise<string>;
        };
        await runner.runGit(['clone', 'https://github.com/o/r.git', 'r'], token, os.tmpdir());
        await runner.runGitOutput(['rev-parse', 'HEAD'], os.tmpdir());

        expect(calls).to.have.length(2);
        expectNoToken(calls[0].args);
        const index = Number(calls[0].env?.GIT_CONFIG_COUNT) - 1;
        expect(calls[0].env?.[`GIT_CONFIG_KEY_${index}`]).to.equal('http.https://github.com/.extraheader');
        expect(calls[0].env?.[`GIT_CONFIG_VALUE_${index}`]).to.equal(`AUTHORIZATION: basic ${encoded}`);
        // Windows spells the key `Path`; the copied env is a plain, case-sensitive object.
        const pathKey = Object.keys(calls[0].env ?? {}).find(key => key.toUpperCase() === 'PATH') ?? 'PATH';
        expect(calls[0].env?.[pathKey]).to.equal(process.env.PATH);
        // Token-less reads get an explicit env without backend-only secrets (never an implicit inherit).
        expect(calls[1].env).to.not.equal(undefined);
        expect(calls[1].env?.GIT_CONFIG_COUNT).to.equal(undefined);
        expect(calls[1].env).to.not.have.property('QAAP_SECRETS_KEYS');
    });

    it('appends the header after git env-config entries already present', () => {
        const endpoint = Object.create(QaapGithubOauthEndpoint.prototype) as unknown as {
            githubAuthEnvironment(accessToken: string, base?: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
        };
        const env = endpoint.githubAuthEnvironment(token, { GIT_CONFIG_COUNT: '2' });
        expect(env).to.deep.equal({
            GIT_CONFIG_COUNT: '3',
            GIT_CONFIG_KEY_2: 'http.https://github.com/.extraheader',
            GIT_CONFIG_VALUE_2: `AUTHORIZATION: basic ${encoded}`,
        });
    });
});

describe('QaapGithubOauthEndpoint create repository when the clone fails', () => {
    const originalFetch = globalThis.fetch;

    afterEach(() => {
        globalThis.fetch = originalFetch;
    });

    it('says the repository exists on GitHub and that opening it will clone it', async () => {
        globalThis.fetch = (async () => new Response(JSON.stringify({
            id: 1, full_name: 'alice/demo', name: 'demo', owner: { login: 'alice' },
            clone_url: 'https://github.com/alice/demo.git', html_url: 'https://github.com/alice/demo',
            default_branch: 'main', private: true, updated_at: '2026-01-01T00:00:00Z',
        }), { status: 201, headers: { 'Content-Type': 'application/json' } })) as typeof fetch;
        const endpoint = Object.create(QaapGithubOauthEndpoint.prototype) as QaapGithubOauthEndpoint;
        Object.assign(endpoint, {
            auth: { authenticate: () => ({ kind: 'authenticated', userLogin: 'alice', session: { accessToken: 'token' } }) },
            assertBillingAllowsNewRepo: async () => undefined,
            ensureRepositoryWorkspace: async () => { throw new Error('Git operation cancelled: the request was closed.'); },
        });
        const res = {
            statusCode: 0,
            body: undefined as unknown,
            once: () => undefined,
            status(code: number): { json: (body: unknown) => void } {
                res.statusCode = code;
                return { json: body => { res.body = body; } };
            },
            json(body: unknown): void {
                res.statusCode = 200;
                res.body = body;
            },
        };
        await (endpoint as unknown as {
            handleCreateGithubRepository(req: unknown, response: typeof res): Promise<void>;
        }).handleCreateGithubRepository({ body: { name: 'demo' } }, res);
        expect(res.statusCode).to.equal(502);
        const error = (res.body as { error: string }).error;
        expect(error).to.contain('alice/demo was created on GitHub');
        expect(error).to.contain('Git operation cancelled');
        expect(error).to.contain('Open it from your repository list to clone it');
    });
});

describe('QaapGithubOauthEndpoint.restoreMissingRepositoryClone', () => {
    const ctx = { kind: 'authenticated', userLogin: 'alice', sessionId: 's', session: { accessToken: 'tok', user: { login: 'alice' } } } as const;
    const repository = { owner: 'octo', name: 'app', fullName: 'octo/app', cloneUrl: 'https://github.com/octo/app.git' };

    function build(patch: Record<string, unknown>): { endpoint: QaapGithubOauthEndpoint; ensured: unknown[][]; remembered: unknown[] } {
        const ensured: unknown[][] = [];
        const remembered: unknown[] = [];
        const endpoint = Object.create(QaapGithubOauthEndpoint.prototype) as QaapGithubOauthEndpoint;
        Object.assign(endpoint, {
            projectSessions: { isRepositoryRemoved: () => false },
            resolveAccessibleRepository: async () => repository,
            ensureRepositoryWorkspace: async (...args: unknown[]) => { ensured.push(args); return '/repos/users/alice/octo/app'; },
            rememberGithubCloneSession: (_login: string, repo: unknown) => { remembered.push(repo); },
            auth: { logSecurityEvent: () => undefined },
            ...patch,
        });
        return { endpoint, ensured, remembered };
    }

    const restore = (endpoint: QaapGithubOauthEndpoint): Promise<string> =>
        (endpoint as unknown as {
            restoreMissingRepositoryClone(c: typeof ctx, owner: string, repo: string): Promise<string>;
        }).restoreMissingRepositoryClone(ctx, 'octo', 'app');

    it('clones the repository with the caller\'s own token into their canonical path, like opening it', async () => {
        const { endpoint, ensured, remembered } = build({});
        expect(await restore(endpoint)).to.equal('/repos/users/alice/octo/app');
        expect(ensured).to.have.length(1);
        expect(ensured[0].slice(0, 3)).to.deep.equal([repository, 'tok', 'alice']);
        expect(remembered).to.deep.equal([repository]);
    });

    it('refuses a repository the caller can no longer reach on GitHub', async () => {
        const { endpoint, ensured } = build({ resolveAccessibleRepository: async () => undefined });
        let message = '';
        await restore(endpoint).catch(error => { message = error.message; });
        expect(message).to.match(/no longer exists on GitHub|do not have access/);
        expect(ensured).to.deep.equal([]);
    });

    it('does not resurrect a project the user removed', async () => {
        const { endpoint, ensured } = build({ projectSessions: { isRepositoryRemoved: () => true } });
        let message = '';
        await restore(endpoint).catch(error => { message = error.message; });
        expect(message).to.match(/removed/);
        expect(ensured).to.deep.equal([]);
    });

    it('turns a git failure into a readable reason without credentials', async () => {
        const { endpoint } = build({
            ensureRepositoryWorkspace: async () => { throw new Error('fatal: unable to access \'https://x-access-token:secret@github.com/octo/app.git/\': Could not resolve host: github.com'); },
        });
        let message = '';
        await restore(endpoint).catch(error => { message = error.message; });
        expect(message).to.equal('Could not download the repository from GitHub. Check that GitHub is reachable and try again.');
    });
});

describe('QaapGithubOauthEndpoint OAuth failure redirects', () => {

    type Callback = (req: unknown, res: unknown) => Promise<void>;

    const run = async (query: Record<string, string>, consumeOk = true): Promise<string> => {
        const endpoint = Object.create(QaapGithubOauthEndpoint.prototype) as QaapGithubOauthEndpoint;
        Object.assign(endpoint, { sessions: { consumeOAuthState: () => consumeOk } });
        let location = '';
        const res = { redirect: (_status: number, url: string) => { location = url; }, status: () => res, send: () => undefined };
        const saved = { ...process.env };
        const restoreEnv = (): void => {
            for (const key of Object.keys(process.env)) {
                if (!(key in saved)) {
                    delete process.env[key];
                }
            }
            Object.assign(process.env, saved);
        };
        Object.assign(process.env, {
            QAAP_GITHUB_CLIENT_ID: 'id', QAAP_GITHUB_CLIENT_SECRET: 'secret', QAAP_OAUTH_PUBLIC_URL: 'https://qaap.test',
        });
        const quiet = console.error;
        console.error = () => undefined;
        try {
            await (endpoint as unknown as { handleOAuthCallback: Callback }).handleOAuthCallback({ query }, res);
        } finally {
            console.error = quiet;
            restoreEnv();
        }
        return location;
    };

    it('maps a user-cancelled GitHub authorization to access_denied', async () => {
        expect(await run({ error: 'access_denied', error_description: 'The user has denied your application access.' }))
            .to.contain('qaap_oauth_reason=access_denied');
    });

    it('never forwards GitHub error text; other errors become github_error', async () => {
        const location = await run({ error: 'redirect_uri_mismatch', error_description: 'secret detail' });
        expect(location).to.contain('qaap_oauth_reason=github_error');
        expect(location).not.to.contain('secret');
    });

    it('reports missing_code and state_lost', async () => {
        expect(await run({})).to.contain('qaap_oauth_reason=missing_code');
        expect(await run({ code: 'c', state: 's' }, false)).to.contain('qaap_oauth_reason=state_lost');
    });

    it('answers a duplicate callback (service-worker preload + navigation) with the first sign-in, not state_lost', async () => {
        const endpoint = Object.create(QaapGithubOauthEndpoint.prototype) as QaapGithubOauthEndpoint;
        // The first callback already consumed the state and is still exchanging the code.
        Object.assign(endpoint, { sessions: { consumeOAuthState: () => false } });
        const cookies: string[] = [];
        const locations: string[] = [];
        const makeRes = (): unknown => ({
            redirect: (_status: number, url: string) => { locations.push(url); },
            setHeader: (_name: string, value: string) => { cookies.push(value); },
        });
        let release: (id: string | undefined) => void = () => undefined;
        const firstSignIn = new Promise<string | undefined>(resolve => { release = resolve; });
        const saved = { ...process.env };
        Object.assign(process.env, { QAAP_GITHUB_CLIENT_ID: 'id', QAAP_GITHUB_CLIENT_SECRET: 'secret', QAAP_OAUTH_PUBLIC_URL: 'https://qaap.test' });
        try {
            (endpoint as unknown as { oauthCallbacksInFlight(): Map<string, Promise<string | undefined>> }).oauthCallbacksInFlight().set('s', firstSignIn);
            const duplicate = (endpoint as unknown as { handleOAuthCallback: (req: unknown, res: unknown) => Promise<void> })
                .handleOAuthCallback({ query: { code: 'c', state: 's' }, headers: { cookie: QaapOAuthStateBinding.setCookie('s', true).split(';')[0] } }, makeRes());
            release('session-1');
            await duplicate;
        } finally {
            for (const key of Object.keys(process.env)) {
                if (!(key in saved)) {
                    delete process.env[key];
                }
            }
            Object.assign(process.env, saved);
        }
        expect(locations[0]).to.contain('qaap_oauth=github');
        expect(locations[0]).not.to.contain('state_lost');
        expect(cookies[0]).to.contain('qaap_sid=session-1');
    });

    it('redirects (no bare 503) with not_configured when OAuth credentials are absent', () => {
        const endpoint = Object.create(QaapGithubOauthEndpoint.prototype) as QaapGithubOauthEndpoint;
        let status = 0;
        let location = '';
        const res = { redirect: (s: number, url: string) => { status = s; location = url; } };
        const savedId = process.env.QAAP_GITHUB_CLIENT_ID;
        delete process.env.QAAP_GITHUB_CLIENT_ID;
        const quiet = console.error;
        console.error = () => undefined;
        try {
            (endpoint as unknown as { handleOAuthStart(q: unknown, r: unknown): void }).handleOAuthStart({}, res);
        } finally {
            console.error = quiet;
            if (savedId !== undefined) {
                process.env.QAAP_GITHUB_CLIENT_ID = savedId;
            }
        }
        expect(status).to.equal(302);
        expect(location).to.contain('qaap_oauth_error=1').and.to.contain('qaap_oauth_reason=not_configured');
    });

    it('keeps the request base path when redirecting not_configured', () => {
        const endpoint = Object.create(QaapGithubOauthEndpoint.prototype) as QaapGithubOauthEndpoint;
        let location = '';
        const res = { redirect: (_s: number, url: string) => { location = url; } };
        (endpoint as unknown as { redirectOAuthNotConfigured(q: unknown, r: unknown): void })
            .redirectOAuthNotConfigured({ baseUrl: '/tenant', path: '/api/auth/github/start' }, res);
        // /tenant/api/auth/github/start → ../../../ resolves to /tenant/, never the host root.
        expect(new URL(location, 'https://qaap.test/tenant/api/auth/github/start').pathname).to.equal('/tenant/');
        expect(location.startsWith('/')).to.equal(false);
    });
});

describe('QaapGithubOauthEndpoint sign-out', () => {

    it('deletes the server session so the cookie no longer authenticates, and expires the cookie', () => {
        const sessions = new Map<string, { user: { login: string } }>([['sid-1', { user: { login: 'alice' } }]]);
        const auth = {
            resolveSessionId: (req: { headers: { cookie?: string } }): string | undefined => {
                const sessionId = /(?:^|;\s*)qaap_sid=([^;]+)/.exec(req.headers.cookie ?? '')?.[1];
                return sessionId && sessions.has(sessionId) ? sessionId : undefined;
            },
            logSecurityEvent: () => undefined,
        };
        const endpoint = Object.create(QaapGithubOauthEndpoint.prototype) as QaapGithubOauthEndpoint;
        Object.assign(endpoint, {
            auth,
            sessions: {
                getSession: (sessionId: string | undefined) => (sessionId ? sessions.get(sessionId) : undefined),
                deleteSession: (sessionId: string | undefined) => { if (sessionId) { sessions.delete(sessionId); } },
            },
        });
        const req = { headers: { cookie: 'qaap_sid=sid-1' } };
        expect(auth.resolveSessionId(req)).to.equal('sid-1');

        const headers: Record<string, string> = {};
        let body: unknown;
        const res = {
            setHeader: (name: string, value: string) => { headers[name] = value; },
            json: (payload: unknown) => { body = payload; },
        };
        (endpoint as unknown as { handleSignOut(req: unknown, res: unknown): void }).handleSignOut(req, res);

        expect(body).to.deep.equal({ ok: true });
        expect(sessions.has('sid-1')).to.equal(false);
        expect(auth.resolveSessionId(req)).to.equal(undefined);
        expect(headers['Set-Cookie']).to.match(/^qaap_sid=;/);
        expect(headers['Set-Cookie']).to.contain('Max-Age=0');
    });
});

describe('QaapGithubOauthEndpoint GET /qaap/api/auth/config payload', () => {

    const configFor = (signedIn: boolean): Record<string, unknown> => {
        const endpoint = Object.create(QaapGithubOauthEndpoint.prototype) as QaapGithubOauthEndpoint;
        Object.assign(endpoint, {
            auth: {
                isSkipAuthEnabled: () => false,
                authenticate: () => (signedIn ? { kind: 'authenticated' } : { kind: 'unauthorized' }),
            },
        });
        let body: Record<string, unknown> = {};
        const saved = process.env.QAAP_AGENT_UID;
        process.env.QAAP_AGENT_UID = '4242';
        try {
            (endpoint as unknown as { handleAuthConfig(req: object, res: { json(b: Record<string, unknown>): void }): void })
                .handleAuthConfig({ headers: {} }, { json: payload => { body = payload; } });
        } finally {
            if (saved === undefined) {
                delete process.env.QAAP_AGENT_UID;
            } else {
                process.env.QAAP_AGENT_UID = saved;
            }
        }
        return body;
    };

    it('gives anonymous callers the login-gate flags without operator detail', () => {
        const body = configFor(false);
        for (const field of ['agentUid', 'backendIsolationMode', 'defaultAgentId']) {
            expect(body, field).to.not.have.property(field);
        }
        for (const field of ['skipAuth', 'productionRuntime', 'githubOAuth', 'oauthConfigured', 'agentUidPerUser', 'backendIsolationReady', 'betaAccessRequired', 'betaAccessConfigured']) {
            expect(body, field).to.have.property(field);
        }
    });

    it('announces the sign-in by code only for a desktop backend that has a client id', () => {
        const saved = { QAAP_DESKTOP: process.env.QAAP_DESKTOP, QAAP_GITHUB_CLIENT_ID: process.env.QAAP_GITHUB_CLIENT_ID };
        const offered = (desktop: string, clientId: string): unknown => {
            Object.assign(process.env, { QAAP_DESKTOP: desktop, QAAP_GITHUB_CLIENT_ID: clientId });
            return configFor(false).githubDeviceSignIn;
        };
        try {
            expect([offered('1', 'id'), offered('1', ''), offered('0', 'id')]).to.deep.equal([true, undefined, undefined]);
        } finally {
            for (const [name, value] of Object.entries(saved)) {
                if (value === undefined) {
                    delete process.env[name];
                } else {
                    process.env[name] = value;
                }
            }
        }
    });

    it('keeps the full payload for a signed-in caller', () => {
        const body = configFor(true);
        expect(body.agentUid).to.equal('4242');
        expect(body).to.have.property('backendIsolationMode');
        expect(body.skipAuth).to.equal(false);
    });
});

describe('QaapGithubOauthEndpoint.handleSearchGithubPullRequests 401 handling', () => {
    function makeRes(): {
        statusCode?: number;
        body?: Record<string, unknown>;
        status: (code: number) => { json: (b: Record<string, unknown>) => void };
        json: (b: Record<string, unknown>) => void;
    } {
        const res: {
            statusCode?: number;
            body?: Record<string, unknown>;
            status: (code: number) => { json: (b: Record<string, unknown>) => void };
            json: (b: Record<string, unknown>) => void;
        } = {
            status(code: number) {
                res.statusCode = code;
                return { json: (b: Record<string, unknown>) => { res.body = b; } };
            },
            json(b: Record<string, unknown>) {
                res.statusCode = 200;
                res.body = b;
            },
        };
        return res;
    }

    function createEndpointWith401Search(): QaapGithubOauthEndpoint {
        const endpoint = Object.create(QaapGithubOauthEndpoint.prototype) as QaapGithubOauthEndpoint;
        Object.assign(endpoint, {
            auth: {
                authenticate: () => ({
                    kind: 'authenticated',
                    userLogin: 'alice',
                    session: { accessToken: 'expired', user: { login: 'alice' } },
                }),
            },
            pullRequestSearch: {
                search: async () => {
                    const err = new Error('GitHub API returned 401') as Error & { status?: number };
                    err.status = 401;
                    throw err;
                },
            },
        });
        return endpoint;
    }

    it('returns 401 with signedIn:false (never 502) when upstream GitHub rejects an expired token', async () => {
        const endpoint = createEndpointWith401Search();
        const res = makeRes();
        await (endpoint as unknown as { handleSearchGithubPullRequests(req: object, res: object): Promise<void> })
            .handleSearchGithubPullRequests({ query: { state: 'open', view: 'all', page: '1' } }, res);
        expect(res.statusCode).to.equal(401);
        expect(res.body?.signedIn).to.equal(false);
        expect(res.body?.code).to.equal('session_expired');
    });

    it('returns HTTP 200 with signedIn:false when softAuth=1 is requested so background probes avoid 401 console noise', async () => {
        const endpoint = createEndpointWith401Search();
        const res = makeRes();
        await (endpoint as unknown as { handleSearchGithubPullRequests(req: object, res: object): Promise<void> })
            .handleSearchGithubPullRequests({ query: { state: 'open', view: 'all', page: '1', softAuth: '1' } }, res);
        expect(res.statusCode).to.equal(200);
        expect(res.body?.signedIn).to.equal(false);
        expect(res.body?.code).to.equal('session_expired');
    });
});

describe('QaapGithubOauthEndpoint.handleCreateLocalProject agent access', () => {
    let reposRoot: string;
    const login = 'alice';

    const makeRes = (): { statusCode?: number; body?: Record<string, unknown>; status: (code: number) => { json: (b: Record<string, unknown>) => void }; json: (b: Record<string, unknown>) => void } => {
        const res: {
            statusCode?: number;
            body?: Record<string, unknown>;
            status: (code: number) => { json: (b: Record<string, unknown>) => void };
            json: (b: Record<string, unknown>) => void;
        } = {
            status(code: number) {
                res.statusCode = code;
                return { json: (b: Record<string, unknown>) => { res.body = b; } };
            },
            json(b: Record<string, unknown>) {
                res.statusCode = 200;
                res.body = b;
            },
        };
        return res;
    };

    const createEndpoint = (grant?: (owner: string, dirs: readonly string[]) => Promise<void>): {
        endpoint: QaapGithubOauthEndpoint;
        grants: Array<{ owner: string; dirs: readonly string[] }>;
    } => {
        const grants: Array<{ owner: string; dirs: readonly string[] }> = [];
        const endpoint = Object.create(QaapGithubOauthEndpoint.prototype) as QaapGithubOauthEndpoint;
        Object.assign(endpoint, {
            reposRoot,
            auth: {
                authenticate: () => ({ kind: 'authenticated', userLogin: login }),
                resolveUserLogin: () => login,
                logSecurityEvent: () => undefined,
            },
            workspaceDirectoryAccess: grant === undefined ? undefined : {
                grantAgentAccess: (owner: string, dirs: readonly string[]) => {
                    grants.push({ owner, dirs });
                    return grant(owner, dirs);
                },
            },
        });
        return { endpoint, grants };
    };

    const callCreate = async (endpoint: QaapGithubOauthEndpoint, name: string, res: ReturnType<typeof makeRes>): Promise<void> => {
        await (endpoint as unknown as { handleCreateLocalProject(req: object, res: object): Promise<void> })
            .handleCreateLocalProject({ body: { name } }, res);
    };

    beforeEach(() => {
        reposRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-local-project-grant-'));
    });

    afterEach(() => {
        fs.rmSync(reposRoot, { recursive: true, force: true });
    });

    it('grants the agent uid the local folder and the new project, parent first', async () => {
        const { endpoint, grants } = createEndpoint(async () => undefined);
        const res = makeRes();
        await callCreate(endpoint, 'my-app', res);
        const localDir = path.join(reposRoot, 'users', login, 'local');
        const target = path.join(localDir, 'my-app');
        expect(res.statusCode).to.equal(200);
        expect(grants).to.deep.equal([{ owner: login, dirs: [localDir, target] }]);
        expect(fs.statSync(target).isDirectory()).to.equal(true);
    });

    it('keeps the project folder owner-only (0700) when it grants access', async function (): Promise<void> {
        if (process.platform === 'win32') {
            // Windows has no POSIX mode bits: statSync reports a synthetic 0o666/0o777 whatever was requested.
            this.skip();
        }
        const { endpoint } = createEndpoint(async () => undefined);
        await callCreate(endpoint, 'private-app', makeRes());
        const mode = fs.statSync(path.join(reposRoot, 'users', login, 'local', 'private-app')).mode & 0o777;
        expect(mode & 0o077).to.equal(0);
    });

    it('fails the request and removes the new folder when the agent grant throws', async () => {
        const { endpoint } = createEndpoint(async () => {
            throw new Error('setfacl: Operation not permitted');
        });
        const res = makeRes();
        await callCreate(endpoint, 'blocked-app', res);
        const target = path.join(reposRoot, 'users', login, 'local', 'blocked-app');
        expect(res.statusCode).to.equal(500);
        expect(String(res.body?.error)).to.include('Could not give the agent access to the local project');
        expect(String(res.body?.error)).to.include('setfacl: Operation not permitted');
        expect(fs.existsSync(target)).to.equal(false);
    });

    it('still creates the project when no grant is bound (local and desktop runs)', async () => {
        const { endpoint, grants } = createEndpoint();
        const res = makeRes();
        await callCreate(endpoint, 'plain-app', res);
        expect(res.statusCode).to.equal(200);
        expect(grants).to.deep.equal([]);
        expect(fs.existsSync(path.join(reposRoot, 'users', login, 'local', 'plain-app', '.git'))).to.equal(true);
    });
});

describe('QaapGithubOauthEndpoint.resolveMergeTargetRepository (Work Hub PR merge guard)', () => {

    let reposRoot: string;
    let endpoint: QaapGithubOauthEndpoint;
    let mostRecentWorkspace: string | undefined;
    let removed: Set<string>;
    const login = 'alice';
    const accessible = ['juancristobalgd1/qaaq-tasks-sandbox', 'juancristobalgd1/kalea', 'acme/not-a-project'];

    const summary = (fullName: string) => {
        const [owner, name] = fullName.split('/');
        return { id: 1, fullName, owner, name, cloneUrl: '', htmlUrl: '', defaultBranch: 'main', private: true, updatedAt: '' };
    };
    const clone = (user: string, owner: string, repo: string): string => {
        const dir = path.join(reposRoot, 'users', user, owner, repo);
        fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
        return dir;
    };
    const resolve = (owner: string, repo: string) => (endpoint as unknown as {
        resolveMergeTargetRepository(t: string, l: string, o: string, r: string): Promise<{ fullName: string } | undefined>;
    }).resolveMergeTargetRepository('token', login, owner, repo);

    beforeEach(() => {
        reposRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-merge-guard-'));
        mostRecentWorkspace = undefined;
        removed = new Set();
        endpoint = Object.create(QaapGithubOauthEndpoint.prototype) as QaapGithubOauthEndpoint;
        Object.assign(endpoint, {
            reposRoot,
            gitOperationTimeoutMs: 120_000,
            projectSessions: { isRepositoryRemoved: (_login: string, key: string) => removed.has(key.toLowerCase()) },
            workspaceServer: { getMostRecentlyUsedWorkspace: async () => mostRecentWorkspace },
            // Stands in for the GitHub API: the repositories this token can reach.
            resolveAccessibleRepository: async (_token: string, owner: string, name: string) =>
                accessible.find(full => full.toLowerCase() === `${owner}/${name}`.toLowerCase()) ? summary(`${owner}/${name}`) : undefined,
        });
    });

    afterEach(() => {
        fs.rmSync(reposRoot, { recursive: true, force: true });
    });

    it('allows a project repository while the most recently used workspace is another project', async () => {
        clone(login, 'juancristobalgd1', 'qaaq-tasks-sandbox');
        mostRecentWorkspace = `file://${clone(login, 'juancristobalgd1', 'kalea')}`;
        expect((await resolve('juancristobalgd1', 'qaaq-tasks-sandbox'))?.fullName).to.equal('juancristobalgd1/qaaq-tasks-sandbox');
    });

    it('allows it from a task worktree of that repository (outside the repos root)', async () => {
        clone(login, 'juancristobalgd1', 'qaaq-tasks-sandbox');
        mostRecentWorkspace = 'file:///tmp/qaap-worktrees/alice/aef59ea8';
        expect((await resolve('JuanCristobalGD1', 'QAAQ-tasks-sandbox'))?.fullName).to.equal('JuanCristobalGD1/QAAQ-tasks-sandbox');
    });

    it('refuses a repository the token reaches but the user has no project for', async () => {
        clone(login, 'juancristobalgd1', 'kalea');
        mostRecentWorkspace = `file://${path.join(reposRoot, 'users', login, 'juancristobalgd1', 'kalea')}`;
        expect(await resolve('acme', 'not-a-project')).to.equal(undefined);
    });

    it('refuses a repository only another user has cloned', async () => {
        clone('bob', 'juancristobalgd1', 'qaaq-tasks-sandbox');
        mostRecentWorkspace = `file://${path.join(reposRoot, 'users', 'bob', 'juancristobalgd1', 'qaaq-tasks-sandbox')}`;
        expect(await resolve('juancristobalgd1', 'qaaq-tasks-sandbox')).to.equal(undefined);
    });

    it('refuses a project the user removed, and a linked worktree that is not a clone of its own', async () => {
        clone(login, 'juancristobalgd1', 'qaaq-tasks-sandbox');
        removed.add('github:juancristobalgd1/qaaq-tasks-sandbox');
        expect(await resolve('juancristobalgd1', 'qaaq-tasks-sandbox')).to.equal(undefined);
        const linked = path.join(reposRoot, 'users', login, 'juancristobalgd1', 'kalea');
        fs.mkdirSync(linked, { recursive: true });
        fs.writeFileSync(path.join(linked, '.git'), 'gitdir: /elsewhere/.git/worktrees/kalea\n');
        expect(await resolve('juancristobalgd1', 'kalea')).to.equal(undefined);
    });

    it('refuses a project clone the token can no longer reach', async () => {
        clone(login, 'gone', 'repo');
        expect(await resolve('gone', 'repo')).to.equal(undefined);
    });

    it('still allows the open workspace repository (unchanged check), and only that one', async () => {
        // A project opened as a folder whose origin is the repository, not an owner/repo clone directory.
        Object.assign(endpoint, { getCurrentWorkspaceRepository: async () => summary('juancristobalgd1/kalea') });
        expect((await resolve('juancristobalgd1', 'kalea'))?.fullName).to.equal('juancristobalgd1/kalea');
        expect(await resolve('acme', 'not-a-project')).to.equal(undefined);
    });
});

describe('QaapGithubOauthEndpoint Actions job log and re-run of failed jobs', () => {
    interface FakeResponse { statusCode: number; body: unknown; status(code: number): FakeResponse; json(body: unknown): FakeResponse }
    const fakeResponse = (): FakeResponse => {
        const res: FakeResponse = {
            statusCode: 200,
            body: undefined,
            status(code: number): FakeResponse { res.statusCode = code; return res; },
            json(body: unknown): FakeResponse { res.body = body; return res; },
        };
        return res;
    };
    const signedIn = { kind: 'authenticated', session: { accessToken: 'secret-token', user: { login: 'alice' } }, userLogin: 'alice' };
    const endpointFor = (auth: unknown, overrides: Record<string, unknown> = {}): QaapGithubOauthEndpoint => {
        const endpoint = Object.create(QaapGithubOauthEndpoint.prototype) as QaapGithubOauthEndpoint;
        Object.assign(endpoint, {
            authenticateGithub: async () => auth,
            resolveMergeTargetRepository: async () => ({ fullName: 'o/r' }),
            auth: { logSecurityEvent: () => undefined },
            ...overrides,
        });
        return endpoint;
    };
    type Handlers = {
        handleGithubActionsJobLog(req: unknown, res: unknown): Promise<void>;
        handleRerunGithubActionsFailedJobs(req: unknown, res: unknown): Promise<void>;
        respondGithubActionsError(err: unknown, auth: unknown, res: unknown, fallback: string): void;
    };

    it('answers 401 for a job log without a GitHub session', async () => {
        const res = fakeResponse();
        await (endpointFor({ kind: 'unauthorized' }) as unknown as Handlers).handleGithubActionsJobLog(
            { query: { owner: 'o', repo: 'r', jobId: '7' } }, res);
        expect(res.statusCode).to.equal(401);
    });

    it('rejects a job id that is not a positive integer, and a path segment that is not a repository name', async () => {
        const endpoint = endpointFor(signedIn) as unknown as Handlers;
        const bad = fakeResponse();
        await endpoint.handleGithubActionsJobLog({ query: { owner: 'o', repo: 'r', jobId: 'abc' } }, bad);
        expect(bad.statusCode).to.equal(400);
        const dots = fakeResponse();
        await endpoint.handleGithubActionsJobLog({ query: { owner: '..', repo: 'r', jobId: '7' } }, dots);
        expect(dots.statusCode).to.equal(400);
    });

    it('answers 401 for a re-run without a GitHub session, and never starts one', async () => {
        const res = fakeResponse();
        await (endpointFor({ kind: 'unauthorized' }) as unknown as Handlers).handleRerunGithubActionsFailedJobs(
            { body: { owner: 'o', repo: 'r', runId: 5 } }, res);
        expect(res.statusCode).to.equal(401);
    });

    it('rejects a run id that is not a positive integer', async () => {
        const res = fakeResponse();
        await (endpointFor(signedIn) as unknown as Handlers).handleRerunGithubActionsFailedJobs(
            { body: { owner: 'o', repo: 'r', runId: 'x' } }, res);
        expect(res.statusCode).to.equal(400);
    });

    it('refuses a re-run of a repository that is not one of the user projects, and logs the denial', async () => {
        const events: { event: string; detail: Record<string, unknown> }[] = [];
        const res = fakeResponse();
        const endpoint = endpointFor(signedIn, {
            resolveMergeTargetRepository: async () => undefined,
            auth: { logSecurityEvent: (event: string, detail: Record<string, unknown>) => { events.push({ event, detail }); } },
        });
        await (endpoint as unknown as Handlers).handleRerunGithubActionsFailedJobs({ body: { owner: 'acme', repo: 'secret', runId: 5 } }, res);
        expect(res.statusCode).to.equal(403);
        expect(events).to.have.length(1);
        expect(events[0].event).to.equal('ownership_denied');
        expect(events[0].detail).to.include({ action: 'rerun_failed_jobs', owner: 'acme', repo: 'secret' });
        expect(JSON.stringify(res.body)).to.not.include('secret-token');
    });

    it('maps GitHub failures of an Actions call to a status, without the token in the answer', () => {
        const endpoint = endpointFor(signedIn) as unknown as Handlers;
        const answer = (err: unknown): FakeResponse => {
            const res = fakeResponse();
            endpoint.respondGithubActionsError(err, signedIn, res, 'fallback');
            return res;
        };
        const failure = (status: number, message = `GitHub said ${status}`, extra: Record<string, unknown> = {}): Error =>
            Object.assign(new Error(message), { status }, extra);

        expect(answer(failure(401)).statusCode).to.equal(401);
        expect(answer(failure(404)).statusCode).to.equal(404);
        expect(answer(failure(410)).statusCode).to.equal(410);
        expect(answer(failure(422)).statusCode).to.equal(409);
        expect(answer(failure(500)).statusCode).to.equal(502);
        expect(answer(failure(403, 'Resource not accessible by integration')).statusCode).to.equal(403);
        const limited = answer(failure(403, 'API rate limit exceeded', { rateLimited: true }));
        expect(limited.statusCode).to.equal(429);
        const forbidden = answer(failure(403, 'Resource not accessible by integration'));
        expect(forbidden.body).to.deep.equal({ error: 'Resource not accessible by integration' });
        expect(JSON.stringify(answer(failure(500, 'boom')).body)).to.not.include('secret-token');
    });
});
