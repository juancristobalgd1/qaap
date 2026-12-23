// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as sinon from 'sinon';
import type { KeyStoreService } from '@theia/core/lib/common/key-store';
import { QAAP_ENV_VARS_ALL_PROJECTS_SCOPE } from '@theia/qaap-shared-core/lib/common/qaap-environment-variables-protocol';
import { QaapSqliteConnectionRegistry } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import { QaapHarnessEnvSecretStore, QaapKeychainWaitingError } from '../qaap-harness-env-secret-store';
import { QAAP_ENV_VARS_UNREADABLE_LOG, QaapEnvVarInjection } from './qaap-env-var-injection';
import { QaapEnvVarStore, QaapEnvVarStoreError } from './qaap-env-var-store';

/** One registry per spec file: every registry installs its own process exit hook. */
const connections = new QaapSqliteConnectionRegistry();
const SECRET = 'sk-env-var-wait-never-printed';
const TIMEOUT_MS = 30;

/** In-memory credential store; `hang` holds every read until the gate opens (a keychain window). */
class GatedKeyStore implements KeyStoreService {
    readonly entries = new Map<string, string>();
    hang: Promise<void> | undefined;
    protected async gate(): Promise<void> {
        if (this.hang) {
            await this.hang;
        }
    }
    async setPassword(service: string, account: string, password: string): Promise<void> { this.entries.set(`${service}|${account}`, password); }
    async getPassword(service: string, account: string): Promise<string | undefined> { await this.gate(); return this.entries.get(`${service}|${account}`); }
    async deletePassword(service: string, account: string): Promise<boolean> { return this.entries.delete(`${service}|${account}`); }
    async findPassword(): Promise<string | undefined> { return undefined; }
    async findCredentials(): Promise<Array<{ account: string, password: string }>> { return []; }
    async keys(service: string): Promise<string[]> {
        await this.gate();
        return [...this.entries.keys()].filter(key => key.startsWith(`${service}|`)).map(key => key.slice(service.length + 1));
    }
}

async function errorOf(work: () => Promise<unknown>): Promise<unknown> {
    try {
        await work();
        return undefined;
    } catch (error) {
        return error;
    }
}

describe('user environment variables while the keychain waits for the person', () => {
    let dir: string;
    let keyStore: GatedKeyStore;
    let store: QaapEnvVarStore;
    let injection: QaapEnvVarInjection;
    let release: () => void;
    let warn: sinon.SinonStub;

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-env-var-wait-'));
        keyStore = new GatedKeyStore();
        const secrets = new QaapHarnessEnvSecretStore();
        Object.assign(secrets, { keyStore, filePath: path.join(dir, 'secrets.json'), readTimeoutMs: TIMEOUT_MS });
        store = new QaapEnvVarStore().configure({
            databasePath: path.join(dir, 'env.sqlite'),
            connections,
            mode: 'keychain',
            requireEncryption: false,
        });
        Object.assign(store, { secrets });
        injection = new QaapEnvVarInjection();
        Object.assign(injection, { store });
        warn = sinon.stub(console, 'warn');
    });

    afterEach(() => {
        release?.();
        sinon.restore();
        connections.closeUnder(dir);
        fs.rmSync(dir, { recursive: true, force: true });
    });

    /**
     * Stores one variable while the keychain answers, then holds the keychain: one read times out, so the store
     * is in the waiting state for every later call of the spec.
     */
    async function storeThenWait(): Promise<void> {
        await store.upsert('alice', { scope: QAAP_ENV_VARS_ALL_PROJECTS_SCOPE, name: 'DB_URL', value: SECRET });
        let open!: () => void;
        keyStore.hang = new Promise<void>(resolve => { open = resolve; });
        release = open;
        expect(await errorOf(() => store.resolve('alice', undefined))).to.be.instanceOf(QaapKeychainWaitingError);
    }

    describe('store', () => {
        it('lets the waiting error through resolve, so a turn can refuse to start without its variables', async () => {
            await storeThenWait();

            const error = await errorOf(() => store.resolve('alice', undefined));

            expect(error).to.be.instanceOf(QaapKeychainWaitingError);
        });

        it('reports an edit that needs the stored value as keychain-waiting, and keeps the row', async () => {
            await storeThenWait();

            const error = await errorOf(() => store.upsert('alice', { scope: QAAP_ENV_VARS_ALL_PROJECTS_SCOPE, name: 'DB_URL' }));

            expect(error).to.be.instanceOf(QaapEnvVarStoreError);
            expect((error as QaapEnvVarStoreError).code).to.equal('keychain-waiting');
            expect(store.list('alice', QAAP_ENV_VARS_ALL_PROJECTS_SCOPE).map(variable => variable.name)).to.deep.equal(['DB_URL']);
        });

        it('reports a new value as keychain-waiting without writing the index', async () => {
            await storeThenWait();

            const error = await errorOf(() => store.upsert('alice', { scope: QAAP_ENV_VARS_ALL_PROJECTS_SCOPE, name: 'OTHER', value: 'x' }));

            expect((error as QaapEnvVarStoreError).code).to.equal('keychain-waiting');
            expect(store.list('alice', QAAP_ENV_VARS_ALL_PROJECTS_SCOPE).map(variable => variable.name)).to.deep.equal(['DB_URL']);
        });

        it('reports a removal as keychain-waiting and keeps the variable', async () => {
            await storeThenWait();

            const error = await errorOf(() => store.remove('alice', QAAP_ENV_VARS_ALL_PROJECTS_SCOPE, 'DB_URL'));

            expect((error as QaapEnvVarStoreError).code).to.equal('keychain-waiting');
            expect(store.list('alice', QAAP_ENV_VARS_ALL_PROJECTS_SCOPE).map(variable => variable.name)).to.deep.equal(['DB_URL']);
        });
    });

    describe('injection', () => {
        it('rethrows the waiting error from applyTo, so the spawner can fail instead of starting bare', async () => {
            await storeThenWait();
            const env: NodeJS.ProcessEnv = { KEEP: 'yes' };

            const error = await errorOf(() => injection.applyTo(env, 'alice', undefined));

            expect(error).to.be.instanceOf(QaapKeychainWaitingError);
            expect(env).to.deep.equal({ KEEP: 'yes' });
        });

        it('still swallows any other read failure, as before', async () => {
            Object.assign(injection, { store: { resolve: () => Promise.reject(new Error('disk')) } });

            expect(await injection.resolve('alice', undefined)).to.deep.equal({});
            expect(warn.calledWith(QAAP_ENV_VARS_UNREADABLE_LOG)).to.equal(true);
        });

        it('starts a terminal without the variables while the keychain waits, with the fixed line', async () => {
            await storeThenWait();

            const merged = await injection.mergeTerminalEnv({ EXPLICIT: 'terminal' }, 'alice', undefined);

            expect(merged).to.deep.equal({ EXPLICIT: 'terminal' });
            expect(warn.calledWith(QAAP_ENV_VARS_UNREADABLE_LOG)).to.equal(true);
        });
    });
});
