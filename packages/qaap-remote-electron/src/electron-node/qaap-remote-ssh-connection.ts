// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { RemoteSSHConnection } from '@theia/remote/lib/electron-node/ssh/remote-ssh-connection-provider';
import { QaapRemoteSshProgressStep, qaapSshUploadStep } from '../common/qaap-remote-ssh-progress';

/** The part of ssh2-sftp-client the upload needs. */
interface QaapSftpUploader {
    fastPut(localPath: string, remotePath: string, options?: {
        step?: (totalTransferred: number, chunk: number, total: number) => void;
    }): Promise<unknown>;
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

    protected override setupSftpClient(): ReturnType<RemoteSSHConnection['setupSftpClient']> {
        const client = super.setupSftpClient();
        sftpClients.set(this, client);
        return client;
    }

    override async copy(localPath: string, remotePath: string): Promise<void> {
        const observer = this.uploadObserver;
        const pending = sftpClients.get(this);
        if (!observer || !pending) {
            return super.copy(localPath, remotePath);
        }
        const sftp = await pending;
        const step = qaapSshUploadStep(remotePath);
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
        } catch {
            // A server whose SFTP does not support the parallel transfer: the plain upload still works (and reports the real error).
            await super.copy(localPath, remotePath);
        }
    }
}
