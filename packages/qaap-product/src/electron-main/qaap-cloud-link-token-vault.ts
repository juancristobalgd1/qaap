// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as fs from 'fs';
import * as path from 'path';

/** The part of Electron `safeStorage` the vault uses (replaced by a fake in tests). */
export interface QaapSafeStorageLike {
    isEncryptionAvailable(): boolean;
    encryptString(plainText: string): Buffer;
    decryptString(encrypted: Buffer): string;
}

/** What is kept for a linked desktop. Only ever on disk encrypted by the OS keychain (`safeStorage`). */
export interface QaapCloudLinkStoredToken {
    readonly token: string;
    readonly login: string;
    readonly deviceName: string;
    /** The cloud the token belongs to: a token is never sent to another one. */
    readonly cloudUrl: string;
    readonly linkedAt: number;
}

export type QaapCloudLinkStoreResult = 'stored' | 'unavailable';

/**
 * What the token file says right now. `none`: no file, or decrypted content that is not a link (a definite "not linked").
 * `unknown`: the file exists but cannot be decrypted at the moment (`safeStorage` unavailable, keychain locked or denied),
 * so a link may well exist.
 */
export type QaapCloudLinkReadState =
    | { readonly kind: 'linked'; readonly stored: QaapCloudLinkStoredToken }
    | { readonly kind: 'none' }
    | { readonly kind: 'unknown' };

/**
 * The desktop's link token at rest: one file under the app's userData directory, encrypted with Electron `safeStorage`
 * (Keychain on macOS, DPAPI on Windows, libsecret/kwallet on Linux). Where `safeStorage` cannot encrypt, nothing is
 * stored: a plain-text fallback would leave a token able to act for the account readable by any process of the user.
 */
export class QaapCloudLinkTokenVault {

    constructor(
        protected readonly safeStorage: QaapSafeStorageLike,
        protected readonly filePath: string,
    ) { }

    isAvailable(): boolean {
        try {
            return this.safeStorage.isEncryptionAvailable();
        } catch {
            return false;
        }
    }

    store(record: QaapCloudLinkStoredToken): QaapCloudLinkStoreResult {
        if (!this.isAvailable()) {
            return 'unavailable';
        }
        const encrypted = this.safeStorage.encryptString(JSON.stringify(record));
        fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
        const temporary = `${this.filePath}.${process.pid}.tmp`;
        fs.writeFileSync(temporary, encrypted, { mode: 0o600 });
        fs.renameSync(temporary, this.filePath);
        return 'stored';
    }

    /** The stored link, or `undefined` when there is none, it cannot be decrypted right now or it is malformed. */
    read(): QaapCloudLinkStoredToken | undefined {
        const state = this.readState();
        return state.kind === 'linked' ? state.stored : undefined;
    }

    /**
     * Tells a definite "not linked" (no file, or decrypted content that is not a link) from "cannot tell right now" (the file
     * exists but `safeStorage` is unavailable or decryption throws, e.g. while macOS asks for keychain permission). Never
     * changes or deletes the file, and never logs its content.
     */
    readState(): QaapCloudLinkReadState {
        let encrypted: Buffer;
        try {
            encrypted = fs.readFileSync(this.filePath);
        } catch (error) {
            return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { kind: 'none' } : { kind: 'unknown' };
        }
        if (!this.isAvailable()) {
            return { kind: 'unknown' };
        }
        let plainText: string;
        try {
            plainText = this.safeStorage.decryptString(encrypted);
        } catch {
            return { kind: 'unknown' };
        }
        const stored = this.parse(plainText);
        return stored ? { kind: 'linked', stored } : { kind: 'none' };
    }

    clear(): void {
        fs.rmSync(this.filePath, { force: true });
    }

    /** The link in decrypted content, or `undefined` when it is malformed (a definite "not linked"). */
    protected parse(plainText: string): QaapCloudLinkStoredToken | undefined {
        try {
            const value = JSON.parse(plainText) as Partial<QaapCloudLinkStoredToken>;
            if (typeof value.token === 'string' && typeof value.login === 'string' && typeof value.cloudUrl === 'string') {
                return {
                    token: value.token,
                    login: value.login,
                    deviceName: typeof value.deviceName === 'string' ? value.deviceName : '',
                    cloudUrl: value.cloudUrl,
                    linkedAt: typeof value.linkedAt === 'number' ? value.linkedAt : 0,
                };
            }
        } catch {
            /* malformed: treated as not linked */
        }
        return undefined;
    }
}
