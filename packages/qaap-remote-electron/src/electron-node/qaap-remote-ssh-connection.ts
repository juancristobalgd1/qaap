// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as fs from 'fs';
import { RemoteSSHConnection } from '@theia/remote/lib/electron-node/ssh/remote-ssh-connection-provider';
import { QaapRemoteSshProgressStep, qaapSshUploadStep } from '../common/qaap-remote-ssh-progress';
import { QaapRemoteConnectionCredentials } from './qaap-remote-connection-credentials';

/** The part of ssh2-sftp-client the upload needs. */
interface QaapSftpUploader {
    fastPut(localPath: string, remotePath: string, options?: {
        step?: (totalTransferred: number, chunk: number, total: number) => void;
    }): Promise<unknown>;
    stat(remotePath: string): Promise<{ size: number }>;
}

/** How long a file must keep the same size to count as fully written, and how long to wait for that at most. */
const STABLE_FILE_INTERVAL_MS = 150;
const STABLE_FILE_TIMEOUT_MS = 30_000;

/**
 * Resolves once `localPath` has kept the same size for one interval. Theia's archive step uploads right after
 * `archiver.finalize()`, which resolves before the write stream has flushed the tar to disk; `fastPut` reads the size
 * once at the start, so it uploaded a truncated tar ("gzip: unexpected end of file" on the server).
 */
export async function waitForStableFile(localPath: string, intervalMs = STABLE_FILE_INTERVAL_MS, timeoutMs = STABLE_FILE_TIMEOUT_MS): Promise<number> {
    const deadline = Date.now() + timeoutMs;
    let previous = (await fs.promises.stat(localPath)).size;
    for (;;) {
        await new Promise(resolve => setTimeout(resolve, intervalMs));
        const current = (await fs.promises.stat(localPath)).size;
        if (current === previous || Date.now() >= deadline) {
            return current;
        }
        previous = current;
    }
}

/** Reports the bytes of an upload: `transferred` of `total`, for the stage (`node` or `uploading`) the file belongs to. */
export type QaapUploadObserver = (step: QaapRemoteSshProgressStep, transferred: number, total: number) => void;

/** The SFTP client Theia's connection opens in its constructor (the field is private there). */
const sftpClients = new WeakMap<object, Promise<QaapSftpUploader>>();

/**
 * Theia's SSH connection, but its `copy` tells an observer how far the upload is. Theia's `put` streams the file
 * without any callback; ssh2's `fastPut` offers a `step` callback, and is also faster (parallel reads and writes).
 */
export class QaapRemoteSSHConnection extends RemoteSSHConnection {

    /** Set by the provider for the duration of the connection; without it the upload is silent, as in Theia. */
    uploadObserver: QaapUploadObserver | undefined;

    /** The credentials of the backend the setup started on the server (see `QaapRemoteConnectionGuard`); set by the setup. */
    connectionCredentials: QaapRemoteConnectionCredentials | undefined;

    protected override setupSftpClient(): ReturnType<RemoteSSHConnection['setupSftpClient']> {
        const client = super.setupSftpClient();
        sftpClients.set(this, client);
        return client;
    }

    override async copy(localPath: string | Buffer | NodeJS.ReadableStream, remotePath: string): Promise<void> {
        // Only a file on disk reports its progress; a buffer (the connection token) is small and goes up as it is.
        if (typeof localPath !== 'string') {
            // `RemoteConnection.copy` takes a string, a buffer or a stream, and so does SFTP's `put`; Theia's class types it narrower.
            return super.copy(localPath as unknown as string, remotePath);
        }
        const observer = this.uploadObserver;
        const pending = sftpClients.get(this);
        if (!observer || !pending) {
            return super.copy(localPath, remotePath);
        }
        const sftp = await pending;
        const step = qaapSshUploadStep(remotePath);
        const localSize = await waitForStableFile(localPath);
        try {
            await sftp.fastPut(localPath, remotePath, {
                step: (transferred, _chunk, total) => {
                    try {
                        observer(step, transferred, total);
                    } catch {
                        // Progress is only a courtesy: it never fails the upload.
                    }
                }
            });
            const uploaded = await sftp.stat(remotePath);
            if (uploaded.size !== localSize) {
                throw new Error(`Uploaded ${uploaded.size} of ${localSize} bytes`);
            }
        } catch {
            // A server whose SFTP does not support the parallel transfer, or an upload that came out short: the plain
            // upload still works (and reports the real error).
            await super.copy(localPath, remotePath);
        }
    }
}
