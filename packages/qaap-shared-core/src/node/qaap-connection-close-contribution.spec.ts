// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as http from 'http';
import { AddressInfo } from 'net';
import { QaapBackendLifecycle } from './qaap-backend-lifecycle';
import { QaapBackgroundWorkGate } from './qaap-background-work-gate';
import { QaapConnectionCloseContribution } from './qaap-connection-close-contribution';

describe('QaapConnectionCloseContribution', function (): void {
    this.timeout(10_000);

    let server: http.Server;
    let gate: QaapBackgroundWorkGate;
    let lifecycle: QaapBackendLifecycle;
    let agent: http.Agent;

    beforeEach(async () => {
        lifecycle = new QaapBackendLifecycle();
        gate = new QaapBackgroundWorkGate();
        Object.assign(gate, { lifecycle });
        const contribution = new QaapConnectionCloseContribution();
        Object.assign(contribution, { gate });
        server = http.createServer((_req, res) => {
            res.end('ok');
        });
        contribution.onStart(server);
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        agent = new http.Agent({ keepAlive: true });
    });

    afterEach(async () => {
        agent.destroy();
        server.closeAllConnections?.();
        await new Promise<void>(resolve => server.close(() => resolve()));
    });

    function get(): Promise<http.IncomingMessage> {
        return new Promise((resolve, reject) => {
            const req = http.get({ host: '127.0.0.1', port: (server.address() as AddressInfo).port, agent }, res => {
                res.resume();
                res.on('end', () => resolve(res));
            });
            req.on('error', reject);
        });
    }

    it('leaves the Connection header alone in normal operation', async () => {
        const res = await get();
        expect(res.headers.connection).to.equal('keep-alive');
    });

    it('sends Connection: close once the deploy drain is active', async () => {
        gate.setDeployDraining(true);
        const res = await get();
        expect(res.headers.connection).to.equal('close');
    });

    it('sends Connection: close once the lifecycle is stopping, and stops again when the drain ends', async () => {
        const savedInfo = console.info;
        console.info = (): void => undefined;
        try {
            lifecycle.onStart(server);
            gate.setDeployDraining(true);
            gate.setDeployDraining(false);
            expect((await get()).headers.connection).to.equal('keep-alive');
            Object.assign(lifecycle, { currentState: 'stopping' });
            expect((await get()).headers.connection).to.equal('close');
        } finally {
            console.info = savedInfo;
        }
    });
});
