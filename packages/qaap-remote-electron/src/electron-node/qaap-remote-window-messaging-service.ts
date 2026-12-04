// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable, named, optional } from '@theia/core/shared/inversify';
import { ILogger } from '@theia/core/lib/common/logger';
import { Channel } from '@theia/core/lib/common/message-rpc/channel';
import { RpcConnectionHandler } from '@theia/core/lib/common/messaging/proxy-factory';
import { ConnectionHandlers, DefaultMessagingService } from '@theia/core/lib/node/messaging/default-messaging-service';
import { RemoteStatusService, RemoteStatusServicePath } from '@theia/remote/lib/electron-common/remote-status-service';
import { QaapReconnectableSocketChannel } from './qaap-remote-window-channel';
import { QaapRemoteWindowRoutePolicy } from './qaap-remote-window-route-policy';
import { QaapRemoteWindowStatusService } from './qaap-remote-window-status-service';

/**
 * The service paths of one connection, as a window of an SSH server sees them: a path outside the allowed list never reaches
 * a handler, whatever handlers are registered. Fail closed: the channel of a denied path is closed, so the window's proxy
 * for it ends instead of waiting for an answer that will never come.
 */
export class QaapRemoteWindowConnectionHandlers extends ConnectionHandlers<Channel> {

    constructor(
        protected readonly allowed: ConnectionHandlers<Channel>,
        protected readonly policy: QaapRemoteWindowRoutePolicy,
        protected readonly onDenied: (path: string) => void,
        /** Serves `/remote/status` to this window instead of the shared service (which answers for every connection); `undefined`: the shared one. */
        protected readonly serveStatus?: (channel: Channel) => void
    ) {
        super();
    }

    override route(path: string, channel: Channel): string | false {
        if (!this.policy.isAllowed(path)) {
            this.onDenied(path);
            channel.close();
            return false;
        }
        if (path === RemoteStatusServicePath && this.serveStatus) {
            this.serveStatus(channel);
            return path;
        }
        return this.allowed.route(path, channel);
    }
}

/**
 * Theia routes the service paths a window opens (`/services/...`) to the backend handlers without asking who the window is.
 * Qaap's SSH window is served by the remote backend, so its JavaScript is not the desktop's; this filters the paths by
 * the kind of window that opened the connection (see `QAAP_REMOTE_WINDOW_ALLOWED_SERVICE_PATHS`). The desktop's own window
 * is untouched.
 */
@injectable()
export class QaapDefaultMessagingService extends DefaultMessagingService {

    @inject(QaapRemoteWindowRoutePolicy)
    protected readonly routePolicy: QaapRemoteWindowRoutePolicy;

    @inject(ILogger) @named('qaap-remote-electron:QaapRemoteWindowGuard')
    protected readonly guardLogger: ILogger;

    /** Theia's connection status service, which a window of an SSH server gets only through {@link QaapRemoteWindowStatusService}. */
    @inject(RemoteStatusService) @optional()
    protected readonly remoteStatus: RemoteStatusService | undefined;

    protected override getConnectionChannelHandlers(socket: Channel): ConnectionHandlers<Channel> {
        const handlers = super.getConnectionChannelHandlers(socket);
        if (!(socket instanceof QaapReconnectableSocketChannel) || socket.isRemoteWindow) {
            // Anything that is not a channel Qaap classified as the desktop's own window gets the strict list.
            const tunnelPort = socket instanceof QaapReconnectableSocketChannel ? socket.remoteWindowTunnelPort : undefined;
            return new QaapRemoteWindowConnectionHandlers(handlers, this.routePolicy, path => this.logDenied(path), this.statusServer(tunnelPort));
        }
        return handlers;
    }

    /** A handler that serves a window's `/remote/status` channel with a service pinned to `tunnelPort`; `undefined` where there is no status service at all. */
    protected statusServer(tunnelPort: number | undefined): ((channel: Channel) => void) | undefined {
        const remoteStatus = this.remoteStatus;
        if (!remoteStatus) {
            return undefined;
        }
        return channel => {
            new RpcConnectionHandler(RemoteStatusServicePath, () => new QaapRemoteWindowStatusService(remoteStatus, tunnelPort)).onConnection(channel);
        };
    }

    protected logDenied(path: string): void {
        // Only the name of the path: never the payload of the request.
        this.guardLogger.warn(`Refused service path ${this.routePolicy.describe(path)} to a window of an SSH server (not in the allowed list).`);
    }
}
