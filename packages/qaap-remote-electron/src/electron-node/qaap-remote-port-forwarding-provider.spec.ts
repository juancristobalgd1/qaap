// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { createServer, Server, AddressInfo, Socket } from 'net';
import { expect } from 'chai';
import { ForwardedPort } from '@theia/remote/lib/electron-common/remote-port-forwarding-provider';
import { RemotePortForwardingProviderImpl } from '@theia/remote/lib/electron-node/remote-port-forwarding-provider';
import { QaapRemotePortForwardingProvider } from './qaap-remote-port-forwarding-provider';
import { QaapReconnectableSocketChannel } from './qaap-remote-window-channel';
import { QaapRemoteWindowOrigin } from './qaap-remote-window-origin';

const OWN_TUNNEL = 49613;
const OTHER_TUNNEL = 49700;
const LOCAL_PORT = 3000;

interface FakeConnection {
    localPort: number;
    forwarded: number[];
    disconnect(): void;
    forwardOut(socket: unknown, port: number): void;
    onDidDisconnect(listener: () => void): { dispose(): void };
}

/** The static list of ports Theia keeps for every connection of the backend. */
const forwarded = RemotePortForwardingProviderImpl as unknown as { forwardedPorts: Array<{ connection: { localPort: number }; port: ForwardedPort; server: Server }> };

function fakeConnection(localPort: number): FakeConnection {
    const listeners: Array<() => void> = [];
    return {
        localPort,
        forwarded: [],
        disconnect: () => listeners.slice().forEach(listener => listener()),
        forwardOut(_socket: unknown, port: number): void { this.forwarded.push(port); },
        onDidDisconnect: listener => { listeners.push(listener); return { dispose: () => undefined }; }
    };
}

/** A port that is free right now (an unprivileged one: the provider refuses the rest for an SSH window). */
async function freePort(): Promise<number> {
    const probe = createServer();
    await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve));
    const { port } = probe.address() as AddressInfo;
    await new Promise<void>(resolve => probe.close(() => resolve()));
    return port;
}

function isListening(port: number): Promise<boolean> {
    return new Promise(resolve => {
        const probe = createServer();
        probe.once('error', () => resolve(true));
        probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(false)));
    });
}

describe('QaapRemotePortForwardingProvider', () => {

    let connections: Record<number, FakeConnection>;
    const opened: Server[] = [];

    beforeEach(() => {
        forwarded.forwardedPorts.length = 0;
        connections = { [OWN_TUNNEL]: fakeConnection(OWN_TUNNEL), [OTHER_TUNNEL]: fakeConnection(OTHER_TUNNEL) };
    });

    afterEach(async () => {
        await Promise.all(forwarded.forwardedPorts.map(info => new Promise<void>(resolve => info.server.close(() => resolve()))));
        forwarded.forwardedPorts.length = 0;
        await Promise.all(opened.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve()))));
    });

    function mainChannel(requestOrigin: string | undefined): QaapReconnectableSocketChannel {
        const channel = new QaapReconnectableSocketChannel();
        Object.assign(channel, {
            windowOrigin: Object.assign(new QaapRemoteWindowOrigin(), {
                backendRemoteService: { isRemoteServer: () => false },
                remoteConnections: { getConnectionFromPort: (port: number) => [OWN_TUNNEL, OTHER_TUNNEL].includes(port) ? { localPort: port } : undefined }
            }),
            socketBuffer: { flush: () => undefined }
        });
        channel.connect({
            request: { headers: requestOrigin === undefined ? {} : { origin: requestOrigin }, socket: { localPort: LOCAL_PORT } },
            on: () => undefined, off: () => undefined, disconnect: () => undefined
        } as never);
        return channel;
    }

    function providerFor(requestOrigin: string | undefined): QaapRemotePortForwardingProvider {
        const provider = new QaapRemotePortForwardingProvider();
        Object.assign(provider, {
            mainChannel: mainChannel(requestOrigin),
            connectionService: { getConnectionFromPort: (port: number) => connections[port] }
        });
        return provider;
    }

    const sshWindow = (): QaapRemotePortForwardingProvider => providerFor(`http://localhost:${OWN_TUNNEL}`);
    const desktopWindow = (): QaapRemotePortForwardingProvider => providerFor(`http://localhost:${LOCAL_PORT}`);

    async function failureOf(action: () => Promise<unknown>): Promise<Error | undefined> {
        try {
            await action();
        } catch (error) {
            return error as Error;
        }
        return undefined;
    }

    describe('for the window of an SSH server', () => {

        it('forwards a port of its own connection, on this computer\'s loopback whatever address it asks for', async () => {
            for (const address of [undefined, '0.0.0.0', '::', '192.168.1.5', 'localhost']) {
                const port = await freePort();
                await sshWindow().forwardPort(OWN_TUNNEL, { port, address, label: 'dev' });
                const entry = forwarded.forwardedPorts.find(info => info.port.port === port)!;
                expect(entry.port).to.deep.equal({ port, address: '127.0.0.1', label: 'dev' });
                expect((entry.server.address() as AddressInfo).address, String(address)).to.equal('127.0.0.1');
            }
            expect(forwarded.forwardedPorts).to.have.length(5);
        });

        it('refuses to forward through another connection (it would reach the loopback of another server) or through none', async () => {
            for (const connectionPort of [OTHER_TUNNEL, LOCAL_PORT, 0, NaN, 1]) {
                const failure = await failureOf(() => sshWindow().forwardPort(connectionPort, { port: 8080 }));
                expect(failure?.message, String(connectionPort)).to.contain('own SSH connection');
            }
            expect(forwarded.forwardedPorts).to.deep.equal([]);
        });

        it('refuses privileged and invalid ports', async () => {
            for (const port of [0, 22, 80, 1023, 65536, -1, 8080.5, NaN, '8080', undefined]) {
                expect(await failureOf(() => sshWindow().forwardPort(OWN_TUNNEL, { port: port as never })), String(port)).to.not.equal(undefined);
            }
            expect(forwarded.forwardedPorts).to.deep.equal([]);
        });

        it('lists and removes only the ports of its own connection', async () => {
            const own = await freePort();
            await sshWindow().forwardPort(OWN_TUNNEL, { port: own });
            const other = await freePort();
            await providerFor(`http://localhost:${OTHER_TUNNEL}`).forwardPort(OTHER_TUNNEL, { port: other });
            expect((await sshWindow().getForwardedPorts()).map(port => port.port)).to.deep.equal([own]);
            await sshWindow().portRemoved({ port: other });
            expect(await isListening(other), 'the port of another connection stays open').to.equal(true);
            await sshWindow().portRemoved({ port: own });
            expect(await isListening(own)).to.equal(false);
            expect(forwarded.forwardedPorts.map(info => info.port.port)).to.deep.equal([other]);
        });

        it('leaves no port open when the connection drops while the port is being opened (the listener is there before `listen`)', async () => {
            const port = await freePort();
            const provider = sshWindow();
            const internals = provider as unknown as { listen(server: Server, forwardedPort: ForwardedPort): Promise<void> };
            const listen = internals.listen.bind(provider);
            // The connection goes down in the moment between the socket listening and the port being recorded.
            internals.listen = async (server: Server, forwardedPort: ForwardedPort): Promise<void> => {
                await listen(server, forwardedPort);
                connections[OWN_TUNNEL].disconnect();
            };
            const failure = await failureOf(() => provider.forwardPort(OWN_TUNNEL, { port }));
            expect(failure?.message).to.contain('closed');
            expect(await isListening(port), 'the port was closed').to.equal(false);
            expect(forwarded.forwardedPorts).to.deep.equal([]);
        });

        it('leaves no port open when the backend no longer knows the connection once the port is open', async () => {
            const port = await freePort();
            const provider = sshWindow();
            let lookups = 0;
            Object.assign(provider, { connectionService: { getConnectionFromPort: (tunnel: number) => ++lookups === 1 ? connections[tunnel] : undefined } });
            const failure = await failureOf(() => provider.forwardPort(OWN_TUNNEL, { port }));
            expect(failure?.message).to.contain('closed');
            expect(await isListening(port)).to.equal(false);
            expect(forwarded.forwardedPorts).to.deep.equal([]);
        });

        it('stops listening for a disconnect once the forward is gone, so a connection does not collect listeners', async () => {
            const connection = connections[OWN_TUNNEL];
            let active = 0;
            connection.onDidDisconnect = () => {
                active++;
                return { dispose: () => { active--; } };
            };
            const port = await freePort();
            await sshWindow().forwardPort(OWN_TUNNEL, { port });
            expect(active).to.equal(1);
            await sshWindow().portRemoved({ port });
            expect(active).to.equal(0);
            // A forward that fails to open does not leave its listener behind either.
            const taken = createServer();
            opened.push(taken);
            await new Promise<void>(resolve => taken.listen(0, '127.0.0.1', resolve));
            await failureOf(() => sshWindow().forwardPort(OWN_TUNNEL, { port: (taken.address() as AddressInfo).port }));
            expect(active).to.equal(0);
        });

        it('limits how many ports one SSH connection may forward for its window, also when the requests arrive together', async () => {
            const probes = Array.from({ length: 25 }, () => createServer());
            await Promise.all(probes.map(probe => new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve))));
            const ports = probes.map(probe => (probe.address() as AddressInfo).port);
            await Promise.all(probes.map(probe => new Promise<void>(resolve => probe.close(() => resolve()))));
            const results = await Promise.allSettled(ports.map(port => sshWindow().forwardPort(OWN_TUNNEL, { port })));
            expect(results.filter(result => result.status === 'fulfilled')).to.have.length(20);
            const refused = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
            expect(refused).to.have.length(5);
            expect(refused[0].reason.message).to.contain('20 forwarded ports');
            expect(forwarded.forwardedPorts).to.have.length(20);
            // Nothing is left half-open for the ones that were refused, and one that is removed frees a place.
            const refusedPort = ports[24];
            expect(await isListening(refusedPort)).to.equal(false);
            await sshWindow().portRemoved({ port: ports[0] });
            await sshWindow().forwardPort(OWN_TUNNEL, { port: refusedPort });
            expect(forwarded.forwardedPorts).to.have.length(20);
            // Another connection has a limit of its own.
            const other = await freePort();
            await providerFor(`http://localhost:${OTHER_TUNNEL}`).forwardPort(OTHER_TUNNEL, { port: other });
            expect(forwarded.forwardedPorts).to.have.length(21);
        });

        it('does nothing at all when its connection is not a live one (no tunnel port known)', async () => {
            const open = await freePort();
            await providerFor(`http://localhost:${OWN_TUNNEL}`).forwardPort(OWN_TUNNEL, { port: open });
            const unknown = providerFor('null');
            const another = await freePort();
            expect(await failureOf(() => unknown.forwardPort(OWN_TUNNEL, { port: another }))).to.not.equal(undefined);
            expect(await unknown.getForwardedPorts()).to.deep.equal([]);
            await unknown.portRemoved({ port: open });
            expect(await isListening(open), 'the port stays open').to.equal(true);
        });
    });

    describe('for the desktop\'s own window', () => {

        it('keeps Theia\'s behaviour: any connection, any address', async () => {
            const port = await freePort();
            await desktopWindow().forwardPort(OTHER_TUNNEL, { port, address: '127.0.0.1' });
            expect(forwarded.forwardedPorts.map(info => info.connection.localPort)).to.deep.equal([OTHER_TUNNEL]);
            expect(await desktopWindow().getForwardedPorts()).to.have.length(1);
            await desktopWindow().portRemoved({ port });
            expect(await isListening(port)).to.equal(false);
            expect(forwarded.forwardedPorts).to.deep.equal([]);
        });

        it('has no limit on the ports the user forwards from it', async () => {
            for (let count = 0; count < 22; count++) {
                await desktopWindow().forwardPort(OTHER_TUNNEL, { port: await freePort(), address: '127.0.0.1' });
            }
            expect(forwarded.forwardedPorts).to.have.length(22);
        });
    });

    describe('the list of forwarded ports (both kinds of window)', () => {

        it('records a port only once it is listening: a busy port is an error, not an entry', async () => {
            const taken = createServer();
            opened.push(taken);
            await new Promise<void>(resolve => taken.listen(0, '127.0.0.1', resolve));
            const busy = (taken.address() as AddressInfo).port;
            for (const provider of [sshWindow(), desktopWindow()]) {
                const failure = await failureOf(() => provider.forwardPort(OWN_TUNNEL, { port: busy, address: '127.0.0.1' }));
                expect(failure?.message).to.contain('EADDRINUSE');
            }
            expect(forwarded.forwardedPorts, 'nothing was recorded for a port that could not be opened').to.deep.equal([]);
            expect(await sshWindow().getForwardedPorts()).to.deep.equal([]);
        });

        it('does not let a second connection take, or later close, a port the first one forwards', async () => {
            const port = await freePort();
            await sshWindow().forwardPort(OWN_TUNNEL, { port });
            const failure = await failureOf(() => providerFor(`http://localhost:${OTHER_TUNNEL}`).forwardPort(OTHER_TUNNEL, { port }));
            expect(failure?.message).to.contain('EADDRINUSE');
            // What Theia did: the failed attempt was recorded too, and closing it closed the first one's socket.
            await providerFor(`http://localhost:${OTHER_TUNNEL}`).portRemoved({ port });
            expect(await isListening(port), 'the first connection\'s port is still forwarded').to.equal(true);
            expect(forwarded.forwardedPorts).to.have.length(1);
        });

        it('closes only the ports of a connection that disconnects, not the ones another connection forwards under the same number', async () => {
            const ownPort = await freePort();
            await sshWindow().forwardPort(OWN_TUNNEL, { port: ownPort });
            const otherPort = await freePort();
            await providerFor(`http://localhost:${OTHER_TUNNEL}`).forwardPort(OTHER_TUNNEL, { port: otherPort });
            // The same number under another connection (as Theia's `portRemoved` matched on the number alone).
            const decoy = createServer();
            opened.push(decoy);
            forwarded.forwardedPorts.push({ connection: connections[OTHER_TUNNEL], port: { port: ownPort }, server: decoy });
            connections[OWN_TUNNEL].disconnect();
            expect(await isListening(ownPort), 'the disconnected connection\'s port is closed').to.equal(false);
            expect(await isListening(otherPort), 'the other connection\'s port is not').to.equal(true);
            expect(forwarded.forwardedPorts.map(info => info.server)).to.include(decoy);
            expect(forwarded.forwardedPorts).to.have.length(2);
        });

        it('forwards the traffic through the connection that owns the port', async () => {
            const port = await freePort();
            await sshWindow().forwardPort(OWN_TUNNEL, { port });
            const client = await new Promise<Socket>(resolve => {
                const socket = new Socket();
                socket.connect(port, '127.0.0.1', () => resolve(socket));
            });
            await new Promise(resolve => setTimeout(resolve, 20));
            client.destroy();
            expect(connections[OWN_TUNNEL].forwarded).to.deep.equal([port]);
            expect(connections[OTHER_TUNNEL].forwarded).to.deep.equal([]);
        });
    });

    it('is as strict as an SSH window with a channel Qaap did not classify', async () => {
        const provider = new QaapRemotePortForwardingProvider();
        Object.assign(provider, { mainChannel: {}, connectionService: { getConnectionFromPort: (port: number) => connections[port] } });
        expect(await failureOf(() => provider.forwardPort(OWN_TUNNEL, { port: 8080 }))).to.not.equal(undefined);
    });
});
