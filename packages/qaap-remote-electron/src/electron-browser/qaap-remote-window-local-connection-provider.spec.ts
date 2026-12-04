// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { Container } from '@theia/core/shared/inversify';
import { ConnectionSource } from '@theia/core/lib/browser/messaging/connection-source';
import { ServiceConnectionProvider } from '@theia/core/lib/browser/messaging/service-connection-provider';
import { Emitter } from '@theia/core/lib/common/event';
import { Channel } from '@theia/core/lib/common/message-rpc/channel';
import { RemoteStatusServicePath } from '@theia/remote/lib/electron-common/remote-status-service';
import { QaapRemoteWindowLocalConnectionProvider } from './qaap-remote-window-local-connection-provider';

describe('QaapRemoteWindowLocalConnectionProvider (the SSH window\'s connection to the local backend)', () => {

    let provider: QaapRemoteWindowLocalConnectionProvider;
    let opened: string[];

    beforeEach(() => {
        const container = new Container();
        // A connection that never opens: nothing in these tests may wait for it.
        container.bind(ConnectionSource).toConstantValue({ onConnectionDidOpen: new Emitter<Channel>().event });
        container.bind(ServiceConnectionProvider).to(QaapRemoteWindowLocalConnectionProvider).inSingletonScope();
        provider = container.get(ServiceConnectionProvider) as QaapRemoteWindowLocalConnectionProvider;
        opened = [];
        (provider as unknown as { openChannel(path: string): Promise<void> }).openChannel = async (path: string) => {
            opened.push(path);
        };
    });

    it('rejects every call to a service the local backend refuses, at once (the dev-container one kept the window at its splash)', async () => {
        const containers = provider.createProxy<{ getCurrentContainerInfo(port: number): Promise<unknown> }>('/remote/container');
        let failure: Error | undefined;
        try {
            await containers.getCurrentContainerInfo(1);
        } catch (error) {
            failure = error as Error;
        }
        expect(failure?.message).to.contain('"/remote/container" is not available in the window of an SSH server');
        expect(opened).to.deep.equal([]);
    });

    it('is not a thenable and never reports a connection, so awaiting or watching it does not call the backend', async () => {
        const ssh = provider.createProxy<object>('/remote/ssh');
        expect((ssh as { then?: unknown }).then).to.equal(undefined);
        let events = 0;
        ssh.onDidOpenConnection(() => events++);
        ssh.onDidCloseConnection(() => events++);
        expect(await Promise.resolve(ssh)).to.equal(ssh);
        expect(events).to.equal(0);
    });

    it('does not leave an unhandled rejection behind a call nobody awaits (a notification)', async () => {
        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
        process.on('unhandledRejection', onUnhandled);
        try {
            (provider.createProxy<{ notify(): void }>('/services/commands')).notify();
            await new Promise(resolve => setTimeout(resolve, 10));
        } finally {
            process.off('unhandledRejection', onUnhandled);
        }
        expect(unhandled).to.deep.equal([]);
    });

    it('opens the services the local backend serves an SSH window, and installs no handler for any other', () => {
        provider.createProxy(RemoteStatusServicePath);
        provider.listen('/services/commands', () => undefined, true);
        expect(opened).to.deep.equal([RemoteStatusServicePath]);
    });
});
