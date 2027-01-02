// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { execFileSync } from 'child_process';
import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Emitter } from '@theia/core/lib/common/event';
import type { QaapGitPreferences } from '@theia/qaap-shared-core/lib/common/qaap-git-preferences';
import type { QaapTaskPullRequest } from '@theia/qaap-shared-core/lib/common/qaap-task-pull-request';
import { GithubApiError, type QaapGithubPullRequestRecord } from '@theia/qaap-shared-core/lib/node/qaap-github-api';
import { QaapGithubOwnerTokenCache } from '@theia/qaap-shared-core/lib/node/qaap-github-owner-token-cache';
import type { QaapAgentConversation, QaapAgentConversationEvent, QaapConversationCheckpoint } from '../common/qaap-agent-conversation';
import type { QaapAgentTask } from '../common/qaap-agent-task';
import { QAAP_TASK_PR_ATTENTION_LABEL, QAAP_TASK_PR_EVIDENCE_START } from '../common/qaap-task-pull-request-body';
import { runGitAsync, runGitBufferAsync } from './qaap-agent-conversation-store-git';
import { recordTurnVerdict } from './qaap-agent-conversation-store-activity2';
import type { QaapTaskPullRequestRecordOptions } from './qaap-agent-conversation-store-task-pr';
import {
    isQaapOwnProjectFile,
    QaapTaskPullRequestService,
    type QaapTaskPullRequestDestination,
    type QaapTaskPullRequestGithub,
} from './qaap-task-pull-request-service';

const GIT_ENV = {
    ...process.env, GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'spec', GIT_AUTHOR_EMAIL: 'spec@qaap.local', GIT_COMMITTER_NAME: 'spec', GIT_COMMITTER_EMAIL: 'spec@qaap.local',
};

function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = GIT_ENV): string {
    return execFileSync('git', args, { cwd, env, encoding: 'utf8' });
}

let clock = 1_000;

/** The same snapshot the store takes: HEAD tree + `add -A` in a throwaway index, as a parentless commit. */
function snapshot(repo: string, id: string, messageId: string, kind?: 'pre-turn'): QaapConversationCheckpoint {
    const index = path.join(os.tmpdir(), `qaap-task-pr-spec-${process.pid}-${Date.now()}-${Math.random()}.index`);
    const env = { ...GIT_ENV, GIT_INDEX_FILE: index };
    try {
        git(repo, ['read-tree', 'HEAD'], env);
        git(repo, ['add', '-A'], env);
        const tree = git(repo, ['write-tree'], env).trim();
        const commit = git(repo, ['commit-tree', tree, '-m', `checkpoint ${id}`], env).trim();
        const ref = `refs/qaap/checkpoints/c1/${id}`;
        git(repo, ['update-ref', ref, commit]);
        return { id, messageId, label: id, commit, ref, capturedAt: clock++, ...(kind ? { kind } : {}) };
    } finally {
        fs.rmSync(index, { force: true });
    }
}

interface GithubCall {
    readonly method: keyof QaapTaskPullRequestGithub;
    readonly args: unknown[];
}

class FakeGithub implements QaapTaskPullRequestGithub {
    readonly calls: GithubCall[] = [];
    body = '';
    title = '';
    draft = false;
    /** What GitHub reports for the pull request now (merged or closed on GitHub, whatever the local state says). */
    observed: { state: 'open' | 'closed'; merged: boolean } = { state: 'open', merged: false };
    /** When set, reading the pull request fails with it (a transient GitHub failure). */
    getPullError: Error | undefined;
    /** When set, the next pull request creation fails with it (once). */
    createPullFailure: Error | undefined;

    async createPull(token: string, input: Parameters<QaapTaskPullRequestGithub['createPull']>[1]): Promise<QaapGithubPullRequestRecord> {
        this.calls.push({ method: 'createPull', args: [token, input] });
        if (this.createPullFailure) {
            const failure = this.createPullFailure;
            this.createPullFailure = undefined;
            throw failure;
        }
        this.body = input.body;
        this.title = input.title;
        this.draft = input.draft;
        return this.record();
    }
    async getPull(token: string, owner: string, repo: string, pullNumber: number): Promise<QaapGithubPullRequestRecord> {
        this.calls.push({ method: 'getPull', args: [token, owner, repo, pullNumber] });
        if (this.getPullError) {
            throw this.getPullError;
        }
        return this.record();
    }
    async updatePull(token: string, input: Parameters<QaapTaskPullRequestGithub['updatePull']>[1]): Promise<QaapGithubPullRequestRecord> {
        this.calls.push({ method: 'updatePull', args: [token, input] });
        this.body = input.body;
        this.title = input.title;
        return this.record();
    }
    async addLabel(token: string, owner: string, repo: string, pullNumber: number, label: string): Promise<void> {
        this.calls.push({ method: 'addLabel', args: [token, owner, repo, pullNumber, label] });
    }
    async removeLabel(token: string, owner: string, repo: string, pullNumber: number, label: string): Promise<void> {
        this.calls.push({ method: 'removeLabel', args: [token, owner, repo, pullNumber, label] });
    }
    async setDraft(token: string, nodeId: string, draft: boolean): Promise<void> {
        this.calls.push({ method: 'setDraft', args: [token, nodeId, draft] });
        this.draft = draft;
    }
    privateRepo = true;
    async isPrivate(): Promise<boolean> {
        return this.privateRepo;
    }
    protected record(): QaapGithubPullRequestRecord {
        return {
            number: 7, url: 'https://github.com/acme/demo/pull/7', nodeId: 'PR_node', authorLogin: 'octo-desk', title: this.title, body: this.body, draft: this.draft,
            state: this.observed.state, merged: this.observed.merged,
        };
    }
    methods(): string[] {
        return this.calls.map(call => call.method);
    }
}

interface FakeStore {
    conv: QaapAgentConversation;
    tasks: QaapAgentTask[];
    readonly records: { pr: QaapTaskPullRequest; options?: QaapTaskPullRequestRecordOptions }[];
    readonly emitter: Emitter<QaapAgentConversationEvent>;
}

class FakeConsents {
    readonly allowed = new Set<string>(['octo:acme/demo']);
    allowTask(login: string, owner: string, repo: string, id: string): void {
        this.allowed.add(`${id}:${login}:${owner}/${repo}`);
    }
    isAllowed(login: string, owner: string, repo: string, id?: string): boolean {
        return this.allowed.has(`${login}:${owner}/${repo}`) || this.allowed.has(`${id}:${login}:${owner}/${repo}`);
    }
    allow(login: string, owner: string, repo: string): void {
        this.allowed.add(`${login}:${owner}/${repo}`);
    }
}

class SpecTaskPullRequestService extends QaapTaskPullRequestService {
    token: string | undefined = 'gho_spec';
    readonly fakeConsents = new FakeConsents();
    readonly tokenCache = new QaapGithubOwnerTokenCache();
    constructor(readonly fake: FakeStore, readonly fakeGithub: FakeGithub, readonly remote: string) {
        super();
        this.github = fakeGithub;
        Object.assign(this, {
            consents: this.fakeConsents,
            ownerTokens: this.tokenCache,
            store: {
                update: (id: string, patch: { taskPullRequestEnabled?: boolean; taskPullRequestAutofix?: boolean }) => {
                    fake.conv = patch.taskPullRequestAutofix !== undefined
                        ? { ...fake.conv, taskPullRequestAutofix: patch.taskPullRequestAutofix }
                        : { ...fake.conv, taskPullRequestEnabled: patch.taskPullRequestEnabled ? undefined : false };
                    return fake.conv;
                },
                get: (id: string) => id === fake.conv.id ? fake.conv : undefined,
                conversations: { values: () => [fake.conv] },
                onDidChange: fake.emitter.event,
                getActiveTaskIdsForConversation: () => [],
                taskRunner: { list: () => fake.tasks },
                runSerializedGit: <T>(_cwd: string, job: () => Promise<T>) => job(),
                mutatingGit: (cwd: string, args: string[], env?: NodeJS.ProcessEnv, _timeoutMs?: number, input?: string | Buffer) =>
                    runGitAsync('git', args, { cwd, env: { ...GIT_ENV, ...env }, timeoutMs: 30_000, ...(input !== undefined ? { input } : {}) }),
                mutatingGitBuffer: (cwd: string, args: string[], _timeoutMs?: number, env?: NodeJS.ProcessEnv) =>
                    runGitBufferAsync('git', args, { cwd, env: { ...GIT_ENV, ...env }, timeoutMs: 30_000 }),
                recordTaskPullRequest: (id: string, pr: QaapTaskPullRequest, options?: QaapTaskPullRequestRecordOptions) => {
                    fake.records.push({ pr, options });
                    fake.conv = { ...fake.conv, taskPullRequest: pr };
                    return fake.conv;
                },
            },
        });
    }
    initForTest(): void {
        this.init();
    }
    /** When set, the push of the branch head fails with this message. */
    pushFailure: string | undefined;
    protected override resolveToken(): string | undefined {
        return this.token;
    }
    override resolveOwnerToken(): string | undefined {
        return this.token;
    }
    protected override async pushCommit(destination: QaapTaskPullRequestDestination, token: string, sha: string, ref: string, cwd: string, force = false): Promise<void> {
        if (this.pushFailure) {
            throw new Error(this.pushFailure);
        }
        return super.pushCommit(destination, token, sha, ref, cwd, force);
    }
    protected override async resolveDestination(): Promise<QaapTaskPullRequestDestination | undefined> {
        return { owner: 'acme', repo: 'demo', localRemote: this.remote };
    }
}

describe('QaapTaskPullRequestService', function (): void {
    // Real git per test: generous for loaded CI hosts.
    this.timeout(90_000);

    let work: string;
    let remote: string;
    let repo: string;
    let fake: FakeStore;
    let github: FakeGithub;
    let service: SpecTaskPullRequestService;

    function turn(userId: string, taskId: string, edit: () => void): void {
        const pre = snapshot(repo, `${userId}-pre`, userId, 'pre-turn');
        edit();
        const post = snapshot(repo, `${userId}-post`, userId);
        fake.conv = {
            ...fake.conv,
            messages: [
                ...fake.conv.messages,
                { id: userId, role: 'user', content: `do ${userId}`, createdAt: Date.now(), taskId },
                { id: `${userId}-reply`, role: 'agent', content: `finished ${userId}`, createdAt: Date.now(), runUserMessageId: userId },
            ],
            checkpoints: [...(fake.conv.checkpoints ?? []), pre, post],
        };
    }

    function task(id: string, overrides: Partial<QaapAgentTask> = {}): QaapAgentTask {
        return {
            id, cwd: repo, command: 'qaiq', state: 'completed', createdAt: 0, agentId: 'qaiq',
            verification: { status: 'passed', command: 'npm test', attempts: 0 },
            review: { status: 'passed', reason: 'ok', agentId: 'claude' },
            ...overrides,
        } as QaapAgentTask;
    }

    function branchFiles(): string[] {
        return git(remote, ['ls-tree', '-r', '--name-only', 'refs/heads/qaap/task/c1']).trim().split('\n');
    }

    let savedRetryDelays: string | undefined;

    function headCommit(ref = 'refs/heads/qaap/task/c1'): string {
        return git(remote, ['rev-parse', ref]).trim();
    }

    before(() => {
        savedRetryDelays = process.env.QAAP_TASK_PR_RETRY_DELAYS_MS;
        process.env.QAAP_TASK_PR_RETRY_DELAYS_MS = '0,0,0';
    });

    after(() => {
        if (savedRetryDelays === undefined) {
            delete process.env.QAAP_TASK_PR_RETRY_DELAYS_MS;
        } else {
            process.env.QAAP_TASK_PR_RETRY_DELAYS_MS = savedRetryDelays;
        }
    });

    beforeEach(() => {
        work = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-task-pr-spec-'));
        remote = path.join(work, 'acme', 'demo.git');
        fs.mkdirSync(remote, { recursive: true });
        git(remote, ['init', '--bare', '-q', '-b', 'main']);
        const seed = path.join(work, 'seed');
        fs.mkdirSync(seed);
        git(seed, ['init', '-q', '-b', 'main']);
        fs.writeFileSync(path.join(seed, 'README.md'), 'hello\n');
        git(seed, ['add', '-A']);
        git(seed, ['commit', '-qm', 'init']);
        git(seed, ['push', '-q', remote, 'main']);
        repo = path.join(work, 'repo');
        git(work, ['clone', '-q', remote, repo]);
        fake = {
            conv: { id: 'c1', cwd: repo, agentId: 'qaiq', title: 'Add feature', status: 'idle', createdAt: 0, updatedAt: 0, messages: [], ownerLogin: 'octo' },
            tasks: [],
            records: [],
            emitter: new Emitter<QaapAgentConversationEvent>(),
        };
        github = new FakeGithub();
        service = new SpecTaskPullRequestService(fake, github, remote);
    });

    afterEach(() => {
        fs.rmSync(work, { recursive: true, force: true });
    });

    it('opens a ready PR from the turn checkpoints, leaving pre-existing dirty files out', async () => {
        // The user's own uncommitted work, there before the agent turn started.
        fs.writeFileSync(path.join(repo, 'README.md'), 'hello\nlocal edit\n');
        fs.writeFileSync(path.join(repo, 'scratch.txt'), 'mine\n');
        turn('u1', 't1', () => fs.writeFileSync(path.join(repo, 'feature.ts'), 'export const x = 1;\n'));
        fake.tasks = [task('t1')];

        await service.sync('c1');

        expect(branchFiles()).to.deep.equal(['README.md', 'feature.ts']);
        expect(git(remote, ['show', 'refs/heads/qaap/task/c1:README.md'])).to.equal('hello\n');
        expect(github.methods()).to.deep.equal(['createPull']);
        const input = github.calls[0].args[1] as { draft: boolean; head: string; base: string; title: string; body: string };
        expect(input).to.include({ draft: false, head: 'qaap/task/c1', base: 'main', title: 'Add feature' });
        expect(input.body).to.contain(QAAP_TASK_PR_EVIDENCE_START);
        expect(input.body).to.contain('### Checks');
        expect(input.body).to.contain('### Reviewer verdict');
        expect(input.body).to.contain('feature.ts');
        const recorded = fake.records.at(-1)!;
        expect(recorded.pr).to.include({ number: 7, state: 'open', branch: 'qaap/task/c1', lastUserMessageId: 'u1' });
        expect(recorded.options?.linkedPullRequest).to.include({ owner: 'acme', repo: 'demo', number: 7 });

        // Quiet again with nothing new: no GitHub traffic, no write.
        const writesAfterOpen = fake.records.length;
        await service.sync('c1');
        expect(github.methods()).to.deep.equal(['createPull']);
        expect(fake.records).to.have.length(writesAfterOpen);
    });

    it('records the GitHub login that opened the pull request on the task pull request', async () => {
        turn('u1', 't1', () => fs.writeFileSync(path.join(repo, 'feature.ts'), 'export const x = 1;\n'));
        fake.tasks = [task('t1')];

        await service.sync('c1');

        expect(github.methods()).to.deep.equal(['createPull']);
        expect(fake.records.at(-1)!.pr.authorLogin).to.equal('octo-desk');
    });

    it('opens a red turn as a labelled draft with the attention prefix', async () => {
        turn('u1', 't1', () => fs.writeFileSync(path.join(repo, 'feature.ts'), 'broken(\n'));
        fake.tasks = [task('t1', {
            state: 'completed_with_warnings',
            verification: { status: 'failed', command: 'npm run build', attempts: 2, summary: 'error TS1005' },
        })];

        await service.sync('c1');

        expect(github.methods()).to.deep.equal(['createPull', 'addLabel']);
        const input = github.calls[0].args[1] as { draft: boolean; title: string; body: string };
        expect(input.draft).to.equal(true);
        expect(input.title).to.equal('[needs attention] Add feature');
        expect(input.body).to.contain('error TS1005');
        expect(github.calls.find(call => call.method === 'addLabel')?.args[4]).to.equal(QAAP_TASK_PR_ATTENTION_LABEL);
        expect(fake.records.at(-1)!.pr.state).to.equal('draft-needs-attention');
    });

    it('turns the PR into a labelled draft when its autofix loop stopped, without pushing anything new', async () => {
        turn('u1', 't1', () => fs.writeFileSync(path.join(repo, 'feature.ts'), 'export const x = 1;\n'));
        fake.tasks = [task('t1')];
        await service.sync('c1');
        const head = headCommit();
        fake.conv = {
            ...fake.conv,
            pullRequestWatch: {
                owner: 'acme', repo: 'demo', number: 7, startedAt: 1, startedBy: 'task-pr', state: 'watching', mode: 'autofix',
                lastSeen: { reviewIds: [], commentIds: [] },
                autofix: { state: 'needs-you', stopReason: 'max-attempts', attempts: 3, lifetimeAttempts: 3, maxAttempts: 3, stoppedAt: 5 },
            },
        };
        expect(service.isSettled('c1')).to.equal(true);
        const savedFlag = process.env.QAAP_PR_AUTOFIX;
        process.env.QAAP_PR_AUTOFIX = '1';
        try {
            await service.sync('c1');
        } finally {
            if (savedFlag === undefined) {
                delete process.env.QAAP_PR_AUTOFIX;
            } else {
                process.env.QAAP_PR_AUTOFIX = savedFlag;
            }
        }

        expect(headCommit()).to.equal(head);
        expect(github.methods()).to.include('addLabel');
        const update = github.calls.find(call => call.method === 'updatePull')!.args[1] as { title: string; body: string };
        expect(update.title).to.equal('[needs attention] Add feature');
        expect(update.body).to.contain('Qaap tried to fix this pull request 3 times in a row and stopped.');
        expect(fake.records.at(-1)!.pr.state).to.equal('draft-needs-attention');
    });

    it('pushes the next turn to the same branch and patches the body, keeping human text', async () => {
        turn('u1', 't1', () => fs.writeFileSync(path.join(repo, 'feature.ts'), 'export const x = 1;\n'));
        fake.tasks = [task('t1')];
        await service.sync('c1');
        const firstHead = fake.conv.taskPullRequest!.headSha!;
        github.body = `Human intro\n\n${github.body}`;

        turn('u2', 't2', () => fs.writeFileSync(path.join(repo, 'feature.ts'), 'export const x = 2;\n'));
        fake.tasks = [task('t1'), task('t2')];
        await service.sync('c1');

        // Two reads: GitHub's state is checked before the turn is published (observation), then the body is patched.
        expect(github.methods()).to.deep.equal(['createPull', 'getPull', 'getPull', 'updatePull']);
        const head = git(remote, ['rev-parse', 'refs/heads/qaap/task/c1']).trim();
        expect(git(remote, ['rev-parse', `${head}^`]).trim()).to.equal(firstHead);
        expect(git(remote, ['show', `${head}:feature.ts`])).to.equal('export const x = 2;\n');
        const patch = github.calls.find(call => call.method === 'updatePull')!.args[1] as { number: number; body: string };
        expect(patch.number).to.equal(7);
        expect(patch.body.startsWith('Human intro')).to.equal(true);
        expect(patch.body.split(QAAP_TASK_PR_EVIDENCE_START)).to.have.length(2);
        expect(fake.records.at(-1)!.pr).to.include({ headSha: head, lastUserMessageId: 'u2' });
    });

    it('is called what the agent says it does, keeps the title a person gives it, and the checks of the turn that made the change', async () => {
        const prompt = '@codex lead: I want to know what to improve';
        const verdict = (files: number, extra = {}): object => ({ taskState: 'completed', settledAt: 1, closingReport: { state: 'completed', headline: '', details: [], diff: { files, added: 0, removed: 0 } }, ...extra });
        const settle = (index: number, turnVerdict: object, said: string): void => {
            const messages = fake.conv.messages.map((message, at) => at === index ? { ...message, content: prompt, turnVerdict: turnVerdict as QaapAgentConversation['messages'][number]['turnVerdict'] } : message);
            messages.splice(index + 1, 0, { id: `a${index}`, role: 'agent', content: said, createdAt: 1, runUserMessageId: messages[index].id } as never);
            fake.conv = { ...fake.conv, title: prompt, messages };
        };
        turn('u1', 't1', () => fs.writeFileSync(path.join(repo, 'feature.ts'), 'export const x = 1;\n'));
        settle(0, verdict(1, { verification: { status: 'passed', command: 'npm test', attempts: 0 } }), 'Done.\n@@QAAP:PR@@ Keep the draft of a blocked send || It was lost.');
        await service.sync('c1');
        expect(github.title).to.equal('Keep the draft of a blocked send');
        expect(git(remote, ['log', '-1', '--format=%s', 'refs/heads/qaap/task/c1']).trim()).to.equal('Qaap task: Keep the draft of a blocked send');

        github.title = 'Mine';
        for (const [index, id] of [[2, 'u2'], [4, 'u3']] as const) {
            turn(id, `t-${id}`, () => fs.writeFileSync(path.join(repo, 'feature.ts'), `export const x = '${id}';\n`));
            settle(index, verdict(0), 'Nothing else.\n@@QAAP:PR@@ Another title || x');
            await service.sync('c1');
            expect(github.title).to.equal('Mine');
        }
        expect(github.body).to.contain('Passed: `npm test`');
    });

    it('asks the owner to sign in again when there is no token, once, without pushing', async () => {
        service.token = undefined;
        turn('u1', 't1', () => fs.writeFileSync(path.join(repo, 'feature.ts'), 'export const x = 1;\n'));
        fake.tasks = [task('t1')];

        await service.sync('c1');
        await service.sync('c1');

        expect(github.calls).to.deep.equal([]);
        expect(git(remote, ['for-each-ref', 'refs/heads/qaap'])).to.equal('');
        expect(fake.records).to.have.length(1);
        expect(fake.records[0].pr).to.include({ state: 'needs-sign-in', lastError: 'no GitHub token: sign in again' });
        expect(fake.records[0].options?.traceNote).to.equal('no GitHub token: sign in again');
    });

    it('re-syncs a needs-sign-in task PR once a token is available, and makes no GitHub call while none is', async () => {
        const savedDebounce = process.env.QAAP_TASK_PR_DEBOUNCE_MS;
        process.env.QAAP_TASK_PR_DEBOUNCE_MS = '0';
        const settle = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 50));
        try {
            service.token = undefined;
            turn('u1', 't1', () => fs.writeFileSync(path.join(repo, 'feature.ts'), 'export const x = 1;\n'));
            fake.tasks = [task('t1')];
            await service.sync('c1');
            expect(fake.records.at(-1)!.pr.state).to.equal('needs-sign-in');
            const recordsBefore = fake.records.length;

            await service.retryNeedsSignIn();
            await settle();
            expect(github.calls).to.deep.equal([]);
            expect(fake.records).to.have.length(recordsBefore);

            service.token = 'gho_spec';
            await service.retryNeedsSignIn();
            // The re-sync runs real git after the zero-delay timer: poll until its PR request lands (bounded).
            for (let attempt = 0; attempt < 400 && !github.methods().includes('createPull'); attempt++) {
                await settle();
            }
            expect(github.methods()).to.include('createPull');
            expect(fake.records.at(-1)!.pr).to.include({ state: 'open', number: 7 });
        } finally {
            if (savedDebounce === undefined) {
                delete process.env.QAAP_TASK_PR_DEBOUNCE_MS;
            } else {
                process.env.QAAP_TASK_PR_DEBOUNCE_MS = savedDebounce;
            }
        }
    });

    it('starts a fresh branch and PR for a change after its PR was merged, and never pushes to the merged branch', async () => {
        turn('u1', 't1', () => fs.writeFileSync(path.join(repo, 'feature.ts'), 'export const x = 1;\n'));
        fake.tasks = [task('t1')];
        await service.sync('c1');
        const mergedHead = headCommit();

        service.recordFinishedPullRequest('c1', { owner: 'acme', repo: 'demo', number: 99 }, 'merged');
        expect(fake.records.at(-1)!.pr.state).to.equal('open');
        service.recordFinishedPullRequest('c1', { owner: 'acme', repo: 'demo', number: 7 }, 'merged');
        expect(fake.records.at(-1)!.pr.state).to.equal('merged');

        turn('u2', 't2', () => fs.writeFileSync(path.join(repo, 'feature2.ts'), 'export const y = 2;\n'));
        fake.tasks = [task('t1'), task('t2')];
        await service.sync('c1');

        expect(headCommit()).to.equal(mergedHead);
        expect(git(remote, ['show', 'refs/heads/qaap/task/c1-2:feature2.ts'])).to.equal('export const y = 2;\n');
        const createCalls = github.calls.filter(call => call.method === 'createPull');
        expect(createCalls).to.have.length(2);
        expect((createCalls.at(-1)!.args[1] as { head: string }).head).to.equal('qaap/task/c1-2');
        expect(github.methods()).to.not.include('updatePull');
        expect(fake.records.at(-1)!.pr).to.include({ branch: 'qaap/task/c1-2', state: 'open' });
    });

    /** Moves the remote base (`main`) on from another clone, as merging the previous PR would; this checkout keeps its old origin ref. */
    function advanceRemoteBase(file: string, content: string): string {
        const other = path.join(work, `other-${randomUUID()}`);
        git(work, ['clone', '-q', remote, other]);
        fs.writeFileSync(path.join(other, file), content);
        git(other, ['add', '-A']);
        git(other, ['commit', '-qm', `merged ${file}`]);
        git(other, ['push', '-q', 'origin', 'main']);
        return git(remote, ['rev-parse', 'refs/heads/main']).trim();
    }

    it('cuts the branch after a merged pull request from the base\'s current remote head, and says it follows that PR', async () => {
        turn('u1', 't1', () => fs.writeFileSync(path.join(repo, 'feature.ts'), 'export const x = 1;\n'));
        fake.tasks = [task('t1')];
        await service.sync('c1');
        const initialBase = git(remote, ['rev-parse', 'refs/heads/main']).trim();

        const mainHead = advanceRemoteBase('team.html', '<h1>team</h1>\n');
        expect(mainHead).to.not.equal(initialBase);
        service.recordFinishedPullRequest('c1', { owner: 'acme', repo: 'demo', number: 7 }, 'merged');

        turn('u2', 't2', () => fs.writeFileSync(path.join(repo, 'feature2.ts'), 'export const y = 2;\n'));
        fake.tasks = [task('t1'), task('t2')];
        await service.sync('c1');

        const head = headCommit('refs/heads/qaap/task/c1-2');
        expect(git(remote, ['rev-parse', `${head}^`]).trim()).to.equal(mainHead);
        expect(git(remote, ['show', `${head}:team.html`])).to.equal('<h1>team</h1>\n');
        expect(fake.records.at(-1)!.pr).to.include({ branch: 'qaap/task/c1-2', baseSha: mainHead });
        expect(github.body).to.include('Follows #7, which was merged.');
        expect(github.body).to.not.include('someone else pushed');
    });

    it('reads the task PR from GitHub before writing: merged there while still open locally, the next turn never touches it', async () => {
        turn('u1', 't1', () => fs.writeFileSync(path.join(repo, 'feature.ts'), 'export const x = 1;\n'));
        fake.tasks = [task('t1')];
        await service.sync('c1');
        const firstHead = headCommit();
        const mainHead = advanceRemoteBase('team.html', '<h1>team</h1>\n');

        // Merged on GitHub; the watch has not polled yet, so the local record still says "open".
        github.observed = { state: 'closed', merged: true };
        expect(fake.records.at(-1)!.pr.state).to.equal('open');
        github.calls.splice(0);

        turn('u2', 't2', () => fs.writeFileSync(path.join(repo, 'feature2.ts'), 'export const y = 2;\n'));
        fake.tasks = [task('t1'), task('t2')];
        await service.sync('c1');

        // No label, draft, body or push reaches the merged PR (the old branch stays where it was).
        const writes = github.calls.filter(call => ['updatePull', 'addLabel', 'removeLabel', 'setDraft'].includes(call.method));
        expect(writes).to.deep.equal([]);
        expect(headCommit()).to.equal(firstHead);
        // The change goes to a new branch, cut from the base as it is now, and says it follows the merged PR.
        const head = headCommit('refs/heads/qaap/task/c1-2');
        expect(git(remote, ['rev-parse', `${head}^`]).trim()).to.equal(mainHead);
        expect(fake.records.some(record => record.pr.branch === 'qaap/task/c1' && record.pr.state === 'merged')).to.equal(true);
        expect(fake.records.at(-1)!.pr).to.include({ branch: 'qaap/task/c1-2', state: 'open' });
        expect(github.body).to.include('Follows #7, which was merged.');
    });

    it('a successor PR that fails to open is not the finished predecessor: the next sync opens it with the pushed turns', async () => {
        turn('u1', 't1', () => fs.writeFileSync(path.join(repo, 'feature.ts'), 'export const x = 1;\n'));
        fake.tasks = [task('t1')];
        await service.sync('c1');

        github.observed = { state: 'closed', merged: true };
        turn('u2', 't2', () => fs.writeFileSync(path.join(repo, 'feature2.ts'), 'export const y = 2;\n'));
        fake.tasks = [task('t1'), task('t2')];
        github.createPullFailure = new GithubApiError('Validation Failed', 422);
        await service.sync('c1');

        // The successor's push went through, its PR did not: the record must not adopt the predecessor's number.
        const failed = fake.records.at(-1)!.pr;
        expect(failed).to.include({ branch: 'qaap/task/c1-2' });
        expect(failed.number).to.equal(undefined);
        expect(failed.lastError).to.be.a('string');

        // The next sync opens the successor with the turn that was pushed.
        github.observed = { state: 'open', merged: false };
        await service.sync('c1');
        const head = headCommit('refs/heads/qaap/task/c1-2');
        expect(git(remote, ['show', `${head}:feature2.ts`])).to.equal('export const y = 2;\n');
        const created = github.calls.filter(call => call.method === 'createPull').at(-1)!.args[1] as { head: string };
        expect(created.head).to.equal('qaap/task/c1-2');
        expect(fake.records.at(-1)!.pr).to.include({ branch: 'qaap/task/c1-2', state: 'open' });
        expect(fake.records.at(-1)!.pr.lastError).to.equal(undefined);
    });

    it('falls back to the previous base, with a transcript note, when the turns do not apply cleanly to the current base', async () => {
        turn('u1', 't1', () => fs.writeFileSync(path.join(repo, 'feature.ts'), 'export const x = 1;\n'));
        fake.tasks = [task('t1')];
        await service.sync('c1');
        const initialBase = git(remote, ['rev-parse', 'refs/heads/main']).trim();

        // The base gained a different feature2.ts: the new turn's file collides with it.
        advanceRemoteBase('feature2.ts', 'export const other = 3;\n');
        service.recordFinishedPullRequest('c1', { owner: 'acme', repo: 'demo', number: 7 }, 'closed');

        turn('u2', 't2', () => fs.writeFileSync(path.join(repo, 'feature2.ts'), 'export const y = 2;\n'));
        fake.tasks = [task('t1'), task('t2')];
        await service.sync('c1');

        const head = headCommit('refs/heads/qaap/task/c1-2');
        expect(git(remote, ['rev-parse', `${head}^`]).trim()).to.equal(initialBase);
        const last = fake.records.at(-1)!;
        expect(last.pr.state).to.equal('open');
        expect(last.options).to.include({ traceNotice: true });
        expect(last.options?.traceNote).to.be.a('string');
        expect(github.body).to.include('Follows #7, which was closed.');
    });

    it('does nothing while the conversation is still busy or in plan mode', async () => {
        turn('u1', 't1', () => fs.writeFileSync(path.join(repo, 'feature.ts'), 'export const x = 1;\n'));
        fake.tasks = [task('t1')];
        fake.conv = { ...fake.conv, status: 'streaming' };
        await service.sync('c1');
        fake.conv = { ...fake.conv, status: 'idle', interactionModeId: 'plan' };
        await service.sync('c1');
        expect(github.calls).to.deep.equal([]);
    });

    it('opens no pull request for a conversation whose lease is held by the other side (it moved to the cloud)', async () => {
        turn('u1', 't1', () => fs.writeFileSync(path.join(repo, 'feature.ts'), 'export const x = 1;\n'));
        fake.tasks = [task('t1')];
        // The local side must not open a PR from a stale copy: the cloud now holds the conversation.
        fake.conv = { ...fake.conv, handoff: { state: 'cloud', epoch: 2 } };
        await service.sync('c1');
        expect(github.calls).to.deep.equal([]);
        expect(fake.conv.taskPullRequest).to.equal(undefined);
    });

    it('records a failure on the conversation instead of swallowing it', async () => {
        turn('u1', 't1', () => fs.writeFileSync(path.join(repo, 'feature.ts'), 'export const x = 1;\n'));
        fake.tasks = [task('t1')];
        github.createPull = async () => {
            throw new Error('Bad credentials');
        };
        await service.sync('c1');
        const recorded = fake.records.at(-1)!;
        expect(recorded.pr.lastError).to.equal('Bad credentials');
        expect(recorded.options?.traceNote).to.contain('Bad credentials');
        // The same failure again is not re-announced.
        await service.sync('c1');
        expect(fake.records).to.have.length(1);
    });

    it('keeps a turn whose push failed for the next sync, instead of reporting it as no change', async () => {
        const outcomes: string[] = [];
        service.onDidSync(outcome => outcomes.push(outcome.outcome));
        turn('u1', 't1', () => fs.writeFileSync(path.join(repo, 'feature.ts'), 'export const x = 1;\n'));
        fake.tasks = [task('t1')];
        service.pushFailure = 'scratch directory is not private';

        await service.sync('c1');
        expect(fake.conv.taskPullRequest?.lastError).to.equal('scratch directory is not private');
        expect(fake.conv.taskPullRequest?.lastUserMessageId).to.equal(undefined);
        expect(github.methods()).to.deep.equal([]);
        // The same failure again: nothing re-announced, and still no "no changes".
        await service.sync('c1');
        expect(fake.records).to.have.length(1);
        expect(outcomes).to.deep.equal([]);

        service.pushFailure = undefined;
        await service.sync('c1');
        expect(branchFiles()).to.deep.equal(['README.md', 'feature.ts']);
        expect(github.methods()).to.deep.equal(['createPull']);
        expect(fake.conv.taskPullRequest).to.include({ number: 7, lastUserMessageId: 'u1' });
        expect(fake.conv.taskPullRequest?.lastError).to.equal(undefined);
    });

    it('treats a credential GitHub rejects on push as sign-in: forgets the token, then publishes the same turns after sign-in', async () => {
        service.tokenCache.remember('octo', 'gho_spec');
        turn('u1', 't1', () => fs.writeFileSync(path.join(repo, 'feature.ts'), 'export const x = 1;\n'));
        fake.tasks = [task('t1')];
        service.pushFailure = 'remote: Invalid username or token. Password authentication is not supported for Git operations.\n'
            + 'fatal: Authentication failed for \'https://github.com/acme/demo.git/\'';

        await service.sync('c1');
        expect(fake.conv.taskPullRequest).to.include({ state: 'needs-sign-in', lastError: 'no GitHub token: sign in again' });
        // The turn never reached the branch: it is not recorded as proposed, so the sign-in can publish it.
        expect(fake.conv.taskPullRequest?.lastUserMessageId).to.equal(undefined);
        expect(service.tokenCache.get('octo')).to.equal(undefined);
        expect(github.methods()).to.deep.equal([]);

        service.pushFailure = undefined;
        service.token = 'gho_spec';
        await service.sync('c1');
        expect(branchFiles()).to.deep.equal(['README.md', 'feature.ts']);
        expect(github.methods()).to.deep.equal(['createPull']);
        expect(fake.conv.taskPullRequest).to.include({ number: 7, state: 'open', lastUserMessageId: 'u1' });
        expect(fake.conv.taskPullRequest?.lastError).to.equal(undefined);
    });

    for (const refusal of [
        'remote: Permission to acme/demo.git denied to octo.\nfatal: Could not read from remote repository.',
        'remote: Resource not accessible by integration',
    ]) {
        it(`does not treat a 403 push refusal as a sign-in ("${refusal.split('\n')[0]}"): the refusal stays on the task`, async () => {
            service.tokenCache.remember('octo', 'gho_spec');
            service.pushFailure = refusal;
            turn('u1', 't1', () => fs.writeFileSync(path.join(repo, 'feature.ts'), 'export const x = 1;\n'));
            fake.tasks = [task('t1')];

            await service.sync('c1');
            expect(fake.conv.taskPullRequest?.state).to.not.equal('needs-sign-in');
            expect(fake.conv.taskPullRequest?.lastError).to.equal(refusal.replace(/\s+/g, ' '));
            expect(service.tokenCache.get('octo')).to.equal('gho_spec');
            expect(github.methods()).to.deep.equal([]);
        });
    }

    it('keeps a draft the user made on GitHub on a green turn, and never marks it ready', async () => {
        turn('u1', 't1', () => fs.writeFileSync(path.join(repo, 'feature.ts'), 'export const x = 1;\n'));
        fake.tasks = [task('t1')];
        await service.sync('c1');
        expect(github.draft).to.equal(false);

        // The user converts the pull request to a draft on GitHub.
        github.draft = true;
        turn('u2', 't2', () => fs.writeFileSync(path.join(repo, 'feature.ts'), 'export const x = 2;\n'));
        fake.tasks = [task('t1'), task('t2')];
        await service.sync('c1');

        expect(github.methods()).to.not.include('setDraft');
        expect(github.draft).to.equal(true);
        expect(fake.records.at(-1)!.options?.linkedPullRequest).to.include({ number: 7, draft: true });
    });

    it('makes a red pull request a draft and ready again on the next green turn, recording the state GitHub has', async () => {
        turn('u1', 't1', () => fs.writeFileSync(path.join(repo, 'feature.ts'), 'broken(\n'));
        fake.tasks = [redTask('t1')];
        await service.sync('c1');
        expect(github.draft).to.equal(true);
        expect(fake.records.at(-1)!.options?.linkedPullRequest).to.include({ draft: true });

        turn('u2', 't2', () => fs.writeFileSync(path.join(repo, 'feature.ts'), 'export const x = 2;\n'));
        fake.tasks = [redTask('t1'), task('t2')];
        await service.sync('c1');
        expect(github.calls.filter(call => call.method === 'setDraft').map(call => call.args)).to.deep.equal([
            // It was created as a draft, so only the way back to ready is a change.
            ['gho_spec', 'PR_node', false],
        ]);
        expect(github.draft).to.equal(false);
        expect(fake.conv.taskPullRequest?.state).to.equal('open');
        expect(fake.records.at(-1)!.options?.linkedPullRequest).to.include({ draft: false });
    });

    it('stays off when QAAP_TASK_PR is 0', () => {
        expect(service.isEnabled({ QAAP_TASK_PR: '0' })).to.equal(false);
        expect(service.isEnabled({ QAAP_TASK_PR: 'off' })).to.equal(false);
        expect(service.isEnabled({})).to.equal(true);
        const previous = process.env.QAAP_TASK_PR;
        process.env.QAAP_TASK_PR = '0';
        try {
            const scheduled: string[] = [];
            service.schedule = id => {
                scheduled.push(id);
            };
            service.initForTest();
            fake.emitter.fire({ type: 'updated', conversation: { id: 'c1' } as never });
            expect(scheduled).to.deep.equal([]);
        } finally {
            if (previous === undefined) {
                delete process.env.QAAP_TASK_PR;
            } else {
                process.env.QAAP_TASK_PR = previous;
            }
        }
    });

    it('only honours the test token in local skip-auth mode', () => {
        expect(service.isTestMode({ QAAP_SKIP_AUTH: 'true', QAAP_CLOUD_MODE: 'local', QAAP_TASK_PR_TEST_TOKEN: 't' })).to.equal(true);
        expect(service.isTestMode({ QAAP_SKIP_AUTH: 'true', QAAP_CLOUD_MODE: 'docker', QAAP_TASK_PR_TEST_TOKEN: 't' })).to.equal(false);
        expect(service.isTestMode({ QAAP_CLOUD_MODE: 'local', QAAP_TASK_PR_TEST_TOKEN: 't' })).to.equal(false);
        expect(service.isTestMode({ QAAP_SKIP_AUTH: 'true', QAAP_CLOUD_MODE: 'local', QAAP_TASK_PR_TEST_TOKEN: 't', NODE_ENV: 'production' })).to.equal(false);
        expect(service.isTestMode({ QAAP_SKIP_AUTH: 'true', QAAP_CLOUD_MODE: 'local' })).to.equal(false);
    });

    it('waits for the one-time consent per user and repository, then opens the PR on Allow', async () => {
        service.fakeConsents.allowed.clear();
        turn('u1', 't1', () => fs.writeFileSync(path.join(repo, 'feature.ts'), 'export const x = 1;\n'));
        fake.tasks = [task('t1')];

        await service.sync('c1');
        await service.sync('c1');
        expect(github.calls).to.deep.equal([]);
        expect(git(remote, ['for-each-ref', 'refs/heads/qaap'])).to.equal('');
        expect(fake.records).to.have.length(1);
        expect(fake.records[0].pr.state).to.equal('awaiting-consent');
        expect(fake.records[0].options?.traceNote).to.equal('Create a pull request for this task on acme/demo?');
        expect(fake.records[0].options?.traceNotice).to.equal(true);

        await service.respondToConsent('c1', true);
        await service.sync('c1');
        expect(service.fakeConsents.isAllowed('octo', 'acme', 'demo')).to.equal(true);
        expect(github.methods()).to.deep.equal(['createPull']);
        expect(fake.records.at(-1)!.pr).to.include({ state: 'open', number: 7 });
    });

    it('logs, instead of dropping silently, a finished turn whose pre-turn checkpoint is missing', async () => {
        // The pre-turn snapshot missed its budget: only the post checkpoint exists for the first turn.
        fs.writeFileSync(path.join(repo, 'late.txt'), 'edited in the first turn\n');
        const post = snapshot(repo, 'u1-post', 'u1');
        fake.conv = {
            ...fake.conv,
            messages: [
                ...fake.conv.messages,
                { id: 'u1', role: 'user', content: 'do u1', createdAt: Date.now(), taskId: 't1' },
                { id: 'u1-reply', role: 'agent', content: 'finished u1', createdAt: Date.now(), runUserMessageId: 'u1' },
            ],
            checkpoints: [...(fake.conv.checkpoints ?? []), post],
        };
        fake.tasks = [task('t1')];
        const outcomes: string[] = [];
        service.onDidSync(outcome => outcomes.push(outcome.outcome));
        const logged: string[] = [];
        const originalInfo = console.info;
        console.info = (...args: unknown[]): void => { logged.push(args.map(String).join(' ')); };
        try {
            await service.sync('c1');
            await service.sync('c1');
        } finally {
            console.info = originalInfo;
        }
        expect(outcomes[0]).to.equal('no-changes');
        const lines = logged.filter(line => line.includes('no pre-turn checkpoint'));
        expect(lines, 'logged once per turn').to.have.length(1);
        expect(lines[0]).to.contain('c1').and.to.contain('u1');
        expect(lines[0]).not.to.contain('late.txt');
    });

    it('never asks for consent (nor opens a PR) after a turn that only touched Qaap\'s own .qaap/ files', async () => {
        service.fakeConsents.allowed.clear();
        turn('u1', 't1', () => {
            fs.mkdirSync(path.join(repo, '.qaap'), { recursive: true });
            fs.writeFileSync(path.join(repo, '.qaap', 'preview.json'), '{"command":"npm run dev"}\n');
        });
        fake.tasks = [task('t1')];
        const outcomes: string[] = [];
        service.onDidSync(outcome => outcomes.push(outcome.outcome));

        await service.sync('c1');
        expect(fake.records).to.deep.equal([]);
        expect(outcomes).to.deep.equal(['no-changes']);

        // Consent already given: still nothing to push.
        service.fakeConsents.allow('octo', 'acme', 'demo');
        await service.sync('c1');
        expect(fake.records).to.deep.equal([]);
        expect(github.calls).to.deep.equal([]);
        expect(git(remote, ['for-each-ref', 'refs/heads/qaap'])).to.equal('');
    });

    it('does not create another PR if the harness published before the quiet period ended', async () => {
        turn('u1', 't1', () => fs.writeFileSync(path.join(repo, 'feature.ts'), 'export const x = 1;\n'));
        fake.tasks = [task('t1')];
        fake.conv = { ...fake.conv, linkedPullRequest: { owner: 'acme', repo: 'demo', number: 12, state: 'open' } };
        await service.sync('c1');
        expect(github.calls).to.deep.equal([]);
        expect(fake.records).to.deep.equal([]);
    });

    it('publishes the task branch only after confirmation for the displayed repository', async () => {
        service.fakeConsents.allowed.clear();
        turn('u1', 't1', () => fs.writeFileSync(path.join(repo, 'feature.ts'), 'export const x = 1;\n'));
        fake.tasks = [task('t1')];
        await service.sync('c1');
        expect(fake.conv.taskPullRequest?.state).to.equal('awaiting-consent');
        const stale = await service.respondToConsent('c1', true, 'acme/other').catch(error => error);
        expect(stale).to.be.instanceOf(Error);
        expect(service.fakeConsents.allowed.size).to.equal(0);
        expect(github.calls).to.deep.equal([]);
        await service.respondToConsent('c1', true, 'acme/demo');
        await service.sync('c1');
        expect(service.fakeConsents.isAllowed('octo', 'acme', 'demo')).to.equal(false);
        expect(github.methods()).to.deep.equal(['createPull']);
        expect(fake.records.at(-1)!.pr).to.include({ state: 'open', number: 7 });
    });

    it('does not ask "PR ready" after a failed turn, even when it left real changes; a later successful turn asks', async () => {
        service.fakeConsents.allowed.clear();
        turn('u1', 't1', () => {
            fs.mkdirSync(path.join(repo, '.qaap'), { recursive: true });
            fs.writeFileSync(path.join(repo, '.qaap', 'preview.json'), '{}\n');
            fs.writeFileSync(path.join(repo, 'half.ts'), 'export const half = 1;\n');
        });
        fake.tasks = [task('t1', { state: 'failed' })];
        await service.sync('c1');
        expect(fake.records).to.deep.equal([]);

        // An error on the transcript is a failed turn too, whatever the task says.
        fake.tasks = [task('t1')];
        fake.conv = {
            ...fake.conv,
            messages: fake.conv.messages.map(message => message.id === 'u1-reply' ? { ...message, error: 'agent exited with code 1' } : message),
        };
        await service.sync('c1');
        expect(fake.records).to.deep.equal([]);

        turn('u2', 't2', () => fs.writeFileSync(path.join(repo, 'feature.ts'), 'export const x = 1;\n'));
        fake.tasks = [task('t1'), task('t2')];
        await service.sync('c1');
        expect(fake.records).to.have.length(1);
        expect(fake.records[0].pr.state).to.equal('awaiting-consent');
        expect(fake.records[0].options?.traceNote).to.equal('Create a pull request for this task on acme/demo?');
        expect(github.calls).to.deep.equal([]);
    });

    it('keeps Qaap\'s own .qaap/ files out of the pull request branch, while the real change goes in', async () => {
        turn('u1', 't1', () => {
            fs.mkdirSync(path.join(repo, '.qaap'), { recursive: true });
            fs.writeFileSync(path.join(repo, '.qaap', 'preview.json'), '{"port":5173}\n');
            fs.writeFileSync(path.join(repo, 'feature.ts'), 'export const x = 1;\n');
        });
        fake.tasks = [task('t1')];
        await service.sync('c1');
        expect(branchFiles()).to.deep.equal(['README.md', 'feature.ts']);

        // A later turn that only touches .qaap/ adds no commit to the branch.
        const head = headCommit();
        turn('u2', 't2', () => fs.writeFileSync(path.join(repo, '.qaap', 'preview.json'), '{"port":3000}\n'));
        fake.tasks = [task('t1'), task('t2')];
        await service.sync('c1');
        expect(headCommit()).to.equal(head);
        expect(branchFiles()).to.deep.equal(['README.md', 'feature.ts']);
    });

    it('leaves a .qaap/ folder the base branch already tracks as it is on the branch', async () => {
        const seed = path.join(work, 'seed');
        fs.mkdirSync(path.join(seed, '.qaap'), { recursive: true });
        fs.writeFileSync(path.join(seed, '.qaap', 'preview.json'), '{"tracked":true}\n');
        git(seed, ['add', '-A']);
        git(seed, ['commit', '-qm', 'track preview config']);
        git(seed, ['push', '-q', remote, 'main']);
        git(repo, ['pull', '-q', 'origin', 'main']);
        turn('u1', 't1', () => {
            fs.writeFileSync(path.join(repo, '.qaap', 'preview.json'), '{"tracked":false}\n');
            fs.writeFileSync(path.join(repo, 'feature.ts'), 'export const x = 1;\n');
        });
        fake.tasks = [task('t1')];
        await service.sync('c1');
        expect(branchFiles()).to.deep.equal(['.qaap/preview.json', 'README.md', 'feature.ts']);
        expect(git(remote, ['show', 'refs/heads/qaap/task/c1:.qaap/preview.json'])).to.equal('{"tracked":true}\n');
    });

    it('treats only the .qaap folder itself as Qaap\'s own files', () => {
        expect(isQaapOwnProjectFile('.qaap/preview.json')).to.equal(true);
        expect(isQaapOwnProjectFile('.qaap')).to.equal(true);
        expect(isQaapOwnProjectFile('.qaapx/file')).to.equal(false);
        expect(isQaapOwnProjectFile('src/.qaap/x')).to.equal(false);
        expect(isQaapOwnProjectFile('README.md')).to.equal(false);
    });

    it('"Not now" turns "Create PR when done" off for the conversation', async () => {
        service.fakeConsents.allowed.clear();
        turn('u1', 't1', () => fs.writeFileSync(path.join(repo, 'feature.ts'), 'export const x = 1;\n'));
        await service.sync('c1');
        await service.respondToConsent('c1', false);
        expect(fake.conv.taskPullRequestEnabled).to.equal(false);
        service.fakeConsents.allow('octo', 'acme', 'demo');
        await service.sync('c1');
        expect(github.calls).to.deep.equal([]);
    });

    it('skips read-only (exploratory) turns', async () => {
        turn('u1', 't1', () => fs.writeFileSync(path.join(repo, 'notes.md'), 'exploration notes\n'));
        fake.conv = {
            ...fake.conv,
            messages: fake.conv.messages.map(message => message.id === 'u1'
                ? { ...message, turnVerdict: { taskState: 'completed', readOnly: true, settledAt: 1 } }
                : message),
        };
        await service.sync('c1');
        expect(github.calls).to.deep.equal([]);
        expect(fake.records).to.deep.equal([]);
    });

    it('uses a neutral commit subject: a user-set title or the changed files, never the prompt', async () => {
        turn('u1', 't1', () => fs.writeFileSync(path.join(repo, 'feature.ts'), 'export const x = 1;\n'));
        fake.tasks = [task('t1')];
        await service.sync('c1');
        const message = git(remote, ['log', '-1', '--format=%B', 'refs/heads/qaap/task/c1']);
        expect(message.split('\n')[0]).to.equal('Qaap task: Add feature');
        expect(message).not.to.contain('do u1');
        // A title that is just the first prompt is not used: the subject names the changed files.
        fake.conv = { ...fake.conv, title: 'do u2' };
        turn('u2', 't2', () => fs.writeFileSync(path.join(repo, 'more.ts'), 'more\n'));
        fake.tasks = [task('t1'), task('t2')];
        fake.conv = { ...fake.conv, messages: [{ id: 'u0', role: 'user', content: 'do u2 please', createdAt: 0 }, ...fake.conv.messages] };
        await service.sync('c1');
        const second = git(remote, ['log', '-1', '--format=%s', 'refs/heads/qaap/task/c1']).trim();
        expect(second).to.equal('Qaap task: update more.ts');
    });

    it('keeps the agent reply out of a public repository\'s PR body', async () => {
        github.privateRepo = false;
        turn('u1', 't1', () => fs.writeFileSync(path.join(repo, 'feature.ts'), 'export const x = 1;\n'));
        fake.tasks = [task('t1')];
        await service.sync('c1');
        const body = (github.calls[0].args[1] as { body: string }).body;
        expect(body).not.to.contain('finished u1');
        expect(body).to.contain('Qaap task: Add feature.');
        expect(body).to.contain('feature.ts');
    });

    /** Replaces the Git preferences the service reads for the owner. */
    function withGitPreferences(preferences: QaapGitPreferences): void {
        Object.assign(service, { gitPreferences: { get: (): QaapGitPreferences => preferences } });
    }

    /** Runs `job` with the given environment variables (`undefined` unsets one), then restores the caller's values. */
    async function withEnv(values: Record<string, string | undefined>, job: () => Promise<void>): Promise<void> {
        const saved = Object.keys(values).map(key => [key, process.env[key]] as const);
        for (const [key, value] of Object.entries(values)) {
            if (value === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = value;
            }
        }
        try {
            await job();
        } finally {
            for (const [key, value] of saved) {
                if (value === undefined) {
                    delete process.env[key];
                } else {
                    process.env[key] = value;
                }
            }
        }
    }

    /** The service's own commits take the identity from the `-c` arguments: GIT_ENV pins the author, so it is dropped here. */
    function useServiceIdentity(): void {
        const identityFree: NodeJS.ProcessEnv = { ...GIT_ENV };
        for (const key of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL']) {
            delete identityFree[key];
        }
        Object.assign(service['store'], {
            mutatingGit: (cwd: string, args: string[], env?: NodeJS.ProcessEnv, _timeoutMs?: number, input?: string | Buffer) =>
                runGitAsync('git', args, { cwd, env: { ...identityFree, ...env }, timeoutMs: 30_000, ...(input !== undefined ? { input } : {}) }),
        });
    }

    function redTask(id: string): QaapAgentTask {
        return task(id, {
            state: 'completed_with_warnings',
            verification: { status: 'failed', command: 'npm run build', attempts: 2, summary: 'error TS1005' },
        });
    }

    it('opens a draft for a green turn in draft pull request mode', async () => {
        withGitPreferences({ pullRequestMode: 'draft' });
        turn('u1', 't1', () => fs.writeFileSync(path.join(repo, 'feature.ts'), 'export const x = 1;\n'));
        fake.tasks = [task('t1')];

        await service.sync('c1');

        expect(github.methods()).to.deep.equal(['createPull']);
        const input = github.calls[0].args[1] as { draft: boolean; title: string };
        expect(input).to.include({ draft: true, title: 'Add feature' });
        expect(fake.records.at(-1)!.pr.state).to.equal('open');
    });

    it('opens a ready PR for a green turn when the pull request mode is unset', async () => {
        withGitPreferences({});
        turn('u1', 't1', () => fs.writeFileSync(path.join(repo, 'feature.ts'), 'export const x = 1;\n'));
        fake.tasks = [task('t1')];

        await service.sync('c1');

        expect(github.methods()).to.deep.equal(['createPull']);
        expect((github.calls[0].args[1] as { draft: boolean }).draft).to.equal(false);
    });

    it('opens a red turn as a labelled draft whatever the pull request mode', async () => {
        withGitPreferences({ pullRequestMode: 'auto' });
        turn('u1', 't1', () => fs.writeFileSync(path.join(repo, 'feature.ts'), 'broken(\n'));
        fake.tasks = [redTask('t1')];

        await service.sync('c1');

        expect(github.methods()).to.deep.equal(['createPull', 'addLabel']);
        expect((github.calls[0].args[1] as { draft: boolean }).draft).to.equal(true);
        expect(fake.records.at(-1)!.pr.state).to.equal('draft-needs-attention');
    });

    it('in draft mode keeps a PR the user marked ready after a green turn, but turns it back into a draft on red', async () => {
        withGitPreferences({ pullRequestMode: 'draft' });
        turn('u1', 't1', () => fs.writeFileSync(path.join(repo, 'feature.ts'), 'export const x = 1;\n'));
        fake.tasks = [task('t1')];
        await service.sync('c1');
        expect(github.draft).to.equal(true);
        // The user clicks "Ready for review" on GitHub.
        github.draft = false;

        turn('u2', 't2', () => fs.writeFileSync(path.join(repo, 'feature.ts'), 'export const x = 2;\n'));
        fake.tasks = [task('t1'), task('t2')];
        await service.sync('c1');
        expect(github.methods()).to.not.include('setDraft');
        expect(github.draft).to.equal(false);

        turn('u3', 't3', () => fs.writeFileSync(path.join(repo, 'feature.ts'), 'broken(\n'));
        fake.tasks = [task('t1'), task('t2'), redTask('t3')];
        await service.sync('c1');
        expect(github.calls.filter(call => call.method === 'setDraft').map(call => call.args)).to.deep.equal([['gho_spec', 'PR_node', true]]);
        expect(github.draft).to.equal(true);
        expect(fake.records.at(-1)!.pr.state).to.equal('draft-needs-attention');
    });

    it('freezes the autofix default on open when the user has no preference (true), with QAAP_PR_AUTOFIX on', async () => {
        await withEnv({ QAAP_PR_AUTOFIX: '1' }, async () => {
            withGitPreferences({});
            turn('u1', 't1', () => fs.writeFileSync(path.join(repo, 'feature.ts'), 'export const x = 1;\n'));
            fake.tasks = [task('t1')];
            await service.sync('c1');
        });

        expect(github.methods()).to.deep.equal(['createPull']);
        expect(fake.conv.taskPullRequestAutofix).to.equal(true);
    });

    it('freezes the autofix default on open to the user\'s preference (false), with QAAP_PR_AUTOFIX on', async () => {
        await withEnv({ QAAP_PR_AUTOFIX: '1' }, async () => {
            withGitPreferences({ autofixByDefault: false });
            turn('u1', 't1', () => fs.writeFileSync(path.join(repo, 'feature.ts'), 'export const x = 1;\n'));
            fake.tasks = [task('t1')];
            await service.sync('c1');
        });

        expect(fake.conv.taskPullRequestAutofix).to.equal(false);
    });

    it('leaves an explicit autofix choice on the thread as it is when the pull request opens', async () => {
        fake.conv = { ...fake.conv, taskPullRequestAutofix: false };
        await withEnv({ QAAP_PR_AUTOFIX: '1' }, async () => {
            withGitPreferences({ autofixByDefault: true });
            turn('u1', 't1', () => fs.writeFileSync(path.join(repo, 'feature.ts'), 'export const x = 1;\n'));
            fake.tasks = [task('t1')];
            await service.sync('c1');
        });

        expect(github.methods()).to.deep.equal(['createPull']);
        expect(fake.conv.taskPullRequestAutofix).to.equal(false);
    });

    it('writes no autofix choice when QAAP_PR_AUTOFIX is disabled', async () => {
        const updates: Record<string, unknown>[] = [];
        const storeFake = service['store'] as unknown as { update: (id: string, patch: Record<string, unknown>) => unknown };
        const original = storeFake.update;
        storeFake.update = (id: string, patch: Record<string, unknown>): unknown => {
            updates.push(patch);
            return original(id, patch);
        };
        await withEnv({ QAAP_PR_AUTOFIX: undefined }, async () => {
            withGitPreferences({ autofixByDefault: false });
            turn('u1', 't1', () => fs.writeFileSync(path.join(repo, 'feature.ts'), 'export const x = 1;\n'));
            fake.tasks = [task('t1')];
            await service.sync('c1');
        });

        expect(github.methods()).to.deep.equal(['createPull']);
        expect(updates.filter(patch => 'taskPullRequestAutofix' in patch)).to.deep.equal([]);
        expect(fake.conv.taskPullRequestAutofix).to.equal(undefined);
    });

    it('commits the task branch with the user\'s commit author and committer when set', async () => {
        useServiceIdentity();
        withGitPreferences({ commitAuthorName: 'Ada Lovelace', commitAuthorEmail: 'ada@example.com' });
        turn('u1', 't1', () => fs.writeFileSync(path.join(repo, 'feature.ts'), 'export const x = 1;\n'));
        fake.tasks = [task('t1')];

        await service.sync('c1');

        expect(git(remote, ['log', '-1', '--format=%an <%ae>|%cn <%ce>', 'refs/heads/qaap/task/c1']).trim())
            .to.equal('Ada Lovelace <ada@example.com>|Ada Lovelace <ada@example.com>');
    });

    it('commits the task branch as Qaap when no commit author is set', async () => {
        useServiceIdentity();
        withGitPreferences({});
        await withEnv({ QAAP_GIT_USER_NAME: undefined, QAAP_GIT_USER_EMAIL: undefined }, async () => {
            turn('u1', 't1', () => fs.writeFileSync(path.join(repo, 'feature.ts'), 'export const x = 1;\n'));
            fake.tasks = [task('t1')];
            await service.sync('c1');
        });

        expect(git(remote, ['log', '-1', '--format=%an <%ae>|%cn <%ce>', 'refs/heads/qaap/task/c1']).trim())
            .to.equal('Qaap <qaap@local>|Qaap <qaap@local>');
    });

    it('reads the red/green verdict persisted on the turn when the task runner forgot the task', async () => {
        turn('u1', 't1', () => fs.writeFileSync(path.join(repo, 'feature.ts'), 'broken(\n'));
        fake.conv = recordTurnVerdict(fake.conv, 'u1', {
            state: 'completed_with_warnings',
            verification: { status: 'failed', command: 'npm run build', attempts: 2, summary: 'error TS1005' },
        }, undefined, 5);
        fake.tasks = [];
        await service.sync('c1');
        const input = github.calls[0].args[1] as { draft: boolean; body: string };
        expect(input.draft).to.equal(true);
        expect(input.body).to.contain('error TS1005');
        expect(fake.conv.messages.find(message => message.id === 'u1')?.turnVerdict).to.include({ taskState: 'completed_with_warnings', settledAt: 5 });
    });

    it('keeps the created PR number when labelling fails, so the retry updates that PR instead of opening another', async () => {
        turn('u1', 't1', () => fs.writeFileSync(path.join(repo, 'feature.ts'), 'broken(\n'));
        fake.tasks = [task('t1', {
            state: 'completed_with_warnings',
            verification: { status: 'failed', command: 'npm run build', attempts: 2, summary: 'error TS1005' },
        })];
        const addLabel = github.addLabel.bind(github);
        let labelFails = true;
        github.addLabel = async (token, owner, repo, pullNumber, label) => {
            if (labelFails) {
                throw new GithubApiError('Validation Failed', 422);
            }
            return addLabel(token, owner, repo, pullNumber, label);
        };

        await service.sync('c1');
        expect(fake.conv.taskPullRequest).to.include({ number: 7, url: 'https://github.com/acme/demo/pull/7' });
        expect(fake.conv.taskPullRequest?.lastError).to.be.a('string');

        labelFails = false;
        await service.sync('c1');
        expect(github.methods().filter(method => method === 'createPull')).to.have.length(1);
        expect(github.methods()).to.include('updatePull');
        expect(github.calls.filter(call => call.method === 'addLabel').at(-1)!.args[4]).to.equal(QAAP_TASK_PR_ATTENTION_LABEL);
        expect(fake.conv.taskPullRequest?.lastError).to.equal(undefined);
    });

    it('records a blocked turn as blocked in the persisted verdict', () => {
        const conv = recordTurnVerdict(fake.conv.messages.length ? fake.conv : {
            ...fake.conv, messages: [{ id: 'u9', role: 'user', content: 'x', createdAt: 1 }],
        }, 'u9', { state: 'completed' }, 'the API key', 7);
        expect(conv.messages[0].turnVerdict).to.deep.equal({ taskState: 'blocked', blockedNeed: 'the API key', settledAt: 7 });
    });

    it('retries transient GitHub failures (5xx, secondary rate limits) and not 422', async () => {
        turn('u1', 't1', () => fs.writeFileSync(path.join(repo, 'feature.ts'), 'export const x = 1;\n'));
        fake.tasks = [task('t1')];
        const create = github.createPull.bind(github);
        let attempts = 0;
        github.createPull = async (token, input) => {
            attempts++;
            if (attempts === 1) {
                throw new GithubApiError('Bad gateway', 502);
            }
            if (attempts === 2) {
                throw new GithubApiError('secondary rate limit', 403, true);
            }
            return create(token, input);
        };
        await service.sync('c1');
        expect(attempts).to.equal(3);
        expect(fake.records.at(-1)!.pr).to.include({ number: 7, state: 'open' });

        expect(service.isRetryable(new GithubApiError('Validation Failed', 422))).to.equal(false);
        expect(service.isRetryable(new GithubApiError('Bad credentials', 401))).to.equal(false);
        expect(service.isRetryable(new GithubApiError('Forbidden', 403))).to.equal(false);
        expect(service.isRetryable(new GithubApiError('Too many', 429))).to.equal(true);
        expect(service.isRetryable(new TypeError('fetch failed'))).to.equal(true);
    });

    it('does not retry a 422 and records it', async () => {
        turn('u1', 't1', () => fs.writeFileSync(path.join(repo, 'feature.ts'), 'export const x = 1;\n'));
        fake.tasks = [task('t1')];
        let attempts = 0;
        github.createPull = async () => {
            attempts++;
            throw new GithubApiError('Validation Failed', 422);
        };
        await service.sync('c1');
        expect(attempts).to.equal(1);
        expect(fake.records.at(-1)!.pr.lastError).to.equal('Validation Failed');
    });

    it('turns a 401 into "sign in again" and drops the cached token', async () => {
        service.tokenCache.remember('octo', 'gho_spec');
        turn('u1', 't1', () => fs.writeFileSync(path.join(repo, 'feature.ts'), 'export const x = 1;\n'));
        fake.tasks = [task('t1')];
        github.createPull = async () => {
            throw new GithubApiError('Bad credentials', 401);
        };
        await service.sync('c1');
        expect(fake.records.at(-1)!.pr.state).to.equal('needs-sign-in');
        expect(service.tokenCache.get('octo')).to.equal(undefined);
    });

    it('builds on a commit someone else pushed to the task branch', async () => {
        turn('u1', 't1', () => fs.writeFileSync(path.join(repo, 'feature.ts'), 'export const x = 1;\n'));
        fake.tasks = [task('t1')];
        await service.sync('c1');
        // A reviewer pushes a fix on top of our branch.
        const other = path.join(work, 'other');
        git(work, ['clone', '-q', '--branch', 'qaap/task/c1', remote, other]);
        fs.writeFileSync(path.join(other, 'review.txt'), 'reviewer fix\n');
        git(other, ['add', '-A']);
        git(other, ['commit', '-qm', 'reviewer fix']);
        git(other, ['push', '-q', 'origin', 'qaap/task/c1']);
        const foreign = git(other, ['rev-parse', 'HEAD']).trim();

        turn('u2', 't2', () => fs.writeFileSync(path.join(repo, 'feature.ts'), 'export const x = 2;\n'));
        fake.tasks = [task('t1'), task('t2')];
        await service.sync('c1');

        const head = headCommit();
        expect(git(remote, ['rev-parse', `${head}^`]).trim()).to.equal(foreign);
        expect(branchFiles()).to.include('review.txt');
        // Two reads: GitHub's state is checked before the turn is published (observation), then the body is patched.
        expect(github.methods()).to.deep.equal(['createPull', 'getPull', 'getPull', 'updatePull']);
        expect(fake.records.at(-1)!.pr.divergence).to.include({ resolution: 'built-on-remote', remoteSha: foreign });
        expect((github.calls.find(call => call.method === 'updatePull')!.args[1] as { body: string }).body).to.contain('on top of theirs');
    });

    it('moves to a new branch when the remote branch was replaced by unrelated history', async () => {
        turn('u1', 't1', () => fs.writeFileSync(path.join(repo, 'feature.ts'), 'export const x = 1;\n'));
        fake.tasks = [task('t1')];
        await service.sync('c1');
        const other = path.join(work, 'other');
        fs.mkdirSync(other);
        git(other, ['init', '-q', '-b', 'x']);
        fs.writeFileSync(path.join(other, 'unrelated.txt'), 'x\n');
        git(other, ['add', '-A']);
        git(other, ['commit', '-qm', 'unrelated']);
        git(other, ['push', '-q', '--force', remote, 'x:refs/heads/qaap/task/c1']);

        turn('u2', 't2', () => fs.writeFileSync(path.join(repo, 'feature.ts'), 'export const x = 2;\n'));
        fake.tasks = [task('t1'), task('t2')];
        await service.sync('c1');

        const recorded = fake.records.at(-1)!.pr;
        expect(recorded.branch).to.equal('qaap/task/c1-2');
        expect(recorded.divergence).to.include({ resolution: 'new-branch', previousBranch: 'qaap/task/c1', previousNumber: 7 });
        expect(git(remote, ['show', 'refs/heads/qaap/task/c1-2:feature.ts'])).to.equal('export const x = 2;\n');
        const create = github.calls.filter(call => call.method === 'createPull').at(-1)!.args[1] as { head: string; body: string };
        expect(create.head).to.equal('qaap/task/c1-2');
        expect(create.body).to.contain('Supersedes #7');
    });

    it('rebuilds the branch from its base and force-pushes it after a rewind', async () => {
        turn('u1', 't1', () => fs.writeFileSync(path.join(repo, 'a.ts'), 'a\n'));
        turn('u2', 't2', () => fs.writeFileSync(path.join(repo, 'b.ts'), 'b\n'));
        fake.tasks = [task('t1'), task('t2')];
        await service.sync('c1');
        expect(branchFiles()).to.deep.equal(['README.md', 'a.ts', 'b.ts']);

        // Rewind to before u2: its messages and checkpoints are gone, the tree is restored.
        fake.conv = {
            ...fake.conv,
            messages: fake.conv.messages.filter(message => !message.id.startsWith('u2')),
            checkpoints: (fake.conv.checkpoints ?? []).filter(checkpoint => checkpoint.messageId !== 'u2'),
        };
        await service.sync('c1');

        expect(branchFiles()).to.deep.equal(['README.md', 'a.ts']);
        const recorded = fake.records.at(-1)!.pr;
        expect(recorded.rebuiltAt).to.be.a('number');
        expect(recorded.lastUserMessageId).to.equal('u1');
        expect((github.calls.at(-1)!.args[1] as { body?: string }).body ?? (github.calls.find(call => call.method === 'updatePull')!.args[1] as { body: string }).body)
            .to.contain('rebuilt from its base');
    });

    it('drops the turns a checkpoint restore undid', async () => {
        turn('u1', 't1', () => fs.writeFileSync(path.join(repo, 'a.ts'), 'a\n'));
        turn('u2', 't2', () => fs.writeFileSync(path.join(repo, 'b.ts'), 'b\n'));
        fake.tasks = [task('t1'), task('t2')];
        await service.sync('c1');
        const u1Post = fake.conv.checkpoints!.find(checkpoint => checkpoint.id === 'u1-post')!;
        // Restore to u1's snapshot: the undo snapshot records what was written back.
        fs.rmSync(path.join(repo, 'b.ts'));
        const undo = { ...snapshot(repo, 'undo', 'u2'), restoredFrom: u1Post.commit };
        fake.conv = { ...fake.conv, checkpoints: [...fake.conv.checkpoints!, undo] };
        await service.sync('c1');
        expect(branchFiles()).to.deep.equal(['README.md', 'a.ts']);
        expect(fake.records.at(-1)!.pr.restoreSeenAt).to.equal(undo.capturedAt);
    });

    describe('commits the user made between turns', () => {

        const write = (file: string, content: string): void => fs.writeFileSync(path.join(repo, file), content);
        const branch = (file: string): string => git(remote, ['show', `refs/heads/qaap/task/c1:${file}`]);
        const failure = (): Promise<string | undefined> => service.pushOwnCommits('c1').then(() => undefined, (error: Error) => error.message);
        const commit = (message: string): string => {
            git(repo, ['add', '-A']);
            git(repo, ['commit', '-qm', message]);
            return git(repo, ['rev-parse', 'HEAD']).trim();
        };

        beforeEach(async () => {
            fake.conv = { ...fake.conv, worktreeBranch: 'qaap/worktree/x', parallelBaseCwd: path.join(work, 'main-checkout') };
            fake.tasks = [task('t1'), task('t2'), task('t3')];
            turn('u1', 't1', () => write('feature.ts', 'one\ntwo\nthree\n'));
            await service.sync('c1');
        });

        it('pushes them as one commit on top of the pull request, once', async () => {
            commit('agent work');
            expect(await service.hasUnpublishedCommits('c1')).to.equal(false);
            const before = headCommit();
            // Also the lines the agent wrote.
            write('feature.ts', 'one\nTWO\nthree\n');
            write('mine.ts', 'mine\n');
            const own = commit('My own fix');
            expect(await service.hasUnpublishedCommits('c1')).to.equal(true);

            const pushed = await service.pushOwnCommits('c1');

            expect(branch('feature.ts') + branch('mine.ts')).to.equal('one\nTWO\nthree\nmine\n');
            expect(git(remote, ['rev-parse', `${headCommit()}^`]).trim()).to.equal(before);
            expect(git(remote, ['log', '-1', '--format=%s', headCommit()]).trim()).to.equal('My own fix');
            expect(pushed).to.include({ number: 7, headSha: headCommit(), lastUserMessageId: 'u1' });
            expect(pushed.ownCommits).to.deep.equal({ sha: own, lastUserMessageId: 'u1' });
            expect(await service.hasUnpublishedCommits('c1')).to.equal(false);
            expect(await failure()).to.contain('no new commits');
        });

        it('includes commits a later turn already started from, and a turn after the push goes on top', async () => {
            write('between.ts', 'between\n');
            commit('between turns');
            turn('u2', 't2', () => write('second.ts', 'second\n'));
            await service.sync('c1');
            // The pull request only gets what the turn changed.
            expect(branchFiles()).to.deep.equal(['README.md', 'feature.ts', 'second.ts']);
            commit('agent work');
            expect(await service.hasUnpublishedCommits('c1')).to.equal(true);
            await service.pushOwnCommits('c1');
            expect(branchFiles()).to.deep.equal(['README.md', 'between.ts', 'feature.ts', 'second.ts']);
            turn('u3', 't3', () => write('between.ts', 'changed by the agent\n'));
            await service.sync('c1');
            expect(branch('between.ts')).to.equal('changed by the agent\n');
            expect(fake.records.at(-1)!.pr.lastError).to.equal(undefined);
        });

        it('includes commits made after a read-only turn, before the first one that is published', async () => {
            git(remote, ['update-ref', '-d', 'refs/heads/qaap/task/c1']);
            fake.conv = { ...fake.conv, messages: [], checkpoints: [], taskPullRequest: undefined };
            git(repo, ['reset', '-q', '--hard', 'origin/main']);
            git(repo, ['clean', '-qfd']);
            turn('q1', 't1', () => undefined);
            const passed = { status: 'passed', attempts: 0 } as const;
            fake.conv = {
                ...fake.conv,
                messages: fake.conv.messages.map(message => message.id === 'q1' ? { ...message, turnVerdict: { taskState: 'completed', readOnly: true, verification: passed, settledAt: 1 } } : message),
            } as QaapAgentConversation;
            write('mine.ts', 'mine\n');
            commit('mine');
            turn('u2', 't2', () => write('second.ts', 'second\n'));
            await service.sync('c1');
            expect(branchFiles()).to.deep.equal(['README.md', 'second.ts']);
            commit('agent work');
            expect(await service.hasUnpublishedCommits('c1')).to.equal(true);
            await service.pushOwnCommits('c1');
            expect(branchFiles()).to.deep.equal(['README.md', 'mine.ts', 'second.ts']);
        });

        it('does not bring back what a later turn removed or reverted', async () => {
            write('between.ts', 'between\n');
            write('README.md', 'mine\n');
            commit('between turns');
            turn('u2', 't2', () => {
                fs.rmSync(path.join(repo, 'between.ts'));
                write('README.md', 'hello\n');
                write('second.ts', 'second\n');
            });
            await service.sync('c1');
            commit('agent work');
            expect(await service.hasUnpublishedCommits('c1')).to.equal(false);
            write('third.ts', 'third\n');
            commit('mine');
            await service.pushOwnCommits('c1');
            expect(branchFiles()).to.deep.equal(['README.md', 'feature.ts', 'second.ts', 'third.ts']);
            expect(branch('README.md')).to.equal('hello\n');
            // The same after a push of own commits.
            turn('u3', 't3', () => fs.rmSync(path.join(repo, 'third.ts')));
            await service.sync('c1');
            commit('agent work');
            expect(branchFiles()).to.deep.equal(['README.md', 'feature.ts', 'second.ts']);
            expect(await service.hasUnpublishedCommits('c1')).to.equal(false);
        });

        it('offers nothing with uncommitted work, in a shared checkout, before a turn is published, or for a finished pull request', async () => {
            write('mine.ts', 'mine\n');
            expect(await service.hasUnpublishedCommits('c1')).to.equal(false);
            commit('mine');
            expect(await service.hasUnpublishedCommits('c1')).to.equal(true);
            // Qaap's own files do not count as uncommitted work.
            fs.mkdirSync(path.join(repo, '.qaap'), { recursive: true });
            write('.qaap/preview.json', '{}\n');
            expect(await service.hasUnpublishedCommits('c1')).to.equal(true);
            const conv = fake.conv;
            fake.conv = { ...conv, worktreeBranch: undefined, parallelBaseCwd: undefined };
            expect(await service.hasUnpublishedCommits('c1')).to.equal(false);
            fake.conv = { ...conv, taskPullRequest: { ...conv.taskPullRequest!, state: 'merged' } };
            expect(await service.hasUnpublishedCommits('c1')).to.equal(false);
            fake.conv = conv;
            turn('u2', 't2', () => write('second.ts', 'second\n'));
            expect(await service.hasUnpublishedCommits('c1')).to.equal(false);
        });

        it('builds on a push of someone else, and pushes nothing on a conflict with it', async () => {
            const other = path.join(work, 'other');
            git(work, ['clone', '-q', '-b', 'qaap/task/c1', remote, other]);
            const theirs = (content: string): string => {
                fs.writeFileSync(path.join(other, 'feature.ts'), content);
                git(other, ['commit', '-qam', 'theirs']);
                git(other, ['push', '-q', 'origin', 'HEAD']);
                return git(other, ['rev-parse', 'HEAD']).trim();
            };
            const foreign = theirs('one\ntwo\nthree\nfour\n');
            write('mine.ts', 'mine\n');
            commit('mine');
            await service.pushOwnCommits('c1');
            expect(git(remote, ['rev-parse', `${headCommit()}^`]).trim()).to.equal(foreign);
            expect(branch('feature.ts') + branch('mine.ts')).to.equal('one\ntwo\nthree\nfour\nmine\n');

            git(other, ['pull', '-q', 'origin', 'qaap/task/c1']);
            const latest = theirs('ONE\ntwo\nthree\nfour\n');
            write('feature.ts', 'uno\ntwo\nthree\n');
            commit('conflicting');
            expect(await failure()).to.contain('feature.ts');
            expect(headCommit()).to.equal(latest);
        });

        it('keeps the base the user merged out of the change', async () => {
            const seed = path.join(work, 'seed');
            fs.writeFileSync(path.join(seed, 'theirs.ts'), 'theirs\n');
            git(seed, ['add', '-A']);
            git(seed, ['commit', '-qm', 'on main']);
            git(seed, ['push', '-q', remote, 'main']);
            commit('agent work');
            git(repo, ['fetch', '-q', 'origin']);
            git(repo, ['merge', '-q', '--no-edit', 'origin/main']);
            await service.pushOwnCommits('c1');
            expect(git(remote, ['diff', '--name-only', 'main...qaap/task/c1']).trim()).to.equal('feature.ts');
            expect(branch('theirs.ts')).to.equal('theirs\n');
        });

        describe('when the base branch moves', () => {
            const changeMain = (files: Record<string, string>): void => {
                const seed = path.join(work, 'seed');
                for (const [file, content] of Object.entries(files)) {
                    fs.writeFileSync(path.join(seed, file), content);
                }
                git(seed, ['add', '-A']);
                git(seed, ['commit', '-qm', 'on main']);
                git(seed, ['push', '-q', remote, 'main']);
            };
            const mergeMain = (): void => {
                git(repo, ['fetch', '-q', 'origin']);
                git(repo, ['merge', '-q', '--no-edit', 'origin/main']);
            };

            it('counts a base both sides have as published, also when a turn edits its files', async () => {
                commit('agent work');
                changeMain({ 'theirs.ts': 'theirs\n' });
                mergeMain();
                expect(await service.prepareBaseMerge('c1', 'main')).to.deep.equal({ kind: 'pushed' });
                turn('u2', 't2', () => write('theirs.ts', 'edited by the agent\n'));
                await service.sync('c1');
                expect(branch('theirs.ts')).to.equal('edited by the agent\n');
                commit('agent work');
                expect(await service.hasUnpublishedCommits('c1')).to.equal(false);
                write('theirs.ts', 'edited by me\n');
                commit('mine');
                await service.pushOwnCommits('c1');
                expect(branch('theirs.ts')).to.equal('edited by me\n');
            });

            it('takes a newer base from the checkout than the one on the pull request', async () => {
                commit('agent work');
                changeMain({ 'README.md': 'second\n' });
                expect(await service.prepareBaseMerge('c1', 'main')).to.deep.equal({ kind: 'pushed' });
                changeMain({ 'README.md': 'third\n' });
                mergeMain();
                write('mine.ts', 'mine\n');
                commit('mine');
                await service.pushOwnCommits('c1');
                expect(branch('README.md') + branch('mine.ts')).to.equal('third\nmine\n');
                expect(git(remote, ['diff', '--name-only', 'main...qaap/task/c1']).trim().split('\n')).to.deep.equal(['feature.ts', 'mine.ts']);
            });

            it('does not leave out an edit made before a turn in a file the base brought to the pull request', async () => {
                commit('agent work');
                changeMain({ 'theirs.ts': 'one\ntwo\nthree\nfour\nfive\nsix\nseven\n' });
                expect(await service.prepareBaseMerge('c1', 'main')).to.deep.equal({ kind: 'pushed' });
                write('theirs.ts', 'MINE\ntwo\nthree\nfour\nfive\nsix\nseven\n');
                commit('copied by hand and edited');
                turn('u2', 't2', () => write('theirs.ts', 'MINE\ntwo\nthree\nfour\nfive\nsix\nAGENT\n'));
                await service.sync('c1');
                expect(branch('theirs.ts')).to.equal('one\ntwo\nthree\nfour\nfive\nsix\nAGENT\n');
                commit('agent work');
                expect(await service.hasUnpublishedCommits('c1')).to.equal(true);
                await service.pushOwnCommits('c1');
                expect(branch('theirs.ts')).to.equal('MINE\ntwo\nthree\nfour\nfive\nsix\nAGENT\n');
            });

            it('keeps working when a turn edited what the pull request got some other way', async () => {
                commit('agent work');
                changeMain({ 'theirs.ts': 'theirs\n' });
                expect(await service.prepareBaseMerge('c1', 'main')).to.deep.equal({ kind: 'pushed' });
                // The same file in the checkout, without the merge that brought it.
                write('theirs.ts', 'theirs\n');
                commit('copied by hand');
                turn('u2', 't2', () => write('theirs.ts', 'edited by the agent\n'));
                await service.sync('c1');
                commit('agent work');
                write('theirs.ts', 'edited by me\n');
                commit('mine');
                await service.pushOwnCommits('c1');
                expect(branch('theirs.ts')).to.equal('edited by me\n');
            });
        });

        it('leaves out commits of the main checkout the worktree was cut from', async () => {
            git(remote, ['update-ref', '-d', 'refs/heads/qaap/task/c1']);
            fake.conv = { ...fake.conv, messages: [], checkpoints: [], taskPullRequest: undefined };
            git(repo, ['reset', '-q', '--hard', 'origin/main']);
            git(repo, ['clean', '-qfd']);
            write('unpushed.ts', 'local work\n');
            commit('never pushed');
            turn('u1', 't1', () => write('feature.ts', 'one\n'));
            await service.sync('c1');
            commit('agent work');
            expect(await service.hasUnpublishedCommits('c1')).to.equal(false);
            write('mine.ts', 'mine\n');
            commit('mine');
            await service.pushOwnCommits('c1');
            expect(branchFiles()).to.deep.equal(['README.md', 'feature.ts', 'mine.ts']);
        });

        for (const outcome of ['closed', 'merged'] as const) {
            it(`never sends what a ${outcome} pull request carried to the one that follows it`, async () => {
                commit('agent work');
                write('first-own.ts', 'went to the first one\n');
                commit('mine');
                await service.pushOwnCommits('c1');
                if (outcome === 'merged') {
                    git(remote, ['update-ref', 'refs/heads/main', 'refs/heads/qaap/task/c1']);
                }
                github.observed = { state: 'closed', merged: outcome === 'merged' };
                turn('u2', 't2', () => write('second.ts', 'second\n'));
                await service.sync('c1');
                github.observed = { state: 'open', merged: false };
                commit('agent work');
                const files = (): string[] => git(remote, ['diff', '--name-only', 'main...qaap/task/c1-2']).trim().split('\n');
                expect(fake.conv.taskPullRequest).to.include({ branch: 'qaap/task/c1-2' });
                expect(files()).to.deep.equal(['second.ts']);
                expect(await service.hasUnpublishedCommits('c1')).to.equal(false);
                write('mine.ts', 'mine\n');
                commit('mine');
                await service.pushOwnCommits('c1');
                expect(files()).to.deep.equal(['mine.ts', 'second.ts']);
            });
        }

        it('offers them again when an undo rebuilt the branch without them', async () => {
            turn('u2', 't2', () => write('second.ts', 'second\n'));
            await service.sync('c1');
            commit('agent work');
            write('mine.ts', 'mine\n');
            commit('mine');
            await service.pushOwnCommits('c1');
            const target = fake.conv.checkpoints!.find(checkpoint => checkpoint.id === 'u1-post')!;
            fs.rmSync(path.join(repo, 'second.ts'));
            fake.conv = { ...fake.conv, checkpoints: [...fake.conv.checkpoints!, { ...snapshot(repo, 'undo', 'u2'), restoredFrom: target.commit }] };
            await service.sync('c1');
            expect(branchFiles()).to.deep.equal(['README.md', 'feature.ts']);
            commit('undone');
            expect(await service.hasUnpublishedCommits('c1')).to.equal(true);
            await service.pushOwnCommits('c1');
            expect(branchFiles()).to.deep.equal(['README.md', 'feature.ts', 'mine.ts']);
        });

        it('still knows them after an undo that kept a later merge of the base', async () => {
            commit('agent work');
            write('mine.ts', 'mine\n');
            commit('mine');
            await service.pushOwnCommits('c1');
            const seed = path.join(work, 'seed');
            fs.writeFileSync(path.join(seed, 'theirs.ts'), 'theirs\n');
            git(seed, ['add', '-A']);
            git(seed, ['commit', '-qm', 'on main']);
            git(seed, ['push', '-q', remote, 'main']);
            expect(await service.prepareBaseMerge('c1', 'main')).to.deep.equal({ kind: 'pushed' });
            // The snapshots of this spec count; the merge has the time.
            clock = Math.max(clock, fake.conv.taskPullRequest!.baseMerge!.at + 1);
            turn('u2', 't2', () => write('second.ts', 'second\n'));
            await service.sync('c1');
            const target = fake.conv.checkpoints!.find(checkpoint => checkpoint.id === 'u2-pre')!;
            fs.rmSync(path.join(repo, 'second.ts'));
            fake.conv = { ...fake.conv, checkpoints: [...fake.conv.checkpoints!, { ...snapshot(repo, 'undo', 'u2'), restoredFrom: target.commit }] };
            await service.sync('c1');
            expect(branchFiles()).to.deep.equal(['README.md', 'feature.ts', 'mine.ts', 'theirs.ts']);
            expect(await service.hasUnpublishedCommits('c1')).to.equal(false);
            write('mine.ts', 'mine, edited\n');
            commit('edited');
            await service.pushOwnCommits('c1');
            expect(branch('mine.ts') + branch('theirs.ts')).to.equal('mine, edited\ntheirs\n');
        });

        it('pushes nothing to a pull request merged on GitHub, or without a sign-in', async () => {
            write('mine.ts', 'mine\n');
            commit('mine');
            const before = headCommit();
            const { token } = service;
            service.token = undefined;
            expect(await failure()).to.match(/sign in/i);
            service.token = token;
            github.observed = { state: 'closed', merged: true };
            expect(await failure()).to.contain('already merged or closed');
            expect(headCommit()).to.equal(before);
        });
    });

    describe('settling a conflict with the base branch', () => {

        const waiting = (): string => path.join(repo, '.qaap/merge/7/README.md');
        const branch = (file: string): string => git(remote, ['show', `refs/heads/qaap/task/c1:${file}`]);
        const readme = (): string => fs.readFileSync(path.join(repo, 'README.md'), 'utf8');

        /** Someone changes the base on GitHub, not in the checkout. */
        function changeBase(files: Record<string, string>): string {
            const other = path.join(work, 'someone');
            git(work, ['clone', '-q', remote, other]);
            for (const [file, content] of Object.entries(files)) {
                fs.writeFileSync(path.join(other, file), content);
            }
            git(other, ['add', '-A']);
            git(other, ['commit', '-qm', 'theirs']);
            git(other, ['push', '-q', 'origin', 'HEAD:main']);
            return git(other, ['rev-parse', 'HEAD']).trim();
        }

        async function settled(): Promise<string> {
            turn('u1', 't1', () => fs.writeFileSync(path.join(repo, 'README.md'), 'blue\n'));
            fake.tasks = [task('t1'), task('t2'), task('t3')];
            await service.sync('c1');
            const base = changeBase({ 'README.md': 'red\n', 'theirs.ts': 'theirs\n' });
            const prepared = await service.prepareBaseMerge('c1', 'main');
            // The watch asks this in the very next step.
            expect(service.isSettled('c1')).to.equal(true);
            expect(prepared).to.include({ kind: 'agent', baseSha: base });
            // The turn that settles it is one of the task, with its snapshots.
            turn('w1', 't1', () => fs.writeFileSync(waiting(), 'blue and red\n'));
            await service.sync('c1');
            expect(fake.records.at(-1)!.pr).to.include({ lastUserMessageId: 'w1', lastError: undefined });
            expect(await service.finishBaseMerge('c1', 'main', prepared as { baseSha: string; headSha: string })).to.deep.equal({ kind: 'pushed', kept: [] });
            // The snapshots of this spec count; the merge has the time.
            clock = Math.max(clock, fake.conv.taskPullRequest!.baseMerge!.at + 1);
            return base;
        }

        it('pushes the merge, and the next edit of the same line follows it', async () => {
            const base = await settled();
            expect(branch('README.md') + branch('theirs.ts')).to.equal('blue and red\ntheirs\n');
            expect(git(remote, ['merge-base', 'main', 'qaap/task/c1']).trim()).to.equal(base);
            expect(fs.existsSync(waiting())).to.equal(false);
            expect(readme()).to.equal('blue and red\n');
            turn('u2', 't2', () => fs.writeFileSync(path.join(repo, 'README.md'), 'navy and red\n'));
            await service.sync('c1');
            expect(branch('README.md') + branch('theirs.ts')).to.equal('navy and red\ntheirs\n');
            expect(fake.records.at(-1)!.pr.lastError).to.equal(undefined);
        });

        it('takes an own commit on the line it settled', async () => {
            fake.conv = { ...fake.conv, worktreeBranch: 'qaap/worktree/x', parallelBaseCwd: path.join(work, 'main-checkout') };
            await settled();
            const commit = (message: string): void => {
                git(repo, ['add', '-A']);
                git(repo, ['commit', '-qm', message]);
            };
            commit('agent work');
            fs.writeFileSync(path.join(repo, 'README.md'), 'navy and red\n');
            commit('mine');
            expect(await service.hasUnpublishedCommits('c1')).to.equal(true);
            await service.pushOwnCommits('c1');
            expect(branch('README.md') + branch('theirs.ts')).to.equal('navy and red\ntheirs\n');
            expect(await service.hasUnpublishedCommits('c1')).to.equal(false);
        });

        it('takes an own commit after a turn on the settled line and another merge of the base', async () => {
            fake.conv = { ...fake.conv, worktreeBranch: 'qaap/worktree/x', parallelBaseCwd: path.join(work, 'main-checkout') };
            await settled();
            turn('u2', 't2', () => fs.writeFileSync(path.join(repo, 'README.md'), 'navy and red\n'));
            await service.sync('c1');
            fs.rmSync(path.join(work, 'someone'), { recursive: true });
            changeBase({ 'more.ts': 'more\n' });
            expect(await service.prepareBaseMerge('c1', 'main')).to.deep.equal({ kind: 'pushed' });
            git(repo, ['add', '-A']);
            git(repo, ['commit', '-qm', 'agent work']);
            expect(await service.hasUnpublishedCommits('c1')).to.equal(false);
            fs.writeFileSync(path.join(repo, 'README.md'), 'green and red\n');
            git(repo, ['commit', '-qam', 'mine']);
            await service.pushOwnCommits('c1');
            expect(branch('README.md') + branch('theirs.ts') + branch('more.ts')).to.equal('green and red\ntheirs\nmore\n');
        });

        it('takes an own commit when the checkout merged that base as well', async () => {
            fake.conv = { ...fake.conv, worktreeBranch: 'qaap/worktree/x', parallelBaseCwd: path.join(work, 'main-checkout') };
            await settled();
            git(repo, ['add', '-A']);
            git(repo, ['commit', '-qm', 'agent work']);
            git(repo, ['fetch', '-q', 'origin']);
            git(repo, ['merge', '-q', '--no-edit', '-X', 'ours', 'origin/main']);
            expect(await service.hasUnpublishedCommits('c1')).to.equal(false);
            fs.writeFileSync(path.join(repo, 'README.md'), 'navy and red\n');
            git(repo, ['commit', '-qam', 'mine']);
            await service.pushOwnCommits('c1');
            expect(branch('README.md') + branch('theirs.ts')).to.equal('navy and red\ntheirs\n');
        });

        it('takes an own commit on what a later base changed in a settled file', async () => {
            const lines = (first: string, last: string): string => [first, 'b', 'c', 'd', 'e', 'f', 'g', last, ''].join('\n');
            fake.conv = { ...fake.conv, worktreeBranch: 'qaap/worktree/x', parallelBaseCwd: path.join(work, 'main-checkout') };
            const file = (): string => path.join(repo, 'README.md');
            const readmeOnMain = (content: string): void => {
                fs.rmSync(path.join(work, 'someone'), { recursive: true, force: true });
                changeBase({ 'README.md': content });
            };
            readmeOnMain(lines('a', 'h'));
            git(repo, ['pull', '-q', '--ff-only', 'origin', 'main']);
            turn('u1', 't1', () => fs.writeFileSync(file(), lines('blue', 'h')));
            fake.tasks = [task('t1')];
            await service.sync('c1');
            readmeOnMain(lines('red', 'h'));
            const prepared = await service.prepareBaseMerge('c1', 'main') as { baseSha: string; headSha: string };
            turn('w1', 't1', () => fs.writeFileSync(waiting(), lines('blue and red', 'h')));
            await service.sync('c1');
            await service.finishBaseMerge('c1', 'main', prepared);
            readmeOnMain(lines('red', 'later'));
            expect(await service.prepareBaseMerge('c1', 'main')).to.deep.equal({ kind: 'pushed' });
            git(repo, ['commit', '-qam', 'agent work']);
            git(repo, ['fetch', '-q', 'origin']);
            git(repo, ['merge', '-q', '--no-edit', '-X', 'ours', 'origin/main']);
            expect(await service.hasUnpublishedCommits('c1')).to.equal(false);
            fs.writeFileSync(file(), lines('blue and red', 'mine'));
            git(repo, ['commit', '-qam', 'mine']);
            await service.pushOwnCommits('c1');
            expect(branch('README.md')).to.equal(lines('blue and red', 'mine'));
        });

        it('undoes a later turn on top of the merge, and an older one without it', async () => {
            await settled();
            turn('u2', 't2', () => fs.writeFileSync(path.join(repo, 'README.md'), 'navy and red\n'));
            turn('u3', 't3', () => fs.writeFileSync(path.join(repo, 'c.ts'), 'c\n'));
            await service.sync('c1');
            const restore = async (id: string, content: string): Promise<void> => {
                const target = fake.conv.checkpoints!.find(checkpoint => checkpoint.id === id)!;
                fs.rmSync(path.join(repo, 'c.ts'), { force: true });
                fs.writeFileSync(path.join(repo, 'README.md'), content);
                fake.conv = { ...fake.conv, checkpoints: [...fake.conv.checkpoints!, { ...snapshot(repo, `undo-${id}`, 'u3'), restoredFrom: target.commit }] };
                await service.sync('c1');
                expect(fake.records.at(-1)!.pr.lastError, id).to.equal(undefined);
            };
            await restore('u2-post', 'navy and red\n');
            expect(branch('README.md')).to.equal('navy and red\n');
            expect(branchFiles()).to.deep.equal(['README.md', 'theirs.ts']);
            await restore('u1-post', 'blue\n');
            expect(branch('README.md')).to.equal('blue\n');
            expect(branchFiles()).to.deep.equal(['README.md']);
            expect(fake.conv.taskPullRequest?.baseMerge).to.equal(undefined);
        });

        it('keeps what the agent settled when the push fails, and pushes over nobody', async () => {
            turn('u1', 't1', () => fs.writeFileSync(path.join(repo, 'README.md'), 'blue\n'));
            fake.tasks = [task('t1')];
            await service.sync('c1');
            changeBase({ 'README.md': 'red\n' });
            const prepared = await service.prepareBaseMerge('c1', 'main') as { baseSha: string; headSha: string };
            fs.writeFileSync(waiting(), 'both\n');
            service.pushFailure = 'rejected';
            const failure = await service.finishBaseMerge('c1', 'main', prepared).then(() => undefined, (error: Error) => error.message);
            expect(failure).to.equal('rejected');
            expect(fs.readFileSync(waiting(), 'utf8')).to.equal('both\n');
            expect(readme()).to.equal('blue\n');
            service.pushFailure = undefined;
            git(remote, ['update-ref', 'refs/heads/qaap/task/c1', 'refs/heads/main']);
            expect(await service.finishBaseMerge('c1', 'main', prepared)).to.deep.equal({ kind: 'foreign' });
            expect(branch('README.md')).to.equal('red\n');
        });
    });
});

/** A stand-in for the desktop `gh` / `GH_TOKEN` resolver: a fixed mode and token, counting invalidations. */
class FakeDesktopCredentials {
    invalidations = 0;
    constructor(readonly currentMode: string, readonly token: string | undefined) { }
    mode(): string {
        return this.currentMode;
    }
    async resolve(): Promise<{ token: string; source: string } | undefined> {
        return this.token ? { token: this.token, source: 'gh-cli' } : undefined;
    }
    invalidate(): void {
        this.invalidations++;
    }
}

describe('QaapTaskPullRequestService desktop owner token', function (): void {

    function createService(credentials: FakeDesktopCredentials): QaapTaskPullRequestService {
        const service = new QaapTaskPullRequestService();
        Object.assign(service, { desktopCredentials: credentials, sessions: undefined, ownerTokens: new QaapGithubOwnerTokenCache() });
        return service;
    }

    it('gives a skip-auth owner (no login or the local _dev user) the desktop credential once prepared', async () => {
        for (const owner of [undefined, '_dev']) {
            const service = createService(new FakeDesktopCredentials('desktop', 'gho_desktop'));
            expect(service.resolveOwnerToken(owner)).to.equal(undefined);
            await service.prepareOwnerToken(owner);
            expect(service.resolveOwnerToken(owner)).to.equal('gho_desktop');
        }
    });

    it('gives no desktop credential when the resolver is not in desktop mode', async () => {
        const service = createService(new FakeDesktopCredentials('none', 'gho_desktop'));
        await service.prepareOwnerToken(undefined);
        expect(service.resolveOwnerToken(undefined)).to.equal(undefined);
    });

    it('never gives the desktop credential to a named login', async () => {
        const service = createService(new FakeDesktopCredentials('desktop', 'gho_desktop'));
        await service.prepareOwnerToken('alice');
        expect(service.resolveOwnerToken('alice')).to.equal(undefined);
        expect(service.resolveOwnerToken(undefined)).to.equal(undefined);
    });

    it('forgets the desktop credential and invalidates the resolver when GitHub rejects it', async () => {
        const credentials = new FakeDesktopCredentials('desktop', 'gho_desktop');
        const service = createService(credentials);
        await service.prepareOwnerToken(undefined);
        service.forgetOwnerToken(undefined, 'gho_other');
        expect(service.resolveOwnerToken(undefined)).to.equal('gho_desktop');
        expect(credentials.invalidations).to.equal(0);
        service.forgetOwnerToken(undefined, 'gho_desktop');
        expect(service.resolveOwnerToken(undefined)).to.equal(undefined);
        expect(credentials.invalidations).to.equal(1);
    });
});

class CollectTurnsProbe extends QaapTaskPullRequestService {
    readonly skipLogs: Array<[string, string]> = [];

    collect(conv: QaapAgentConversation, afterUserMessageId: string | undefined): ReturnType<QaapTaskPullRequestService['collectNewTurns']> {
        return this.collectNewTurns(conv, afterUserMessageId);
    }

    /** Reference implementation preserving the original reverse-scan lookup semantics. */
    collectReference(conv: QaapAgentConversation, afterUserMessageId: string | undefined): ReturnType<QaapTaskPullRequestService['collectNewTurns']> {
        const users = conv.messages.filter(message => message.role === 'user');
        const startIndex = afterUserMessageId ? users.findIndex(message => message.id === afterUserMessageId) + 1 : 0;
        const checkpoints = conv.checkpoints ?? [];
        const all: ReturnType<QaapTaskPullRequestService['collectNewTurns']> = [];
        let previousPost: QaapConversationCheckpoint | undefined;
        for (let index = 0; index < users.length; index++) {
            const user = users[index];
            const post = [...checkpoints].reverse().find(checkpoint => checkpoint.messageId === user.id && checkpoint.kind !== 'pre-turn'
                && !checkpoint.restoredFrom && !!checkpoint.commit);
            const pre = [...checkpoints].reverse().find(checkpoint => checkpoint.messageId === user.id && checkpoint.kind === 'pre-turn' && !!checkpoint.commit)
                ?? previousPost;
            if (post && pre) {
                all.push({ userMessage: user, pre, post, index });
            } else if (post && index >= startIndex) {
                this.logSkipOnce(conv.id, `turn ${user.id} has no pre-turn checkpoint`);
            }
            previousPost = post ?? previousPost;
        }
        const restores = checkpoints.filter(checkpoint => !!checkpoint.restoredFrom);
        return all.filter((turn, position) => turn.index >= startIndex
            && !turn.userMessage.turnVerdict?.readOnly
            && !restores.some(restore => this.undoneBy(turn, position, all, restore)));
    }

    override logSkipOnce(conversationId: string, reason: string): void {
        this.skipLogs.push([conversationId, reason]);
    }
}

function makeConversation(messages: QaapAgentConversation['messages'], checkpoints?: QaapConversationCheckpoint[]): QaapAgentConversation {
    return {
        id: 'synthetic',
        cwd: '/tmp/synthetic',
        agentId: 'claude',
        title: 'synthetic',
        status: 'idle',
        createdAt: 0,
        updatedAt: 0,
        messages,
        ...(checkpoints ? { checkpoints } : {}),
    };
}

describe('QaapTaskPullRequestService collectNewTurns', function (): void {
    it('matches the reverse-scan semantics across 1,500 seeded cases (order, object identity, logs, restores, read-only, duplicates)', () => {
        let seed = 873791;
        const rnd = (n: number): number => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 8) % n;
        const probe = new CollectTurnsProbe();
        let cases = 0;

        for (let t = 0; t < 500; t++) {
            const n = 1 + rnd(28);
            const messages: QaapAgentConversation['messages'] = [];
            for (let i = 0; i < n; i++) {
                messages.push({
                    id: `u${rnd(n)}`,
                    role: rnd(4) ? 'user' : 'agent',
                    content: `m${i}`,
                    createdAt: i,
                    turnVerdict: { taskState: 'completed', readOnly: rnd(5) === 0, settledAt: i },
                });
            }
            const checkpoints: QaapConversationCheckpoint[] = [];
            const m = rnd(4 * n);
            for (let j = 0; j < m; j++) {
                checkpoints.push({
                    id: `c${j}`,
                    messageId: `u${rnd(n)}`,
                    label: `l${j}`,
                    ref: `refs/qaap/checkpoints/synthetic/c${j}`,
                    commit: rnd(8) ? `co${rnd(n)}` : '',
                    capturedAt: rnd(100),
                    ...(rnd(2) ? { kind: 'pre-turn' as const } : {}),
                    ...(rnd(5) ? {} : { restoredFrom: `co${rnd(n)}` }),
                });
            }
            const conv = makeConversation(messages, checkpoints);
            for (const cursor of [undefined, 'unknown', `u${rnd(n)}`]) {
                probe.skipLogs.length = 0;
                const expected = probe.collectReference(conv, cursor);
                const expectedLogs = [...probe.skipLogs];
                probe.skipLogs.length = 0;
                const actual = probe.collect(conv, cursor);
                const actualLogs = [...probe.skipLogs];

                expect(actualLogs).to.deep.equal(expectedLogs);
                expect(actual).to.deep.equal(expected);
                for (let i = 0; i < actual.length; i++) {
                    expect(actual[i].userMessage).to.equal(expected[i].userMessage);
                    expect(actual[i].pre).to.equal(expected[i].pre);
                    expect(actual[i].post).to.equal(expected[i].post);
                }
                cases++;
            }
        }
        expect(cases).to.equal(1500);
    });

    it('handles missing checkpoints, prototype-like message IDs, restores without commits, and read-only anchors', () => {
        const probe = new CollectTurnsProbe();
        const mkMsg = (id: string, createdAt: number, readOnly = false): QaapAgentConversation['messages'][number] => ({
            id,
            role: 'user',
            content: id,
            createdAt,
            turnVerdict: { taskState: 'completed', readOnly, settledAt: createdAt },
        });
        const mkCp = (
            id: string,
            messageId: string,
            commit: string,
            capturedAt: number,
            opts: Partial<Pick<QaapConversationCheckpoint, 'kind' | 'restoredFrom'>> = {},
        ): QaapConversationCheckpoint => ({
            id,
            messageId,
            label: id,
            ref: `refs/qaap/checkpoints/synthetic/${id}`,
            commit,
            capturedAt,
            ...opts,
        });

        const uProto = mkMsg('__proto__', 1);
        const uMissing = mkMsg('constructor', 2);
        const uReadOnly = mkMsg('toString', 3, true);
        const uAfter = mkMsg('after', 4);
        const uUndone = mkMsg('undone', 5);

        const preProtoOld = mkCp('p0', '__proto__', 'c0', 10, { kind: 'pre-turn' });
        const preProtoNew = mkCp('p1', '__proto__', 'c1', 11, { kind: 'pre-turn' });
        const preProtoEmpty = mkCp('p2', '__proto__', '', 12, { kind: 'pre-turn' });
        const postProtoOld = mkCp('q0', '__proto__', 'c2', 13);
        const postProtoNew = mkCp('q1', '__proto__', 'c3', 14);
        const postProtoEmpty = mkCp('q2', '__proto__', '', 15);
        const postProtoRestore = mkCp('q3', '__proto__', 'c4', 16, { restoredFrom: 'other' });
        const postReadOnly = mkCp('r1', 'toString', 'c5', 20);
        const postAfter = mkCp('a1', 'after', 'c6', 30);
        const postUndone = mkCp('d1', 'undone', 'c7', 40);
        const undoWithoutCommit = mkCp('undo', 'undone', '', 50, { restoredFrom: 'c6' });

        // First: no pre-turn on `constructor` before uProto produces a post checkpoint -> skipped log.
        const missingOnly = makeConversation(
            [uMissing, uProto],
            [mkCp('m1', 'constructor', 'cm1', 1), preProtoNew, postProtoNew],
        );
        expect(probe.collect(missingOnly, 'constructor').map(turn => turn.userMessage)).to.deep.equal([uProto]);
        expect(probe.skipLogs).to.deep.equal([]);
        expect(probe.collect(missingOnly, undefined).map(turn => turn.userMessage)).to.deep.equal([uProto]);
        expect(probe.skipLogs).to.deep.equal([['synthetic', 'turn constructor has no pre-turn checkpoint']]);

        // Second: latest valid pre/post wins, prototype-like IDs work, read-only turn supplies previousPost,
        // and a restore checkpoint with an empty commit still undoes later turns.
        probe.skipLogs.length = 0;
        const conv = makeConversation(
            [uProto, uReadOnly, uAfter, uUndone],
            [
                preProtoOld, preProtoNew, preProtoEmpty,
                postProtoOld, postProtoNew, postProtoEmpty, postProtoRestore,
                postReadOnly,
                postAfter,
                postUndone,
                undoWithoutCommit,
            ],
        );
        const turns = probe.collect(conv, undefined);
        expect(turns).to.have.length(2);
        expect(turns[0].userMessage).to.equal(uProto);
        expect(turns[0].pre).to.equal(preProtoNew);
        expect(turns[0].post).to.equal(postProtoNew);
        expect(turns[1].userMessage).to.equal(uAfter);
        expect(turns[1].pre).to.equal(postReadOnly);
        expect(turns[1].post).to.equal(postAfter);
        expect(probe.skipLogs).to.deep.equal([]);
    });

    it('scans checkpoints linearly instead of cloning and reversing them once per turn', () => {
        const turnCount = 200;
        const messages: QaapAgentConversation['messages'] = [];
        const rawCheckpoints: QaapConversationCheckpoint[] = [];
        for (let i = 0; i < turnCount; i++) {
            const id = `u${i}`;
            messages.push({
                id,
                role: 'user',
                content: id,
                createdAt: i * 2,
                turnVerdict: { taskState: 'completed', settledAt: i * 2 + 1 },
            });
            rawCheckpoints.push(
                { id: `pre-${i}`, messageId: id, label: 'pre', ref: `refs/qaap/checkpoints/s/pre-${i}`, commit: `pre-${i}`, capturedAt: i * 2, kind: 'pre-turn' },
                { id: `post-${i}`, messageId: id, label: 'post', ref: `refs/qaap/checkpoints/s/post-${i}`, commit: `post-${i}`, capturedAt: i * 2 + 1 },
            );
        }

        let elementReads = 0;
        const countedCheckpoints = new Proxy(rawCheckpoints, {
            get(target, prop, receiver): unknown {
                if (typeof prop === 'string' && /^(?:0|[1-9]\d*)$/.test(prop)) {
                    elementReads++;
                }
                return Reflect.get(target, prop, receiver);
            },
        });
        const probe = new CollectTurnsProbe();
        const turns = probe.collect(makeConversation(messages, countedCheckpoints), `u${turnCount - 1}`);
        expect(turns).to.deep.equal([]);
        // Two linear passes (index pre/post, collect restores) instead of 2 * turnCount full scans (160,000 reads).
        expect(elementReads).to.equal(rawCheckpoints.length * 2);
    });
});
