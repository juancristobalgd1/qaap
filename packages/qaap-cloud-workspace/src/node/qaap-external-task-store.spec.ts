// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { QAAP_EXTERNAL_TASK_DELIVERY_TTL_MS, QAAP_EXTERNAL_TASK_OUTBOX_MAX, QAAP_EXTERNAL_TASK_OUTBOX_TTL_MS, QaapExternalTaskStore } from './qaap-external-task-store';

class SpecExternalTaskStore extends QaapExternalTaskStore {
    constructor(protected readonly file: string) {
        super();
    }
    protected override databasePath(): string {
        return this.file;
    }
}

describe('QaapExternalTaskStore', () => {
    let dir: string;
    let store: SpecExternalTaskStore;

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-external-task-store-'));
        store = new SpecExternalTaskStore(path.join(dir, 'nested', 'store.sqlite'));
    });

    afterEach(() => {
        store.close();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('claims a delivery once and again after the TTL', () => {
        const now = 1_000_000;
        expect(store.claimDelivery('d1', now)).to.equal(true);
        expect(store.claimDelivery('d1', now + 1000)).to.equal(false);
        expect(store.claimDelivery('d2', now + 1000)).to.equal(true);
        expect(store.claimDelivery('d1', now + QAAP_EXTERNAL_TASK_DELIVERY_TTL_MS)).to.equal(true);
    });

    it('binds, looks up and unbinds an issue', () => {
        expect(store.conversationForIssue('github', 99, 7)).to.equal(undefined);
        expect(store.bindIssue('github', 99, 7, 'c1')).to.equal(true);
        expect(store.bindIssue('github', 99, 7, 'c1')).to.equal(true);
        expect(store.conversationForIssue('github', 99, 7)).to.equal('c1');
        expect(store.conversationForIssue('github', 99, 8)).to.equal(undefined);
        store.unbindIssue('github', 99, 7);
        expect(store.conversationForIssue('github', 99, 7)).to.equal(undefined);
    });

    it('refuses to bind an issue held by another conversation', () => {
        expect(store.bindIssue('github', 99, 7, 'c1')).to.equal(true);
        expect(store.bindIssue('github', 99, 7, 'c2')).to.equal(false);
        expect(store.conversationForIssue('github', 99, 7)).to.equal('c1');
    });

    it('marks each status notified once', () => {
        expect(store.markNotified('c1', 'started')).to.equal(true);
        expect(store.markNotified('c1', 'started')).to.equal(false);
        expect(store.markNotified('c1', 'failed')).to.equal(true);
        expect(store.markNotified('c2', 'started')).to.equal(true);
    });

    it('binds a relayed subject on the same rows as GitHub issues, without mixing sources', () => {
        expect(store.bindIssue('github', 99, 7, 'c1')).to.equal(true);
        expect(store.conversationForSubject('github', '99#7')).to.equal('c1');
        expect(store.bindSubject('linear', 'linear:abc', 'c2')).to.equal(true);
        expect(store.conversationForSubject('linear', 'linear:abc')).to.equal('c2');
        expect(store.conversationForSubject('slack', 'linear:abc')).to.equal(undefined);
        store.unbindSubject('linear', 'linear:abc');
        expect(store.conversationForSubject('linear', 'linear:abc')).to.equal(undefined);
    });

    it('queues a relayed status once, together with its notified mark, in order, until acknowledged', () => {
        expect(store.enqueueRelayed('c1', 'pr:3:m1', 'handle-1', { kind: 'pull-request', number: 3, url: 'u', needsAttention: false }, 10)).to.equal(true);
        expect(store.enqueueRelayed('c1', 'pr:3:m1', 'handle-1', { kind: 'pull-request', number: 3, url: 'u', needsAttention: false }, 11)).to.equal(false);
        expect(store.markNotified('c1', 'pr:3:m1')).to.equal(false);
        expect(store.enqueueRelayed('c1', 'no-changes:m2', 'handle-2', { kind: 'no-changes' }, 12)).to.equal(true);
        const entries = store.listOutbox();
        expect(entries.map(entry => entry.key)).to.deep.equal(['pr:3:m1', 'no-changes:m2']);
        expect(entries[0].seq).to.be.lessThan(entries[1].seq);
        expect(entries[1].handle).to.equal('handle-2');
        expect(store.ackOutbox([entries[0].seq, 999_999, -1])).to.equal(1);
        expect(store.listOutbox().map(entry => entry.key)).to.deep.equal(['no-changes:m2']);
    });

    it('keeps the outbox bounded: expired entries and the oldest beyond the cap go first', () => {
        store.enqueueRelayed('old', 'k', 'h', { kind: 'failed' }, 1);
        store.enqueueRelayed('c', 'k0', 'h', { kind: 'failed' }, QAAP_EXTERNAL_TASK_OUTBOX_TTL_MS + 10);
        expect(store.listOutbox().map(entry => entry.conversationId)).to.deep.equal(['c']);
        for (let i = 1; i < QAAP_EXTERNAL_TASK_OUTBOX_MAX + 5; i++) {
            store.enqueueRelayed('c', `k${i}`, 'h', { kind: 'failed' }, QAAP_EXTERNAL_TASK_OUTBOX_TTL_MS + 10);
        }
        const entries = store.listOutbox(QAAP_EXTERNAL_TASK_OUTBOX_MAX + 10);
        expect(entries.length).to.equal(QAAP_EXTERNAL_TASK_OUTBOX_MAX);
        expect(entries[entries.length - 1].key).to.equal(`k${QAAP_EXTERNAL_TASK_OUTBOX_MAX + 4}`);
    });
});
