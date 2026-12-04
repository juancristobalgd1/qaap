// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { RemoteSSHConnection } from '@theia/remote/lib/electron-node/ssh/remote-ssh-connection-provider';
import { QaapRemoteSSHConnection, waitForStableFile } from './qaap-remote-ssh-connection';

interface FastPutOptions { step?: (transferred: number, chunk: number, total: number) => void }
interface Internals { setupSftpClient(): Promise<unknown> }

describe('qaap remote ssh connection (observable upload)', () => {

    const proto = RemoteSSHConnection.prototype as unknown as Internals & { copy(local: string, remote: string): Promise<void> };
    const originalSetup = proto.setupSftpClient;
    const originalCopy = proto.copy;
    let plainCopies: string[];
    let fastPuts: string[];
    let fastPutBehavior: (options: FastPutOptions | undefined) => Promise<void>;
    /** Size the fake server reports for an uploaded file; by default the real size of the local file. */
    let remoteSize: ((local: string) => number) | undefined;
    let lastLocal = '';
    let tmp: string;
    let appTar: string;
    let nodeTar: string;

    beforeEach(() => {
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-ssh-copy-'));
        appTar = path.join(tmp, 'app.tar');
        nodeTar = path.join(tmp, 'node.tar.xz');
        fs.writeFileSync(appTar, Buffer.alloc(100));
        fs.writeFileSync(nodeTar, Buffer.alloc(60));
        plainCopies = [];
        fastPuts = [];
        remoteSize = undefined;
        fastPutBehavior = async () => undefined;
        proto.setupSftpClient = async () => ({
            fastPut: async (local: string, remote: string, options?: FastPutOptions) => {
                lastLocal = local;
                fastPuts.push(remote);
                await fastPutBehavior(options);
            },
            stat: async () => ({ size: remoteSize ? remoteSize(lastLocal) : fs.statSync(lastLocal).size })
        });
        proto.copy = async (_local: string, remote: string) => { plainCopies.push(remote); };
    });

    afterEach(() => {
        fs.rmSync(tmp, { recursive: true, force: true });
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
        await instance.copy(appTar, '/home/me/.qaap/qaap-remote.tar');
        await instance.copy(nodeTar, '/home/me/.qaap/node-v22-linux-x64.tar.xz');
        expect(seen).to.deep.equal([
            ['uploading', 50, 100], ['uploading', 100, 100],
            ['node', 50, 100], ['node', 100, 100]
        ]);
        expect(plainCopies).to.deep.equal([]);
    });

    it('uploads as Theia does when nobody observes', async () => {
        const instance = await connection();
        await instance.copy(appTar, '/remote/app.tar');
        expect(plainCopies).to.deep.equal(['/remote/app.tar']);
        expect(fastPuts).to.deep.equal([]);
    });

    it('does not fail the upload when the observer throws', async () => {
        const instance = await connection();
        instance.uploadObserver = () => { throw new Error('boom'); };
        fastPutBehavior = async options => options?.step?.(1, 1, 2);
        await instance.copy(appTar, '/remote/app.tar');
        expect(fastPuts).to.deep.equal(['/remote/app.tar']);
        expect(plainCopies).to.deep.equal([]);
    });

    it('falls back to the plain upload when the server does not take the parallel transfer', async () => {
        const instance = await connection();
        instance.uploadObserver = () => undefined;
        fastPutBehavior = async () => { throw new Error('no parallel writes'); };
        await instance.copy(appTar, '/remote/app.tar');
        expect(plainCopies).to.deep.equal(['/remote/app.tar']);
    });

    it('uploads again with the plain transfer when the server got fewer bytes than the local file has', async () => {
        const instance = await connection();
        instance.uploadObserver = () => undefined;
        remoteSize = () => 40;
        await instance.copy(appTar, '/remote/app.tar');
        expect(fastPuts).to.deep.equal(['/remote/app.tar']);
        expect(plainCopies).to.deep.equal(['/remote/app.tar']);
    });

    it('waits until the local file stops growing (the archive is still being flushed) before uploading', async () => {
        const growing = path.join(tmp, 'growing.tar');
        fs.writeFileSync(growing, Buffer.alloc(10));
        const timer = setTimeout(() => fs.appendFileSync(growing, Buffer.alloc(90)), 20);
        const size = await waitForStableFile(growing, 60, 5_000);
        clearTimeout(timer);
        expect(size).to.equal(100);
    });
});
