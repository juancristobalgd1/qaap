// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/* eslint-disable @typescript-eslint/no-explicit-any */
import { expect } from 'chai';
import type { QaapExternalTaskStatus, QaapRelayedExternalTaskOrigin } from '../common/qaap-external-task';
import { QaapExternalTaskNotifier } from './qaap-external-task-notifier';

/** Relayed (Linear) answers: one final answer per trigger, never before the trigger's own turn, never from autofix. */
describe('QaapExternalTaskNotifier (relayed sources)', () => {
    let conv: any;
    let queued: Array<{ key: string; handle: string; status: QaapExternalTaskStatus }>;
    let notifier: QaapExternalTaskNotifier;
    const savedFlag = process.env.QAAP_EXTERNAL_TASKS_LINEAR;

    const origin = (overrides: Partial<QaapRelayedExternalTaskOrigin> = {}): QaapRelayedExternalTaskOrigin => ({
        source: 'linear', owner: 'acme', repo: 'demo', repositoryId: 99, subjectKey: 'linear:i', subjectLabel: 'ENG-1',
        handle: 'handle-1', requester: 'alice', deliveryId: 'd-1', requestedAt: 1000, ...overrides,
    });

    const update = async (patch: Record<string, unknown>): Promise<void> => {
        conv = { ...conv, ...patch };
        (notifier as any).onConversationEvent({ type: 'updated', conversation: { id: conv.id, externalTask: conv.externalTask } });
        await Promise.all([...(notifier as any).chains.values()]);
    };

    beforeEach(() => {
        process.env.QAAP_EXTERNAL_TASKS_LINEAR = '1';
        queued = [];
        conv = {
            id: 'c1', status: 'streaming', externalTask: origin(),
            messages: [{ id: 'u1', role: 'user', content: 'task' }],
        };
        notifier = new QaapExternalTaskNotifier();
        const fields = notifier as any;
        fields.store = { get: () => conv };
        const told = new Set<string>();
        fields.tasks = {
            enqueueRelayed: (_conversationId: string, key: string, handle: string, status: QaapExternalTaskStatus) => {
                if (told.has(key)) {
                    return false;
                }
                told.add(key);
                queued.push({ key, handle, status });
                return true;
            },
        };
        fields.launcher = { postStatus: async () => true };
        fields.push = undefined;
    });

    afterEach(() => {
        if (savedFlag === undefined) {
            delete process.env.QAAP_EXTERNAL_TASKS_LINEAR;
        } else {
            process.env.QAAP_EXTERNAL_TASKS_LINEAR = savedFlag;
        }
    });

    it('announces the PR once the trigger\'s turn is over and the PR was synced after it', async () => {
        await update({ taskPullRequest: { number: 1, url: 'u', state: 'open', updatedAt: 2000 } });
        expect(queued).to.deep.equal([]);
        await update({ status: 'idle', messages: [...conv.messages, { id: 'a1', role: 'assistant', content: 'done' }] });
        expect(queued.map(entry => entry.key)).to.deep.equal(['final:d-1']);
        expect(queued[0].status.kind).to.equal('pull-request');
    });

    it('does not answer a follow-up with the previous PR before its own turn ran', async () => {
        await update({ status: 'idle', taskPullRequest: { number: 1, url: 'u', state: 'open', updatedAt: 2000 } });
        expect(queued).to.have.length(1);
        // The follow-up arrives: new delivery and time, its message is queued while the PR is still the old one.
        await update({
            externalTask: origin({ deliveryId: 'd-2', handle: 'handle-2', requestedAt: 3000 }),
            messages: [...conv.messages, { id: 'u2', role: 'user', content: 'more' }],
        });
        expect(queued).to.have.length(1);
        await update({ status: 'streaming' });
        await update({ status: 'idle', taskPullRequest: { number: 1, url: 'u', state: 'open', updatedAt: 4000 } });
        expect(queued.map(entry => `${entry.key}@${entry.handle}`)).to.deep.equal(['final:d-1@handle-1', 'final:d-2@handle-2']);
    });

    it('lets an autofix turn (same trigger) neither re-announce the PR nor report a failure', async () => {
        await update({ status: 'idle', taskPullRequest: { number: 1, url: 'u', state: 'open', updatedAt: 2000 } });
        await update({ messages: [...conv.messages, { id: 'fix', role: 'user', content: 'CI failed' }], status: 'streaming' });
        await update({ status: 'idle', taskPullRequest: { number: 1, url: 'u', state: 'open', updatedAt: 5000 } });
        await update({ messages: [...conv.messages, { id: 'err', role: 'assistant', content: '', error: 'boom' }] });
        expect(queued).to.have.length(1);
    });

    it('asks for the PR consent once per trigger', async () => {
        await update({ status: 'idle', taskPullRequest: { state: 'awaiting-consent' } });
        await update({ status: 'idle', taskPullRequest: { state: 'awaiting-consent' } });
        expect(queued.map(entry => entry.key)).to.deep.equal(['awaiting-consent:d-1']);
    });

    it('stays silent for a source that is off', async () => {
        delete process.env.QAAP_EXTERNAL_TASKS_LINEAR;
        await update({ status: 'idle', taskPullRequest: { number: 1, url: 'u', state: 'open', updatedAt: 2000 } });
        expect(queued).to.deep.equal([]);
    });
});
