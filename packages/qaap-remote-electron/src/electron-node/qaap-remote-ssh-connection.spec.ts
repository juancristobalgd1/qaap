// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { RemoteSSHConnection } from '@theia/remote/lib/electron-node/ssh/remote-ssh-connection-provider';
import { QaapRemoteSSHConnection } from './qaap-remote-ssh-connection';

interface FastPutOptions { step?: (transferred: number, chunk: number, total: number) => void }
interface Internals { setupSftpClient(): Promise<unknown> }

describe('qaap remote ssh connection (observable upload)', () => {

    const proto = RemoteSSHConnection.prototype as unknown as Internals & { copy(local: string, remote: string): Promise<void> };
    const originalSetup = proto.setupSftpClient;
    const originalCopy = proto.copy;
    let plainCopies: string[];
    let fastPuts: string[];
    let fastPutBehavior: (options: FastPutOptions | undefined) => Promise<void>;

    beforeEach(() => {
        plainCopies = [];
        fastPuts = [];
        fastPutBehavior = async () => undefined;
        proto.setupSftpClient = async () => ({
            fastPut: async (_local: string, remote: string, options?: FastPutOptions) => {
                fastPuts.push(remote);
                await fastPutBehavior(options);
            }
        });
        proto.copy = async (_local: string, remote: string) => { plainCopies.push(remote); };
    });

    afterEach(() => {
        proto.setupSftpClient = originalSetup;
        proto.copy = originalCopy;
    });

    /** A connection without the real ssh2 client: only the SFTP client Theia would have opened is stood in for. */
    async function connection(): Promise<QaapRemoteSSHConnection> {
        const instance = Object.create(QaapRemoteSSHConnection.prototype) as QaapRemoteSSHConnection;
        await (instance as unknown as Internals).setupSftpClient();
        return instance;
    }

    it('tells the observer how far each file is, as the stage it belongs to', async () => {
        const instance = await connection();
        const seen: Array<[string, number, number]> = [];
        instance.uploadObserver = (step, transferred, total) => seen.push([step, transferred, total]);
        fastPutBehavior = async options => { options?.step?.(50, 50, 100); options?.step?.(100, 50, 100); };
        await instance.copy('/tmp/app.tar', '/home/me/.qaap/qaap-remote.tar');
        await instance.copy('/tmp/node.tar.xz', '/home/me/.qaap/node-v22-linux-x64.tar.xz');
        expect(seen).to.deep.equal([
            ['uploading', 50, 100], ['uploading', 100, 100],
            ['node', 50, 100], ['node', 100, 100]
        ]);
        expect(plainCopies).to.deep.equal([]);
    });

    it('uploads as Theia does when nobody observes', async () => {
        const instance = await connection();
        await instance.copy('/tmp/app.tar', '/remote/app.tar');
        expect(plainCopies).to.deep.equal(['/remote/app.tar']);
        expect(fastPuts).to.deep.equal([]);
    });

    it('does not fail the upload when the observer throws', async () => {
        const instance = await connection();
        instance.uploadObserver = () => { throw new Error('boom'); };
        fastPutBehavior = async options => options?.step?.(1, 1, 2);
        await instance.copy('/tmp/app.tar', '/remote/app.tar');
        expect(fastPuts).to.deep.equal(['/remote/app.tar']);
        expect(plainCopies).to.deep.equal([]);
    });

    it('falls back to the plain upload when the server does not take the parallel transfer', async () => {
        const instance = await connection();
        instance.uploadObserver = () => undefined;
        fastPutBehavior = async () => { throw new Error('no parallel writes'); };
        await instance.copy('/tmp/app.tar', '/remote/app.tar');
        expect(plainCopies).to.deep.equal(['/remote/app.tar']);
    });
});
