// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/* eslint-disable @typescript-eslint/no-explicit-any */
import { expect } from 'chai';
import * as http from 'http';
import type { AddressInfo } from 'net';
import { QAAP_EXTERNAL_TASK_OUTBOX_PATH, QAAP_EXTERNAL_TASK_OUTBOX_SIGNATURE_HEADER } from '../common/qaap-external-task';
import { QaapExternalTaskDispatcher } from './qaap-external-task-dispatcher';
import { verifyQaapExternalTaskOutbox } from './qaap-external-task-intake-signature';

describe('QaapExternalTaskDispatcher outbox calls', () => {
    const secret = 'tenant-secret-for-the-dispatcher-spec-0123456789';
    let server: http.Server;
    let port: number;
    let received: Array<{ path?: string; signed: boolean }>;
    let dispatcher: QaapExternalTaskDispatcher;
    let running: boolean;
    let woke: number;
    const requester = { login: 'alice', token: 'gh', session: { accessToken: 'gh', user: { provider: 'github', login: 'alice', githubId: 11 } } } as any;

    beforeEach(async () => {
        received = [];
        running = true;
        woke = 0;
        server = http.createServer((req, res) => {
            let body = '';
            req.on('data', chunk => { body += chunk; });
            req.on('end', () => {
                const header = req.headers[QAAP_EXTERNAL_TASK_OUTBOX_SIGNATURE_HEADER] as string | undefined;
                received.push({ path: req.url, signed: verifyQaapExternalTaskOutbox(secret, header, 'alice', body) });
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ entries: [], active: ['h-1'] }));
            });
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        port = (server.address() as AddressInfo).port;
        dispatcher = new QaapExternalTaskDispatcher();
        (dispatcher as any).docker = {
            isBackendPerTenantEnabled: () => true,
            // A restarted control plane has no cached target: only the inspection finds the running backend.
            getTenantBackendTarget: () => undefined,
            resolveRunningTenantBackendTarget: async () => running ? { host: '127.0.0.1', port } : undefined,
            ensureTenantBackend: async () => { woke++; return { host: '127.0.0.1', port }; },
            getTenantBackendAssertionSecret: () => secret,
        };
    });

    afterEach(() => new Promise<void>(resolve => server.close(() => resolve())));

    it('reads a running backend\'s outbox after a control-plane restart, signed, without waking anything', async () => {
        const page = await dispatcher.readOutbox(requester);
        expect(page).to.deep.equal({ entries: [], active: ['h-1'] });
        expect(received).to.deep.equal([{ path: QAAP_EXTERNAL_TASK_OUTBOX_PATH, signed: true }]);
        expect(woke).to.equal(0);
    });

    it('never wakes a stopped or paused backend to poll it', async () => {
        running = false;
        expect(await dispatcher.readOutbox(requester)).to.equal(undefined);
        expect(await dispatcher.ackOutbox(requester, [1])).to.equal(false);
        expect(received).to.deep.equal([]);
        expect(woke).to.equal(0);
    });
});
