// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as express from '@theia/core/shared/express';
import { Emitter } from '@theia/core/lib/common/event';
import {
    QAAP_USER_MCP_API_PATH,
    QaapUserMcpMigrationResult,
    QaapUserMcpProbeResult,
    QaapUserMcpServerSummary,
} from '@theia/qaap-shared-core/lib/common/qaap-user-mcp-protocol';
import type { QaapGithubAuthContext } from '@theia/qaap-shared-core/lib/node/qaap-github-auth-guard';
import { QaapUserMcpEndpoint } from './qaap-user-mcp-endpoint';
import { QaapUserMcpGatewayError, QaapUserMcpStatusChange } from './qaap-user-mcp-gateway';
import { QaapUserMcpRegistryError } from './qaap-user-mcp-registry';

const ID = '11111111-2222-4333-8444-555555555555';
const summary = (extra: Partial<QaapUserMcpServerSummary> = {}): QaapUserMcpServerSummary => ({
    id: ID, alias: 'fo', name: 'Fo', transport: 'http', target: 'https://mcp.api.wajo.ai/fo', headerNames: [], envNames: [],
    policy: 'ask', attachMode: 'conversation', enabled: true, createdAt: 1, updatedAt: 1, ...extra,
});

describe('QaapUserMcpEndpoint (add, edit, probe, migrate)', () => {
    let server: http.Server;
    let base: string;
    let calls: Array<{ method: string; args: unknown[] }>;
    let securityEvents: Array<{ event: string; detail: Record<string, unknown> }>;
    let nextError: Error | undefined;
    let events: Emitter<QaapUserMcpStatusChange>;

    const authenticate = (req: express.Request): QaapGithubAuthContext => {
        const who = req.headers['x-test-session'];
        if (who === 'token-alice') {
            return { kind: 'authenticated', userLogin: 'alice', sessionId: 's', session: {} as never, apiTokenId: 't1' };
        }
        return typeof who === 'string' ? { kind: 'authenticated', userLogin: who, sessionId: 's', session: {} as never } : { kind: 'unauthorized' };
    };
    const maybeFail = (): void => {
        if (nextError) {
            const error = nextError;
            nextError = undefined;
            throw error;
        }
    };
    const gateway = {
        get onDidChangeStatus(): Emitter<QaapUserMcpStatusChange>['event'] { return events.event; },
        async create(...args: unknown[]): Promise<QaapUserMcpServerSummary> { calls.push({ method: 'create', args }); maybeFail(); return summary(); },
        async update(...args: unknown[]): Promise<QaapUserMcpServerSummary> { calls.push({ method: 'update', args }); maybeFail(); return summary({ policy: 'allow' }); },
        async probe(...args: unknown[]): Promise<QaapUserMcpProbeResult> { calls.push({ method: 'probe', args }); maybeFail(); return { kind: 'oauth', host: 'mcp.api.wajo.ai' }; },
        assertServesOwner(owner: string): string { calls.push({ method: 'assertServesOwner', args: [owner] }); maybeFail(); return owner; },
    };
    const migration = {
        run(owner: string): QaapUserMcpMigrationResult {
            calls.push({ method: 'migrate', args: [owner] });
            return { imported: 1, alreadyImported: 0, kept: 0, failed: 0, movedNames: ['wajo'] };
        },
    };

    const request = (method: string, path: string, init: { body?: unknown; session?: string | null; headers?: Record<string, string> } = {}): Promise<Response> => {
        const headers: Record<string, string> = { ...init.headers };
        if (init.session !== null) {
            headers['x-test-session'] = init.session ?? 'alice';
        }
        if (init.body !== undefined) {
            headers['Content-Type'] = headers['Content-Type'] ?? 'application/json';
        }
        return fetch(`${base}${path}`, { method, headers, body: init.body === undefined ? undefined : JSON.stringify(init.body) });
    };

    beforeEach(async () => {
        calls = [];
        securityEvents = [];
        nextError = undefined;
        events = new Emitter<QaapUserMcpStatusChange>();
        const endpoint = new QaapUserMcpEndpoint();
        Object.assign(endpoint, {
            auth: { authenticate, logSecurityEvent: (event: string, detail: Record<string, unknown>) => securityEvents.push({ event, detail }) },
            gateway,
            migration,
        });
        const app = express();
        endpoint.configure(app);
        server = http.createServer(app);
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        base = `http://127.0.0.1:${(server.address() as AddressInfo).port}${QAAP_USER_MCP_API_PATH}`;
    });

    afterEach(async () => {
        events.dispose();
        server.closeAllConnections?.();
        await new Promise<void>(resolve => server.close(() => resolve()));
    });

    const mutations: Array<[string, string, unknown]> = [
        ['POST', '', { name: 'Fo', url: 'https://mcp.api.wajo.ai/fo' }],
        ['PATCH', `/${ID}`, { policy: 'allow' }],
        ['POST', '/probe', { url: 'https://mcp.api.wajo.ai/fo' }],
        ['POST', '/migrate', {}],
    ];

    it('answers 401 without a session and 403 for a personal API token, before anything runs', async () => {
        for (const [method, path, body] of mutations) {
            expect((await request(method, path, { session: null, body })).status, `${method} ${path} anonymous`).to.equal(401);
            expect((await request(method, path, { session: 'token-alice', body })).status, `${method} ${path} token`).to.equal(403);
        }
        expect(calls).to.deep.equal([]);
    });

    it('refuses cross-site and same-site mutations (CSRF) and non-JSON bodies without a fetch-site header', async () => {
        for (const [method, path, body] of mutations) {
            for (const site of ['cross-site', 'same-site']) {
                const response = await request(method, path, { body, headers: { 'Sec-Fetch-Site': site } });
                expect(response.status, `${method} ${path} ${site}`).to.equal(403);
            }
            const form = await fetch(`${base}${path}`, { method, headers: { 'x-test-session': 'alice', 'Content-Type': 'text/plain' }, body: 'x' });
            expect(form.status, `${method} ${path} text/plain`).to.equal(415);
        }
        expect(calls).to.deep.equal([]);
    });

    it('creates a server for the signed-in owner and logs only its id', async () => {
        const response = await request('POST', '', { body: { name: 'Fo', url: 'https://mcp.api.wajo.ai/fo', oauth: true, owner: 'mallory' }, headers: { 'Sec-Fetch-Site': 'same-origin' } });
        expect(response.status).to.equal(201);
        expect(await response.json()).to.deep.include({ id: ID, name: 'Fo' });
        expect(calls[0].method).to.equal('create');
        expect(calls[0].args[0]).to.equal('alice');
        expect(calls[0].args[1]).to.deep.equal({ name: 'Fo', target: 'https://mcp.api.wajo.ai/fo', headers: undefined, oauth: {}, policy: undefined, attachMode: undefined });
        expect(securityEvents).to.deep.equal([{ event: 'user_mcp_create', detail: { userLogin: 'alice', serverId: ID } }]);
    });

    it('answers a body that is not valid with one localized 400 and never echoes it', async () => {
        const response = await request('POST', '', { body: { name: 'x', url: 'https://x.example.com', policy: 'SECRET-POLICY-VALUE' } });
        expect(response.status).to.equal(400);
        const body = await response.json() as { error: string; code: string };
        expect(body.code).to.equal('user-mcp-invalid-input');
        expect(JSON.stringify(body)).to.not.include('SECRET-POLICY-VALUE');
    });

    it('maps a URL the gateway will not call to 400 with its own code', async () => {
        nextError = new QaapUserMcpRegistryError('url-not-allowed', 'internal detail about http://10.0.0.1');
        const response = await request('POST', '', { body: { name: 'x', url: 'https://x.example.com' } });
        expect(response.status).to.equal(400);
        const body = await response.json() as { error: string; code: string };
        expect(body.code).to.equal('user-mcp-url-not-allowed');
        expect(body.error).to.not.include('10.0.0.1');
    });

    it('updates only the editable fields and rejects an id that is not a UUID', async () => {
        const response = await request('PATCH', `/${ID}`, { body: { policy: 'allow', url: 'https://evil.example', owner: 'mallory' } });
        expect(response.status).to.equal(200);
        expect(calls[0]).to.deep.equal({ method: 'update', args: ['alice', ID, { policy: 'allow' }] });
        expect((await request('PATCH', '/not-a-uuid', { body: { policy: 'allow' } })).status).to.equal(404);
        expect((await request('PATCH', `/${ID}`, { body: {} })).status).to.equal(400);
    });

    it('probes the URL from the backend and returns only the result', async () => {
        const response = await request('POST', '/probe', { body: { url: 'https://mcp.api.wajo.ai/fo' } });
        expect(response.status).to.equal(200);
        expect(await response.json()).to.deep.equal({ kind: 'oauth', host: 'mcp.api.wajo.ai' });
        expect(calls[0]).to.deep.equal({ method: 'probe', args: ['alice', 'https://mcp.api.wajo.ai/fo'] });
        for (const body of [{}, { url: 5 }, { url: '' }, { url: 'x'.repeat(3000) }]) {
            expect((await request('POST', '/probe', { body })).status).to.equal(400);
        }
    });

    it('migrates for the signed-in owner only when this backend serves them', async () => {
        const ok = await request('POST', '/migrate', { body: {} });
        expect(ok.status).to.equal(200);
        expect(await ok.json()).to.deep.equal({ imported: 1, alreadyImported: 0, kept: 0, failed: 0, movedNames: ['wajo'] });
        expect(calls.map(call => call.method)).to.deep.equal(['assertServesOwner', 'migrate']);
        expect(securityEvents[0]).to.deep.include({ event: 'user_mcp_migrate' });

        calls = [];
        nextError = new QaapUserMcpGatewayError('forbidden', 'This gateway serves a single user');
        const refused = await request('POST', '/migrate', { body: {}, session: 'bob' });
        expect(refused.status).to.equal(403);
        expect(calls.map(call => call.method)).to.deep.equal(['assertServesOwner']);
    });
});
