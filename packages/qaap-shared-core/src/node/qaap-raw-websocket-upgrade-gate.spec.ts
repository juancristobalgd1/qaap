// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as http from 'http';
import type { AddressInfo } from 'net';
import { expect } from 'chai';
import { WsRequestValidator, WsRequestValidatorContribution } from '@theia/core/lib/node/ws-request-validators';
import { QaapRawWebSocketUpgradeGate } from './qaap-raw-websocket-upgrade-gate';

/** A raw WebSocket listener the way Qaap's agent streams are: it would accept anyone who gets to the upgrade (`auth.authenticate` answers `skip`). */
async function listen(contributions: WsRequestValidatorContribution[]): Promise<{ server: http.Server; port: number; accepted: string[] }> {
    const validator = new WsRequestValidator();
    Object.assign(validator, { requestValidators: { getContributions: () => contributions } });
    const gate = new QaapRawWebSocketUpgradeGate();
    Object.assign(gate, { validator });
    const accepted: string[] = [];
    const server = http.createServer();
    server.on('upgrade', (request, socket) => {
        gate.admit(request, socket).then(allowed => {
            if (allowed) {
                accepted.push(String(request.url));
                socket.end('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
            }
        });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    return { server, port: (server.address() as AddressInfo).port, accepted };
}

/** Sends an upgrade request and resolves with the status line the caller got: 101 (the listener took it) or whatever refused it. */
function upgrade(port: number, headers: Record<string, string> = {}, path = '/qaap/api/agent-conversations/ws'): Promise<number | 'closed'> {
    return new Promise(resolve => {
        const request = http.request({ host: '127.0.0.1', port, path, headers: { Connection: 'Upgrade', Upgrade: 'websocket', ...headers } });
        request.on('upgrade', response => resolve(response.statusCode ?? 0));
        request.on('response', response => resolve(response.statusCode ?? 0));
        request.on('error', () => resolve('closed'));
        request.end();
    });
}

describe('QaapRawWebSocketUpgradeGate', () => {

    const servers: http.Server[] = [];
    afterEach(async () => {
        await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); })));
    });

    const cookieValidator: WsRequestValidatorContribution = {
        allowWsUpgrade: request => request.headers.cookie === 'connection=secret'
    };

    async function serve(contributions: WsRequestValidatorContribution[]): ReturnType<typeof listen> {
        const result = await listen(contributions);
        servers.push(result.server);
        return result;
    }

    /** What `ElectronWsOriginValidator` decides: no Origin, file:// or null (a same-origin page's request). */
    const electronOrigin: WsRequestValidatorContribution = {
        allowWsUpgrade: request => !request.headers.origin || request.headers.origin === 'file://' || request.headers.origin === 'null'
    };

    it('presents the desktop window\'s own origin to the validators as the same-origin request it is, and every other origin unchanged', async () => {
        const seen: Array<string | undefined> = [];
        const spy: WsRequestValidatorContribution = { allowWsUpgrade: request => { seen.push(request.headers.origin); return true; } };
        const { port } = await serve([spy]);
        await upgrade(port, { host: `localhost:${port}`, origin: `http://localhost:${port}` });
        await upgrade(port, { host: `localhost:${port}`, origin: 'http://localhost:49999' });
        await upgrade(port, { host: `localhost:${port}`, origin: 'null' });
        await upgrade(port, { host: `localhost:${port}`, origin: `http://localhost:${port}.evil.example` });
        await upgrade(port, { host: `localhost:${port}` });
        expect(seen).to.deep.equal([undefined, 'http://localhost:49999', 'null', `http://localhost:${port}.evil.example`, undefined]);
    });

    it('lets the desktop window\'s own streams through ElectronWsOriginValidator\'s rule, and still refuses another port\'s page', async () => {
        const { port, accepted } = await serve([electronOrigin]);
        expect(await upgrade(port, { host: `localhost:${port}`, origin: `http://localhost:${port}` })).to.equal(101);
        expect(await upgrade(port, { host: `localhost:${port}`, origin: 'http://localhost:49999' })).to.equal(403);
        expect(await upgrade(port, { host: `localhost:${port}`, origin: 'https://evil.example' })).to.equal(403);
        expect(accepted).to.have.length(1);
    });

    it('answers 403 and never reaches the listener when a validator refuses (a local user of the SSH server: no connection cookie)', async () => {
        const { port, accepted } = await serve([cookieValidator]);
        expect(await upgrade(port)).to.equal(403);
        expect(accepted).to.deep.equal([]);
    });

    it('lets the upgrade through when the validators accept it (the window\'s own sockets keep working)', async () => {
        const { port, accepted } = await serve([cookieValidator]);
        expect(await upgrade(port, { cookie: 'connection=secret' })).to.equal(101);
        expect(accepted).to.deep.equal(['/qaap/api/agent-conversations/ws']);
    });

    it('refuses when ANY validator refuses, whichever order they are in', async () => {
        const allow: WsRequestValidatorContribution = { allowWsUpgrade: () => true };
        const deny: WsRequestValidatorContribution = { allowWsUpgrade: async () => false };
        for (const contributions of [[allow, deny], [deny, allow]]) {
            const { port, accepted } = await serve(contributions);
            expect(await upgrade(port)).to.equal(403);
            expect(accepted).to.deep.equal([]);
        }
    });

    function fakeSocket(destroyed = false): { destroyed: boolean; writes: string[]; write(text: string): void; destroy(): void } {
        const socket = {
            destroyed,
            writes: [] as string[],
            write(text: string): void { socket.writes.push(text); },
            destroy(): void { socket.destroyed = true; }
        };
        return socket;
    }

    it('refuses, instead of throwing, when the validators throw or reject', async () => {
        for (const allowWsUpgrade of [() => { throw new Error('boom'); }, () => Promise.reject(new Error('boom'))]) {
            const gate = new QaapRawWebSocketUpgradeGate();
            Object.assign(gate, { validator: { allowWsUpgrade } });
            const socket = fakeSocket();
            expect(await gate.admit({} as http.IncomingMessage, socket as never)).to.equal(false);
            expect(socket.destroyed).to.equal(true);
            expect(socket.writes.join('')).to.contain('403 Forbidden');
        }
    });

    it('refuses a chain that never answers (Theia\'s own stays pending when a validator throws inside its async executor)', async () => {
        const gate = new QaapRawWebSocketUpgradeGate();
        Object.assign(gate, { validator: { allowWsUpgrade: () => new Promise<boolean>(() => undefined) }, timeoutMs: 20 });
        const socket = fakeSocket();
        expect(await gate.admit({} as http.IncomingMessage, socket as never)).to.equal(false);
        expect(socket.destroyed).to.equal(true);
    });

    it('does not write to a socket that is already gone', async () => {
        const gate = new QaapRawWebSocketUpgradeGate();
        Object.assign(gate, { validator: { allowWsUpgrade: async () => false } });
        const socket = fakeSocket(true);
        expect(await gate.admit({} as http.IncomingMessage, socket as never)).to.equal(false);
        expect(socket.writes).to.deep.equal([]);
    });
});
