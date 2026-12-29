// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

// All fixtures are synthetic and written to a temporary directory.

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as sinon from 'sinon';
import { QaapSqliteConnectionRegistry, QaapSqliteStore } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import type { QaapPushSubscriptionJson } from '../common/qaap-cloud-api-types';
import { QaapPushSubscriptionStore, type StoredPushSubscription } from './qaap-push-subscription-store';

class TestPushSubscriptionStore extends QaapPushSubscriptionStore {
    constructor(database: QaapSqliteStore) {
        super();
        this.sqliteStore = database;
    }
}

function subscriptionFor(name: string): QaapPushSubscriptionJson {
    return {
        endpoint: `https://push.invalid/${name}`,
        keys: { auth: 'a'.repeat(22), p256dh: 't'.repeat(87) },
    } as QaapPushSubscriptionJson;
}

describe('QaapPushSubscriptionStore writes', () => {
    let directory: string;
    let legacyPath: string;
    let database: QaapSqliteStore;
    let store: TestPushSubscriptionStore;

    beforeEach(() => {
        directory = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-push-subscriptions-'));
        legacyPath = path.join(directory, 'push-subscriptions.json');
        database = new QaapSqliteStore({
            databasePath: path.join(directory, 'push-subscriptions.sqlite'),
            namespace: 'push-subscriptions',
            legacyPath,
        });
        store = new TestPushSubscriptionStore(database);
    });

    afterEach(() => {
        sinon.restore();
        QaapSqliteConnectionRegistry.shared.closeUnder(directory);
        fs.rmSync(directory, { recursive: true, force: true });
    });

    function seedRows(count: number): void {
        for (let index = 0; index < count; index++) {
            const subscription = subscriptionFor(`seed-${index}`);
            database.set<StoredPushSubscription>(subscription.endpoint, {
                userLogin: `user${index}`,
                subscription,
                createdAt: new Date(0).toISOString(),
            });
        }
    }

    async function errorOf(operation: Promise<void>): Promise<Error | undefined> {
        try {
            await operation;
            return undefined;
        } catch (error) {
            return error as Error;
        }
    }

    it('does not read the stored rows on upsert or remove', async () => {
        seedRows(50);
        const list = sinon.spy(database, 'list');

        await store.upsert('Alice', subscriptionFor('alice'));
        await store.remove(subscriptionFor('seed-0').endpoint);

        expect(list.callCount).to.equal(0);
        const remaining = await store.listAll();
        // 50 seeded rows + Alice - the removed seed row.
        expect(remaining).to.have.lengthOf(50);
    });

    it('imports the legacy file before the write so its rows survive the write', async () => {
        const legacy = subscriptionFor('legacy');
        fs.writeFileSync(legacyPath, JSON.stringify({
            [legacy.endpoint]: { userLogin: 'bob', subscription: legacy, createdAt: new Date(0).toISOString() },
        }));

        await store.upsert('Alice', subscriptionFor('alice'));

        const endpoints = (await store.listAll()).map(row => row.subscription.endpoint).sort();
        expect(endpoints).to.deep.equal([legacy.endpoint, subscriptionFor('alice').endpoint].sort());
    });

    it('still writes when the legacy file is malformed', async () => {
        fs.writeFileSync(legacyPath, 'not json');

        await store.upsert('Alice', subscriptionFor('alice'));

        const rows = await store.listAll();
        expect(rows.map(row => row.subscription.endpoint)).to.deep.equal([subscriptionFor('alice').endpoint]);
    });

    it('propagates write errors from upsert and remove', async () => {
        sinon.stub(database, 'set').throws(new Error('disk full'));
        const upsertError = await errorOf(store.upsert('alice', subscriptionFor('alice')));
        expect(upsertError?.message).to.equal('disk full');

        sinon.restore();
        sinon.stub(database, 'delete').throws(new Error('disk locked'));
        const removeError = await errorOf(store.remove(subscriptionFor('alice').endpoint));
        expect(removeError?.message).to.equal('disk locked');
    });

    it('lowercases the login on write and matches users case-insensitively without mixing tenants', async () => {
        await store.upsert('ALICE', subscriptionFor('alice'));
        await store.upsert('bob', subscriptionFor('bob'));

        const alice = await store.listForUser('Alice');
        expect(alice.map(row => row.userLogin)).to.deep.equal(['alice']);
        expect(alice[0].subscription.endpoint).to.equal(subscriptionFor('alice').endpoint);
        expect((await store.listForUser('BOB')).map(row => row.userLogin)).to.deep.equal(['bob']);
        expect(await store.listForUser('carol')).to.deep.equal([]);
        expect(await store.listAll()).to.have.lengthOf(2);
    });

    it('removes only the subscription with the given endpoint', async () => {
        await store.upsert('alice', subscriptionFor('alice'));
        await store.upsert('bob', subscriptionFor('bob'));

        await store.remove(subscriptionFor('alice').endpoint);

        expect((await store.listAll()).map(row => row.userLogin)).to.deep.equal(['bob']);
    });
});
