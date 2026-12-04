// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { createServer, Server } from 'net';
import { inject, injectable } from '@theia/core/shared/inversify';
import { Channel } from '@theia/core/lib/common/message-rpc/channel';
import { MainChannel } from '@theia/core/lib/node/messaging/default-messaging-service';
import { ForwardedPort } from '@theia/remote/lib/electron-common/remote-port-forwarding-provider';
import { RemotePortForwardingProviderImpl } from '@theia/remote/lib/electron-node/remote-port-forwarding-provider';
import { RemoteConnection } from '@theia/remote/lib/electron-node/remote-types';
import { QaapReconnectableSocketChannel } from './qaap-remote-window-channel';

const LOOPBACK_ADDRESS = '127.0.0.1';
/** An unprivileged port: what a window of a server may ask the desktop to listen on. */
const MIN_FORWARDED_PORT = 1024;
const MAX_FORWARDED_PORT = 65535;

/** What limits the window that owns a connection of the provider: the tunnel port of its own SSH connection. */
interface WindowRestriction {
    readonly tunnelPort: number | undefined;
}

/** One forwarded port as Theia keeps it (its own type is not exported), in the list shared by every connection of the backend. */
interface ForwardInfo {
    connection: RemoteConnection;
    port: ForwardedPort;
    server: Server;
}

/**
 * Port forwarding as an SSH window may use it. Theia's provider lets any caller listen on any address and forward through ANY
 * live connection; the window of one server could then reach another server's loopback services from the Mac, or put a
 * forwarded port on the network. For the window of a server this provider forwards through the window's own SSH connection
 * only, listens on the Mac's loopback only, and lists and removes only the ports of that connection. The desktop's own
 * window keeps Theia's behaviour.
 *
 * It also fixes how Theia keeps the list, for every window: a port is recorded only once the socket is really listening (Theia
 * recorded it even when `listen` failed, so a port that was busy appeared as forwarded and an `error` event nobody listened for could
 * take the backend down), and a port is removed by the connection AND the port it belongs to, never "the first entry with this port number",
 * which closed another connection's port when two connections forwarded the same number.
 */
@injectable()
export class QaapRemotePortForwardingProvider extends RemotePortForwardingProviderImpl {

    @inject(MainChannel)
    protected readonly mainChannel: Channel;

    /** `undefined` for the desktop's own window; otherwise the restriction of an SSH window (fail closed when the channel is not known). */
    protected get restriction(): WindowRestriction | undefined {
        const channel = this.mainChannel;
        if (channel instanceof QaapReconnectableSocketChannel) {
            return channel.isRemoteWindow ? { tunnelPort: channel.remoteWindowTunnelPort } : undefined;
        }
        return { tunnelPort: undefined };
    }

    override async forwardPort(connectionPort: number, portToForward: ForwardedPort): Promise<void> {
        const restriction = this.restriction;
        let request = portToForward;
        if (restriction) {
            const port = portToForward?.port;
            if (restriction.tunnelPort === undefined || connectionPort !== restriction.tunnelPort
                || !Number.isInteger(port) || port < MIN_FORWARDED_PORT || port > MAX_FORWARDED_PORT) {
                throw new Error('This window may only forward ports of its own SSH connection, to an unprivileged port of this computer.');
            }
            request = { ...portToForward, address: LOOPBACK_ADDRESS };
        }
        const connection = this.connectionService.getConnectionFromPort(connectionPort);
        if (!connection) {
            throw new Error(`No connection found for port ${connectionPort}`);
        }
        const server = createServer(socket => connection.forwardOut(socket, request.port));
        await this.listen(server, request);
        const info: ForwardInfo = { connection, port: request, server };
        RemotePortForwardingProviderImpl.forwardedPorts.push(info);
        // Only this connection's own forwards go away with it.
        connection.onDidDisconnect(() => this.removeForward(info));
    }

    override async portRemoved(forwardedPort: ForwardedPort): Promise<void> {
        const restriction = this.restriction;
        const candidates = restriction ? this.portsOf(restriction) : RemotePortForwardingProviderImpl.forwardedPorts;
        const info = candidates.find(candidate => candidate.port.port === forwardedPort?.port
            && (restriction || forwardedPort.address === undefined || candidate.port.address === forwardedPort.address));
        if (info) {
            this.removeForward(info);
        }
    }

    override async getForwardedPorts(): Promise<ForwardedPort[]> {
        const restriction = this.restriction;
        return restriction ? this.portsOf(restriction).map(info => ({ ...info.port })) : super.getForwardedPorts();
    }

    /** Resolves once `server` listens; rejects with the reason (port in use, no permission) when it cannot, leaving nothing open. */
    protected listen(server: Server, forwardedPort: ForwardedPort): Promise<void> {
        return new Promise<void>((resolve, reject) => {
            const onError = (error: Error): void => {
                server.close();
                reject(error);
            };
            server.once('error', onError);
            server.listen(forwardedPort.port, forwardedPort.address, () => {
                server.off('error', onError);
                // A later error (a socket that could not be accepted) must not become an uncaught exception of the backend.
                server.on('error', error => console.warn(`[qaap-remote] Forwarded port ${forwardedPort.port}: ${error.message}`));
                resolve();
            });
        });
    }

    /** Closes `info`'s socket and forgets that entry, and no other. */
    protected removeForward(info: ForwardInfo): void {
        const list = RemotePortForwardingProviderImpl.forwardedPorts;
        const index = list.indexOf(info);
        if (index >= 0) {
            list.splice(index, 1);
            info.server.close();
        }
    }

    protected portsOf(restriction: WindowRestriction): ForwardInfo[] {
        return restriction.tunnelPort === undefined
            ? []
            : RemotePortForwardingProviderImpl.forwardedPorts.filter(info => info.connection.localPort === restriction.tunnelPort);
    }
}
