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
import { QAAP_HARNESS_ENV_KEYCHAIN_SERVICE, QaapHarnessEnvSecretStore, QaapKeychainWaitingError } from './qaap-harness-env-secret-store';

/** Short enough for a spec; the store reads it through its protected field. */
const TIMEOUT_MS = 30;
const SECRET = 'sk-keychain-wait-never-printed';

interface Gate {
    readonly promise: Promise<void>;
    open(): void;
}

function gate(): Gate {
    let open!: () => void;
    const promise = new Promise<void>(resolve => { open = resolve; });
    return { promise, open };
}

/**
 * In-memory OS credential store that counts calls. `hang` makes every read wait on a gate (a keychain window the
 * person has not answered yet); `failReads` makes every read reject (a keytar that cannot load).
 */
class CountingKeyStore implements KeyStoreService {
    readonly entries = new Map<string, string>();
    readCalls = 0;
    writeCalls = 0;
    /** Native reads started and not yet answered. */
    inFlight = 0;
    maxInFlight = 0;
    hang: Promise<void> | undefined;
    failReads: Error | undefined;

    protected async read<T>(answer: () => T): Promise<T> {
        this.readCalls++;
        this.inFlight++;
        this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
        try {
            if (this.failReads) {
                throw this.failReads;
            }
            if (this.hang) {
                await this.hang;
            }
            return answer();
        } finally {
            this.inFlight--;
        }
    }

    async getPassword(service: string, account: string): Promise<string | undefined> {
        return this.read(() => this.entries.get(`${service}|${account}`));
    }

    async keys(service: string): Promise<string[]> {
        return this.read(() => [...this.entries.keys()].filter(key => key.startsWith(`${service}|`)).map(key => key.slice(service.length + 1)));
    }

    async setPassword(service: string, account: string, password: string): Promise<void> {
        this.writeCalls++;
        this.entries.set(`${service}|${account}`, password);
    }

    async deletePassword(service: string, account: string): Promise<boolean> {
        this.writeCalls++;
        return this.entries.delete(`${service}|${account}`);
    }

    async findPassword(): Promise<string | undefined> {
        return undefined;
    }

    async findCredentials(): Promise<Array<{ account: string, password: string }>> {
        return [];
    }
}

/** Resolves with the error `work` rejects with, or `undefined` when it resolves. */
async function errorOf(work: () => Promise<unknown>): Promise<unknown> {
    try {
        await work();
        return undefined;
    } catch (error) {
        return error;
    }
}

/** Lets the event loop run the settle callbacks of a native call that was just released. */
const flush = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 5));

describe('QaapHarnessEnvSecretStore while the keychain waits for the person', () => {
    let dir: string;
    let filePath: string;
    let keyStore: CountingKeyStore;
    let store: QaapHarnessEnvSecretStore;
    let release: Gate;
    let warn: sinon.SinonStub;

    /** The account key the store uses for `harness` / `TOKEN`, in the native service. */
    const account = 'harness/TOKEN';
    const nativeKey = `${QAAP_HARNESS_ENV_KEYCHAIN_SERVICE}|${account}`;

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-keychain-wait-'));
        filePath = path.join(dir, 'secrets.json');
        keyStore = new CountingKeyStore();
        release = gate();
        store = new QaapHarnessEnvSecretStore();
        Object.assign(store, { keyStore, filePath, readTimeoutMs: TIMEOUT_MS });
        warn = sinon.stub(console, 'warn');
    });

    afterEach(() => {
        // Settle any native read the spec left pending, so no promise outlives the spec.
        release.open();
        sinon.restore();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('answers a read that outlasts the timeout with the fixed waiting error, without the account or the value', async () => {
        keyStore.entries.set(nativeKey, SECRET);
        keyStore.hang = release.promise;

        const error = await errorOf(() => store.get('harness', 'TOKEN'));

        expect(error).to.be.instanceOf(QaapKeychainWaitingError);
        const message = (error as Error).message;
        expect(message).to.not.contain(SECRET);
        expect(message).to.not.contain('TOKEN');
        expect(message).to.not.contain('harness');
    });

    it('never returns the file value on a timeout, and does not mark the store unavailable', async () => {
        fs.writeFileSync(filePath, JSON.stringify({ [account]: 'old-file-value' }));
        keyStore.hang = release.promise;

        const error = await errorOf(() => store.get('harness', 'TOKEN'));

        expect(error).to.be.instanceOf(QaapKeychainWaitingError);
        expect(Reflect.get(store, 'keyStoreUnavailable')).to.equal(false);
        expect(warn.called).to.equal(false);
    });

    it('never runs two native reads at once: the second waits for the first to answer', async () => {
        keyStore.entries.set(`${QAAP_HARNESS_ENV_KEYCHAIN_SERVICE}|harness/A`, 'value-a');
        keyStore.entries.set(`${QAAP_HARNESS_ENV_KEYCHAIN_SERVICE}|harness/B`, 'value-b');
        keyStore.hang = release.promise;

        const first = store.get('harness', 'A');
        const second = store.get('harness', 'B');
        await flush();

        expect(keyStore.readCalls).to.equal(1);
        expect(keyStore.inFlight).to.equal(1);

        release.open();

        expect(await first).to.equal('value-a');
        expect(await second).to.equal('value-b');
        expect(keyStore.maxInFlight).to.equal(1);
    });

    it('fails a read queued behind a timed-out one at once, without another native call', async () => {
        keyStore.hang = release.promise;

        const first = errorOf(() => store.get('harness', 'TOKEN'));
        const queued = errorOf(() => store.get('harness', 'TOKEN'));

        expect(await first).to.be.instanceOf(QaapKeychainWaitingError);
        expect(await queued).to.be.instanceOf(QaapKeychainWaitingError);
        expect(keyStore.readCalls).to.equal(1);
    });

    it('fails a later read at once while the timed-out native read is still pending', async () => {
        keyStore.hang = release.promise;
        expect(await errorOf(() => store.get('harness', 'TOKEN'))).to.be.instanceOf(QaapKeychainWaitingError);

        const started = Date.now();
        const later = await errorOf(() => store.get('harness', 'TOKEN'));

        expect(later).to.be.instanceOf(QaapKeychainWaitingError);
        expect(Date.now() - started).to.be.lessThan(TIMEOUT_MS);
        expect(keyStore.readCalls).to.equal(1);
    });

    it('resolve and has fail the same way and never read the file', async () => {
        fs.writeFileSync(filePath, JSON.stringify({ [account]: 'old-file-value' }));
        keyStore.hang = release.promise;

        expect(await errorOf(() => store.resolve('harness', ['TOKEN']))).to.be.instanceOf(QaapKeychainWaitingError);
        expect(await errorOf(() => store.has('harness', 'TOKEN'))).to.be.instanceOf(QaapKeychainWaitingError);
        expect(keyStore.readCalls).to.equal(1);
    });

    it('recovers once the pending native read settles, and does not keep its value', async () => {
        keyStore.entries.set(nativeKey, 'value-before-release');
        keyStore.hang = release.promise;
        expect(await errorOf(() => store.get('harness', 'TOKEN'))).to.be.instanceOf(QaapKeychainWaitingError);

        release.open();
        await flush();
        keyStore.hang = undefined;

        expect(await store.get('harness', 'TOKEN')).to.equal('value-before-release');
        // The late answer of the timed-out read was dropped: the second get asked the keystore again.
        expect(keyStore.readCalls).to.equal(2);
    });

    it('still falls back to the file on a real rejection, as before', async () => {
        fs.writeFileSync(filePath, JSON.stringify({ [account]: 'from-file' }));
        keyStore.failReads = new Error('keytar cannot load');

        expect(await store.get('harness', 'TOKEN')).to.equal('from-file');
        expect(Reflect.get(store, 'keyStoreUnavailable')).to.equal(true);
    });

    it('refuses a write while a read is pending: no native write, no file write', async () => {
        keyStore.hang = release.promise;
        expect(await errorOf(() => store.get('harness', 'TOKEN'))).to.be.instanceOf(QaapKeychainWaitingError);

        expect(await errorOf(() => store.set('harness', 'TOKEN', SECRET))).to.be.instanceOf(QaapKeychainWaitingError);
        expect(await errorOf(() => store.delete('harness', 'TOKEN'))).to.be.instanceOf(QaapKeychainWaitingError);
        expect(keyStore.writeCalls).to.equal(0);
        expect(fs.existsSync(filePath)).to.equal(false);
    });

    it('writes normally again after the pending read settles', async () => {
        keyStore.hang = release.promise;
        expect(await errorOf(() => store.get('harness', 'TOKEN'))).to.be.instanceOf(QaapKeychainWaitingError);
        release.open();
        await flush();
        keyStore.hang = undefined;

        await store.set('harness', 'TOKEN', SECRET);

        expect(keyStore.entries.get(nativeKey)).to.equal(SECRET);
        expect(keyStore.writeCalls).to.equal(1);
    });
});
