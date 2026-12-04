// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { Container } from '@theia/core/shared/inversify';
import { ConnectionHandler } from '@theia/core/lib/common/messaging/handler';
import { RpcProxyFactory } from '@theia/core/lib/common/messaging/proxy-factory';
import { Channel, ForwardingChannel } from '@theia/core/lib/common/message-rpc/channel';
import { Uint8ArrayReadBuffer, Uint8ArrayWriteBuffer } from '@theia/core/lib/common/message-rpc/uint8-array-message-buffer';
import { ConnectionHandlers } from '@theia/core/lib/node/messaging/default-messaging-service';
import { ConnectionContainerModule } from '@theia/core/lib/node/messaging/connection-container-module';
import { RemoteStatus, RemoteStatusService, RemoteStatusServicePath } from '@theia/remote/lib/electron-common/remote-status-service';
import { QaapReconnectableSocketChannel } from './qaap-remote-window-channel';
import { QaapDefaultMessagingService } from './qaap-remote-window-messaging-service';
import { QaapRemoteWindowOrigin } from './qaap-remote-window-origin';
import { QaapRemoteWindowRoutePolicy } from './qaap-remote-window-route-policy';
import { QaapRemoteWindowStatusService } from './qaap-remote-window-status-service';

/** A pipe with a channel at each end (the same helper Theia's own channel tests use, which cannot be imported without its tests). */
class ChannelPipe {
    readonly left: ForwardingChannel = new ForwardingChannel('left', () => this.right.onCloseEmitter.fire({ reason: 'Left channel has been closed' }), () => {
        const write = new Uint8ArrayWriteBuffer();
        write.onCommit(buffer => this.right.onMessageEmitter.fire(() => new Uint8ArrayReadBuffer(buffer)));
        return write;
    });
    readonly right: ForwardingChannel = new ForwardingChannel('right', () => this.left.onCloseEmitter.fire({ reason: 'Right channel has been closed' }), () => {
        const write = new Uint8ArrayWriteBuffer();
        write.onCommit(buffer => this.left.onMessageEmitter.fire(() => new Uint8ArrayReadBuffer(buffer)));
        return write;
    });
}

const OWN_TUNNEL = 49613;
const OTHER_TUNNEL = 49700;
const LOCAL_PORT = 3000;

/** Theia's service: answers for any connection of the backend. */
function sharedStatusService(): { service: RemoteStatusService; closed: number[]; asked: number[] } {
    const closed: number[] = [];
    const asked: number[] = [];
    const names: Record<number, string> = { [OWN_TUNNEL]: 'alice@server-a', [OTHER_TUNNEL]: 'bob@server-b' };
    return {
        closed, asked,
        service: {
            getStatus: async port => { asked.push(port); return names[port] ? { alive: true, name: names[port], type: 'SSH' } : { alive: false }; },
            connectionClosed: async port => { closed.push(port); }
        }
    };
}

describe('QaapRemoteWindowStatusService (/remote/status for the window of an SSH server)', () => {

    it('answers for the window\'s own connection', async () => {
        const { service, asked } = sharedStatusService();
        const pinned = new QaapRemoteWindowStatusService(service, OWN_TUNNEL);
        expect(await pinned.getStatus(OWN_TUNNEL)).to.deep.equal({ alive: true, name: 'alice@server-a', type: 'SSH' });
        expect(asked).to.deep.equal([OWN_TUNNEL]);
    });

    it('does not reveal another connection (its name), whatever port is asked about, and does not even ask the shared service', async () => {
        const { service, asked } = sharedStatusService();
        const pinned = new QaapRemoteWindowStatusService(service, OWN_TUNNEL);
        for (const port of [OTHER_TUNNEL, LOCAL_PORT, 0, -1, NaN, '49613' as never, undefined as never]) {
            expect(await pinned.getStatus(port), String(port)).to.deep.equal({ alive: false });
        }
        expect(asked).to.deep.equal([]);
    });

    it('closes only its own connection, never another server\'s', async () => {
        const { service, closed } = sharedStatusService();
        const pinned = new QaapRemoteWindowStatusService(service, OWN_TUNNEL);
        await pinned.connectionClosed(OTHER_TUNNEL);
        await pinned.connectionClosed(LOCAL_PORT);
        expect(closed).to.deep.equal([]);
        await pinned.connectionClosed(OWN_TUNNEL);
        expect(closed).to.deep.equal([OWN_TUNNEL]);
    });

    it('answers nothing for a window whose connection is not a live one', async () => {
        const { service, asked, closed } = sharedStatusService();
        const pinned = new QaapRemoteWindowStatusService(service, undefined);
        expect(await pinned.getStatus(OWN_TUNNEL)).to.deep.equal({ alive: false });
        await pinned.connectionClosed(OWN_TUNNEL);
        expect(asked).to.deep.equal([]);
        expect(closed).to.deep.equal([]);
    });
});

describe('/remote/status as the messaging service routes it', () => {

    function setup(): { service: QaapDefaultMessagingService; shared: ReturnType<typeof sharedStatusService>; ranSharedHandler: string[] } {
        const ranSharedHandler: string[] = [];
        const shared = sharedStatusService();
        const handlerModule = ConnectionContainerModule.create(({ bind }) => {
            bind<ConnectionHandler>(ConnectionHandler).toConstantValue({ path: RemoteStatusServicePath, onConnection: () => { ranSharedHandler.push('status'); } });
        });
        const service = new QaapDefaultMessagingService();
        Object.assign(service, {
            routePolicy: new QaapRemoteWindowRoutePolicy(),
            guardLogger: { warn: () => undefined },
            remoteStatus: shared.service,
            connectionModules: { getContributions: () => [handlerModule] },
            createMainChannelContainer: () => new Container()
        });
        return { service, shared, ranSharedHandler };
    }

    function windowChannel(requestOrigin: string): QaapReconnectableSocketChannel {
        const channel = new QaapReconnectableSocketChannel();
        Object.assign(channel, {
            windowOrigin: Object.assign(new QaapRemoteWindowOrigin(), {
                backendRemoteService: { isRemoteServer: () => false },
                remoteConnections: { getConnectionFromPort: (port: number) => [OWN_TUNNEL, OTHER_TUNNEL].includes(port) ? { localPort: port } : undefined }
            }),
            socketBuffer: { flush: () => undefined }
        });
        channel.connect({
            request: { headers: { origin: requestOrigin }, socket: { localPort: LOCAL_PORT } },
            on: () => undefined, off: () => undefined, disconnect: () => undefined
        } as never);
        return channel;
    }

    /** Opens `/remote/status` for a window and returns a client proxy over it, as the window's frontend would. */
    function openStatus(service: QaapDefaultMessagingService, main: Channel): { proxy: RemoteStatusService; routed: string | false } {
        const handlers = (service as unknown as { getConnectionChannelHandlers(socket: Channel): ConnectionHandlers<Channel> }).getConnectionChannelHandlers(main);
        const pipe = new ChannelPipe();
        const routed = handlers.route(RemoteStatusServicePath, pipe.right);
        const factory = new RpcProxyFactory<RemoteStatusService>();
        factory.listen(pipe.left);
        return { proxy: factory.createProxy(), routed };
    }

    it('serves the window of an SSH server a service pinned to its own tunnel: another connection\'s name never comes back', async () => {
        const { service, shared, ranSharedHandler } = setup();
        const { proxy, routed } = openStatus(service, windowChannel(`http://localhost:${OWN_TUNNEL}`));
        expect(routed).to.equal(RemoteStatusServicePath);
        expect(await proxy.getStatus(OWN_TUNNEL)).to.deep.equal({ alive: true, name: 'alice@server-a', type: 'SSH' });
        expect(await proxy.getStatus(OTHER_TUNNEL)).to.deep.equal({ alive: false } as RemoteStatus);
        await proxy.connectionClosed(OTHER_TUNNEL);
        expect(shared.closed, 'another server\'s connection stays up').to.deep.equal([]);
        expect(shared.asked).to.deep.equal([OWN_TUNNEL]);
        expect(ranSharedHandler, 'the shared handler (which answers for every connection) never ran').to.deep.equal([]);
    });

    it('serves a window of another server its own, not the first one\'s', async () => {
        const { service } = setup();
        const { proxy } = openStatus(service, windowChannel(`http://localhost:${OTHER_TUNNEL}`));
        expect(await proxy.getStatus(OTHER_TUNNEL)).to.deep.equal({ alive: true, name: 'bob@server-b', type: 'SSH' });
        expect(await proxy.getStatus(OWN_TUNNEL)).to.deep.equal({ alive: false });
    });

    it('leaves the desktop\'s own window the shared service', () => {
        const { service, ranSharedHandler } = setup();
        const { routed } = openStatus(service, windowChannel(`http://localhost:${LOCAL_PORT}`));
        expect(routed).to.equal(RemoteStatusServicePath);
        expect(ranSharedHandler).to.deep.equal(['status']);
    });
});
