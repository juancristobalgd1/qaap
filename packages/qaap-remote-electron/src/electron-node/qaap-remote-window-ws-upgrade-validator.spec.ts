// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'net';
import { expect } from 'chai';
import { WsRequestValidator, WsRequestValidatorContribution } from '@theia/core/lib/node/ws-request-validators';
import { QaapRawWebSocketUpgradeGate } from '@theia/qaap-shared-core/lib/node/qaap-raw-websocket-upgrade-gate';
import { QAAP_REMOTE_TOKEN_FILE_ENV, QaapRemoteConnectionCredentials } from './qaap-remote-connection-credentials';
import { QaapRemoteConnectionGuard } from './qaap-remote-connection-guard';
import { QaapRemoteWindowOrigin } from './qaap-remote-window-origin';
import { QaapRemoteWindowWsUpgradeValidator } from './qaap-remote-window-ws-upgrade-validator';

const TUNNEL_PORT = 49613;
const AGENT_STREAMS = ['/qaap/api/agent-conversations/ws', '/qaap/api/agent-tasks/ws', '/qaap-dev/5432/anything', '/qaap-preview/p1/socket.io/?EIO=4'];

function validatorFor(options: { remoteServer?: boolean } = {}): QaapRemoteWindowWsUpgradeValidator {
    const windowOrigin = new QaapRemoteWindowOrigin();
    Object.assign(windowOrigin, {
        backendRemoteService: { isRemoteServer: () => !!options.remoteServer },
        remoteConnections: { getConnectionFromPort: (port: number) => port === TUNNEL_PORT ? { localPort: port } : undefined }
    });
    const validator = new QaapRemoteWindowWsUpgradeValidator();
    Object.assign(validator, { windowOrigin });
    return validator;
}

function upgradeRequest(url: string, headers: Record<string, string>, localPort = 3000): http.IncomingMessage {
    return { url, headers, socket: { localPort } } as unknown as http.IncomingMessage;
}

describe('QaapRemoteWindowWsUpgradeValidator (on the desktop\'s local backend)', () => {

    it('refuses a window of an SSH server every WebSocket upgrade that is not Theia\'s Socket.IO', () => {
        const validator = validatorFor();
        for (const url of AGENT_STREAMS) {
            expect(validator.allowWsUpgrade(upgradeRequest(url, { origin: `http://localhost:${TUNNEL_PORT}` })), url).to.equal(false);
        }
    });

    it('refuses the same from an Origin that is only `null`, a forwarded port or another site', () => {
        const validator = validatorFor();
        for (const origin of ['null', 'http://localhost:5173', 'https://evil.example', `http://localhost:${TUNNEL_PORT + 1}`]) {
            expect(validator.allowWsUpgrade(upgradeRequest(AGENT_STREAMS[0], { origin })), origin).to.equal(false);
        }
    });

    it('lets a window of an SSH server open Theia\'s Socket.IO (which then applies the list of allowed services)', () => {
        const validator = validatorFor();
        for (const url of ['/socket.io/?EIO=4&transport=websocket', '/socket.io/', '/socket.io', '/socket.io/?EIO=4&transport=polling&t=x']) {
            expect(validator.allowWsUpgrade(upgradeRequest(url, { origin: `http://localhost:${TUNNEL_PORT}` })), url).to.equal(true);
        }
    });

    it('does not let a detour through /socket.io reach another path', () => {
        const validator = validatorFor();
        for (const url of ['/socket.io/../qaap/api/agent-conversations/ws', '/socket.io/x', '/socket.iox', '/socket.io%2f..%2fqaap/api/agent-tasks/ws',
            '//qaap/api/agent-tasks/ws', '', '/']) {
            expect(validator.allowWsUpgrade(upgradeRequest(url, { origin: `http://localhost:${TUNNEL_PORT}` })), url).to.equal(false);
        }
    });

    it('leaves the desktop\'s own window every upgrade', () => {
        const validator = validatorFor();
        for (const headers of [{ origin: 'http://localhost:3000' }, { origin: 'file://' }, {}] as Array<Record<string, string>>) {
            for (const url of [...AGENT_STREAMS, '/socket.io/?EIO=4']) {
                expect(validator.allowWsUpgrade(upgradeRequest(url, headers)), `${JSON.stringify(headers)} ${url}`).to.equal(true);
            }
        }
    });

    it('allows everything on the backend that runs ON an SSH server (its connection cookie guards it instead)', () => {
        expect(validatorFor({ remoteServer: true }).allowWsUpgrade(upgradeRequest(AGENT_STREAMS[0], { origin: `http://localhost:${TUNNEL_PORT}` }))).to.equal(true);
    });
});

describe('the raw WebSocket streams with the validators of the two backends (end to end over loopback)', function (): void {
    this.timeout(10_000);

    const servers: http.Server[] = [];
    let folder: string;
    const savedEnv = process.env[QAAP_REMOTE_TOKEN_FILE_ENV];
    const credentials: QaapRemoteConnectionCredentials = { cookieName: 'qaap-remote-0123456789abcdef', token: 'a'.repeat(64) };

    beforeEach(() => {
        folder = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-remote-ws-'));
    });

    afterEach(async () => {
        fs.rmSync(folder, { recursive: true, force: true });
        if (savedEnv === undefined) {
            delete process.env[QAAP_REMOTE_TOKEN_FILE_ENV];
        } else {
            process.env[QAAP_REMOTE_TOKEN_FILE_ENV] = savedEnv;
        }
        await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); })));
    });

    /** A raw listener like the agent streams: whoever the gate lets through is accepted (`QAAP_SKIP_AUTH=1` answers `skip` for everyone). */
    async function serve(contributions: WsRequestValidatorContribution[]): Promise<number> {
        const validator = new WsRequestValidator();
        Object.assign(validator, { requestValidators: { getContributions: () => contributions } });
        const gate = new QaapRawWebSocketUpgradeGate();
        Object.assign(gate, { validator });
        const server = http.createServer();
        servers.push(server);
        server.on('upgrade', (request, socket) => {
            gate.admit(request, socket).then(allowed => {
                if (allowed) {
                    socket.end('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
                }
            });
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        return (server.address() as AddressInfo).port;
    }

    function upgrade(port: number, headers: Record<string, string>, requestPath = '/qaap/api/agent-conversations/ws'): Promise<number | 'closed'> {
        return new Promise(resolve => {
            const request = http.request({ host: '127.0.0.1', port, path: requestPath, headers: { Connection: 'Upgrade', Upgrade: 'websocket', ...headers } });
            request.on('upgrade', response => resolve(response.statusCode ?? 0));
            request.on('response', response => resolve(response.statusCode ?? 0));
            request.on('error', () => resolve('closed'));
            request.end();
        });
    }

    describe('on the desktop (Electron token cookie + origin rule)', () => {

        /** What `ElectronTokenValidator` decides, reduced to its cookie. */
        const electronToken: WsRequestValidatorContribution = { allowWsUpgrade: request => (request.headers.cookie ?? '').includes('THEIA_ELECTRON_TOKEN=ok') };

        it('refuses the page of a hostile server that reaches the loopback port with the Electron cookie attached', async () => {
            const port = await serve([electronToken, validatorFor()]);
            expect(await upgrade(port, { cookie: 'THEIA_ELECTRON_TOKEN=ok', origin: `http://localhost:${TUNNEL_PORT}` })).to.equal(403);
        });

        it('refuses a request without the cookie, from the window\'s own origin too', async () => {
            const port = await serve([electronToken, validatorFor()]);
            expect(await upgrade(port, { origin: `http://localhost:${port}` })).to.equal(403);
        });

        it('serves the desktop\'s own window (its origin is the backend\'s own address)', async () => {
            const port = await serve([electronToken, validatorFor()]);
            expect(await upgrade(port, { cookie: 'THEIA_ELECTRON_TOKEN=ok', origin: `http://localhost:${port}` })).to.equal(101);
        });
    });

    describe('on the backend of an SSH server (connection cookie + origin rule)', () => {

        function guard(): QaapRemoteConnectionGuard {
            const tokenFile = path.join(folder, credentials.cookieName);
            fs.writeFileSync(tokenFile, QaapRemoteConnectionCredentials.serialize(credentials), { mode: 0o600 });
            process.env[QAAP_REMOTE_TOKEN_FILE_ENV] = tokenFile;
            const instance = new QaapRemoteConnectionGuard();
            Object.assign(instance, {
                backendRemoteService: { isRemoteServer: () => true },
                earlyMiddleware: { handlers: [] },
                logger: { warn: () => undefined, error: () => undefined }
            });
            instance.initialize();
            return instance;
        }

        const cookie = `${credentials.cookieName}=${credentials.token}`;

        it('refuses another user of the server (no connection cookie) the stream of every agent', async () => {
            const port = await serve([guard(), validatorFor({ remoteServer: true })]);
            expect(await upgrade(port, {})).to.equal(403);
            expect(await upgrade(port, { origin: 'http://localhost:3000' })).to.equal(403);
        });

        it('refuses a page of another server that the browser sent with the right cookie (same cookie jar, another tunnel)', async () => {
            const port = await serve([guard(), validatorFor({ remoteServer: true })]);
            expect(await upgrade(port, { cookie, host: 'localhost:49613', origin: 'http://localhost:49999', 'sec-fetch-site': 'same-site' })).to.equal(403);
        });

        it('serves the window of its own connection', async () => {
            const port = await serve([guard(), validatorFor({ remoteServer: true })]);
            expect(await upgrade(port, { cookie, host: 'localhost:49613', origin: 'http://localhost:49613', 'sec-fetch-site': 'same-origin' })).to.equal(101);
        });
    });
});
