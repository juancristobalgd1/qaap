// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    QAAP_INSTALL_LOCK_FALLBACK_NAME,
    QAAP_INSTALL_LOCK_NAME,
    QAAP_INSTALL_LOCK_OWNER_FILE,
    QAAP_INSTALL_LOCK_STALE_MINUTES,
} from '@theia/qaap-shared-core/lib/common/qaap-project-install-lock';

/** A live install lock: who holds it (`bootstrap`, `qaaq-bg`, or unknown while it is being written). */
export interface QaapActiveInstallLock {
    readonly lockPath: string;
    readonly holder?: string;
    readonly pid?: number;
}

/**
 * Reads the project install lock written by `guardQaapInstallCommand` (see qaap-project-install-lock.ts):
 * the backend side of the same protocol. Pure `stat`/`read`, so it works whatever uid or sandbox holds it.
 */
export class QaapProjectInstallLockReader {

    /** The lock path for an install run in `cwd`; mirrors the shell guard's lookup exactly. */
    lockPathFor(cwd: string): string {
        const start = this.realpath(cwd);
        let dir = start;
        for (;;) {
            const dotGit = path.join(dir, '.git');
            const stat = this.statOrUndefined(dotGit);
            if (stat?.isDirectory()) {
                return path.join(dotGit, QAAP_INSTALL_LOCK_NAME);
            }
            if (stat?.isFile()) {
                const gitDir = this.readGitDirPointer(dotGit, dir);
                if (gitDir && this.statOrUndefined(gitDir)?.isDirectory()) {
                    return path.join(gitDir, QAAP_INSTALL_LOCK_NAME);
                }
                break;
            }
            const parent = path.dirname(dir);
            if (parent === dir) {
                break;
            }
            dir = parent;
        }
        return path.join(start, QAAP_INSTALL_LOCK_FALLBACK_NAME);
    }

    /** The live lock covering `cwd`, or `undefined` when there is none or it is stale. */
    activeLock(cwd: string, now: number = Date.now()): QaapActiveInstallLock | undefined {
        const lockPath = this.lockPathFor(cwd);
        const dirStat = this.statOrUndefined(lockPath);
        if (!dirStat?.isDirectory()) {
            return undefined;
        }
        const ownerPath = path.join(lockPath, QAAP_INSTALL_LOCK_OWNER_FILE);
        const ownerStat = this.statOrUndefined(ownerPath);
        const refreshedAt = Math.max(dirStat.mtimeMs, ownerStat?.mtimeMs ?? 0);
        if (now - refreshedAt > QAAP_INSTALL_LOCK_STALE_MINUTES * 60_000) {
            return undefined;
        }
        let owner = '';
        try {
            owner = fs.readFileSync(ownerPath, 'utf8');
        } catch {
            // Just created and not written yet: fresh, so still held.
        }
        const [pidText, host, holder] = owner.trim().split(/\s+/);
        const pid = /^\d+$/.test(pidText ?? '') ? Number(pidText) : undefined;
        if (pid !== undefined && host === this.hostId() && !this.isPidAlive(pid)) {
            return undefined;
        }
        return { lockPath, ...(holder ? { holder } : {}), ...(pid !== undefined ? { pid } : {}) };
    }

    /** Same value as the guard's `$(uname -n)/$(readlink /proc/self/ns/pid)`. */
    protected hostId(): string {
        let namespace = '';
        try {
            namespace = fs.readlinkSync('/proc/self/ns/pid');
        } catch {
            // Not Linux.
        }
        return `${os.hostname()}/${namespace}`;
    }

    /** `kill -0`: EPERM means the pid exists under another uid, so it is alive. */
    protected isPidAlive(pid: number): boolean {
        try {
            process.kill(pid, 0);
            return true;
        } catch (error) {
            return (error as NodeJS.ErrnoException).code === 'EPERM';
        }
    }

    protected readGitDirPointer(dotGitFile: string, dir: string): string | undefined {
        try {
            const match = /^gitdir: *(.+)$/m.exec(fs.readFileSync(dotGitFile, 'utf8'));
            const target = match?.[1].trim();
            return target ? path.resolve(dir, target) : undefined;
        } catch {
            return undefined;
        }
    }

    protected realpath(cwd: string): string {
        try {
            return fs.realpathSync(cwd);
        } catch {
            return path.resolve(cwd);
        }
    }

    protected statOrUndefined(target: string): fs.Stats | undefined {
        try {
            return fs.statSync(target);
        } catch {
            return undefined;
        }
    }
}
