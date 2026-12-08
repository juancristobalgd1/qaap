// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { QAAP_CLOUD_HANDOFF_EXCHANGE_DIR_NAME, QAAP_HANDOFF_MAX_BODY_BYTES } from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-transfer-protocol';

const EXCHANGE_FILE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(req|res)$/;

/**
 * Where the desktop backend and the Electron main process hand each other handoff bodies (up to ~116 MB, too large for
 * the JSON IPC channel): a private directory under the OS temp dir (mode 0700, owned by this user, never a symlink).
 * Only files named `<uuid>.req` / `<uuid>.res` directly inside it are ever read.
 */
export class QaapCloudHandoffExchange {

    constructor(protected readonly root: string = path.join(os.tmpdir(), `${QAAP_CLOUD_HANDOFF_EXCHANGE_DIR_NAME}-${QaapCloudHandoffExchange.userSegment()}`)) { }

    static userSegment(): string {
        try {
            const info = os.userInfo();
            return info.uid >= 0 ? String(info.uid) : info.username.replace(/[^A-Za-z0-9_-]/g, '_') || 'user';
        } catch {
            return 'user';
        }
    }

    /** The directory, created when missing; refuses one that is a symlink or belongs to another user. */
    directory(): string {
        fs.mkdirSync(this.root, { recursive: true, mode: 0o700 });
        const stat = fs.lstatSync(this.root);
        if (!stat.isDirectory() || stat.isSymbolicLink()) {
            throw new Error('The handoff exchange directory is not a plain directory.');
        }
        if (process.platform !== 'win32') {
            const uid = typeof process.getuid === 'function' ? process.getuid() : -1;
            if (uid >= 0 && stat.uid !== uid) {
                throw new Error('The handoff exchange directory belongs to another user.');
            }
            if ((stat.mode & 0o077) !== 0) {
                fs.chmodSync(this.root, 0o700);
            }
        }
        return this.root;
    }

    async write(kind: 'req' | 'res', body: Buffer): Promise<string> {
        const file = path.join(this.directory(), `${randomUUID()}.${kind}`);
        await fs.promises.writeFile(file, body, { mode: 0o600, flag: 'wx' });
        return file;
    }

    /** Reads an exchange file (validated: name, location, size, not a symlink). */
    async read(file: string, maxBytes = QAAP_HANDOFF_MAX_BODY_BYTES): Promise<Buffer> {
        const resolved = this.validate(file);
        const stat = await fs.promises.lstat(resolved);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > maxBytes) {
            throw new Error('Invalid handoff exchange file.');
        }
        return fs.promises.readFile(resolved);
    }

    async remove(file: string | undefined): Promise<void> {
        if (!file) {
            return;
        }
        try {
            await fs.promises.rm(this.validate(file), { force: true });
        } catch {
            // Best effort.
        }
    }

    protected validate(file: string): string {
        const resolved = path.resolve(file);
        if (path.dirname(resolved) !== path.resolve(this.directory()) || !EXCHANGE_FILE.test(path.basename(resolved))) {
            throw new Error('Invalid handoff exchange file.');
        }
        return resolved;
    }
}
