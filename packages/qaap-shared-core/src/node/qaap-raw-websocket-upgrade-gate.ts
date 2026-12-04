// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as http from 'http';
import type { Duplex } from 'stream';
import { inject, injectable } from '@theia/core/shared/inversify';
import { WsRequestValidator } from '@theia/core/lib/node/ws-request-validators';

/** Longest the validators may take; a validator that throws leaves Theia's `WsRequestValidator` promise pending forever, which must not hold a socket open. */
const DEFAULT_ADMISSION_TIMEOUT_MS = 5_000;

/**
 * Puts Theia's WebSocket request validators in front of the raw upgrade listeners Qaap adds to the HTTP server (agent task stream, agent
 * conversation stream, the dev-preview proxy of `/qaap-dev/<port>` and `/qaap-preview/<id>`).
 *
 * Theia's own Socket.IO endpoint asks `WsRequestValidator` before it accepts a connection, and that is where the desktop's Electron token and
 * origin, the SSH server's connection cookie, the browser connection token and the hosted sign-in are enforced. A raw `server.on('upgrade')`
 * listener sees the upgrade before any of that and used to rely on `QaapGithubAuthGuard.authenticate` alone, which answers `skip` in the
 * single-user desktop mode (`QAAP_SKIP_AUTH=1`): every local user of a shared SSH server, and every page that can reach the desktop's loopback
 * port, could open the stream and read or cancel every agent. Going through the same validators gives those sockets the same protection as `/services`.
 */
@injectable()
export class QaapRawWebSocketUpgradeGate {

    @inject(WsRequestValidator)
    protected readonly validator: WsRequestValidator;

    protected readonly timeoutMs: number = DEFAULT_ADMISSION_TIMEOUT_MS;

    /** Resolves `true` when the upgrade may proceed. Otherwise the socket was answered `403` and closed. */
    async admit(request: http.IncomingMessage, socket: Duplex): Promise<boolean> {
        const allowed = await this.validate(this.asSameOriginRequest(request));
        if (!allowed) {
            this.reject(socket);
        }
        return allowed;
    }

    /**
     * Theia's validators are written for the requests a page makes to its own backend: a same-origin GET (Socket.IO long polling) carries no
     * `Origin`, and `ElectronWsOriginValidator` only accepts no `Origin`, `file://` or `null`. A WebSocket handshake always carries one, and
     * Qaap's desktop window is served from its backend (`http://localhost:<port>`), so its own raw WebSockets arrive with `Origin: http://<Host>`
     * and would be refused as foreign. A request whose `Origin` is exactly its own address is presented to the validators as the same-origin
     * request it is (without the header); every other `Origin` (another port, `null`, another site) reaches them unchanged. The browser sets the
     * header, so a page cannot pass for the backend's own origin.
     */
    protected asSameOriginRequest(request: http.IncomingMessage): http.IncomingMessage {
        const { origin, host } = request.headers ?? {};
        if (typeof origin !== 'string' || typeof host !== 'string' || origin !== `http://${host}`) {
            return request;
        }
        const { origin: _ownOrigin, ...headers } = request.headers;
        return Object.create(request, { headers: { value: headers, enumerable: true } }) as http.IncomingMessage;
    }

    protected async validate(request: http.IncomingMessage): Promise<boolean> {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            return await Promise.race([
                this.validator.allowWsUpgrade(request),
                new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), this.timeoutMs); })
            ]);
        } catch {
            return false;
        } finally {
            clearTimeout(timer);
        }
    }

    protected reject(socket: Duplex): void {
        if (!socket.destroyed) {
            socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        }
        socket.destroy();
    }
}
