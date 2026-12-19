// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable } from '@theia/core/shared/inversify';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isQaapDesktopRuntime } from '@theia/qaap-adapters/lib/common/qaap-desktop-runtime';

/** File name of the restore store; it sits next to the preview registry file. */
export const QAAP_PREVIEW_RESTORE_FILE_NAME = 'preview-restore.json';
const STORE_FILE_MODE = 0o600;
const STORE_DIR_MODE = 0o700;

/**
 * Restore is on for the desktop app (the backend runs inside Electron) and off on hosted servers. `QAAP_PREVIEW_RESTORE=1`
 * forces it on, `QAAP_PREVIEW_RESTORE=0` forces it off. A tenant backend or a hosted cloud server is always off: the
 * veto wins over both the flag and the desktop runtime.
 */
export function resolveQaapPreviewRestoreEnabled(
    env: NodeJS.ProcessEnv = process.env,
    electron: boolean = isElectronBackend(),
): boolean {
    if (env.QAAP_TENANT_BACKEND_MODE?.trim() === '1' || env.QAAP_CLOUD_MODE?.trim().toLowerCase() === 'hosted') {
        return false;
    }
    const flag = env.QAAP_PREVIEW_RESTORE?.trim();
    if (flag === '0') {
        return false;
    }
    if (flag === '1') {
        return true;
    }
    return electron;
}

/** True when this backend is the desktop app's: `QAAP_DESKTOP` (set by the packaged app) or Electron running it. */
export function isElectronBackend(): boolean {
    return isQaapDesktopRuntime() || 'electron' in process.versions || process.env.ELECTRON_RUN_AS_NODE === '1';
}

/**
 * The exact launch a supervised dev server was started with, so the desktop app can start it again
 * after a restart on the same port and under the same preview identity. Deliberately holds no environment:
 * app env may carry secrets, so a child started with extra env is never stored.
 */
export interface QaapPreviewRestoreEntry {
    readonly previewId: string;
    readonly ownerLogin: string;
    /** Canonical run directory the preview was registered with. */
    readonly root: string;
    readonly port: number;
    /** Directory the child ran in (equal to `root` for supervised previews). */
    readonly cwd: string;
    /** argv as spawned, with `{{PORT}}` already replaced by the port. */
    readonly command: string;
    readonly args: readonly string[];
    readonly savedAt: number;
}

interface PersistedQaapPreviewRestoreStore {
    readonly version: 1;
    readonly entries: readonly QaapPreviewRestoreEntry[];
}

/**
 * Restore-store path: the directory of the preview registry file (`QAAP_PREVIEW_REGISTRY_PATH`, or the
 * same NODE_ENV-dependent default the registry uses). Kept in step with `resolvePreviewRegistryPath`
 * in `@theia/qaap-shared-core` (not exported there).
 */
export function resolveQaapPreviewRestoreStorePath(env: NodeJS.ProcessEnv = process.env): string {
    const configured = env.QAAP_PREVIEW_REGISTRY_PATH?.trim();
    const registryPath = configured || (env.NODE_ENV === 'production'
        ? '/workspace/.qaap/dev-previews.json'
        : path.join(os.homedir(), '.qaap', 'dev-previews.json'));
    return path.join(path.dirname(registryPath), QAAP_PREVIEW_RESTORE_FILE_NAME);
}

/**
 * Persisted launch plans of supervised preview dev servers, keyed by preview id. Written by the
 * supervisor when a child is spawned, removed on an explicit stop. Missing or corrupt files read as
 * empty; writes are atomic (temp file + rename) and owner-only.
 */
@injectable()
export class QaapPreviewRestoreStore {

    /** Store file location. Overridable so tests can point the store at a temp directory. */
    protected storePath(): string {
        return resolveQaapPreviewRestoreStorePath();
    }

    /** Every valid entry on disk. A missing, unreadable or malformed file yields no entries. */
    load(): QaapPreviewRestoreEntry[] {
        let text: string;
        try {
            text = fs.readFileSync(this.storePath(), 'utf8');
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
                console.warn('[qaap-preview-restore] Could not read the restore store:', error);
            }
            return [];
        }
        try {
            const parsed = JSON.parse(text) as Partial<PersistedQaapPreviewRestoreStore>;
            if (parsed?.version !== 1 || !Array.isArray(parsed.entries)) {
                return [];
            }
            return parsed.entries.filter(isQaapPreviewRestoreEntry).map(copyEntry);
        } catch {
            console.warn('[qaap-preview-restore] The restore store is corrupt; ignoring it.');
            return [];
        }
    }

    /** The stored entry for `previewId`, if any. */
    get(previewId: string): QaapPreviewRestoreEntry | undefined {
        return this.load().find(entry => entry.previewId === previewId);
    }

    /** Inserts or replaces the entry for `entry.previewId`. */
    save(entry: QaapPreviewRestoreEntry): void {
        const others = this.load().filter(candidate => candidate.previewId !== entry.previewId);
        this.write([...others, copyEntry(entry)]);
    }

    /** Removes the entry for `previewId`. Returns true when one was present. */
    remove(previewId: string): boolean {
        const entries = this.load();
        const remaining = entries.filter(entry => entry.previewId !== previewId);
        if (remaining.length === entries.length) {
            return false;
        }
        this.write(remaining);
        return true;
    }

    /** Drops every entry that `keep` rejects (used to prune stale or orphaned entries). */
    prune(keep: (entry: QaapPreviewRestoreEntry) => boolean): number {
        const entries = this.load();
        const kept = entries.filter(keep);
        if (kept.length !== entries.length) {
            this.write(kept);
        }
        return entries.length - kept.length;
    }

    protected write(entries: readonly QaapPreviewRestoreEntry[]): void {
        const storePath = this.storePath();
        const temp = `${storePath}.${process.pid}.tmp`;
        try {
            fs.mkdirSync(path.dirname(storePath), { recursive: true, mode: STORE_DIR_MODE });
            fs.writeFileSync(temp, JSON.stringify({ version: 1, entries } satisfies PersistedQaapPreviewRestoreStore), { mode: STORE_FILE_MODE });
            fs.renameSync(temp, storePath);
            try { fs.chmodSync(storePath, STORE_FILE_MODE); } catch { /* best effort */ }
        } catch (error) {
            console.warn('[qaap-preview-restore] Could not write the restore store:', error);
            try { fs.unlinkSync(temp); } catch { /* ignore */ }
        }
    }
}

function isQaapPreviewRestoreEntry(value: unknown): value is QaapPreviewRestoreEntry {
    const candidate = value as Partial<QaapPreviewRestoreEntry> | undefined;
    if (!candidate || typeof candidate !== 'object') {
        return false;
    }
    if (typeof candidate.previewId !== 'string' || candidate.previewId.length === 0
        || typeof candidate.ownerLogin !== 'string'
        || typeof candidate.root !== 'string' || typeof candidate.cwd !== 'string'
        || typeof candidate.command !== 'string' || candidate.command.length === 0
        || !Array.isArray(candidate.args) || !candidate.args.every(arg => typeof arg === 'string')
        || !Number.isInteger(candidate.port) || candidate.port! <= 0 || candidate.port! > 65535
        || typeof candidate.savedAt !== 'number' || !Number.isFinite(candidate.savedAt)) {
        return false;
    }
    // An `extraEnv` written by an older build is ignored: it is never restored.
    return true;
}

function copyEntry(entry: QaapPreviewRestoreEntry): QaapPreviewRestoreEntry {
    return {
        previewId: entry.previewId,
        ownerLogin: entry.ownerLogin,
        root: entry.root,
        port: entry.port,
        cwd: entry.cwd,
        command: entry.command,
        args: [...entry.args],
        savedAt: entry.savedAt,
    };
}
