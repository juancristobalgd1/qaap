// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo, Socket as NetSocket } from 'net';
import * as path from 'path';
import type { Socket } from 'socket.io';
import { io, Socket as ClientSocket } from 'socket.io-client';
import { Container } from '@theia/core/shared/inversify';
import { ILogger } from '@theia/core/lib/common/logger';
import { MessagingListener } from '@theia/core/lib/node/messaging/messaging-listeners';
import { WsRequestValidator } from '@theia/core/lib/node/ws-request-validators';
import { WebsocketEndpoint } from '@theia/core/lib/node/messaging/websocket-endpoint';
import { QaapCompressedWebsocketEndpoint, QAAP_RPC_COMPRESSION_ENV } from './qaap-compressed-websocket-endpoint';
import compressionModule from './qaap-websocket-compression-backend-module';

/** The real endpoints, socket.io-client and a loopback server; bytes are counted on the server's TCP sockets. */
describe('QaapCompressedWebsocketEndpoint', function (): void {
    this.timeout(20_000);

    interface Running {
        readonly port: number;
        readonly upgrades: http.IncomingMessage[];
        bytesWritten(): number;
        bytesRead(): number;
        readonly received: Buffer[];
        connect(options?: { perMessageDeflate?: boolean; transports?: string[] }): Promise<{ client: ClientSocket; server: Socket }>;
    }

    const cleanups: Array<() => Promise<void> | void> = [];
    let savedSwitch: string | undefined;

    beforeEach(() => {
        savedSwitch = process.env[QAAP_RPC_COMPRESSION_ENV];
        delete process.env[QAAP_RPC_COMPRESSION_ENV];
    });

    afterEach(async () => {
        if (savedSwitch === undefined) {
            delete process.env[QAAP_RPC_COMPRESSION_ENV];
        } else {
            process.env[QAAP_RPC_COMPRESSION_ENV] = savedSwitch;
        }
        for (const cleanup of cleanups.splice(0).reverse()) {
            await cleanup();
        }
    });

    async function run(endpoint: WebsocketEndpoint, allow: () => Promise<boolean> = async () => true): Promise<Running> {
        Object.assign(endpoint, {
            wsRequestValidator: { allowWsUpgrade: allow },
            messagingListener: { onDidWebSocketUpgrade: () => undefined },
            logger: { error: () => undefined },
        });
        const sockets = new Set<NetSocket>();
        const upgrades: http.IncomingMessage[] = [];
        const received: Buffer[] = [];
        let onServerSocket: ((socket: Socket) => void) | undefined;
        endpoint.registerConnectionHandler('/services', (_params, socket) => {
            socket.on('message', (data: Buffer) => received.push(data));
            onServerSocket?.(socket);
        });
        const server = http.createServer((_request, response) => response.end());
        server.on('connection', socket => sockets.add(socket));
        server.on('upgrade', request => upgrades.push(request));
        endpoint.onStart(server);
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        cleanups.push(() => {
            sockets.forEach(socket => socket.destroy());
            return new Promise<void>(resolve => server.close(() => resolve()));
        });
        const port = (server.address() as AddressInfo).port;
        const total = (key: 'bytesWritten' | 'bytesRead'): number => [...sockets].reduce((sum, socket) => sum + socket[key], 0);
        return {
            port, upgrades, received,
            bytesWritten: () => total('bytesWritten'),
            bytesRead: () => total('bytesRead'),
            connect: async options => {
                const accepted = new Promise<Socket>(resolve => onServerSocket = resolve);
                const client = io(`http://127.0.0.1:${port}/services`, {
                    transports: ['websocket'], reconnection: false, forceNew: true, ...options,
                } as Parameters<typeof io>[1]);
                cleanups.push(() => { client.close(); });
                await new Promise<void>((resolve, reject) => {
                    client.once('connect', resolve);
                    client.once('connect_error', reject);
                });
                return { client, server: await accepted };
            }
        };
    }

    /** Sends every payload from the server and resolves with what the client got, in arrival order. */
    async function deliver(client: ClientSocket, server: Socket, payloads: readonly Buffer[]): Promise<Buffer[]> {
        const arrived: Buffer[] = [];
        const done = new Promise<void>(resolve => client.on('message', (data: Buffer) => {
            arrived.push(Buffer.from(data));
            if (arrived.length === payloads.length) {
                resolve();
            }
        }));
        payloads.forEach(payload => server.send(payload));
        await done;
        return arrived;
    }

    /** Shaped like the plugin manifests of the IDE: repeated keys, different values. */
    const manifests = Buffer.from(JSON.stringify(Array.from({ length: 4_000 }, (_, index) => ({
        command: `extension.command${index}`, title: crypto.createHash('md5').update(String(index)).digest('hex'), category: 'Category', enablement: 'resourceLangId == typescript',
    }))));

    it('sends a large message in a fraction of the bytes the upstream endpoint needs', async () => {
        const upstream = await run(new WebsocketEndpoint());
        const compressed = await run(new QaapCompressedWebsocketEndpoint());
        const bytes: number[] = [];
        for (const running of [upstream, compressed]) {
            const { client, server } = await running.connect();
            const before = running.bytesWritten();
            expect((await deliver(client, server, [manifests]))[0].equals(manifests)).to.equal(true);
            bytes.push(running.bytesWritten() - before);
        }
        expect(bytes[0]).to.be.greaterThan(manifests.length);
        expect(bytes[1]).to.be.lessThan(manifests.length / 3);
    });

    it('delivers mixed sizes unchanged and in order, in both directions', async () => {
        const running = await run(new QaapCompressedWebsocketEndpoint());
        const { client, server } = await running.connect();
        const sizes = [0, 1, 2047, 2048, 2049, 300_000, 5, 65_536, 10, 1_000_000, 3];
        const payloads = sizes.map((size, index) => index % 2 ? crypto.randomBytes(size) : Buffer.alloc(size, `text ${index} `));
        const arrived = await deliver(client, server, payloads);
        expect(arrived.map((data, index) => data.equals(payloads[index]))).to.deep.equal(sizes.map(() => true));

        payloads.forEach(payload => client.send(payload));
        while (running.received.length < payloads.length) {
            await new Promise(resolve => setTimeout(resolve, 5));
        }
        expect(running.received.map((data, index) => data.equals(payloads[index]))).to.deep.equal(sizes.map(() => true));
    });

    it('sends messages below the threshold as they are', async () => {
        const upstream = await run(new WebsocketEndpoint());
        const compressed = await run(new QaapCompressedWebsocketEndpoint());
        const small = Array.from({ length: 50 }, () => Buffer.alloc(1_000, 'a'));
        const bytes: number[] = [];
        for (const running of [upstream, compressed]) {
            const { client, server } = await running.connect();
            const before = running.bytesWritten();
            await deliver(client, server, small);
            bytes.push(running.bytesWritten() - before);
        }
        expect(bytes[1]).to.equal(bytes[0]);
    });

    it('serves a client that does not offer compression with plain frames', async () => {
        const running = await run(new QaapCompressedWebsocketEndpoint());
        const { client, server } = await running.connect({ perMessageDeflate: false });
        expect(running.upgrades[0].headers['sec-websocket-extensions']).to.equal(undefined);
        const before = running.bytesWritten();
        expect((await deliver(client, server, [manifests]))[0].equals(manifests)).to.equal(true);
        expect(running.bytesWritten() - before).to.be.greaterThan(manifests.length);
    });

    it('still works over long polling', async () => {
        const running = await run(new QaapCompressedWebsocketEndpoint());
        const { client, server } = await running.connect({ transports: ['polling'] });
        expect((await deliver(client, server, [manifests]))[0].equals(manifests)).to.equal(true);
    });

    it('sends plain frames when QAAP_RPC_COMPRESSION is 0', async () => {
        process.env[QAAP_RPC_COMPRESSION_ENV] = '0';
        const running = await run(new QaapCompressedWebsocketEndpoint());
        const { client, server } = await running.connect();
        const before = running.bytesWritten();
        await deliver(client, server, [manifests]);
        expect(running.bytesWritten() - before).to.be.greaterThan(manifests.length);
    });

    for (const [name, allow] of [
        ['refuses', async () => false],
        ['fails on', async () => { throw new Error('validator down'); }],
    ] as Array<[string, () => Promise<boolean>]>) {
        it(`does not open a socket when the request validator ${name} the request`, async () => {
            for (const transports of [['websocket'], ['polling']]) {
                const running = await run(new QaapCompressedWebsocketEndpoint(), allow);
                const outcome = await running.connect({ transports }).then(() => 'connected', () => 'refused');
                expect(outcome).to.equal('refused');
            }
        });
    }

    it('closes a socket that only the second validation refuses', async () => {
        let calls = 0;
        const running = await run(new QaapCompressedWebsocketEndpoint(), async () => ++calls === 1);
        const client = io(`http://127.0.0.1:${running.port}/services`, { transports: ['websocket'], reconnection: false, forceNew: true });
        cleanups.push(() => { client.close(); });
        await new Promise<void>(resolve => client.once('disconnect', () => resolve()));
        expect(calls).to.equal(2);
    });

    it('replaces Theia\'s endpoint in the browser app and is never loaded by the desktop app', () => {
        const container = new Container();
        container.bind(WebsocketEndpoint).toSelf().inSingletonScope();
        container.bind(WsRequestValidator).toConstantValue({} as WsRequestValidator);
        container.bind(MessagingListener).toConstantValue({} as MessagingListener);
        container.bind(ILogger).toConstantValue({} as ILogger);
        container.load(compressionModule);
        expect(container.get(WebsocketEndpoint)).to.be.instanceOf(QaapCompressedWebsocketEndpoint);
        expect(container.get(WebsocketEndpoint)).to.equal(container.get(WebsocketEndpoint));

        const manifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../package.json'), 'utf8'));
        const entries = (manifest.theiaExtensions as Array<Record<string, string>>)
            .filter(entry => entry.backend === 'lib/node/qaap-websocket-compression-backend-module');
        // Without its own `backendElectron`, Electron would fall back to `backend` and lose the guard of its SSH windows.
        expect(entries.map(entry => entry.backendElectron)).to.deep.equal(['lib/electron-node/qaap-cloud-workspace-electron-backend-module']);
    });
});
