// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { ForwardedPort } from '@theia/remote/lib/electron-common/remote-port-forwarding-provider';
import { RemotePortForwardingProviderImpl } from '@theia/remote/lib/electron-node/remote-port-forwarding-provider';
import { QaapRemotePortForwardingProvider } from './qaap-remote-port-forwarding-provider';
import { QaapReconnectableSocketChannel } from './qaap-remote-window-channel';
import { QaapRemoteWindowOrigin } from './qaap-remote-window-origin';

const OWN_TUNNEL = 49613;
const OTHER_TUNNEL = 49700;
const LOCAL_PORT = 3000;

/** The static list of ports Theia keeps for every connection of the backend. */
const forwarded = RemotePortForwardingProviderImpl as unknown as { forwardedPorts: Array<{ connection: { localPort: number }; port: ForwardedPort }> };

describe('QaapRemotePortForwardingProvider', () => {

    const base = RemotePortForwardingProviderImpl.prototype;
    const original = { forwardPort: base.forwardPort, portRemoved: base.portRemoved };
    let forwardCalls: Array<{ connectionPort: number; port: ForwardedPort }>;
    let removeCalls: ForwardedPort[];

    beforeEach(() => {
        forwarded.forwardedPorts.length = 0;
        forwardCalls = [];
        removeCalls = [];
        // Theia's implementation opens a real listening socket: the calls are recorded instead.
        base.forwardPort = async (connectionPort, port) => { forwardCalls.push({ connectionPort, port }); };
        base.portRemoved = async port => { removeCalls.push(port); };
    });

    afterEach(() => {
        base.forwardPort = original.forwardPort;
        base.portRemoved = original.portRemoved;
        forwarded.forwardedPorts.length = 0;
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
        Object.assign(provider, { mainChannel: mainChannel(requestOrigin) });
        return provider;
    }

    const sshWindow = (): QaapRemotePortForwardingProvider => providerFor(`http://localhost:${OWN_TUNNEL}`);

    describe('for the window of an SSH server', () => {

        it('forwards a port of its own connection, on this computer\'s loopback whatever address it asks for', async () => {
            for (const address of [undefined, '0.0.0.0', '::', '192.168.1.5', 'localhost']) {
                await sshWindow().forwardPort(OWN_TUNNEL, { port: 8080, address, label: 'dev' });
            }
            expect(forwardCalls).to.have.length(5);
            for (const call of forwardCalls) {
                expect(call.connectionPort).to.equal(OWN_TUNNEL);
                expect(call.port).to.deep.equal({ port: 8080, address: '127.0.0.1', label: 'dev' });
            }
        });

        it('refuses to forward through another connection (it would reach the loopback of another server) or through none', async () => {
            for (const connectionPort of [OTHER_TUNNEL, LOCAL_PORT, 0, NaN, 1]) {
                let failure: Error | undefined;
                try {
                    await sshWindow().forwardPort(connectionPort, { port: 8080 });
                } catch (error) {
                    failure = error as Error;
                }
                expect(failure?.message, String(connectionPort)).to.contain('own SSH connection');
            }
            expect(forwardCalls).to.deep.equal([]);
        });

        it('refuses privileged and invalid ports', async () => {
            for (const port of [0, 22, 80, 1023, 65536, -1, 8080.5, NaN, '8080', undefined]) {
                let failure: Error | undefined;
                try {
                    await sshWindow().forwardPort(OWN_TUNNEL, { port: port as never });
                } catch (error) {
                    failure = error as Error;
                }
                expect(failure, String(port)).to.not.equal(undefined);
            }
            expect(forwardCalls).to.deep.equal([]);
        });

        it('lists and removes only the ports of its own connection', async () => {
            forwarded.forwardedPorts.push(
                { connection: { localPort: OWN_TUNNEL }, port: { port: 3001 } },
                { connection: { localPort: OTHER_TUNNEL }, port: { port: 3002 } }
            );
            expect(await sshWindow().getForwardedPorts()).to.deep.equal([{ port: 3001 }]);
            await sshWindow().portRemoved({ port: 3002 });
            expect(removeCalls, 'the port of another connection stays').to.deep.equal([]);
            await sshWindow().portRemoved({ port: 3001 });
            expect(removeCalls).to.deep.equal([{ port: 3001 }]);
        });

        it('does nothing at all when its connection is not a live one (no tunnel port known)', async () => {
            forwarded.forwardedPorts.push({ connection: { localPort: OWN_TUNNEL }, port: { port: 3001 } });
            const unknown = providerFor('null');
            let failure: Error | undefined;
            try {
                await unknown.forwardPort(OWN_TUNNEL, { port: 8080 });
            } catch (error) {
                failure = error as Error;
            }
            expect(failure).to.not.equal(undefined);
            expect(await unknown.getForwardedPorts()).to.deep.equal([]);
            await unknown.portRemoved({ port: 3001 });
            expect(forwardCalls).to.deep.equal([]);
            expect(removeCalls).to.deep.equal([]);
        });
    });

    describe('for the desktop\'s own window', () => {

        it('keeps Theia\'s behaviour: any connection, any address', async () => {
            forwarded.forwardedPorts.push({ connection: { localPort: OTHER_TUNNEL }, port: { port: 3002 } });
            const provider = providerFor(`http://localhost:${LOCAL_PORT}`);
            await provider.forwardPort(OTHER_TUNNEL, { port: 80, address: '0.0.0.0' });
            expect(forwardCalls).to.deep.equal([{ connectionPort: OTHER_TUNNEL, port: { port: 80, address: '0.0.0.0' } }]);
            await provider.portRemoved({ port: 3002 });
            expect(removeCalls).to.deep.equal([{ port: 3002 }]);
            expect(await provider.getForwardedPorts()).to.have.length(1);
        });
    });

    it('is as strict as an SSH window with a channel Qaap did not classify', async () => {
        const provider = new QaapRemotePortForwardingProvider();
        Object.assign(provider, { mainChannel: {} });
        let failure: Error | undefined;
        try {
            await provider.forwardPort(OWN_TUNNEL, { port: 8080 });
        } catch (error) {
            failure = error as Error;
        }
        expect(failure).to.not.equal(undefined);
    });
});
