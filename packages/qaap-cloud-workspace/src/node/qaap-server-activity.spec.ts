// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as http from 'node:http';
import * as net from 'node:net';
import type { Duplex } from 'node:stream';
import { QaapServerActivity } from './qaap-server-activity';

function listen(server: http.Server): Promise<number> {
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            server.removeListener('error', reject);
            resolve((server.address() as net.AddressInfo).port);
        });
    });
}

function close(server: http.Server): Promise<void> {
    return new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

function waitFor(predicate: () => boolean, label: string, snapshot?: () => unknown): Promise<void> {
    return new Promise((resolve, reject) => {
        const deadline = Date.now() + 2_000;
        const check = (): void => {
            if (predicate()) {
                resolve();
            } else if (Date.now() >= deadline) {
                reject(new Error(`Timed out waiting for ${label}: ${JSON.stringify(snapshot?.())}`));
            } else {
                setTimeout(check, 5);
            }
        };
        check();
    });
}

describe('QaapServerActivity', () => {
    it('marks unattached and turn coverage as unknown and never authorizes retirement', () => {
        expect(new QaapServerActivity().snapshot()).to.deep.equal({
            connectionCoverage: 'unknown',
            activeConnections: undefined,
            activeRequests: undefined,
            turnCoverage: 'unknown',
            activeTurns: undefined,
            turnScope: 'local',
            turnSourceCoverage: 'unknown',
            observedActiveTurns: undefined,
            safeToRetire: false,
        });
    });

    it('reports Qaap runner turn counts through running, completion, and failure without claiming complete coverage', () => {
        const activity = new QaapServerActivity() as unknown as {
            snapshot: QaapServerActivity['snapshot'];
            taskRunner: { tasks: Map<string, { state: string }> };
            conversationStore: { countPendingUserMessagesForDeploy: () => number };
        };
        const tasks = new Map<string, { state: string }>();
        activity.taskRunner = { tasks };
        activity.conversationStore = { countPendingUserMessagesForDeploy: () => 1 };
        expect(activity.snapshot()).to.include({ turnScope: 'local', turnSourceCoverage: 'observed', observedActiveTurns: 1, safeToRetire: false });

        tasks.set('running', { state: 'running' });
        expect(activity.snapshot().observedActiveTurns).to.equal(2);
        tasks.set('accepted-before-fence', { state: 'queued' });
        expect(activity.snapshot().observedActiveTurns).to.equal(3);
        tasks.set('finished', { state: 'completed' });
        tasks.set('failed', { state: 'failed' });
        expect(activity.snapshot().observedActiveTurns).to.equal(3);
        tasks.delete('running');
        expect(activity.snapshot().observedActiveTurns).to.equal(2);
        tasks.delete('accepted-before-fence');
        activity.conversationStore = { countPendingUserMessagesForDeploy: () => 0 };
        expect(activity.snapshot()).to.include({ observedActiveTurns: 0, turnCoverage: 'unknown', safeToRetire: false });
    });

    it('counts live requests and ordinary and upgraded sockets until close', async function () {
        this.timeout(10_000);
        let finishRequest!: () => void;
        const held = new Promise<void>(resolve => { finishRequest = resolve; });
        let upgradedServerSocket: Duplex | undefined;
        let heldRequestSocket: net.Socket | undefined;
        const server = http.createServer(async (request, response) => {
            heldRequestSocket = request.socket;
            await held;
            response.end('ok');
        });
        server.on('upgrade', (_request, socket) => {
            upgradedServerSocket = socket;
            socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
            socket.resume();
        });
        server.on('clientError', (_error, socket) => socket.destroy());
        const activity = new QaapServerActivity();
        activity.onStart(server);
        const port = await listen(server);
        const client = http.get({ host: '127.0.0.1', port, path: '/' });
        client.on('error', () => undefined);
        const responseComplete = new Promise<void>((resolve, reject) => {
            client.once('response', response => {
                response.resume();
                response.once('end', resolve);
                response.once('error', reject);
            });
            client.once('error', reject);
        });
        await waitFor(() => activity.snapshot().activeRequests === 1, 'request start');
        expect(activity.snapshot().activeConnections).to.equal(1);
        expect(activity.snapshot().activeRequests).to.equal(1);
        expect(activity.snapshot(heldRequestSocket).activeConnections).to.equal(0);
        expect(activity.snapshot(heldRequestSocket).activeRequests).to.equal(0);

        const upgraded = net.connect(port, '127.0.0.1');
        const upgradeResponse = new Promise<void>((resolve, reject) => {
            upgraded.once('data', data => data.toString().includes('101 Switching Protocols') ? resolve() : reject(new Error('Expected HTTP upgrade')));
            upgraded.once('error', reject);
        });
        upgraded.write('GET /socket HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
        await upgradeResponse;
        expect(activity.snapshot().activeConnections).to.equal(2);
        upgraded.destroy();
        upgradedServerSocket!.destroy();
        await waitFor(() => activity.snapshot().activeConnections === 1, 'upgraded socket close', () => activity.snapshot());

        // A malformed HTTP peer triggers Node's clientError path; its socket still leaves the
        // connection count through the same close handling.
        const malformed = net.connect(port, '127.0.0.1');
        malformed.on('error', () => undefined);
        await new Promise<void>(resolve => malformed.once('connect', resolve));
        await waitFor(() => activity.snapshot().activeConnections === 2, 'malformed socket connect');
        malformed.write('not an HTTP request\r\n\r\n');
        await waitFor(() => activity.snapshot().activeConnections === 1, 'malformed socket error close');

        finishRequest();
        await responseComplete;
        await waitFor(() => activity.snapshot().activeRequests === 0, 'request completion');
        client.destroy();
        heldRequestSocket!.destroy();
        server.closeAllConnections();
        await waitFor(() => activity.snapshot().activeConnections === 0, 'ordinary socket close');
        await close(server);
        expect(activity.snapshot()).to.include({ connectionCoverage: 'observed', activeConnections: 0, activeRequests: 0, turnCoverage: 'unknown', safeToRetire: false });
    });
});
