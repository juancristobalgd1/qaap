// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QaapAgentConversationEndpoint } from './qaap-agent-conversation-endpoint';

interface DeleteRes { statusCode: number; ended: boolean; status(code: number): DeleteRes; json(payload: unknown): DeleteRes; end(): DeleteRes }

const fakeRes = (): DeleteRes => ({
    statusCode: 200,
    ended: false,
    status(code: number): DeleteRes { this.statusCode = code; return this; },
    json(): DeleteRes { this.ended = true; return this; },
    end(): DeleteRes { this.ended = true; return this; },
});

describe('QaapAgentConversationEndpoint DELETE /:id', () => {

    function build(owned: boolean): {
        endpoint: QaapAgentConversationEndpoint;
        deleted: string[];
        removed: Array<Record<string, unknown>>;
    } {
        const deleted: string[] = [];
        const removed: Array<Record<string, unknown>> = [];
        const conv = { id: 'c1', cwd: '/workspace/repos/users/alice/o/r/.wt', parallelBaseCwd: '/workspace/repos/users/alice/o/r', worktreeBranch: 'qaap/worktree/x' };
        const endpoint = Object.create(QaapAgentConversationEndpoint.prototype) as QaapAgentConversationEndpoint;
        Object.assign(endpoint, {
            store: {
                get: (id: string) => id === 'c1' ? conv : undefined,
                delete: (id: string) => { deleted.push(id); return true; },
                listAllGroupedByCwd: () => [],
            },
            worktrees: { removeForDeletedConversation: async (input: Record<string, unknown>) => { removed.push(input); return true; } },
            closeConversationDevices: () => undefined,
            requireAuth: () => ({ kind: 'authenticated', userLogin: 'alice' }),
            auth: { ownsWorkspacePath: () => owned, denyForbidden: (res: DeleteRes) => { res.status(403).end(); } },
        });
        return { endpoint, deleted, removed };
    }

    const del = (endpoint: QaapAgentConversationEndpoint, id: string, query: Record<string, unknown>, res: DeleteRes): void =>
        (endpoint as unknown as { handleDelete(req: unknown, res: unknown): void }).handleDelete({ params: { id }, query }, res);

    it('refuses a conversation the caller does not own and deletes nothing', () => {
        const h = build(false);
        const res = fakeRes();
        del(h.endpoint, 'c1', {}, res);
        expect(res.statusCode).to.equal(403);
        expect(h.deleted).to.deep.equal([]);
        expect(h.removed).to.deep.equal([]);
    });

    it('answers 404 for an unknown conversation', () => {
        const h = build(true);
        const res = fakeRes();
        del(h.endpoint, 'nope', {}, res);
        expect(res.statusCode).to.equal(404);
        expect(h.deleted).to.deep.equal([]);
    });

    it('deletes an owned conversation and cleans its worktree (default behaviour unchanged)', () => {
        const h = build(true);
        const res = fakeRes();
        del(h.endpoint, 'c1', {}, res);
        expect(res.statusCode).to.equal(204);
        expect(h.deleted).to.deep.equal(['c1']);
        expect(h.removed).to.have.length(1);
        expect(h.removed[0]).to.not.have.property('keepIfDirty');
    });

    it('passes keepIfDirty to the worktree cleanup with ?keepDirtyWorktree=1', () => {
        const h = build(true);
        const res = fakeRes();
        del(h.endpoint, 'c1', { keepDirtyWorktree: '1' }, res);
        expect(res.statusCode).to.equal(204);
        expect(h.removed[0]).to.include({ keepIfDirty: true });
    });
});
