// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { QaapSqliteStore, QaapSqliteConnectionRegistry } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import { QaapPushPreferencesStore } from './qaap-push-preferences-store';
import { QaapPushOutbox } from './qaap-push-outbox';
import { QaapWebPushService } from './qaap-web-push-service';
import { sanitizeQaapPushRequest } from './qaap-push-payload';

describe('notification preferences', () => {

    let directory: string;
    let store: QaapPushPreferencesStore;

    beforeEach(() => {
        directory = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-push-prefs-'));
        store = new QaapPushPreferencesStore();
        Object.assign(store, { sqlite: new QaapSqliteStore({ databasePath: path.join(directory, 'p.sqlite'), namespace: 'push-preferences' }) });
    });

    afterEach(() => {
        QaapSqliteConnectionRegistry.shared.closeUnder(directory);
        fs.rmSync(directory, { recursive: true, force: true });
    });

    it('starts with everything on and keeps what each account turned off', () => {
        expect(store.get('alice')).to.deep.equal({ disabled: [] });
        store.set('Alice', ['finished', 'nonsense' as never, 'finished']);
        expect(store.get('alice')).to.deep.equal({ disabled: ['finished'] });
        expect([store.allows('ALICE', 'finished'), store.allows('alice', 'attention'), store.allows('bob', 'finished')]).to.deep.equal([false, true, true]);
        // A notice for the operators has no kind and no switch.
        expect(store.allows('alice', undefined)).to.equal(true);
    });

    it('an unreadable store never silences a notification', () => {
        Object.assign(store, { sqlite: { get: () => { throw new Error('locked'); } } });
        const warn = console.warn;
        console.warn = () => undefined;
        try {
            expect(store.allows('alice', 'attention')).to.equal(true);
        } finally {
            console.warn = warn;
        }
    });

    it('keeps the kind from the tenant to the delivery, where the switch applies', async () => {
        const outbox = new QaapPushOutbox();
        outbox.enqueue({ title: 't', body: 'b', kind: 'pull-request' });
        const [queued] = outbox.drain();
        expect(sanitizeQaapPushRequest(queued)?.kind).to.equal('pull-request');
        expect(sanitizeQaapPushRequest({ title: 't', body: 'b', kind: 'evil' })).to.not.have.property('kind');

        const delivered: string[] = [];
        class TestPush extends QaapWebPushService {
            override isConfigured(): boolean { return true; }
            protected override async deliver(endpoint: string): Promise<void> { delivered.push(endpoint); }
        }
        const push = new TestPush();
        Object.assign(push, { preferences: store, outbox, subscriptions: { listForUser: async (login: string) => [{ userLogin: login, subscription: { endpoint: login, keys: {} } }] } });
        store.set('alice', ['pull-request']);
        for (const [userLogin, kind] of [['alice', 'pull-request'], ['alice', 'attention'], ['bob', 'pull-request'], ['alice', undefined]] as const) {
            await push.notify({ title: 't', body: 'b', userLogin, kind });
        }
        expect(delivered).to.deep.equal(['alice', 'bob', 'alice']);
    });
});
