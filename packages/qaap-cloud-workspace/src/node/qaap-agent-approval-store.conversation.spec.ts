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
