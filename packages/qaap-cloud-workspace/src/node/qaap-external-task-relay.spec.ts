// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/* eslint-disable @typescript-eslint/no-explicit-any */
import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { QaapSecretCipher } from '@theia/qaap-persistence/lib/node/qaap-secret-cipher';
import { QaapSqliteConnectionRegistry } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import type { QaapRelayedExternalTaskOutboxEntry, QaapRelayedExternalTaskOutboxPage } from '../common/qaap-external-task';
import { GithubApiError } from '@theia/qaap-shared-core/lib/node/qaap-github-api';
import { QAAP_EXTERNAL_INTEGRATION_MAX_REPLIES_PER_HANDLE, QaapExternalIntegrationStore, type QaapExternalIntegrationOpenTask } from './qaap-external-integration-store';
import { QaapExternalTaskRelay, type QaapRelayedExternalTaskReply } from './qaap-external-task-relay';

const CONV = '11111111-2222-4333-8444-555555555555';
const CONV_B = '22222222-2222-4333-8444-555555555555';

describe('QaapExternalTaskRelay', () => {
    const connections = new QaapSqliteConnectionRegistry();
    let dir: string;
    let store: QaapExternalIntegrationStore;
    let relay: QaapExternalTaskRelay;
    let page: QaapRelayedExternalTaskOutboxPage | undefined;
    let acked: number[][];
    let posted: Array<{ handle: string; reply: QaapRelayedExternalTaskReply }>;
    let keptAlive: string[];
    let publishOk: boolean;
    let head: { number: number; headRef: string; headRepositoryId?: number; baseRepositoryId?: number } | Error;
    let headsAsked: string[];
    let task: QaapExternalIntegrationOpenTask;
    const alice = { login: 'alice', githubId: 11 };
    const savedFlag = process.env.QAAP_EXTERNAL_TASKS_LINEAR;

    const entry = (overrides: Partial<QaapRelayedExternalTaskOutboxEntry> = {}): QaapRelayedExternalTaskOutboxEntry => ({
        seq: 1, handle: task.handle, conversationId: CONV, key: 'pr:4:m1',
        status: { kind: 'pull-request', number: 4, url: 'https://evil.example/phish', needsAttention: false }, at: 0, ...overrides,
    });

    beforeEach(() => {
        process.env.QAAP_EXTERNAL_TASKS_LINEAR = '1';
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-relay-'));
        store = new QaapExternalIntegrationStore({
            databasePath: path.join(dir, 'integrations.sqlite'), connections, cipher: new QaapSecretCipher([{ kid: 'k', key: Buffer.alloc(32, 2) }]), env: {},
        });
        task = store.openTask({
            source: 'linear', workspaceId: 'org-1', owner: alice, target: { agentSessionId: 's-1' },
            repository: { owner: 'acme', repo: 'demo', repositoryId: 99 }, subjectKey: 'linear:i-1',
        });
        store.setConversation(task.handle, CONV);
        page = undefined;
        acked = [];
        posted = [];
        keptAlive = [];
        publishOk = true;
        head = { number: 4, headRef: `qaap/task/${CONV}`, headRepositoryId: 99, baseRepositoryId: 99 };
        headsAsked = [];
        relay = new QaapExternalTaskRelay();
        const fields = relay as any;
        fields.dispatcher = {
            readOutbox: async () => page,
            ackOutbox: async (_requester: unknown, seqs: number[]) => { acked.push(seqs); return true; },
        };
        fields.sessions = {
            listSessionsForLogin: () => [{ accessToken: 'gh', user: { provider: 'github', login: 'alice', githubId: 11 } }],
            markTokenRejected: () => undefined,
        };
        fields.pullRequests = { isTestMode: () => false };
        fields.pullRequestHead = async (_token: string, owner: string, repo: string, number: number) => {
            headsAsked.push(`${owner}/${repo}#${number}`);
            if (head instanceof Error) {
                throw head;
            }
            return head;
        };
        fields.publisherProvider = {
            getContributions: () => [{
                source: 'linear',
                store: () => store,
                publish: async (published: QaapExternalIntegrationOpenTask, reply: QaapRelayedExternalTaskReply) => {
                    if (publishOk) {
                        posted.push({ handle: published.handle, reply });
                    }
                    return publishOk;
                },
                keepAlive: async (alive: QaapExternalIntegrationOpenTask) => { keptAlive.push(alive.handle); },
            }],
        };
    });

    afterEach(() => {
        if (savedFlag === undefined) {
            delete process.env.QAAP_EXTERNAL_TASKS_LINEAR;
        } else {
            process.env.QAAP_EXTERNAL_TASKS_LINEAR = savedFlag;
        }
        connections.closeAll();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('announces a pull request GitHub confirms on the task branch, with a URL it builds itself', async () => {
        page = { entries: [entry()], active: [] };
        await relay.poll('alice');
        expect(headsAsked).to.deep.equal(['acme/demo#4']);
        expect(posted).to.deep.equal([{ handle: task.handle, reply: { kind: 'pull-request', number: 4, url: 'https://github.com/acme/demo/pull/4', needsAttention: false, updated: false } }]);
        expect(acked).to.deep.equal([[1]]);
        expect(store.getOpenTask(task.handle)?.published).to.deep.equal(['pr:4:m1']);
    });

    it('accepts the task service\'s fresh branch (-2), and drops another branch, a fork or a missing PR', async () => {
        head = { number: 4, headRef: `qaap/task/${CONV}-2`, headRepositoryId: 99, baseRepositoryId: 99 };
        page = { entries: [entry()], active: [] };
        await relay.poll('alice');
        expect(posted).to.have.length(1);
        for (const bad of [
            { number: 4, headRef: 'qaap/task/someone-else', headRepositoryId: 99, baseRepositoryId: 99 },
            { number: 4, headRef: `qaap/task/${CONV}`, headRepositoryId: 1234, baseRepositoryId: 99 },
            { number: 4, headRef: `qaap/task/${CONV}x`, headRepositoryId: 99, baseRepositoryId: 99 },
        ]) {
            head = bad;
            page = { entries: [entry({ seq: 9, key: `pr:${bad.headRef}:${bad.headRepositoryId}` })], active: [] };
            await relay.poll('alice');
        }
        head = new GithubApiError('missing', 404);
        page = { entries: [entry({ seq: 10, key: 'pr:missing' })], active: [] };
        await relay.poll('alice');
        expect(posted).to.have.length(1);
        expect(acked.slice(1)).to.deep.equal([[9], [9], [9], [10]]);
    });

    it('caps replies per handle even within one page, and posts a key once', async () => {
        page = {
            entries: Array.from({ length: 30 }, (_value, index) => entry({ seq: index + 1, key: index < 5 ? 'same' : `k${index}`, status: { kind: 'failed' } })),
            active: [],
        };
        await relay.poll('alice');
        expect(posted.length).to.equal(QAAP_EXTERNAL_INTEGRATION_MAX_REPLIES_PER_HANDLE);
        const published = store.getOpenTask(task.handle)!.published;
        expect(published.filter(key => key === 'same')).to.have.length(1);
        expect(published).to.have.length(QAAP_EXTERNAL_INTEGRATION_MAX_REPLIES_PER_HANDLE);
        expect(acked[0]).to.have.length(30);
    });

    it('adopts the conversation of a handle whose start answer was lost', async () => {
        const lost = store.openTask({
            source: 'linear', workspaceId: 'org-1', owner: alice, target: { agentSessionId: 's-3' },
            repository: { owner: 'acme', repo: 'demo', repositoryId: 99 }, subjectKey: 'linear:i-3',
        });
        page = { entries: [entry({ handle: lost.handle, conversationId: CONV_B, key: 'final:d', status: { kind: 'no-changes' } })], active: [] };
        await relay.poll('alice');
        expect(store.getOpenTask(lost.handle)?.conversationId).to.equal(CONV_B);
        expect(posted).to.deep.equal([{ handle: lost.handle, reply: { kind: 'no-changes' } }]);
    });

    it('gives up on an entry that keeps failing, so it cannot block the queue', async () => {
        publishOk = false;
        page = { entries: [entry({ key: 'failed:m', status: { kind: 'failed' } })], active: [] };
        for (let i = 0; i < 39; i++) {
            await relay.poll('alice');
        }
        expect(acked.every(seqs => seqs.length === 0)).to.equal(true);
        await relay.poll('alice');
        expect(acked[acked.length - 1]).to.deep.equal([1]);
    });

    it('drops entries for handles of another login, another conversation, or unknown kinds — and posts none of their words', async () => {
        const bobTask = store.openTask({
            source: 'linear', workspaceId: 'org-1', owner: { login: 'bob', githubId: 22 }, target: { agentSessionId: 's-2' },
            repository: { owner: 'acme', repo: 'demo', repositoryId: 99 }, subjectKey: 'linear:i-2',
        });
        store.setConversation(bobTask.handle, CONV_B);
        page = {
            entries: [
                entry({ seq: 1, handle: bobTask.handle, conversationId: CONV_B, key: 'failed:x', status: { kind: 'failed' } }),
                entry({ seq: 2, handle: 'made-up-handle-000000', key: 'failed:y', status: { kind: 'failed' } }),
                entry({ seq: 3, conversationId: 'conv-other', key: 'failed:z', status: { kind: 'failed' } }),
                entry({ seq: 4, key: 'k', status: { kind: 'started', taskUrl: 'https://evil.example' } as any }),
                entry({ seq: 5, key: 'no-changes:m', status: { kind: 'no-changes', body: 'AGENT WORDS' } as any }),
            ],
            active: [],
        };
        await relay.poll('alice');
        expect(posted).to.deep.equal([{ handle: task.handle, reply: { kind: 'no-changes' } }]);
        expect(acked).to.deep.equal([[1, 2, 3, 4, 5]]);
    });

    it('keeps an entry for the next poll when the source cannot be reached, and never posts a key twice', async () => {
        publishOk = false;
        page = { entries: [entry({ key: 'failed:m', status: { kind: 'failed' } })], active: [] };
        await relay.poll('alice');
        expect(acked).to.deep.equal([[]]);
        publishOk = true;
        await relay.poll('alice');
        expect(posted).to.have.length(1);
        // The ack was lost and the tenant sends it again: recorded, so not posted again.
        await relay.poll('alice');
        expect(posted).to.have.length(1);
        expect(acked[2]).to.deep.equal([1]);
    });

    it('does nothing for a backend that is not running', async () => {
        page = undefined;
        await relay.poll('alice');
        expect(acked).to.deep.equal([]);
    });

    it('keeps a running task\'s session alive at most every ten minutes', async () => {
        page = { entries: [], active: [task.handle, 'someone-else'] };
        await relay.poll('alice');
        expect(keptAlive).to.deep.equal([]);
        (relay as any).now = () => Date.now() + 11 * 60 * 1000;
        await relay.poll('alice');
        expect(keptAlive).to.deep.equal([task.handle]);
    });
});
