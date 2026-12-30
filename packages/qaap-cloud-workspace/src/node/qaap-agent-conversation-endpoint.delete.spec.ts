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

    function build(owned: boolean, exits: { tasks?: Promise<boolean>; jobs?: Promise<boolean> } = {}): {
        order: string[];
        endpoint: QaapAgentConversationEndpoint;
        deleted: string[];
        removed: Array<Record<string, unknown>>;
    } {
        const deleted: string[] = [];
        const order: string[] = [];
        const removed: Array<Record<string, unknown>> = [];
        const conv = { id: 'c1', cwd: '/workspace/repos/users/alice/o/r/.wt', parallelBaseCwd: '/workspace/repos/users/alice/o/r', worktreeBranch: 'qaap/worktree/x' };
        const endpoint = Object.create(QaapAgentConversationEndpoint.prototype) as QaapAgentConversationEndpoint;
        Object.assign(endpoint, {
            store: {
                get: (id: string) => id === 'c1' ? conv : undefined,
                stopForDeletion: (id: string) => { order.push(`stop:${id}`); return exits.tasks; },
                delete: (id: string) => { order.push(`delete:${id}`); deleted.push(id); return true; },
                listAllGroupedByCwd: () => [],
            },
            worktrees: { removeForDeletedConversation: async (input: Record<string, unknown>) => { removed.push(input); return true; } },
            backgroundJobs: { waitForJobsExit: () => exits.jobs },
            closeConversationDevices: () => undefined,
            requireAuth: () => ({ kind: 'authenticated', userLogin: 'alice' }),
            auth: { ownsWorkspacePath: () => owned, denyForbidden: (res: DeleteRes) => { res.status(403).end(); } },
        });
        return { endpoint, order, deleted, removed };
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

    it('stops the conversation before deleting it, and only when the caller owns it', () => {
        const owned = build(true);
        del(owned.endpoint, 'c1', {}, fakeRes());
        expect(owned.order).to.deep.equal(['stop:c1', 'delete:c1']);
        const foreign = build(false);
        del(foreign.endpoint, 'c1', {}, fakeRes());
        expect(foreign.order).to.deep.equal([]);
    });

    it('answers at once and removes the worktree only after its agent and its jobs ended', async () => {
        let endTasks: (exited: boolean) => void = () => undefined;
        let endJobs: (exited: boolean) => void = () => undefined;
        const h = build(true, { tasks: new Promise(resolve => { endTasks = resolve; }), jobs: new Promise(resolve => { endJobs = resolve; }) });
        const res = fakeRes();
        del(h.endpoint, 'c1', { keepDirtyWorktree: '1' }, res);
        expect(res.statusCode).to.equal(204);
        expect(res.ended).to.equal(true);
        endTasks(true);
        await new Promise(resolve => setImmediate(resolve));
        expect(h.removed).to.deep.equal([]);
        endJobs(true);
        await new Promise(resolve => setImmediate(resolve));
        expect(h.removed).to.have.length(1);
        expect(h.removed[0]).to.include({ keepIfDirty: true });
    });

    it('keeps the worktree when a process never ended', async () => {
        const h = build(true, { tasks: Promise.resolve(false) });
        del(h.endpoint, 'c1', {}, fakeRes());
        await new Promise(resolve => setImmediate(resolve));
        expect(h.removed).to.deep.equal([]);
    });
});
