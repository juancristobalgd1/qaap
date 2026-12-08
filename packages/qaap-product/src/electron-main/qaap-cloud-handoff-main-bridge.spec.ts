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
    QAAP_HANDOFF_IMPORT_PATH,
    qaapHandoffLeasePath,
    type QaapCloudHandoffBridgeMessage,
} from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-transfer-protocol';
import { QaapCloudHandoffExchange } from '@theia/qaap-shared-core/lib/node/qaap-cloud-handoff-exchange';
import { QaapCloudLinkEnvironment, QaapCloudLinkMainService } from './qaap-cloud-link-main-service';
import { QaapCloudHandoffMainBridge } from './qaap-cloud-handoff-main-bridge';
import type { QaapSafeStorageLike } from './qaap-cloud-link-token-vault';

const CLOUD = 'https://cloud.test';

class PlainSafeStorage implements QaapSafeStorageLike {
    isEncryptionAvailable(): boolean {
        return true;
    }
    encryptString(plainText: string): Buffer {
        return Buffer.from(plainText, 'utf8').map(byte => byte ^ 0x33) as Buffer;
    }
    decryptString(encrypted: Buffer): string {
        return Buffer.from(encrypted.map(byte => byte ^ 0x33)).toString('utf8');
    }
}

describe('Desktop handoff transfers through Electron main', () => {
    let dir: string;
    let exchange: QaapCloudHandoffExchange;
    let env: NodeJS.ProcessEnv;
    let calls: Array<{ url: string; init?: RequestInit }>;
    let service: QaapCloudLinkMainService;

    beforeEach(() => {
        dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-handoff-bridge-')));
        exchange = new QaapCloudHandoffExchange(path.join(dir, 'exchange'));
        env = { QAAP_CLOUD_HANDOFF: '1', QAAP_CLOUD_URL: CLOUD };
        calls = [];
        const environment: QaapCloudLinkEnvironment = {
            env,
            safeStorage: new PlainSafeStorage(),
            tokenFilePath: path.join(dir, 'userData', 'qaap-cloud-link.bin'),
            hostName: () => 'Mac',
            openExternal: async () => undefined,
            exchange,
            fetch: async (url, init) => {
                calls.push({ url, init });
                return new Response(JSON.stringify({ ok: true }), { status: 201, headers: { 'content-type': 'application/json' } });
            },
        };
        const instance = new QaapCloudLinkMainService() as unknown as Record<string, unknown>;
        instance.environment = environment;
        service = instance as unknown as QaapCloudLinkMainService;
    });

    afterEach(() => {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });

    function link(cloudUrl = CLOUD): void {
        (service as unknown as { vault(): { store(record: unknown): unknown } }).vault()
            .store({ token: 'qaap_lnk_secret', login: 'alice', deviceName: 'Mac', cloudUrl, linkedAt: 1 });
    }

    it('sends a transfer with the link token to the linked cloud and hands the answer back through a file', async () => {
        link();
        const bodyFile = await exchange.write('req', Buffer.from('framed-body'));
        const response = await service.sendTransfer({ method: 'POST', path: QAAP_HANDOFF_IMPORT_PATH, contentType: 'application/x-qaap-handoff', bodyFile });
        expect(response.status).to.equal(201);
        expect(calls).to.have.length(1);
        expect(calls[0].url).to.equal(`${CLOUD}${QAAP_HANDOFF_IMPORT_PATH}`);
        expect((calls[0].init?.headers as Record<string, string>).authorization).to.equal('Bearer qaap_lnk_secret');
        expect(calls[0].init?.redirect).to.equal('error');
        expect(Buffer.from(calls[0].init?.body as Uint8Array).toString()).to.equal('framed-body');
        expect(JSON.parse((await exchange.read(response.bodyFile!)).toString())).to.deep.equal({ ok: true });
        // The token never appears in what goes back to the backend.
        expect(JSON.stringify(response)).to.not.contain('qaap_lnk_secret');
    });

    it('refuses any path but the transfer routes, files outside the exchange directory, and unlinked or other-cloud tokens', async () => {
        link();
        expect(await service.sendTransfer({ method: 'GET', path: '/qaap/api/handoff/devices' })).to.deep.equal({ status: 0, error: 'bad_request' });
        expect(await service.sendTransfer({ method: 'GET', path: `${qaapHandoffLeasePath('c')}?redirect=x` })).to.deep.equal({ status: 0, error: 'bad_request' });
        expect(await service.sendTransfer({ method: 'POST', path: '/qaap/api/agent-conversations' })).to.deep.equal({ status: 0, error: 'bad_request' });
        const outside = path.join(dir, 'secret.txt');
        fs.writeFileSync(outside, 'nope');
        expect(await service.sendTransfer({ method: 'POST', path: QAAP_HANDOFF_IMPORT_PATH, bodyFile: outside })).to.deep.equal({ status: 0, error: 'bad_request' });
        env.QAAP_CLOUD_URL = 'https://other.test';
        expect(await service.sendTransfer({ method: 'GET', path: qaapHandoffLeasePath('c') })).to.deep.equal({ status: 0, error: 'not_linked' });
        env.QAAP_CLOUD_HANDOFF = '0';
        expect(await service.sendTransfer({ method: 'GET', path: qaapHandoffLeasePath('c') })).to.deep.equal({ status: 0, error: 'not_linked' });
        expect(calls).to.deep.equal([]);
    });

    it('stops reading a response that grows past the cap, whatever its Content-Length says', async () => {
        link();
        const instance = service as unknown as { environment: QaapCloudLinkEnvironment; readCapped(response: Response, max: number, controller: AbortController): Promise<Buffer | undefined> };
        let pulled = 0;
        const endless = new ReadableStream<Uint8Array>({
            pull(controller): void {
                pulled++;
                controller.enqueue(new Uint8Array(1024));
            },
        });
        const capped = await instance.readCapped(new Response(endless), 10 * 1024, new AbortController());
        expect(capped).to.equal(undefined);
        expect(pulled).to.be.lessThan(20);
        const small = await instance.readCapped(new Response('hello'), 10 * 1024, new AbortController());
        expect(small?.toString()).to.equal('hello');
    });

    it('answers the forked backend over its IPC channel', async () => {
        link();
        const bridge = new QaapCloudHandoffMainBridge() as unknown as Record<string, unknown>;
        bridge.link = service;
        const emitter = new EventEmitter();
        const sent: QaapCloudHandoffBridgeMessage[] = [];
        const child = Object.assign(emitter, {
            connected: true,
            sent,
            send(message: QaapCloudHandoffBridgeMessage): boolean {
                sent.push(message);
                emitter.emit('sent');
                return true;
            },
        });
        (bridge as unknown as QaapCloudHandoffMainBridge).attachToBackendProcess(child as never);
        const replied = new Promise(resolve => child.once('sent', resolve));
        child.emit('message', { port: 3000 });
        child.emit('message', { qaapCloudHandoff: 'request', id: 'r1', request: { method: 'GET', path: qaapHandoffLeasePath('conv-1') } });
        await replied;
        expect(child.sent).to.have.length(1);
        expect(child.sent[0]).to.include({ qaapCloudHandoff: 'response', id: 'r1' });
        expect(child.sent[0].response?.status).to.equal(201);
        await exchange.remove(child.sent[0].response?.bodyFile);
    });
});
