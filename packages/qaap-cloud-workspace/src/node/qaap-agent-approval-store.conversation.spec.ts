// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { QaapGithubAuthContext } from '@theia/qaap-shared-core/lib/node/qaap-github-auth-guard';
import { QaapAgentApprovalStore } from './qaap-agent-approval-store';
import { QaapToolGateAskBroker } from './qaap-tool-gate-ask-broker';

const ctx = { kind: 'user' } as unknown as QaapGithubAuthContext;
const request = { requestId: 'r1', toolUseId: 'call-1', toolName: '[User MCP: FO] ask_fo', toolInput: { q: 'hi' } };

describe('QaapAgentApprovalStore: approve for the conversation', () => {

    let broker: QaapToolGateAskBroker;
    let promptAnswers: string[];
    let owned: boolean;
    let store: QaapAgentApprovalStore;

    beforeEach(() => {
        broker = new QaapToolGateAskBroker();
        promptAnswers = [];
        owned = true;
        store = Object.create(QaapAgentApprovalStore.prototype) as QaapAgentApprovalStore;
        Object.assign(store, {
            gateAsks: broker,
            auth: { ownsWorkspacePath: () => owned },
            conversationStore: {
                get: () => ({ id: 'c1', cwd: '/w', agentId: 'claude', title: 'T' }),
                getActiveTaskIdForConversation: () => 'task-1',
            },
            taskRunner: {
                detail: async () => ({ state: 'running' }),
                respondToApprovalPrompt: (_task: string, action: string) => { promptAnswers.push(action); return true; },
            },
        });
    });

    it('settles an ask raised with a conversation scope as approve-conversation', async () => {
        const outcome = broker.ask('task-1', request, 5_000, undefined, { conversationScope: true });
        expect(await store.approveConversation(ctx, 'c1:tool:call-1')).to.deep.equal({ ok: true });
        expect(await outcome).to.equal('approve-conversation');
    });

    it('refuses an ask that nothing could remember, instead of degrading to a plain approve', async () => {
        const outcome = broker.ask('task-1', request, 5_000);
        const result = await store.approveConversation(ctx, 'c1:tool:call-1');
        expect(result.ok).to.equal(false);
        expect(promptAnswers, 'never forwarded to the process as a plain approve').to.deep.equal([]);
        expect(broker.count('task-1')).to.equal(1);
        broker.cancelTask('task-1');
        expect(await outcome).to.equal('cancelled');
    });

    it('answers "Conversation not found." for a conversation the caller does not own', async () => {
        owned = false;
        const outcome = broker.ask('task-1', request, 5_000, undefined, { conversationScope: true });
        expect(await store.approveConversation(ctx, 'c1:tool:call-1')).to.deep.equal({ ok: false, error: 'Conversation not found.' });
        expect(broker.count('task-1')).to.equal(1);
        broker.cancelTask('task-1');
        await outcome;
    });
});

describe('QaapAgentApprovalStore.list: worktree task conversations', () => {

    const worktree = '/tmp/qaap-worktrees/alice/task-1';
    const projectRoot = '/workspace/repos/users/alice/alice/DOMINIQ';
    let broker: QaapToolGateAskBroker;
    let store: QaapAgentApprovalStore;

    beforeEach(() => {
        broker = new QaapToolGateAskBroker();
        const conv = { id: 'c1', cwd: worktree, agentId: 'claude', title: 'T', messages: [] };
        store = Object.create(QaapAgentApprovalStore.prototype) as QaapAgentApprovalStore;
        Object.assign(store, {
            gateAsks: broker,
            auth: { ownsWorkspacePath: () => true },
            conversationStore: {
                whenReady: async () => undefined,
                listAllGroupedByCwd: () => [{ cwd: worktree, conversations: [{ id: 'c1' }] }],
                get: () => conv,
                getActiveTaskIdForConversation: () => 'task-1',
            },
            taskRunner: {
                getApprovalChannel: () => 'none',
                detail: async () => ({ state: 'running' }),
            },
        });
    });

    it('lists the gate ask of a conversation running in a worktree when queried by the conversation cwd', async () => {
        const outcome = broker.ask('task-1', request, 5_000);
        const approvals = await store.list(ctx, worktree);
        expect(approvals.map(item => item.conversationId)).to.deep.equal(['c1']);
        broker.cancelTask('task-1');
        await outcome;
    });

    it('does not list it when queried by the project root (the cwd the client used to send)', async () => {
        const outcome = broker.ask('task-1', request, 5_000);
        expect(await store.list(ctx, projectRoot)).to.deep.equal([]);
        broker.cancelTask('task-1');
        await outcome;
    });
});

describe('QaapAgentApprovalStore.list: the cards of a thread', () => {

    const chat = { id: 'chat', cwd: '/p/web', agentId: 'claude', title: 'Chat', messages: [] };
    let thread: Record<string, unknown>;
    let chatArchived: boolean;
    let mine: (cwd: string) => boolean;
    let broker: QaapToolGateAskBroker;
    let store: QaapAgentApprovalStore;

    beforeEach(() => {
        thread = { id: 'thread', cwd: '/w/1', agentId: 'claude', title: 'Login', messages: [], openedFromId: 'chat' };
        chatArchived = false;
        mine = () => true;
        broker = new QaapToolGateAskBroker();
        store = Object.create(QaapAgentApprovalStore.prototype) as QaapAgentApprovalStore;
        Object.assign(store, {
            gateAsks: broker,
            auth: { ownsWorkspacePath: (_ctx: unknown, cwd: string) => mine(cwd) },
            conversationStore: {
                whenReady: async () => undefined,
                listAllGroupedByCwd: () => [
                    { cwd: '/p/web', conversations: [{ ...chat, archived: chatArchived }] },
                    { cwd: '/w/1', conversations: [thread, { id: 'neighbour', cwd: '/w/1' }] },
                ],
                get: (id: string) => id === 'chat' ? chat : id === 'thread' ? thread : { ...thread, id, openedFromId: undefined },
                getActiveTaskIdForConversation: (id: string) => id === 'chat' ? undefined : `task-${id}`,
            },
            taskRunner: { getApprovalChannel: () => 'none' },
        });
        void broker.ask('task-thread', request, 5_000);
        void broker.ask('task-neighbour', request, 5_000);
    });

    afterEach(() => { broker.cancelTask('task-thread'); broker.cancelTask('task-neighbour'); });

    it('are listed for the chat that opened it, answered by the thread, and say so', async () => {
        const items = await store.list(ctx, '/p/web');
        expect(items.map(({ conversationId, parentConversationId, fromThread, conversationTitle }) => ({ conversationId, parentConversationId, fromThread, conversationTitle })))
            .to.deep.equal([{ conversationId: 'thread', parentConversationId: 'chat', fromThread: true, conversationTitle: 'Login' }]);
    });

    it('stay its own when the chat is gone, archived or in a workspace of somebody else', async () => {
        thread.openedFromId = 'deleted';
        expect(await store.list(ctx, '/p/web')).to.deep.equal([]);
        thread.openedFromId = 'chat';
        chatArchived = true;
        expect(await store.list(ctx, '/p/web')).to.deep.equal([]);
        chatArchived = false;
        mine = cwd => cwd !== '/p/web';
        expect(await store.list(ctx, '/p/web')).to.deep.equal([]);
        expect((await store.list(ctx, '/w/1')).map(item => item.parentConversationId)).to.deep.equal([undefined, undefined]);
        mine = cwd => cwd === '/p/web';
        expect(await store.list(ctx, '/p/web')).to.deep.equal([]);
    });
});
