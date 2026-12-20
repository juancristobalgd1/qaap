// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    QAAP_CLOUD_HANDOFF_IN_PROCESS_BRIDGE,
    QAAP_CLOUD_HANDOFF_IN_PROCESS_CONTROL,
    type QaapCloudHandoffBridgeMessage,
    type QaapCloudHandoffBridgeRequest,
} from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-transfer-protocol';
import { QaapCloudHandoffExchange } from '@theia/qaap-shared-core/lib/node/qaap-cloud-handoff-exchange';
import { QaapHandoffError } from '@theia/qaap-shared-core/lib/node/qaap-handoff-snapshot';
import { QaapCloudHandoffBridgeTransport } from './qaap-cloud-handoff-transport';

describe('QaapCloudHandoffBridgeTransport (desktop backend → Electron main)', () => {
    let dir: string;
    let exchange: QaapCloudHandoffExchange;

    beforeEach(() => {
        dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-handoff-transport-')));
        exchange = new QaapCloudHandoffExchange(path.join(dir, 'exchange'));
    });

    afterEach(() => {
        delete (globalThis as Record<string, unknown>)[QAAP_CLOUD_HANDOFF_IN_PROCESS_BRIDGE];
        delete (globalThis as Record<string, unknown>)[QAAP_CLOUD_HANDOFF_IN_PROCESS_CONTROL];
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });

    function transportWith(fakeProcess: EventEmitter & { send?: (message: unknown) => boolean }): QaapCloudHandoffBridgeTransport {
        const transport = new QaapCloudHandoffBridgeTransport() as unknown as Record<string, unknown>;
        transport.exchange = exchange;
        transport.bridgeProcess = () => fakeProcess;
        return transport as unknown as QaapCloudHandoffBridgeTransport;
    }

    it('sends the request over the IPC channel, bodies through exchange files it cleans up', async () => {
        const fakeProcess = new EventEmitter() as EventEmitter & { send?: (message: unknown) => boolean };
        const seen: QaapCloudHandoffBridgeRequest[] = [];
        fakeProcess.send = (message: unknown) => {
            const request = (message as QaapCloudHandoffBridgeMessage).request!;
            seen.push(request);
            (async (): Promise<void> => {
                const body = await exchange.read(request.bodyFile!);
                const bodyFile = await exchange.write('res', Buffer.from(`echo:${body.toString()}`));
                const reply: QaapCloudHandoffBridgeMessage = {
                    qaapCloudHandoff: 'response', id: (message as QaapCloudHandoffBridgeMessage).id, response: { status: 201, contentType: 'text/plain', bodyFile },
                };
                fakeProcess.emit('message', { unrelated: true });
                fakeProcess.emit('message', reply);
            })().catch(() => undefined);
            return true;
        };
        const response = await transportWith(fakeProcess).send({
            method: 'POST', path: '/qaap/api/handoff/conversations/import', body: Buffer.from('hello'), contentType: 'text/plain',
        });
        expect(response.status).to.equal(201);
        expect(response.body.toString()).to.equal('echo:hello');
        expect(seen[0]).to.include({ method: 'POST', path: '/qaap/api/handoff/conversations/import', contentType: 'text/plain' });
        expect(fs.readdirSync(exchange.directory())).to.deep.equal([]);
    });

    it('maps a refusal of the main process to a handoff error, and works in-process under --no-cluster', async () => {
        (globalThis as Record<string, unknown>)[QAAP_CLOUD_HANDOFF_IN_PROCESS_BRIDGE] = async () => ({ status: 0, error: 'not_linked' });
        try {
            await transportWith(new EventEmitter()).send({ method: 'GET', path: '/qaap/api/handoff/conversations/c/lease' });
            expect.fail('expected not_linked');
        } catch (error) {
            expect(error).to.be.instanceOf(QaapHandoffError);
            expect((error as QaapHandoffError).code).to.equal('not_linked');
        }
        delete (globalThis as Record<string, unknown>)[QAAP_CLOUD_HANDOFF_IN_PROCESS_BRIDGE];
        // No IPC channel at all (not forked by Electron): not linked either.
        try {
            await transportWith(new EventEmitter()).send({ method: 'GET', path: '/qaap/api/handoff/conversations/c/lease' });
            expect.fail('expected not_linked');
        } catch (error) {
            expect((error as QaapHandoffError).code).to.equal('not_linked');
        }
    });

    describe('power, status and busy (automatic handoff)', () => {
        it('delivers the main process\'s power events to its listeners, until they unsubscribe', () => {
            const fakeProcess = new EventEmitter() as EventEmitter & { send?: (message: unknown) => boolean };
            fakeProcess.send = () => true;
            const transport = transportWith(fakeProcess);
            const seen: string[] = [];
            const unsubscribe = transport.onPower(event => seen.push(event));
            fakeProcess.emit('message', { qaapCloudHandoff: 'power', id: 'p1', event: 'suspend' });
            fakeProcess.emit('message', { qaapCloudHandoff: 'power', id: 'p2', event: 'resume' });
            fakeProcess.emit('message', { qaapCloudHandoff: 'power', id: 'p3' });
            unsubscribe();
            fakeProcess.emit('message', { qaapCloudHandoff: 'power', id: 'p4', event: 'unlock-screen' });
            expect(seen).to.deep.equal(['suspend', 'resume']);
        });

        it('asks main whether the desktop is linked, and says "not linked" when nobody answers', async () => {
            const fakeProcess = new EventEmitter() as EventEmitter & { send?: (message: unknown) => boolean };
            fakeProcess.send = (message: unknown) => {
                const { id, qaapCloudHandoff } = message as QaapCloudHandoffBridgeMessage;
                expect(qaapCloudHandoff).to.equal('status');
                fakeProcess.emit('message', { qaapCloudHandoff: 'status-response', id, status: { linked: true } });
                return true;
            };
            expect(await transportWith(fakeProcess).status()).to.deep.equal({ linked: true });
            expect(await transportWith(new EventEmitter()).status()).to.deep.equal({ linked: false });
        });

        it('reports a transfer in progress to main, and uses the in-process hooks under --no-cluster', () => {
            const sent: QaapCloudHandoffBridgeMessage[] = [];
            const fakeProcess = new EventEmitter() as EventEmitter & { send?: (message: unknown) => boolean };
            fakeProcess.send = (message: unknown) => { sent.push(message as QaapCloudHandoffBridgeMessage); return true; };
            const transport = transportWith(fakeProcess);
            transport.reportBusy(true);
            transport.reportBusy(false);
            expect(sent.map(message => [message.qaapCloudHandoff, message.busy])).to.deep.equal([['busy', true], ['busy', false]]);
            const hooked: boolean[] = [];
            (globalThis as Record<string, unknown>)[QAAP_CLOUD_HANDOFF_IN_PROCESS_CONTROL] = { powerListeners: new Set(), status: () => ({ linked: true }), setBusy: (busy: boolean) => hooked.push(busy) };
            transport.reportBusy(true);
            expect(hooked).to.deep.equal([true]);
            expect(sent).to.have.length(2);
        });
    });
});
