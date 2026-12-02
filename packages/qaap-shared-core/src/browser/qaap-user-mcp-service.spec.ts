// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { QaapUserMcpClient } from '../common/qaap-user-mcp-client';
import type { QaapUserMcpConnectionState, QaapUserMcpServerList, QaapUserMcpStatusEvent } from '../common/qaap-user-mcp-protocol';
import { QaapUserMcpService } from './qaap-user-mcp-service';

const ID = '11111111-2222-4333-8444-555555555555';

const list = (state: QaapUserMcpConnectionState, localServers?: boolean): QaapUserMcpServerList => ({
    ...(localServers === undefined ? {} : { localServers }),
    servers: [{
        server: {
            id: ID, alias: 'fo', name: 'Fo', transport: 'http', target: 'https://mcp.example.com/fo', headerNames: [], envNames: [],
            policy: 'ask', attachMode: 'conversation', enabled: true, createdAt: 1, updatedAt: 1,
        },
        status: { id: ID, state, updatedAt: 1 },
    }],
});

/** The service with a fake client, a manual "page comes back" signal and a short poll. */
class TestService extends QaapUserMcpService {
    foreground: Array<() => void> = [];
    disposedForeground = 0;
    protected override readonly pollWhileConnectingMs = 5;
    protected override watchForeground(listener: () => void): { dispose(): void } {
        this.foreground.push(listener);
        return { dispose: () => { this.disposedForeground++; } };
    }
}

describe('QaapUserMcpService live status', () => {
    let state: QaapUserMcpConnectionState;
    let localServers: boolean | undefined;
    let lists: number;
    let streams: Array<(event: QaapUserMcpStatusEvent) => void>;
    let closedStreams: number;
    let service: TestService;

    beforeEach(() => {
        state = 'needs-sign-in';
        localServers = undefined;
        lists = 0;
        streams = [];
        closedStreams = 0;
        const client = {
            migrate: async () => ({ imported: 0, alreadyImported: 0, kept: 0, failed: 0, movedNames: [] }),
            list: async () => { lists++; return list(state, localServers); },
            subscribe: (listener: (event: QaapUserMcpStatusEvent) => void) => {
                streams.push(listener);
                return { dispose: () => { closedStreams++; } };
            },
        } as unknown as QaapUserMcpClient;
        service = new TestService(client);
    });

    const wait = (ms = 25): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));
    const stateOf = (): string | undefined => service.getView(ID)?.status.state;

    it('reloads the list every time someone starts showing it, so a sign-in that finished while nobody listened shows up', async () => {
        await service.ensureReady();
        expect(stateOf()).to.equal('needs-sign-in');

        state = 'connected'; // the OAuth finished while the menu was closed: no stream was open
        const handle = service.retainLive();
        await wait();

        expect(stateOf()).to.equal('connected');
        handle.dispose();
    });

    it('applies a status event of the stream to the row it names', async () => {
        await service.ensureReady();
        const handle = service.retainLive();
        await wait();
        let changes = 0;
        service.onDidChange(() => changes++);

        streams[0]({ id: ID, status: { id: ID, state: 'connected', toolCount: 5, updatedAt: 2 } });

        expect(stateOf()).to.equal('connected');
        expect(service.getView(ID)!.status.toolCount).to.equal(5);
        expect(changes).to.equal(1);
        handle.dispose();
    });

    it('reloads when the page comes back to the foreground (the sign-in happened in another window)', async () => {
        await service.ensureReady();
        const handle = service.retainLive();
        await wait();
        const before = lists;
        state = 'connected';

        service.foreground[0]();
        await wait();

        expect(lists).to.be.greaterThan(before);
        expect(stateOf()).to.equal('connected');
        handle.dispose();
    });

    it('polls while a server is connecting, even if the stream delivers nothing, and stops once it settled', async () => {
        state = 'connecting';
        await service.ensureReady();
        const handle = service.retainLive();
        await wait(10);
        state = 'connected'; // no event ever arrives (a proxy buffers the stream)

        await wait(60);
        expect(stateOf()).to.equal('connected');

        const settled = lists;
        await wait(40);
        expect(lists, 'no more polling once nothing is connecting').to.equal(settled);
        handle.dispose();
    });

    it('does not poll when nobody shows the list, and stops when the last viewer leaves', async () => {
        state = 'connecting';
        await service.ensureReady();
        await wait(40);
        const idle = lists;
        await wait(40);
        expect(lists).to.equal(idle);

        const first = service.retainLive();
        const second = service.retainLive();
        first.dispose();
        expect(closedStreams).to.equal(0);
        second.dispose();
        expect(closedStreams).to.equal(1);
        expect(service.disposedForeground).to.equal(1);
        await wait(10);
        const stopped = lists;
        await wait(40);
        expect(lists).to.equal(stopped);
    });

    it('reports whether the backend runs local servers (true until a list says otherwise)', async () => {
        expect(service.supportsLocalServers()).to.equal(true);
        localServers = false;
        await service.ensureReady();
        expect(service.supportsLocalServers()).to.equal(false);
        localServers = undefined;
        await service.refresh();
        expect(service.supportsLocalServers()).to.equal(true);
    });
});
