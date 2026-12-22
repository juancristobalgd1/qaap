// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable, optional } from '@theia/core/shared/inversify';
import { KeyStoreService } from '@theia/core/lib/common/key-store';
import { nls } from '@theia/core/lib/common/nls';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { writeJsonAtomic } from './qaap-write-json-atomic';

/** Keychain service name of the harness environment values (one account per `<harnessId>/<NAME>`). */
export const QAAP_HARNESS_ENV_KEYCHAIN_SERVICE = 'qaap-harness-environment';

/** Fallback file when the OS credential store cannot be used (0600, directory 0700). */
export function defaultQaapHarnessEnvSecretFile(): string {
    return path.join(os.homedir(), '.qaap', 'secrets', 'harness-environment.json');
}

/**
 * Longest a keychain read may take before the caller gets {@link QaapKeychainWaitingError}. After an app update macOS
 * shows a permission window on the first read; the native call cannot be cancelled, so the wait is bounded here.
 */
export const QAAP_KEYCHAIN_READ_TIMEOUT_MS = 20_000;

/**
 * The OS credential store did not answer in time, most likely because macOS is asking for permission to read the
 * saved values. The message is fixed and user-facing: it carries no account and no value, and a failed task shows
 * it as its `Failed to start` line.
 */
export class QaapKeychainWaitingError extends Error {
    constructor() {
        super(nls.localize(
            'theia/qaap-cloud-workspace/keychainWaiting',
            'macOS is asking for permission to read your saved variables. '
            + 'On that computer, enter your password in the keychain window and choose Always Allow, then try again.',
        ));
        this.name = 'QaapKeychainWaitingError';
    }
}

type SecretFileShape = Record<string, string>;

/**
 * Values of the environment variables of Settings → Harness. Every value is a secret: it lives in the OS
 * credential store (Theia's keytar-backed `KeyStoreService`), or, when that store cannot be loaded, in a
 * 0600 JSON file of the Qaap data directory written atomically. Values never go to the preferences, to a
 * log, to an error message or to an HTTP response; errors are reduced to a fixed message.
 *
 * Desktop app only: the routes and the runner consult it only when `isQaapHarnessLaunchOverrideRuntime()`.
 */
@injectable()
export class QaapHarnessEnvSecretStore {

    @inject(KeyStoreService) @optional()
    protected readonly keyStore: KeyStoreService | undefined;

    protected filePath = defaultQaapHarnessEnvSecretFile();
    /** Set after the first failure of the OS store: later calls go straight to the file. */
    protected keyStoreUnavailable = false;
    /** Longest one keychain read may take; protected so specs can shorten it. */
    protected readTimeoutMs = QAAP_KEYCHAIN_READ_TIMEOUT_MS;
    /** Reads run one after another: at most one native read is in flight. */
    protected readQueue: Promise<void> = Promise.resolve();
    /**
     * Set while a timed-out native read has not settled. Keytar is not called again until it does; reads and writes
     * fail with {@link QaapKeychainWaitingError} at once. Cleared when the native call settles; its value is dropped.
     */
    protected stuckRead: Promise<void> | undefined;

    protected account(harnessId: string, name: string): string {
        return `${harnessId.trim().toLowerCase()}/${name}`;
    }

    async set(harnessId: string, name: string, value: string): Promise<void> {
        const account = this.account(harnessId, name);
        if (await this.tryKeyStore(store => store.setPassword(QAAP_HARNESS_ENV_KEYCHAIN_SERVICE, account, value))) {
            // A value written to the file before the keychain worked would otherwise shadow nothing but linger.
            await this.updateFile(file => { delete file[account]; });
            return;
        }
        await this.updateFile(file => { file[account] = value; });
    }

    async get(harnessId: string, name: string): Promise<string | undefined> {
        const account = this.account(harnessId, name);
        const fromKeyStore = await this.tryKeyStoreValue(store => store.getPassword(QAAP_HARNESS_ENV_KEYCHAIN_SERVICE, account));
        if (fromKeyStore !== undefined) {
            return fromKeyStore;
        }
        const fromFile = this.readFile()[account];
        return typeof fromFile === 'string' ? fromFile : undefined;
    }

    async has(harnessId: string, name: string): Promise<boolean> {
        return (await this.get(harnessId, name)) !== undefined;
    }

    async delete(harnessId: string, name: string): Promise<void> {
        const account = this.account(harnessId, name);
        await this.tryKeyStore(store => store.deletePassword(QAAP_HARNESS_ENV_KEYCHAIN_SERVICE, account));
        await this.updateFile(file => { delete file[account]; });
    }

    /** Removes every value of `harnessId` (Restore defaults, Delete harness). */
    async deleteAll(harnessId: string): Promise<void> {
        const prefix = `${harnessId.trim().toLowerCase()}/`;
        const accounts = await this.tryKeyStoreValue(store => store.keys(QAAP_HARNESS_ENV_KEYCHAIN_SERVICE));
        for (const account of accounts ?? []) {
            if (account.startsWith(prefix)) {
                await this.tryKeyStore(store => store.deletePassword(QAAP_HARNESS_ENV_KEYCHAIN_SERVICE, account));
            }
        }
        await this.updateFile(file => {
            for (const account of Object.keys(file)) {
                if (account.startsWith(prefix)) {
                    delete file[account];
                }
            }
        });
    }

    /** Values of `names` that are stored, by name. */
    async resolve(harnessId: string, names: readonly string[]): Promise<Record<string, string>> {
        const result: Record<string, string> = {};
        for (const name of names) {
            const value = await this.get(harnessId, name);
            if (value !== undefined) {
                result[name] = value;
            }
        }
        return result;
    }

    /**
     * A write or delete. It starts no native call while a read is stuck: the person is at the computer, so it
     * is refused with {@link QaapKeychainWaitingError} rather than waiting or falling back to the file.
     */
    protected async tryKeyStore(work: (store: KeyStoreService) => Promise<unknown>): Promise<boolean> {
        if (!this.keyStore || this.keyStoreUnavailable) {
            return false;
        }
        if (this.stuckRead) {
            throw new QaapKeychainWaitingError();
        }
        try {
            await work(this.keyStore);
            return true;
        } catch {
            this.markKeyStoreUnavailable();
            return false;
        }
    }

    /**
     * A read. A real rejection falls back to the file as before. A timeout is not a store failure: it rethrows
     * {@link QaapKeychainWaitingError} and the caller must not read the file instead.
     */
    protected async tryKeyStoreValue<T>(work: (store: KeyStoreService) => Promise<T | undefined>): Promise<T | undefined> {
        if (!this.keyStore || this.keyStoreUnavailable) {
            return undefined;
        }
        const keyStore = this.keyStore;
        let value: T | undefined;
        try {
            value = await this.readKeyStore(() => work(keyStore));
        } catch (error) {
            if (error instanceof QaapKeychainWaitingError) {
                throw error;
            }
            this.markKeyStoreUnavailable();
            return undefined;
        }
        // keytar answers `null` for a missing entry.
        // eslint-disable-next-line no-null/no-null
        return value !== null ? value : undefined;
    }

    protected markKeyStoreUnavailable(): void {
        // Never log the error: keytar messages may echo the account; the file takes over.
        this.keyStoreUnavailable = true;
        console.warn('[qaap-harness-env] OS credential store unavailable; harness variables use the private file store.');
    }

    /** Queues one keychain read behind the previous ones. Fails at once while an earlier read is stuck. */
    protected readKeyStore<T>(work: () => Promise<T>): Promise<T> {
        if (this.stuckRead) {
            return Promise.reject(new QaapKeychainWaitingError());
        }
        const run = this.readQueue.then(() => this.runKeyStoreRead(work));
        this.readQueue = run.then(() => undefined, () => undefined);
        return run;
    }

    protected async runKeyStoreRead<T>(work: () => Promise<T>): Promise<T> {
        if (this.stuckRead) {
            throw new QaapKeychainWaitingError();
        }
        const native = work();
        let timer: NodeJS.Timeout | undefined;
        const expired = new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new QaapKeychainWaitingError()), this.readTimeoutMs);
            // A pending read must not keep the backend process alive on its own.
            timer.unref();
        });
        try {
            return await Promise.race([native, expired]);
        } catch (error) {
            if (error instanceof QaapKeychainWaitingError) {
                // The OS call cannot be cancelled: it stays pending until it settles, then the store is usable again.
                const settle = (): void => { this.stuckRead = undefined; };
                this.stuckRead = native.then(settle, settle);
            }
            throw error;
        } finally {
            clearTimeout(timer);
        }
    }

    protected readFile(): SecretFileShape {
        try {
            const parsed: unknown = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
            return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as SecretFileShape : {};
        } catch {
            return {};
        }
    }

    protected async updateFile(change: (file: SecretFileShape) => void): Promise<void> {
        const exists = fs.existsSync(this.filePath);
        const file = this.readFile();
        const before = JSON.stringify(file);
        change(file);
        if (JSON.stringify(file) === before && (exists || Object.keys(file).length === 0)) {
            return;
        }
        const dir = path.dirname(this.filePath);
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        fs.chmodSync(dir, 0o700);
        try {
            await writeJsonAtomic(this.filePath, file, { mode: 0o600 });
        } catch {
            throw new Error('The harness variable could not be saved.');
        }
    }
}
