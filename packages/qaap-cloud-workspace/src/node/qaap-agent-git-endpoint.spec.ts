// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as path from 'path';
import * as sinon from 'sinon';
import { nls } from '@theia/core/lib/common/nls';
import type { Request, Response } from '@theia/core/shared/express';
import type { QaapGithubPullRequestRecord } from '@theia/qaap-shared-core/lib/node/qaap-github-api';
import type { QaapHostedGitPushRequest } from '@theia/qaap-shared-core/lib/node/qaap-hosted-git-push';
import type { QaapHostedProject } from '@theia/qaap-shared-core/lib/node/qaap-hosted-project-resolver';
import { QAAP_AGENT_GIT_TOKEN_HEADER } from '../common/qaap-agent-git-protocol';
import { QaapAgentGitEndpoint } from './qaap-agent-git-endpoint';
import { QaapToolGateTokenService } from './qaap-tool-gate-token-service';

class TestableAgentGitEndpoint extends QaapAgentGitEndpoint {
    branch = 'feat/demo';
    sha = 'a'.repeat(40);
    defaultBranch = 'master';
    metaError: unknown = undefined;
    originHead: string | undefined = undefined;
    localRefs = new Set<string>();
    pushed: QaapHostedGitPushRequest[] = [];
    prs: Array<{ token: string; input: Record<string, unknown> }> = [];
    overrideEnv: NodeJS.ProcessEnv = {};

    async callPush(req: Request, res: Response): Promise<void> {
        try {
            await this.handlePush(req, res);
        } catch (error) {
            this.sendError(res, error);
        }
    }

    commitMessage = 'Add the login page\n\nWires the form to the auth API.\n';
    createError: unknown = undefined;
    /** Pull requests GitHub lists for the head branch when asked for open ones (state filter honored). */
    headPulls: Array<{ number: number; state?: string }> = [];
    directories = new Set<string>(['/repos/users/alice/octo/demo', path.resolve('/repos/users/alice/octo/demo')]);

    async callUserPr(req: Request, res: Response): Promise<void> {
        try {
            await this.handleUserPushPullRequest(req, res);
        } catch (error) {
            this.sendError(res, error);
        }
    }

    async callPr(req: Request, res: Response): Promise<void> {
        try {
            await this.handlePr(req, res);
        } catch (error) {
            this.sendError(res, error);
        }
    }

    failRevParse = false;
    /** Tree id per commit id; a commit missing here has no object in this checkout (`<sha>^{tree}` fails). */
    trees = new Map<string, string>();
    /** What GitHub reports for the conversation's task pull request. */
    taskPull: QaapGithubPullRequestRecord = {
        number: 7, url: 'https://github.com/octo/demo/pull/7', body: '', draft: false, state: 'open', merged: false,
        title: 'Task title', headRef: 'qaap/task/conv-1', headSha: 'b'.repeat(40), baseRef: 'main',
    };

    protected override async fetchPullRequestRecord(): Promise<QaapGithubPullRequestRecord> {
        return this.taskPull;
    }

    protected override async runReadOnlyGit(_cwd: string, args: string[]): Promise<string> {
        if (this.failRevParse && args[0] === 'rev-parse') {
            throw new Error('fatal: not a git repository');
        }
        if (args[0] === 'rev-parse' && args.some(arg => arg.endsWith('^{tree}'))) {
            const tree = this.trees.get(args[args.length - 1].replace(/\^\{tree\}$/, ''));
            if (!tree) {
                throw new Error('fatal: Needed a single revision');
            }
            return `${tree}\n`;
        }
        if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') {
            return `${this.branch}\n`;
        }
        if (args[0] === 'rev-parse' && args[1] === '--verify') {
            return `${this.sha}\n`;
        }
        if (args[0] === 'log') {
            return this.commitMessage;
        }
        if (args[0] === 'symbolic-ref') {
            if (!this.originHead) {
                throw new Error('not a symbolic ref');
            }
            return `${this.originHead}\n`;
        }
        if (args[0] === 'show-ref') {
            if (!this.localRefs.has(args[args.length - 1])) {
                throw new Error('missing ref');
            }
            return '';
        }
        return '';
    }

    protected override async fetchRepositoryMeta(): Promise<{ defaultBranch?: string }> {
        if (this.metaError) {
            throw this.metaError;
        }
        return { defaultBranch: this.defaultBranch };
    }

    protected override async createPullRequest(
        token: string,
        input: { owner: string; repo: string; title: string; head: string; base: string; body: string; draft: boolean },
    ): ReturnType<QaapAgentGitEndpoint['createPullRequest']> {
        this.prs.push({ token, input });
        if (this.createError) {
            throw this.createError;
        }
        return {
            number: 42,
            url: `https://github.com/${input.owner}/${input.repo}/pull/42`,
            nodeId: 'PR_42',
            body: input.body,
            draft: input.draft,
            state: 'open',
            merged: false,
        };
    }

    protected override async fetchPullRequestsForHead(): Promise<Array<{ number: number; state?: string }>> {
        return this.headPulls;
    }

    protected override isDirectory(target: string): boolean {
        return this.directories.has(target);
    }

    protected override env(): NodeJS.ProcessEnv {
        return this.overrideEnv;
    }
}

function makeReq(token: string | undefined, body: unknown = {}): Request {
    return {
        body,
        header: (name: string) => name.toLowerCase() === QAAP_AGENT_GIT_TOKEN_HEADER ? token : undefined,
    } as unknown as Request;
}

function makeRes(): { statusCode: number; body: unknown; res: Response } {
    const out = { statusCode: 200, body: undefined as unknown };
    const res = {
        headersSent: false,
        status(code: number) {
            out.statusCode = code;
            return res;
        },
        json(payload: unknown) {
            out.body = payload;
            (res as { headersSent: boolean }).headersSent = true;
            return res;
        },
    } as unknown as Response;
    return { get statusCode() { return out.statusCode; }, get body() { return out.body; }, res };
}

describe('QaapAgentGitEndpoint', () => {
    const project: QaapHostedProject = {
        owner: 'octo',
        repo: 'demo',
        objectsDirectory: '/repos/users/alice/octo/demo/.git/objects',
    };

    function createHarness(options: {
        readonly readOnly?: boolean;
        readonly ownerToken?: string;
        readonly resolvedProject?: QaapHostedProject | undefined;
    } = {}): {
        endpoint: TestableAgentGitEndpoint;
        tokens: QaapToolGateTokenService;
        gitToken: string;
        gateToken: string;
        linkedPrs: unknown[];
        watches: unknown[];
    } {
        const tokens = new QaapToolGateTokenService();
        const gitToken = tokens.issueAgentGit('t1', 'alice', '/repos/users/alice/octo/demo');
        const gateToken = tokens.issue('t1', 'alice', '/repos/users/alice/octo/demo');
        const linkedPrs: unknown[] = [];
        const watches: unknown[] = [];
        const endpoint = new TestableAgentGitEndpoint();
        Object.assign(endpoint, {
            tokens,
            store: {
                findTaskById: (id: string) => id === 't1'
                    ? { id: 't1', cwd: '/repos/users/alice/octo/demo', ownerLogin: 'alice', readOnlyWorkspace: options.readOnly === true }
                    : undefined,
                taskToConversation: new Map([['t1', { conversationId: 'conv-1' }]]),
                update: (id: string, patch: { linkedPullRequest?: unknown }) => {
                    linkedPrs.push(patch.linkedPullRequest);
                    return { id, ...patch };
                },
                recordPullRequestWatch: (_id: string, watch: unknown) => watches.push(watch),
            },
            hostedPush: {
                push: async (req: QaapHostedGitPushRequest) => { endpoint.pushed.push(req); },
            },
            projectResolver: {
                resolve: async () => ('resolvedProject' in options ? options.resolvedProject : project),
            },
            ownerTokens: {
                get: () => ('ownerToken' in options ? options.ownerToken : 'gho_secret_token_never_leaked'),
                forget: () => undefined,
            },
            sessions: undefined,
        });
        return { endpoint, tokens, gitToken, gateToken, linkedPrs, watches };
    }

    it('pushes a feature branch through QaapHostedGitPush with force=false and never exposes the GitHub token', async () => {
        const { endpoint, gitToken } = createHarness();
        const response = makeRes();
        await endpoint.callPush(makeReq(gitToken), response.res);
        expect(response.statusCode).to.equal(200);
        expect(response.body).to.deep.equal({
            ok: true,
            owner: 'octo',
            repo: 'demo',
            branch: 'feat/demo',
            sha: 'a'.repeat(40),
            remoteUrl: 'https://github.com/octo/demo.git',
            pushedTo: 'octo/demo@feat/demo',
        });
        expect(JSON.stringify(response.body)).to.not.include('gho_secret_token_never_leaked');
        expect(endpoint.pushed).to.have.length(1);
        expect(endpoint.pushed[0]).to.deep.equal({
            objectsDirectory: project.objectsDirectory,
            url: 'https://github.com/octo/demo.git',
            sha: 'a'.repeat(40),
            ref: 'refs/heads/feat/demo',
            token: 'gho_secret_token_never_leaked',
            force: false,
        });
    });

    it('refuses direct push to main, master, default branch, and detached HEAD', async () => {
        const { endpoint, gitToken } = createHarness();
        endpoint.defaultBranch = 'develop';
        for (const branch of ['main', 'master', 'develop', 'HEAD']) {
            endpoint.branch = branch;
            const response = makeRes();
            await endpoint.callPush(makeReq(gitToken), response.res);
            expect(response.statusCode, branch).to.equal(400);
            expect(endpoint.pushed, branch).to.have.length(0);
        }
    });

    it('enforces scope isolation: gate tokens are rejected by agent-git, and git tokens are rejected by gate', async () => {
        const { endpoint, tokens, gitToken, gateToken } = createHarness();
        const response = makeRes();
        await endpoint.callPush(makeReq(gateToken), response.res);
        expect(response.statusCode).to.equal(403);
        expect(tokens.resolve(gitToken)).to.equal(undefined);
        expect(tokens.authorize(gitToken, 'preview').ok).to.equal(false);
        expect(tokens.authorize(gitToken, 'delegate').ok).to.equal(false);
    });

    it('refuses read-only turns, non-project checkouts, and missing GitHub sign-in', async () => {
        const readOnly = createHarness({ readOnly: true });
        const r1 = makeRes();
        await readOnly.endpoint.callPush(makeReq(readOnly.gitToken), r1.res);
        expect(r1.statusCode).to.equal(403);

        const nonProject = createHarness({ resolvedProject: undefined });
        const r2 = makeRes();
        await nonProject.endpoint.callPush(makeReq(nonProject.gitToken), r2.res);
        expect(r2.statusCode).to.equal(403);

        const noToken = createHarness({ ownerToken: undefined });
        const r3 = makeRes();
        await noToken.endpoint.callPush(makeReq(noToken.gitToken), r3.res);
        expect(r3.statusCode).to.equal(401);
    });

    it('pushes and creates a pull request in one call and links it to the conversation', async () => {
        const { endpoint, gitToken, linkedPrs, watches } = createHarness();
        const response = makeRes();
        await endpoint.callPr(makeReq(gitToken, { title: 'Add E2E test', body: 'Details', draft: true }), response.res);
        expect(response.statusCode).to.equal(200);
        expect(endpoint.pushed).to.have.length(1);
        expect(endpoint.prs).to.have.length(1);
        expect(endpoint.prs[0].input).to.deep.equal({
            owner: 'octo',
            repo: 'demo',
            title: 'Add E2E test',
            head: 'feat/demo',
            base: 'master',
            body: 'Details',
            draft: true,
        });
        expect(response.body).to.deep.equal({
            ok: true,
            owner: 'octo',
            repo: 'demo',
            branch: 'feat/demo',
            base: 'master',
            number: 42,
            url: 'https://github.com/octo/demo/pull/42',
            title: 'Add E2E test',
            draft: true,
        });
        expect(linkedPrs).to.have.length(1);
        expect(watches).to.have.length(1);
        expect(watches[0]).to.include({ mode: 'notify', state: 'watching', number: 42 });
    });

    it('falls back to the local clone\'s default branch when GitHub metadata is unavailable', async () => {
        const { endpoint, gitToken } = createHarness();
        endpoint.metaError = Object.assign(new Error('GitHub repository API failed (503)'), { status: 503 });
        endpoint.originHead = 'origin/develop';
        const fromOriginHead = makeRes();
        await endpoint.callPr(makeReq(gitToken, { title: 'T' }), fromOriginHead.res);
        expect(fromOriginHead.statusCode).to.equal(200);
        expect(endpoint.prs[0].input.base).to.equal('develop');

        endpoint.originHead = undefined;
        endpoint.localRefs.add('refs/remotes/origin/master');
        const fromRemoteBranch = makeRes();
        await endpoint.callPr(makeReq(gitToken, { title: 'T' }), fromRemoteBranch.res);
        expect(fromRemoteBranch.statusCode).to.equal(200);
        expect(endpoint.prs[1].input.base).to.equal('master');

        endpoint.localRefs.clear();
        const unknown = makeRes();
        await endpoint.callPr(makeReq(gitToken, { title: 'T' }), unknown.res);
        expect(unknown.statusCode).to.equal(400);
        expect(String((unknown.body as { error?: string }).error)).to.match(/default branch/);
    });

    it('reports an expired GitHub sign-in (repository metadata 401) instead of a missing default branch', async () => {
        const { endpoint, gitToken } = createHarness();
        endpoint.metaError = Object.assign(new Error('GitHub repository API failed (401)'), { status: 401 });
        const response = makeRes();
        await endpoint.callPr(makeReq(gitToken, { title: 'T' }), response.res);
        expect(response.statusCode).to.equal(401);
        expect(String((response.body as { error?: string }).error)).to.match(/Sign in with GitHub/);
        expect(endpoint.pushed).to.have.length(0);
    });

    describe('user route (Push & create PR)', () => {
        // The route resolves the posted root: on Windows '/repos/…' becomes 'D:\repos\…'.
        const root = path.resolve('/repos/users/alice/octo/demo');

        function userHarness(options: {
            readonly login?: string | undefined;
            readonly owned?: boolean;
            readonly resolvedProject?: QaapHostedProject | undefined;
            readonly conversationOwner?: string;
        } = {}): { endpoint: TestableAgentGitEndpoint; linkedPrs: unknown[]; denied: string[] } {
            const harness = 'resolvedProject' in options
                ? createHarness({ resolvedProject: options.resolvedProject })
                : createHarness();
            const denied: string[] = [];
            const login = 'login' in options ? options.login : 'alice';
            const store = (harness.endpoint as unknown as { store: Record<string, unknown> }).store;
            store.get = (id: string) => id === 'conv-1' ? { id, ownerLogin: options.conversationOwner ?? 'alice' } : undefined;
            Object.assign(harness.endpoint, {
                auth: {
                    authenticate: () => login
                        ? { kind: 'authenticated', userLogin: login, sessionId: 's1', session: { accessToken: 'gho_user_session_token', user: { login, provider: 'github' } } }
                        : { kind: 'unauthorized' },
                    resolveUserLogin: (ctx: { userLogin?: string }) => ctx.userLogin,
                    assertWorkspacePathOwned: (_req: Request, res: Response, target: string) => {
                        if (options.owned === false) {
                            denied.push(target);
                            res.status(403).json({ error: 'Forbidden' });
                            return false;
                        }
                        return true;
                    },
                },
            });
            return { endpoint: harness.endpoint, linkedPrs: harness.linkedPrs, denied };
        }

        function userReq(body: unknown): Request {
            return { body, header: () => undefined, headers: {} } as unknown as Request;
        }

        it('pushes the branch with the user\'s session token, opens a PR titled with the last commit and links it', async () => {
            const { endpoint, linkedPrs } = userHarness();
            const response = makeRes();
            await endpoint.callUserPr(userReq({ root, conversationId: 'conv-1' }), response.res);
            expect(response.statusCode).to.equal(200);
            expect(endpoint.pushed).to.have.length(1);
            expect(endpoint.pushed[0]).to.include({ token: 'gho_user_session_token', ref: 'refs/heads/feat/demo', force: false });
            expect(endpoint.prs).to.have.length(1);
            expect(endpoint.prs[0].input).to.deep.equal({
                owner: 'octo',
                repo: 'demo',
                title: 'Add the login page',
                head: 'feat/demo',
                base: 'master',
                body: 'Wires the form to the auth API.',
                draft: false,
            });
            expect(response.body).to.deep.equal({
                ok: true,
                owner: 'octo',
                repo: 'demo',
                branch: 'feat/demo',
                base: 'master',
                number: 42,
                url: 'https://github.com/octo/demo/pull/42',
                title: 'Add the login page',
            });
            expect(JSON.stringify(response.body)).to.not.include('gho_');
            expect(linkedPrs).to.deep.equal([{
                owner: 'octo', repo: 'demo', number: 42, branch: 'feat/demo', title: 'Add the login page', state: 'open', draft: false,
            }]);
        });

        it('refuses a root the user does not own, and an anonymous caller, without pushing', async () => {
            const notOwned = userHarness({ owned: false });
            const r1 = makeRes();
            await notOwned.endpoint.callUserPr(userReq({ root }), r1.res);
            expect(r1.statusCode).to.equal(403);
            expect(notOwned.denied).to.deep.equal([root]);
            expect(notOwned.endpoint.pushed).to.have.length(0);

            const anonymous = userHarness({ login: undefined });
            const r2 = makeRes();
            await anonymous.endpoint.callUserPr(userReq({ root }), r2.res);
            expect(r2.statusCode).to.equal(401);
            expect(anonymous.endpoint.pushed).to.have.length(0);
        });

        it('refuses to link a conversation of another user', async () => {
            const { endpoint } = userHarness({ conversationOwner: 'mallory' });
            const response = makeRes();
            await endpoint.callUserPr(userReq({ root, conversationId: 'conv-1' }), response.res);
            expect(response.statusCode).to.equal(403);
            expect(endpoint.pushed).to.have.length(0);
        });

        it('answers 422 with an actionable message for a project without a GitHub repository', async () => {
            const { endpoint } = userHarness({ resolvedProject: undefined });
            const response = makeRes();
            await endpoint.callUserPr(userReq({ root }), response.res);
            expect(response.statusCode).to.equal(422);
            expect(String((response.body as { error?: string }).error)).to.match(/not connected to a GitHub repository.*Publish it to GitHub/);
            expect(endpoint.pushed).to.have.length(0);
            expect(endpoint.prs).to.have.length(0);
        });

        it('answers 409 asking for a branch when the current branch is the default branch', async () => {
            const { endpoint } = userHarness();
            endpoint.defaultBranch = 'develop';
            endpoint.branch = 'develop';
            const response = makeRes();
            await endpoint.callUserPr(userReq({ root }), response.res);
            expect(response.statusCode).to.equal(409);
            expect(String((response.body as { error?: string }).error)).to.match(/default branch "develop".*Create Branch & Commit/);
            expect(endpoint.pushed).to.have.length(0);
        });

        it('returns the branch\'s open pull request when GitHub says one already exists', async () => {
            const { endpoint, linkedPrs } = userHarness();
            endpoint.createError = Object.assign(new Error('A pull request already exists for octo:feat/demo.'), { status: 422 });
            endpoint.headPulls = [{ number: 7, state: 'open' }];
            const response = makeRes();
            await endpoint.callUserPr(userReq({ root, conversationId: 'conv-1' }), response.res);
            expect(response.statusCode).to.equal(200);
            expect(response.body).to.include({ number: 7, url: 'https://github.com/octo/demo/pull/7', existing: true });
            expect(endpoint.pushed).to.have.length(1);
            expect(linkedPrs).to.have.length(1);
        });

        it('keeps the title and draft state of the pull request it pushes to', async () => {
            const { endpoint, linkedPrs } = userHarness();
            endpoint.createError = Object.assign(new Error('A pull request already exists for octo:feat/demo.'), { status: 422 });
            endpoint.headPulls = [{ number: 7, state: 'open' }];
            endpoint.taskPull = { ...endpoint.taskPull, title: 'First title', draft: true };
            const response = makeRes();
            await endpoint.callUserPr(userReq({ root, conversationId: 'conv-1' }), response.res);
            expect(response.body).to.include({ number: 7, title: 'First title' });
            expect(JSON.stringify(linkedPrs[0])).to.contain('"title":"First title"').and.to.contain('"draft":true');
        });

        it('opens a draft pull request only when the body asks for draft: true, and says so in the response', async () => {
            const { endpoint, linkedPrs } = userHarness();
            const response = makeRes();
            await endpoint.callUserPr(userReq({ root, conversationId: 'conv-1', draft: true }), response.res);
            expect(response.statusCode).to.equal(200);
            expect(endpoint.prs[0].input).to.include({ draft: true });
            expect(response.body).to.include({ number: 42, draft: true });
            expect(linkedPrs[0]).to.include({ draft: true });
        });

        it('treats a missing or non-boolean draft as a normal pull request', async () => {
            const { endpoint } = userHarness();
            const response = makeRes();
            await endpoint.callUserPr(userReq({ root, conversationId: 'conv-1', draft: 'true' }), response.res);
            expect(endpoint.prs[0].input).to.include({ draft: false });
            expect(response.body).to.not.have.property('draft');
        });

        describe('with the open task pull request of the conversation', () => {
            const taskHead = 'b'.repeat(40);

            function setTaskPullRequest(endpoint: TestableAgentGitEndpoint): void {
                const store = (endpoint as unknown as { store: Record<string, unknown> }).store;
                store.get = (id: string) => id === 'conv-1' ? {
                    id,
                    ownerLogin: 'alice',
                    taskPullRequest: {
                        owner: 'octo', repo: 'demo', number: 7, branch: 'qaap/task/conv-1', baseBranch: 'main', headSha: taskHead,
                        state: 'open', updatedAt: 1,
                    },
                } : undefined;
            }

            it('returns that pull request, pushing nothing, when its head has the same tree as the checkout', async () => {
                const { endpoint } = userHarness();
                endpoint.trees.set(endpoint.sha, 'tree-same');
                endpoint.trees.set(taskHead, 'tree-same');
                setTaskPullRequest(endpoint);
                const response = makeRes();
                await endpoint.callUserPr(userReq({ root, conversationId: 'conv-1' }), response.res);
                expect(response.statusCode).to.equal(200);
                expect(response.body).to.deep.equal({
                    ok: true,
                    owner: 'octo',
                    repo: 'demo',
                    branch: 'qaap/task/conv-1',
                    base: 'main',
                    number: 7,
                    url: 'https://github.com/octo/demo/pull/7',
                    title: 'Task title',
                    existing: true,
                });
                expect(endpoint.pushed).to.have.length(0);
                expect(endpoint.prs).to.have.length(0);
            });

            it('publishes as before when GitHub has a newer head than the recorded one', async () => {
                const { endpoint } = userHarness();
                endpoint.trees.set(endpoint.sha, 'tree-same');
                endpoint.trees.set(taskHead, 'tree-same');
                endpoint.taskPull = { ...endpoint.taskPull, headSha: 'c'.repeat(40) };
                setTaskPullRequest(endpoint);
                const response = makeRes();
                await endpoint.callUserPr(userReq({ root, conversationId: 'conv-1' }), response.res);
                expect(endpoint.pushed).to.have.length(1);
                expect(response.body).to.not.have.property('existing');
            });

            it('pushes and opens a pull request as before when the task pull request has another tree', async () => {
                const { endpoint } = userHarness();
                endpoint.trees.set(endpoint.sha, 'tree-mine');
                endpoint.trees.set(taskHead, 'tree-task');
                setTaskPullRequest(endpoint);
                const response = makeRes();
                await endpoint.callUserPr(userReq({ root, conversationId: 'conv-1' }), response.res);
                expect(response.statusCode).to.equal(200);
                expect(endpoint.pushed).to.have.length(1);
                expect(endpoint.prs).to.have.length(1);
                expect(response.body).to.include({ branch: 'feat/demo', number: 42 });
                expect(response.body).to.not.have.property('existing');
            });
        });

        it('rejects a missing root with 400 and a root that no longer exists with 410', async () => {
            const { endpoint } = userHarness();
            for (const body of [{}, { root: 'relative/path' }]) {
                const response = makeRes();
                await endpoint.callUserPr(userReq(body), response.res);
                expect(response.statusCode, JSON.stringify(body)).to.equal(400);
            }
            const gone = makeRes();
            await endpoint.callUserPr(userReq({ root: '/nope' }), gone.res);
            expect(gone.statusCode).to.equal(410);
            expect(String((gone.body as { error?: string }).error)).to.match(/no longer exists/);
        });

        it('does not reuse a closed or merged pull request of the branch: the creation error is reported', async () => {
            for (const state of ['closed', 'merged']) {
                const { endpoint, linkedPrs } = userHarness();
                endpoint.createError = Object.assign(new Error('Validation Failed: no commits between main and feat/demo'), { status: 422 });
                endpoint.headPulls = [{ number: 3, state }];
                const response = makeRes();
                await endpoint.callUserPr(userReq({ root, conversationId: 'conv-1' }), response.res);
                expect(response.statusCode, state).to.equal(422);
                expect(String((response.body as { error?: string }).error), state).to.match(/GitHub refused the request: Validation Failed/);
                expect(linkedPrs, state).to.deep.equal([]);
            }
        });

        it('localizes every message the user route can answer with (theia/qaap/gitPushPr/…)', async () => {
            const keys: string[] = [];
            const localize = sinon.stub(nls, 'localize').callsFake((key: string) => {
                keys.push(key);
                return `«${key}»`;
            });
            try {
                const cases: Array<{ name: string; setup: () => { endpoint: TestableAgentGitEndpoint; body: unknown } }> = [
                    { name: 'anonymous', setup: () => ({ endpoint: userHarness({ login: undefined }).endpoint, body: { root } }) },
                    { name: 'no root', setup: () => ({ endpoint: userHarness().endpoint, body: {} }) },
                    { name: 'root gone', setup: () => ({ endpoint: userHarness().endpoint, body: { root: '/nope' } }) },
                    { name: 'other account', setup: () => ({ endpoint: userHarness({ conversationOwner: 'mallory' }).endpoint, body: { root, conversationId: 'conv-1' } }) },
                    { name: 'no GitHub project', setup: () => ({ endpoint: userHarness({ resolvedProject: undefined }).endpoint, body: { root } }) },
                    {
                        name: 'default branch', setup: () => {
                            const { endpoint } = userHarness();
                            endpoint.branch = 'master';
                            return { endpoint, body: { root } };
                        },
                    },
                    {
                        name: 'no commit', setup: () => {
                            const { endpoint } = userHarness();
                            endpoint.failRevParse = true;
                            return { endpoint, body: { root } };
                        },
                    },
                    {
                        name: 'GitHub refused', setup: () => {
                            const { endpoint } = userHarness();
                            endpoint.createError = Object.assign(new Error('Validation Failed'), { status: 422 });
                            return { endpoint, body: { root } };
                        },
                    },
                    {
                        name: 'GitHub session expired', setup: () => {
                            const { endpoint } = userHarness();
                            endpoint.createError = Object.assign(new Error('Bad credentials'), { status: 401 });
                            return { endpoint, body: { root } };
                        },
                    },
                    {
                        name: 'GitHub down', setup: () => {
                            const { endpoint } = userHarness();
                            endpoint.createError = Object.assign(new Error('GitHub API failed (500)'), { status: 500 });
                            return { endpoint, body: { root } };
                        },
                    },
                    {
                        name: 'not configured', setup: () => {
                            const { endpoint } = userHarness();
                            Object.assign(endpoint, { auth: undefined });
                            return { endpoint, body: { root } };
                        },
                    },
                ];
                for (const testCase of cases) {
                    const { endpoint, body } = testCase.setup();
                    const response = makeRes();
                    await endpoint.callUserPr(userReq(body), response.res);
                    expect(response.statusCode, testCase.name).to.be.at.least(400);
                    expect(String((response.body as { error?: string }).error), testCase.name).to.match(/^«theia\/qaap\/gitPushPr\/\w+»$/);
                }
                expect(keys.every(key => key.startsWith('theia/qaap/gitPushPr/'))).to.equal(true);
            } finally {
                localize.restore();
            }
        });
    });
});
