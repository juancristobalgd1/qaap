// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { MockLogger } from '@theia/core/lib/common/test/mock-logger';
import * as http from 'http';
import * as net from 'net';
import { io } from 'socket.io-client';
import { Container } from '@theia/core/shared/inversify';
import { FrontendApplicationConfigProvider } from '@theia/core/lib/browser/frontend-application-config-provider';
import { FrontendIdProvider } from '@theia/core/lib/browser/messaging/frontend-id-provider';
import { WebSocketConnectionSource } from '@theia/core/lib/browser/messaging/ws-connection-source';
import type { Channel } from '@theia/core/lib/common/message-rpc';
import { SocketWriteBuffer } from '@theia/core/lib/common/messaging/socket-write-buffer';
import { WebsocketEndpoint } from '@theia/core/lib/node/messaging/websocket-endpoint';
import { ReconnectableSocketChannel, WebsocketFrontendConnectionService } from '@theia/core/lib/node/messaging/websocket-frontend-connection-service';
import { QaapResumableWebSocketConnectionSource } from '@theia/qaap-shared-core/lib/browser/qaap-resumable-ws-connection-source';
import { QaapResumableSocketChannel } from './qaap-resumable-socket-channel';
import { QaapWebsocketFrontendConnectionService } from './qaap-websocket-frontend-connection-service';

/** The real page and backend classes over real sockets, through a TCP relay the test can cut or freeze. */
describe('RPC socket resume after a cut', function (): void {
    this.timeout(20_000);

    type Page = WebSocketConnectionSource;
    interface Setup {
        readonly page: Page;
        readonly toPage: string[];
        readonly toBackend: string[];
        write(side: 'page' | 'backend', text: string): void;
        /** Cuts the page's side of the connection; `halfOpen` leaves the backend believing its socket is alive. */
        cut(halfOpen?: boolean): void;
        /** Bytes the page writes from now on vanish, as on a network that is gone. */
        freeze(): void;
        /** The backend's end of the connections left half-open closes at last. */
        closeHalfOpen(): void;
        reconnected(): Promise<void>;
        readonly startedOver: () => number;
        readonly service: QaapWebsocketFrontendConnectionService;
    }

    const cleanups: Array<() => Promise<void>> = [];
    let savedTimeout: string | undefined;

    /** The page class reads the application configuration from `window`; `{}` means: no reload when the backend forgot the page. */
    const globals = globalThis as { window?: unknown };
    const savedWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');

    before(() => {
        Object.defineProperty(globals, 'window', { value: {}, configurable: true, writable: true });
        FrontendApplicationConfigProvider.set({} as Parameters<typeof FrontendApplicationConfigProvider.set>[0]);
    });
    after(() => {
        delete globals.window;
        if (savedWindow) {
            Object.defineProperty(globalThis, 'window', savedWindow);
        }
    });
    beforeEach(() => {
        savedTimeout = process.env.FRONTEND_CONNECTION_TIMEOUT;
        process.env.FRONTEND_CONNECTION_TIMEOUT = '60000';
    });
    afterEach(async () => {
        for (const cleanup of cleanups.splice(0).reverse()) {
            await cleanup();
        }
        if (savedTimeout === undefined) {
            delete process.env.FRONTEND_CONNECTION_TIMEOUT;
        } else {
            process.env.FRONTEND_CONNECTION_TIMEOUT = savedTimeout;
        }
    });

    const until = async (what: string, condition: () => boolean): Promise<void> => {
        const deadline = Date.now() + 8_000;
        while (!condition()) {
            if (Date.now() > deadline) {
                throw new Error(`Timed out waiting for ${what}`);
            }
            await new Promise(resolve => setTimeout(resolve, 5));
        }
    };

    async function setUp(pageClass: new () => WebSocketConnectionSource, serviceClass: new () => WebsocketFrontendConnectionService): Promise<Setup> {
        const endpoint = new WebsocketEndpoint();
        Object.assign(endpoint, {
            wsRequestValidator: { allowWsUpgrade: async () => true }, messagingListener: { onDidWebSocketUpgrade: () => undefined }, logger: { error: () => undefined },
        });
        const backend = new Container();
        backend.bind(SocketWriteBuffer).toSelf();
        backend.bind(ReconnectableSocketChannel).toSelf();
        backend.bind(QaapResumableSocketChannel).toSelf();
        const service = new serviceClass() as QaapWebsocketFrontendConnectionService;
        Object.assign(service, { websocketServer: endpoint, container: backend, logger: new MockLogger() });
        const toBackend: string[] = [];
        const toPage: string[] = [];
        const ends: Partial<Record<'page' | 'backend', Channel>> = {};
        const listen = (side: 'page' | 'backend', channel: Channel, sink: string[]): void => {
            ends[side] = channel;
            channel.onMessage(message => sink.push(message().readString()));
        };
        service.registerConnectionHandler('/services', (_params, channel) => listen('backend', channel, toBackend));
        const server = http.createServer();
        endpoint.onStart(server);
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));

        const links: Array<{ page: net.Socket; backend: net.Socket; frozen: boolean; halfOpen: boolean }> = [];
        const relay = net.createServer(pageSocket => {
            const link = { page: pageSocket, backend: net.connect((server.address() as net.AddressInfo).port, '127.0.0.1'), frozen: false, halfOpen: false };
            links.push(link);
            pageSocket.on('data', data => link.frozen || link.backend.write(data));
            link.backend.on('data', data => link.frozen || pageSocket.write(data));
            pageSocket.on('error', () => undefined).on('close', () => link.halfOpen || link.backend.destroy());
            link.backend.on('error', () => undefined).on('close', () => pageSocket.destroy());
        });
        await new Promise<void>(resolve => relay.listen(0, '127.0.0.1', resolve));
        const port = (relay.address() as net.AddressInfo).port;

        class TestPage extends pageClass {
            protected override createWebSocketUrl(): string {
                return `http://127.0.0.1:${port}/services`;
            }
            protected override createWebSocket(url: string): WebSocketConnectionSource['socket'] {
                return io(url, { transports: ['websocket'], reconnectionDelay: 50, reconnectionDelayMax: 50, forceNew: true }) as unknown as WebSocketConnectionSource['socket'];
            }
        }
        const frontend = new Container();
        frontend.bind(FrontendIdProvider).toConstantValue({ getId: () => 'page-1' });
        frontend.bind(SocketWriteBuffer).toSelf();
        frontend.bind(TestPage).toSelf().inSingletonScope();
        const page = frontend.get(TestPage) as unknown as Page;
        let opened = 0;
        page.onConnectionDidOpen(channel => {
            opened++;
            listen('page', channel, toPage);
        });
        cleanups.push(async () => {
            page.socket.close();
            links.forEach(link => { link.page.destroy(); link.backend.destroy(); });
            await Promise.all([relay, server].map(listener => new Promise<void>(resolve => listener.close(() => resolve()))));
            await new Promise(resolve => setTimeout(resolve, 20));
            (service as unknown as { closeTimeouts: Map<string, NodeJS.Timeout> }).closeTimeouts.forEach(handle => clearTimeout(handle));
        });
        await until('the first connection', () => opened === 1 && !!ends.backend);
        return {
            page, toPage, toBackend, service,
            write: (side, text) => ends[side]!.getWriteBuffer().writeString(text).commit(),
            cut: halfOpen => links.forEach(link => { link.halfOpen = !!halfOpen; link.page.destroy(); }),
            freeze: () => links.forEach(link => link.frozen = true),
            closeHalfOpen: () => links.slice(0, -1).forEach(link => link.backend.destroy()),
            reconnected: () => until('the reconnect', () => page.socket.connected),
            startedOver: () => opened - 1,
        };
    }

    const texts = (prefix: string, count: number): string[] => Array.from({ length: count }, (_, index) => `${prefix}${index}`);

    it('repeats, once and in order, what both sides wrote while the socket was down', async () => {
        const setup = await setUp(QaapResumableWebSocketConnectionSource, QaapWebsocketFrontendConnectionService);
        setup.write('page', 'before');
        setup.write('backend', 'before');
        await until('the first messages', () => setup.toBackend.length === 1 && setup.toPage.length === 1);
        setup.cut();
        await until('the cut', () => !setup.page.socket.connected);
        await new Promise(resolve => setTimeout(resolve, 20));
        texts('page', 20).forEach(text => setup.write('page', text));
        texts('backend', 20).forEach(text => setup.write('backend', text));
        await setup.reconnected();
        setup.write('page', 'after');
        setup.write('backend', 'after');
        await until('the last messages', () => setup.toBackend.includes('after') && setup.toPage.includes('after'));
        expect(setup.toBackend).to.deep.equal(['before', ...texts('page', 20), 'after']);
        expect(setup.toPage).to.deep.equal(['before', ...texts('backend', 20), 'after']);
        expect(setup.startedOver()).to.equal(0);
    });

    it('repeats what was written into a dead socket before either side noticed', async () => {
        const setup = await setUp(QaapResumableWebSocketConnectionSource, QaapWebsocketFrontendConnectionService);
        setup.freeze();
        texts('page', 5).forEach(text => setup.write('page', text));
        texts('backend', 5).forEach(text => setup.write('backend', text));
        await new Promise(resolve => setTimeout(resolve, 100));
        expect(setup.toBackend).to.deep.equal([]);
        setup.cut();
        await until('the repeated messages', () => setup.toBackend.length >= 5 && setup.toPage.length >= 5);
        expect(setup.toBackend).to.deep.equal(texts('page', 5));
        expect(setup.toPage).to.deep.equal(texts('backend', 5));
    });

    it('keeps the new socket when the old one, half-open on the backend, closes late', async () => {
        const setup = await setUp(QaapResumableWebSocketConnectionSource, QaapWebsocketFrontendConnectionService);
        setup.freeze();
        setup.write('page', 'lost');
        setup.cut(true);
        await until('the repeated message', () => setup.toBackend.length === 1);
        setup.closeHalfOpen();
        await new Promise(resolve => setTimeout(resolve, 100));
        setup.write('page', 'after');
        setup.write('backend', 'after');
        await until('both directions', () => setup.toBackend.length === 2 && setup.toPage.length === 1);
        expect((setup.service as unknown as { closeTimeouts: Map<string, unknown> }).closeTimeouts.size, 'no pending close').to.equal(0);
    });

    it('loses nothing over many cuts under constant traffic, with messages of every size', async () => {
        const setup = await setUp(QaapResumableWebSocketConnectionSource, QaapWebsocketFrontendConnectionService);
        const sent: string[] = [];
        for (let index = 0; index < 600; index++) {
            const text = `${index}:${'x'.repeat(index % 50 === 0 ? 100_000 : index % 7)}`;
            sent.push(text);
            setup.write('page', text);
            setup.write('backend', text);
            if (index % 60 === 30) {
                setup.cut();
            }
            if (index % 5 === 0) {
                await new Promise(resolve => setTimeout(resolve, 3));
            }
        }
        await until('every message', () => setup.toBackend.length >= sent.length && setup.toPage.length >= sent.length);
        expect(setup.toBackend).to.deep.equal(sent);
        expect(setup.toPage).to.deep.equal(sent);
        expect(setup.startedOver()).to.equal(0);
    });

    it('starts over when the backend no longer knows the page (restart)', async () => {
        const setup = await setUp(QaapResumableWebSocketConnectionSource, QaapWebsocketFrontendConnectionService);
        setup.cut();
        await until('the cut', () => !setup.page.socket.connected);
        (setup.service as unknown as { connectionsByFrontend: Map<string, unknown> }).connectionsByFrontend.clear();
        await until('a new connection', () => setup.startedOver() === 1);
        setup.write('page', 'hello again');
        await until('the message', () => setup.toBackend.length === 1);
        expect(setup.toBackend).to.deep.equal(['hello again']);
    });

    it('starts over, without the messages of the lost connection, once the grace has run out', async () => {
        // The backend keeps a disconnected page for FRONTEND_CONNECTION_TIMEOUT (10 minutes in the browser app).
        process.env.FRONTEND_CONNECTION_TIMEOUT = '150';
        const setup = await setUp(QaapResumableWebSocketConnectionSource, QaapWebsocketFrontendConnectionService);
        // A page that stays away for longer than the grace: no automatic reconnect until the test allows one.
        const manager = (setup.page.socket as unknown as { io: { reconnection(value: boolean): void } }).io;
        manager.reconnection(false);
        setup.write('page', 'before');
        await until('the first message', () => setup.toBackend.length === 1);
        setup.cut();
        await until('the cut', () => !setup.page.socket.connected);
        setup.write('page', 'while down');
        const connections = (setup.service as unknown as { connectionsByFrontend: Map<string, unknown> }).connectionsByFrontend;
        await until('the grace to run out', () => !connections.has('page-1'));
        manager.reconnection(true);
        setup.page.socket.connect();
        await setup.reconnected();
        await until('the page to start over', () => setup.startedOver() === 1);
        setup.write('page', 'hello again');
        await until('the message', () => setup.toBackend.includes('hello again'));
        expect(setup.toBackend).to.deep.equal(['before', 'hello again']);
    });

    it('works with a page or a backend of the previous version', async () => {
        const oldBackend = await setUp(QaapResumableWebSocketConnectionSource, WebsocketFrontendConnectionService);
        const oldPage = await setUp(WebSocketConnectionSource, QaapWebsocketFrontendConnectionService);
        for (const setup of [oldBackend, oldPage]) {
            setup.write('page', 'before');
            await until('the first message', () => setup.toBackend.length === 1);
            setup.cut();
            await until('the cut', () => !setup.page.socket.connected);
            setup.write('page', 'down');
            await until('the buffered message', () => setup.toBackend.length === 2);
            setup.write('backend', 'after');
            await until('the answer', () => setup.toPage.length === 1);
            expect(setup.toBackend).to.deep.equal(['before', 'down']);
        }
        oldBackend.cut();
        await until('the cut', () => !oldBackend.page.socket.connected);
        texts('again', 3).forEach(text => oldBackend.write('page', text));
        await until('the messages one by one', () => oldBackend.toBackend.length === 5);
        expect(oldBackend.toBackend.slice(2)).to.deep.equal(texts('again', 3));
    });
});
