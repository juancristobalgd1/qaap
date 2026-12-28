// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as http from 'http';
import * as https from 'https';
import { Server, type ServerOptions } from 'socket.io';
import { injectable } from '@theia/core/shared/inversify';
import { WebsocketEndpoint } from '@theia/core/lib/node/messaging/websocket-endpoint';

/** `0` turns the compression of Theia's RPC socket off (the control plane hands it to its tenant backends). */
export const QAAP_RPC_COMPRESSION_ENV = 'QAAP_RPC_COMPRESSION';

/**
 * Theia's RPC socket, with permessage-deflate negotiated. Opening the IDE sends about 5 MB of plugin manifests over this
 * socket, and every file, language-server answer and editor update follows on the same one: without compression a click on
 * a file waits behind those bytes on a mobile or slow connection.
 *
 * Same settings as the conversation socket: no zlib window kept between messages, the fastest level, and messages below
 * 2 KB (almost all RPC calls) sent as they are. A client that does not offer the extension gets plain frames.
 */
@injectable()
export class QaapCompressedWebsocketEndpoint extends WebsocketEndpoint {

    protected readonly perMessageDeflate: Exclude<ServerOptions['perMessageDeflate'], boolean> = {
        serverNoContextTakeover: true,
        clientNoContextTakeover: true,
        zlibDeflateOptions: { level: 1 },
        zlibInflateOptions: { chunkSize: 16 * 1024 },
        concurrencyLimit: 10,
        threshold: 2048,
    };

    /** Theia creates the Socket.IO server inside this method, so it is repeated here with one more option. */
    override onStart(server: http.Server | https.Server): void {
        if (process.env[QAAP_RPC_COMPRESSION_ENV]?.trim() === '0') {
            super.onStart(server);
            return;
        }
        const socketServer = new Server(server, {
            pingInterval: this.checkAliveTimeout,
            pingTimeout: this.checkAliveTimeout * 2,
            maxHttpBufferSize: this.maxHttpBufferSize,
            perMessageDeflate: this.perMessageDeflate,
            allowRequest: (request, callback) => {
                // eslint-disable-next-line no-null/no-null
                const noError = null;
                this.wsRequestValidator.allowWsUpgrade(request).then(
                    allowed => callback(noError, allowed),
                    error => {
                        this.logger.error('Error during WebSocket allowRequest validation:', error);
                        callback(error?.message ?? 'Validation error', false);
                    }
                );
            }
        });
        // Accept every namespace by using /.*/
        socketServer.of(/.*/).on('connection', async socket => {
            if (await this.allowConnect(socket.request)) {
                await this.handleConnection(socket);
                this.messagingListener.onDidWebSocketUpgrade(socket.request, socket);
            } else {
                socket.disconnect(true);
            }
        });
    }
}
