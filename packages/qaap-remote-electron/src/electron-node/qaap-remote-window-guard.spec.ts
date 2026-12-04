// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as http from 'http';
import { expect } from 'chai';
import { Container } from '@theia/core/shared/inversify';
import { ConnectionHandler } from '@theia/core/lib/common/messaging/handler';
import { Channel } from '@theia/core/lib/common/message-rpc/channel';
import { ConnectionHandlers } from '@theia/core/lib/node/messaging/default-messaging-service';
import { ConnectionContainerModule } from '@theia/core/lib/node/messaging/connection-container-module';
import { QaapReconnectableSocketChannel } from './qaap-remote-window-channel';
import { QaapRemoteWindowHttpGuard } from './qaap-remote-window-http-guard';
import { QaapDefaultMessagingService, QaapRemoteWindowConnectionHandlers } from './qaap-remote-window-messaging-service';
import { QaapRemoteWindowOrigin } from './qaap-remote-window-origin';
import { QAAP_REMOTE_WINDOW_ALLOWED_SERVICE_PATHS, QaapRemoteWindowRoutePolicy } from './qaap-remote-window-route-policy';
import { QaapWebsocketEndpoint } from './qaap-remote-window-websocket-endpoint';

/** The port the desktop's local backend listens on in these tests, and the tunnel port of the live SSH connection. */
const LOCAL_PORT = 3000;
const TUNNEL_PORT = 49613;

/** What a window can ask the desktop's backend for, one path for each service Theia and Qaap register on it. */
const FORBIDDEN_PATHS = [
    '/services/remote-filesystem', '/services/envs', '/services/workspace', '/remote/ssh', '/services/qaap/remote-ssh-prompt',
    '/services/qaap/remote-connection-token', '/services/commands', '/services/messageService', '/services/quickPick', '/services/quickInput',
    '/services/terminals', '/services/shell-terminal', '/services/processes', '/services/task', '/services/keystore', '/services/application',
    '/services/file-search', '/services/plugin', '/services/os', '/services/connection-close', '/remote/wsl', '/services/dev-container',
];

function origin(options: { remoteServer?: boolean; tunnelPorts?: number[] } = {}): QaapRemoteWindowOrigin {
    const instance = new QaapRemoteWindowOrigin();
    Object.assign(instance, {
        backendRemoteService: { isRemoteServer: () => !!options.remoteServer },
        remoteConnections: { getConnectionFromPort: (port: number) => (options.tunnelPorts ?? [TUNNEL_PORT]).includes(port) ? { localPort: port } : undefined }
    });
    return instance;
}

function request(requestOrigin?: string, localPort: number = LOCAL_PORT): http.IncomingMessage {
    return { headers: requestOrigin === undefined ? {} : { origin: requestOrigin }, socket: { localPort } } as unknown as http.IncomingMessage;
}

/** A Socket.IO socket as far as the guard looks at it. */
function socketFrom(requestOrigin: string | undefined, namespace = '/services'): {
    request: http.IncomingMessage; nsp: { name: string }; disconnected: boolean; on(): void; off(): void; disconnect(): void;
} {
    const socket = {
        request: request(requestOrigin),
        nsp: { name: namespace },
        disconnected: false,
        on: () => undefined,
        off: () => undefined,
        disconnect: () => { socket.disconnected = true; }
    };
    return socket;
}

function channelFor(requestOrigin: string | undefined): QaapReconnectableSocketChannel {
    const channel = new QaapReconnectableSocketChannel();
    Object.assign(channel, { windowOrigin: origin(), socketBuffer: { flush: () => undefined } });
    channel.connect(socketFrom(requestOrigin) as never);
    return channel;
}

describe('QaapRemoteWindowOrigin', () => {

    it('takes the desktop\'s own window for what it is: no origin, file://, or its own backend\'s origin', () => {
        for (const own of [undefined, 'file://', `http://localhost:${LOCAL_PORT}`, `http://127.0.0.1:${LOCAL_PORT}`]) {
            expect(origin().isRemoteWindowRequest(request(own)), String(own)).to.equal(false);
        }
    });

    it('takes the window of an SSH server (another loopback port) for a remote window', () => {
        expect(origin().isRemoteWindowRequest(request(`http://localhost:${TUNNEL_PORT}`))).to.equal(true);
        expect(origin().isRemoteWindowRequest(request(`http://127.0.0.1:${TUNNEL_PORT}`))).to.equal(true);
    });

    it('does not take anything else for the desktop\'s window: `null` (a sandboxed iframe can send it), other hosts, https, odd origins', () => {
        for (const other of ['null', 'https://localhost:3000', 'http://evil.example:3000', `http://localhost:${LOCAL_PORT}.evil.example`, 'http://localhost', 'file:///x', '']) {
            expect(origin().isRemoteWindowRequest(request(other)), other).to.equal(true);
        }
    });

    it('uses Sec-Fetch-Site where there is no Origin (a plain GET carries none): another port of localhost or another site is a remote window', () => {
        const get = (site?: string): http.IncomingMessage => ({ headers: site === undefined ? {} : { 'sec-fetch-site': site }, socket: { localPort: LOCAL_PORT } } as unknown as http.IncomingMessage);
        expect(origin().isRemoteWindowRequest(get('same-site'))).to.equal(true);
        expect(origin().isRemoteWindowRequest(get('cross-site'))).to.equal(true);
        expect(origin().isRemoteWindowRequest(get('weird'))).to.equal(true);
        expect(origin().isRemoteWindowRequest(get('same-origin'))).to.equal(false);
        expect(origin().isRemoteWindowRequest(get('none'))).to.equal(false);
        // Not a browser at all (no Origin, no Sec-Fetch headers: the agents' processes): the cookie, or the agent's own token, speaks for it.
        expect(origin().isRemoteWindowRequest(get())).to.equal(false);
    });

    it('treats every window as unrestricted on the backend that runs ON an SSH server (its token protects it instead)', () => {
        expect(origin({ remoteServer: true }).isRemoteWindowRequest(request(`http://localhost:${TUNNEL_PORT}`))).to.equal(false);
        expect(origin({ remoteServer: true }).isRemoteWindowRequest(request('null'))).to.equal(false);
    });

    it('knows the tunnel port of a window only while its SSH connection is live', () => {
        expect(origin().tunnelPortOf(request(`http://localhost:${TUNNEL_PORT}`))).to.equal(TUNNEL_PORT);
        expect(origin({ tunnelPorts: [] }).tunnelPortOf(request(`http://localhost:${TUNNEL_PORT}`))).to.equal(undefined);
        expect(origin().tunnelPortOf(request(`http://localhost:${LOCAL_PORT}`))).to.equal(undefined);
        expect(origin().tunnelPortOf(request())).to.equal(undefined);
    });
});

describe('QaapRemoteWindowRoutePolicy: the list of services of the local backend an SSH window may open', () => {

    const policy = new QaapRemoteWindowRoutePolicy();

    it('is exactly the connection status, the port forwarding of its own connection and the keyboard layout', () => {
        expect([...QAAP_REMOTE_WINDOW_ALLOWED_SERVICE_PATHS].sort()).to.deep.equal(['/remote/port-forwarding', '/remote/status', '/services/keyboard']);
    });

    it('refuses everything else: the file system, the environment, terminals, processes, tasks, SSH and its prompts', () => {
        for (const path of FORBIDDEN_PATHS) {
            expect(policy.isAllowed(path), path).to.equal(false);
        }
    });

    it('compares exact strings: no case change, trailing slash, query, prefix, whitespace or encoding gets through', () => {
        for (const path of ['/Remote/status', '/remote/status/', '/remote/status?x=1', '/remote/status ', ' /remote/status', '/remote/%73tatus', '/remote/status\u0000',
            '/remote/statusx', '/services/keyboard/..', '/services/../remote/ssh', '/remote//status', '', '/']) {
            expect(policy.isAllowed(path), JSON.stringify(path)).to.equal(false);
        }
    });

    it('describes a path for the log quoted, cut and without control characters', () => {
        expect(policy.describe('/a/b')).to.equal('"/a/b"');
        expect(policy.describe('/x\n\u001b[31mred')).to.not.match(/[\n\u001b]/);
        expect(policy.describe('a'.repeat(500)).length).to.be.lessThan(130);
        expect(policy.describe({ not: 'a string' })).to.equal('"object"');
    });
});

describe('QaapReconnectableSocketChannel', () => {

    it('knows which kind of window opened it, and the tunnel port of an SSH window', () => {
        const remote = channelFor(`http://localhost:${TUNNEL_PORT}`);
        expect(remote.isRemoteWindow).to.equal(true);
        expect(remote.remoteWindowTunnelPort).to.equal(TUNNEL_PORT);
        const local = channelFor(`http://localhost:${LOCAL_PORT}`);
        expect(local.isRemoteWindow).to.equal(false);
        expect(local.remoteWindowTunnelPort).to.equal(undefined);
    });

    it('trusts nothing until a socket has connected', () => {
        expect(new QaapReconnectableSocketChannel().isRemoteWindow).to.equal(true);
    });

    it('never changes kind: a socket of the other kind that tries to take the channel over is dropped', () => {
        const local = channelFor(undefined);
        const intruder = socketFrom(`http://localhost:${TUNNEL_PORT}`);
        local.connect(intruder as never);
        expect(intruder.disconnected).to.equal(true);
        expect(local.isRemoteWindow).to.equal(false);

        const remote = channelFor(`http://localhost:${TUNNEL_PORT}`);
        const impostor = socketFrom(undefined);
        remote.connect(impostor as never);
        expect(impostor.disconnected).to.equal(true);
        expect(remote.isRemoteWindow).to.equal(true);
    });

    it('lets the same kind of window reconnect', () => {
        const remote = channelFor(`http://localhost:${TUNNEL_PORT}`);
        const again = socketFrom(`http://localhost:${TUNNEL_PORT}`);
        remote.connect(again as never);
        expect(again.disconnected).to.equal(false);
    });
});

describe('the services an SSH window may open on the local backend', () => {

    /** A handler per path, as the backend registers them; records which ones ran. */
    function createService(): { service: QaapDefaultMessagingService; ran: string[]; logged: string[] } {
        const ran: string[] = [];
        const logged: string[] = [];
        const paths = [...QAAP_REMOTE_WINDOW_ALLOWED_SERVICE_PATHS, ...FORBIDDEN_PATHS];
        const handlerModule = ConnectionContainerModule.create(({ bind }) => {
            for (const path of paths) {
                bind<ConnectionHandler>(ConnectionHandler).toConstantValue({ path, onConnection: () => { ran.push(path); } });
            }
        });
        const service = new QaapDefaultMessagingService();
        Object.assign(service, {
            routePolicy: new QaapRemoteWindowRoutePolicy(),
            guardLogger: { warn: (message: string) => { logged.push(message); } },
            connectionModules: { getContributions: () => [handlerModule] },
            createMainChannelContainer: () => new Container()
        });
        return { service, ran, logged };
    }

    function fakeChannel(): Channel & { closed: boolean } {
        const channel = { closed: false, close: () => { channel.closed = true; } };
        return channel as never;
    }

    function open(service: QaapDefaultMessagingService, main: Channel, path: string): { channel: Channel & { closed: boolean }; routed: string | false } {
        const channel = fakeChannel();
        const handlers = (service as unknown as { getConnectionChannelHandlers(socket: Channel): ConnectionHandlers<Channel> }).getConnectionChannelHandlers(main);
        return { channel, routed: handlers.route(path, channel) };
    }

    it('lets an SSH window open the allowed services', () => {
        const { service, ran, logged } = createService();
        const main = channelFor(`http://localhost:${TUNNEL_PORT}`);
        for (const path of QAAP_REMOTE_WINDOW_ALLOWED_SERVICE_PATHS) {
            const { channel, routed } = open(service, main, path);
            expect(routed, path).to.equal(path);
            expect(channel.closed, path).to.equal(false);
        }
        expect(ran.sort()).to.deep.equal([...QAAP_REMOTE_WINDOW_ALLOWED_SERVICE_PATHS].sort());
        expect(logged).to.deep.equal([]);
    });

    it('refuses an SSH window every other service, closes its channel before any handler runs, and logs only the name of the path', () => {
        const { service, ran, logged } = createService();
        const main = channelFor(`http://localhost:${TUNNEL_PORT}`);
        for (const path of FORBIDDEN_PATHS) {
            const { channel, routed } = open(service, main, path);
            expect(routed, path).to.equal(false);
            expect(channel.closed, path).to.equal(true);
        }
        expect(ran, 'no handler of a refused path ran').to.deep.equal([]);
        expect(logged).to.have.length(FORBIDDEN_PATHS.length);
        expect(logged[0]).to.contain(`"${FORBIDDEN_PATHS[0]}"`);
    });

    it('refuses a path no handler is registered for, as well (fail closed)', () => {
        const { service, ran } = createService();
        const { channel, routed } = open(service, channelFor(`http://localhost:${TUNNEL_PORT}`), '/services/some/new/service');
        expect(routed).to.equal(false);
        expect(channel.closed).to.equal(true);
        expect(ran).to.deep.equal([]);
    });

    it('does not change anything for the desktop\'s own window', () => {
        const { service, ran, logged } = createService();
        for (const own of [undefined, 'file://', `http://localhost:${LOCAL_PORT}`]) {
            const main = channelFor(own);
            for (const path of [...QAAP_REMOTE_WINDOW_ALLOWED_SERVICE_PATHS, ...FORBIDDEN_PATHS]) {
                const { channel, routed } = open(service, main, path);
                expect(routed, `${own} ${path}`).to.equal(path);
                expect(channel.closed).to.equal(false);
            }
        }
        expect(ran).to.have.length(3 * (QAAP_REMOTE_WINDOW_ALLOWED_SERVICE_PATHS.size + FORBIDDEN_PATHS.length));
        expect(logged).to.deep.equal([]);
    });

    it('gives a channel Qaap did not classify the strict list', () => {
        const { service } = createService();
        const { routed } = open(service, fakeChannel(), '/services/remote-filesystem');
        expect(routed).to.equal(false);
    });

    it('routes only the paths its policy allows, whatever the handlers behind it', () => {
        const ran: string[] = [];
        const inner = new ConnectionHandlers<Channel>();
        inner.push('/services/:anything', (params: { [name: string]: string }) => { ran.push(params.anything); });
        const guarded = new QaapRemoteWindowConnectionHandlers(inner, new QaapRemoteWindowRoutePolicy(), () => undefined);
        expect(guarded.route('/services/keyboard', fakeChannel())).to.equal('/services/keyboard');
        expect(guarded.route('/services/envs', fakeChannel())).to.equal(false);
        expect(ran).to.deep.equal(['keyboard']);
    });
});

describe('QaapWebsocketEndpoint (namespaces)', () => {

    function createEndpoint(): { endpoint: QaapWebsocketEndpoint; routed: string[]; logged: string[] } {
        const routed: string[] = [];
        const logged: string[] = [];
        const endpoint = new QaapWebsocketEndpoint();
        Object.assign(endpoint, {
            windowOrigin: origin(),
            routePolicy: new QaapRemoteWindowRoutePolicy(),
            guardLogger: { warn: (message: string) => { logged.push(message); } },
            logger: { error: () => undefined }
        });
        for (const namespace of ['/services', '/other']) {
            endpoint.registerConnectionHandler(namespace, () => { routed.push(namespace); });
        }
        return { endpoint, routed, logged };
    }

    const handle = (endpoint: QaapWebsocketEndpoint, socket: ReturnType<typeof socketFrom>): Promise<void> =>
        (endpoint as unknown as { handleConnection(socket: unknown): Promise<void> }).handleConnection(socket);

    it('lets an SSH window open the services namespace and nothing else', async () => {
        const { endpoint, routed, logged } = createEndpoint();
        const services = socketFrom(`http://localhost:${TUNNEL_PORT}`, '/services');
        await handle(endpoint, services);
        expect(routed).to.deep.equal(['/services']);
        expect(services.disconnected).to.equal(false);

        const other = socketFrom(`http://localhost:${TUNNEL_PORT}`, '/other');
        await handle(endpoint, other);
        expect(routed, 'the handler of the other namespace did not run').to.deep.equal(['/services']);
        expect(other.disconnected).to.equal(true);
        expect(logged).to.have.length(1);
        expect(logged[0]).to.contain('"/other"');
    });

    it('leaves the desktop\'s own window every namespace', async () => {
        const { endpoint, routed } = createEndpoint();
        await handle(endpoint, socketFrom(undefined, '/other'));
        await handle(endpoint, socketFrom(`http://localhost:${LOCAL_PORT}`, '/services'));
        expect(routed).to.deep.equal(['/other', '/services']);
    });
});

describe('QaapRemoteWindowHttpGuard', () => {

    interface Headers { origin?: string; site?: string; host?: string }

    /** One request to the local backend, as the browser (or an agent's process) would send it; `host` defaults to the backend's own address. */
    function run(headers: Headers, method = 'GET'): { passed: boolean; status?: number; logged: string[] } {
        const logged: string[] = [];
        const handlers: Array<(req: never, res: never, next: () => void) => void> = [];
        const guard = new QaapRemoteWindowHttpGuard();
        Object.assign(guard, {
            earlyMiddleware: { handlers },
            windowOrigin: origin({ tunnelPorts: [TUNNEL_PORT] }),
            logger: { warn: (message: string) => { logged.push(message); } }
        });
        guard.initialize();
        const outcome: { passed: boolean; status?: number; logged: string[] } = { passed: false, logged };
        const res = {
            status: (code: number) => { outcome.status = code; return res; },
            type: () => res,
            send: () => res
        };
        const requestHeaders: Record<string, string> = { host: headers.host ?? `localhost:${LOCAL_PORT}` };
        if (headers.origin !== undefined) {
            requestHeaders.origin = headers.origin;
        }
        if (headers.site !== undefined) {
            requestHeaders['sec-fetch-site'] = headers.site;
        }
        handlers[0]({ method, url: '/qaap/api/agent/tasks?secret=1', headers: requestHeaders, socket: { localPort: LOCAL_PORT } } as never, res as never, () => { outcome.passed = true; });
        return outcome;
    }

    it('refuses an HTTP request that comes from the page of a live SSH connection, without logging its route, query or body', () => {
        const outcome = run({ origin: `http://localhost:${TUNNEL_PORT}` }, 'POST');
        expect(outcome.passed).to.equal(false);
        expect(outcome.status).to.equal(403);
        expect(outcome.logged).to.have.length(1);
        expect(outcome.logged[0]).to.not.contain('secret');
    });

    it('closes by default: what used to get through is refused (a `null` origin, a forwarded port, a tunnel that is gone, any other site)', () => {
        for (const other of ['null', 'http://localhost:5173', `http://localhost:${TUNNEL_PORT + 1}`, 'https://localhost:3000', 'http://evil.example', `http://127.0.0.1:${TUNNEL_PORT}`]) {
            for (const method of ['GET', 'POST']) {
                const outcome = run({ origin: other }, method);
                expect(outcome.passed, `${method} from ${other}`).to.equal(false);
                expect(outcome.status, `${method} from ${other}`).to.equal(403);
            }
        }
    });

    it('refuses a GET that has no Origin but that the browser marks as sent by another port of localhost or by another site', () => {
        for (const site of ['same-site', 'cross-site']) {
            const outcome = run({ site });
            expect(outcome.passed, site).to.equal(false);
            expect(outcome.status, site).to.equal(403);
        }
    });

    it('also refuses it when it is addressed to 127.0.0.1 instead of localhost', () => {
        expect(run({ origin: `http://localhost:${TUNNEL_PORT}`, host: `127.0.0.1:${LOCAL_PORT}` }, 'POST').passed).to.equal(false);
    });

    it('lets the desktop\'s own window through: its origin, file://, its own GETs and navigations', () => {
        for (const own of [{ origin: 'file://' }, { origin: `http://localhost:${LOCAL_PORT}` }, { origin: `http://127.0.0.1:${LOCAL_PORT}` },
            { site: 'same-origin' }, { site: 'none' }, { origin: `http://localhost:${LOCAL_PORT}`, site: 'same-origin' }]) {
            expect(run(own).passed, JSON.stringify(own)).to.equal(true);
            expect(run(own, 'POST').passed, `POST ${JSON.stringify(own)}`).to.equal(true);
        }
    });

    it('lets the agents\' own processes through (the tool gate, delegation and MCP routes): they are not browsers, so they send neither header', () => {
        expect(run({}, 'POST').passed).to.equal(true);
        expect(run({}).passed).to.equal(true);
    });

    it('leaves requests addressed to a preview or webview host to the dev server behind it (no Electron token cookie ever goes there)', () => {
        for (const host of [`abc123.localhost:${LOCAL_PORT}`, `x.webview.localhost:${LOCAL_PORT}`, 'qaaq.dev', `localhost:${LOCAL_PORT + 1}`]) {
            expect(run({ origin: `http://${host}`, host }, 'POST').passed, host).to.equal(true);
            expect(run({ site: 'same-site', host }).passed, host).to.equal(true);
        }
    });
});
