// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { Socket } from 'socket.io';
import { inject, injectable, named } from '@theia/core/shared/inversify';
import { servicesPath } from '@theia/core/lib/common/messaging/handler';
import { ILogger } from '@theia/core/lib/common/logger';
import { WebsocketEndpoint } from '@theia/core/lib/node/messaging/websocket-endpoint';
import { QaapRemoteWindowOrigin } from './qaap-remote-window-origin';
import { QaapRemoteWindowRoutePolicy } from './qaap-remote-window-route-policy';

/**
 * Theia's WebSocket endpoint accepts every Socket.IO namespace and routes it to whatever connection handler is registered
 * for it. Qaap's SSH window may open the services namespace only (where the allowed list applies); any other namespace of
 * the local backend, today or one an extension adds later, is closed before its handler runs.
 */
@injectable()
export class QaapWebsocketEndpoint extends WebsocketEndpoint {

    @inject(QaapRemoteWindowOrigin)
    protected readonly windowOrigin: QaapRemoteWindowOrigin;

    @inject(QaapRemoteWindowRoutePolicy)
    protected readonly routePolicy: QaapRemoteWindowRoutePolicy;

    @inject(ILogger) @named('qaap-remote-electron:QaapRemoteWindowGuard')
    protected readonly guardLogger: ILogger;

    protected override async handleConnection(socket: Socket): Promise<void> {
        const namespace = socket.nsp.name;
        if (namespace !== servicesPath && this.windowOrigin.isRemoteWindowRequest(socket.request)) {
            this.guardLogger.warn(`Refused WebSocket namespace ${this.routePolicy.describe(namespace)} to a window of an SSH server.`);
            socket.disconnect(true);
            return;
        }
        return super.handleConnection(socket);
    }
}
