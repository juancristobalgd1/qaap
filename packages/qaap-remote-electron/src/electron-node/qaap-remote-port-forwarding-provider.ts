// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import { Channel } from '@theia/core/lib/common/message-rpc/channel';
import { MainChannel } from '@theia/core/lib/node/messaging/default-messaging-service';
import { ForwardedPort } from '@theia/remote/lib/electron-common/remote-port-forwarding-provider';
import { RemotePortForwardingProviderImpl } from '@theia/remote/lib/electron-node/remote-port-forwarding-provider';
import { QaapReconnectableSocketChannel } from './qaap-remote-window-channel';

const LOOPBACK_ADDRESS = '127.0.0.1';
/** An unprivileged port: what a window of a server may ask the desktop to listen on. */
const MIN_FORWARDED_PORT = 1024;
const MAX_FORWARDED_PORT = 65535;

/** What limits the window that owns a connection of the provider: the tunnel port of its own SSH connection. */
interface WindowRestriction {
    readonly tunnelPort: number | undefined;
}

/**
 * Port forwarding as an SSH window may use it. Theia's provider lets any caller listen on any address and forward through ANY
 * live connection; the window of one server could then reach another server's loopback services from the Mac, or put a
 * forwarded port on the network. For the window of a server this provider forwards through the window's own SSH connection
 * only, listens on the Mac's loopback only, and lists and removes only the ports of that connection. The desktop's own
 * window keeps Theia's behaviour.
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
        if (!restriction) {
            return super.forwardPort(connectionPort, portToForward);
        }
        const port = portToForward?.port;
        if (restriction.tunnelPort === undefined || connectionPort !== restriction.tunnelPort
            || !Number.isInteger(port) || port < MIN_FORWARDED_PORT || port > MAX_FORWARDED_PORT) {
            throw new Error('This window may only forward ports of its own SSH connection, to an unprivileged port of this computer.');
        }
        return super.forwardPort(connectionPort, { ...portToForward, address: LOOPBACK_ADDRESS });
    }

    override async portRemoved(forwardedPort: ForwardedPort): Promise<void> {
        const restriction = this.restriction;
        if (!restriction) {
            return super.portRemoved(forwardedPort);
        }
        if (this.portsOf(restriction).some(info => info.port.port === forwardedPort?.port)) {
            return super.portRemoved(forwardedPort);
        }
    }

    override async getForwardedPorts(): Promise<ForwardedPort[]> {
        const restriction = this.restriction;
        return restriction ? this.portsOf(restriction).map(info => ({ ...info.port })) : super.getForwardedPorts();
    }

    protected portsOf(restriction: WindowRestriction): typeof RemotePortForwardingProviderImpl.forwardedPorts {
        return restriction.tunnelPort === undefined
            ? []
            : RemotePortForwardingProviderImpl.forwardedPorts.filter(info => info.connection.localPort === restriction.tunnelPort);
    }
}
