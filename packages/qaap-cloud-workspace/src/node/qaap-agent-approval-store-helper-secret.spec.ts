// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { buildSecretRequestApproval, buildSecretApprovalId } from '../common/qaap-agent-approval';
import { QaapAgentApprovalStore } from './qaap-agent-approval-store';

/** A secret card of a helper's conversation (c2, worktree /helper-wt) that its parent (c1, /repo) should show. */
describe('approval listing of a helper\'s secret card', () => {
    const helper = { id: 'c2', cwd: '/helper-wt', agentId: 'claude', title: 'Helper title', parentConversationId: 'c1' };
    const parent = { id: 'c1', cwd: '/repo', agentId: 'claude', title: 'Parent' };
    const pending = { id: '0123456789abcdef0123456789abcdef', label: 'Sudo', reason: 'install', fields: [{ name: 'value', label: 'Sudo', secret: true }], createdAt: 1, expiresAt: 2, origin: 'mcp' as const, requester: { title: 'Helper title', agent: 'claude', branch: 'qaap/helper' } };

    function storeWith(owned: readonly string[], cwdOf: Record<string, unknown>, helperEntries: readonly unknown[] = [{
        taskId: 'task-helper', conversationId: 'c2', parentConversationId: 'c1', summary: pending,
    }]): QaapAgentApprovalStore {
        const store = Object.create(QaapAgentApprovalStore.prototype) as Record<string, unknown>;
        store.secretService = { listPendingHelperEntries: () => helperEntries };
        store.conversationStore = {
            listAllGroupedByCwd: () => [{ cwd: '/helper-wt', conversations: [{ id: 'c2', cwd: '/helper-wt', parentConversationId: 'c1' }] }],
            get: (id: string) => cwdOf[id],
            getActiveTaskIdForConversation: (id: string) => (id === 'c2' ? 'task-helper' : undefined),
        };
        store.auth = { ownsWorkspacePath: (_ctx: unknown, cwd: string) => owned.includes(cwd) };
        return store as unknown as QaapAgentApprovalStore;
    }

    function list(store: QaapAgentApprovalStore, cwd: string | undefined): Map<string, { id: string; parentConversationId?: string; conversationId: string; secret?: Record<string, unknown> }> {
        const byId = new Map();
        (store as unknown as { listHelperSecretCards: (ctx: unknown, cwd: string | undefined, byId: Map<string, unknown>) => void }).listHelperSecretCards({}, cwd, byId);
        return byId;
    }

    it('lists the helper\'s card under the helper\'s id, linked to the parent, when the caller owns both workspaces', () => {
        const store = storeWith(['/repo', '/helper-wt'], { c1: parent, c2: helper });
        const byId = list(store, undefined);
        const card = byId.get(buildSecretApprovalId('c2', pending.id))!;
        expect(card).to.not.equal(undefined);
        expect(card.conversationId).to.equal('c2');
        expect(card.parentConversationId).to.equal('c1');
        expect(card.secret).to.deep.include({ requesterTitle: 'Helper title', requesterAgent: 'claude', requesterBranch: 'qaap/helper' });
        expect(card.secret).to.not.have.property('viaCommand');
    });

    it('follows the parent\'s cwd filter, and drops the card when the caller does not own the parent workspace', () => {
        expect(list(storeWith(['/repo', '/helper-wt'], { c1: parent, c2: helper }), '/helper-wt').size).to.equal(0);
        expect(list(storeWith(['/repo', '/helper-wt'], { c1: parent, c2: helper }), '/repo').size).to.equal(1);
        expect(list(storeWith(['/helper-wt'], { c1: parent, c2: helper }), undefined).size).to.equal(0);
    });

    it('reads no conversation at all when no helper has a pending request', () => {
        const store = storeWith(['/repo', '/helper-wt'], { c1: parent, c2: helper }, []);
        (store as unknown as { conversationStore: { listAllGroupedByCwd: () => never } }).conversationStore.listAllGroupedByCwd = (): never => {
            throw new Error('listAllGroupedByCwd must not be called again');
        };
        expect(list(store, undefined).size).to.equal(0);
    });

    it('drops a helper entry whose conversation is no longer the one with that task', () => {
        const store = storeWith(['/repo', '/helper-wt'], { c1: parent, c2: helper }, [{
            taskId: 'task-stale', conversationId: 'c2', parentConversationId: 'c1', summary: pending,
        }]);
        expect(list(store, undefined).size).to.equal(0);
    });

    it('frames a helper card without a title when the helper only sanitized to nothing', () => {
        const card = buildSecretRequestApproval(
            { id: 'c2', cwd: '/helper-wt', agentId: 'claude', title: '' } as never,
            'task-helper',
            { ...pending, requester: undefined, fromHelper: true },
            'c1'
        );
        expect(card.parentConversationId).to.equal('c1');
        expect(card.secret).to.deep.include({ fromHelper: true });
        expect(card.secret).to.not.have.property('requesterTitle');
    });

    it('carries no requester labels and no parent link for a card built without them', () => {
        const card = buildSecretRequestApproval(
            { id: 'c9', cwd: '/repo', agentId: 'claude', title: 'Own' } as never,
            'task-own',
            { ...pending, requester: undefined, origin: 'cli' }
        );
        expect(card.parentConversationId).to.equal(undefined);
        expect(card.secret).to.deep.include({ viaCommand: true });
        expect(card.secret).to.not.have.property('requesterTitle');
    });
});
