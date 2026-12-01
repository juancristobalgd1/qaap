// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QAAP_TENANT_EGRESS_HOSTS_PATH, QaapTenantEgressClient } from './qaap-tenant-egress-client';

describe('QaapTenantEgressClient', () => {
    const originalFetch = globalThis.fetch;
    let calls: Array<{ url: string; init: RequestInit | undefined }>;

    function respond(status: number, body?: unknown): void {
        globalThis.fetch = (async (url: string, init?: RequestInit) => {
            calls.push({ url, init });
            return new Response(body === undefined ? undefined : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
        }) as typeof fetch;
    }

    beforeEach(() => {
        calls = [];
    });

    afterEach(() => {
        globalThis.fetch = originalFetch;
    });

    it('lists, adds and removes hosts through the control-plane path with the session cookie', async () => {
        const client = new QaapTenantEgressClient();
        respond(200, { hosts: [{ host: 'mcp.example.com', source: 'mcp', createdAt: '2026-12-01T00:00:00.000Z' }], max: 32 });
        expect((await client.list()).hosts.map(entry => entry.host)).to.deep.equal(['mcp.example.com']);
        expect(calls[0].url).to.equal(QAAP_TENANT_EGRESS_HOSTS_PATH);
        expect(calls[0].init?.credentials).to.equal('include');

        respond(201, { host: 'mcp.example.com', source: 'mcp', createdAt: '2026-12-01T00:00:00.000Z' });
        await client.add('mcp.example.com', 'mcp');
        expect(calls[1].init?.method).to.equal('POST');
        expect((calls[1].init?.headers as Record<string, string>)['Content-Type']).to.equal('application/json');
        expect(JSON.parse(String(calls[1].init?.body))).to.deep.equal({ host: 'mcp.example.com', source: 'mcp' });

        respond(200, { host: 'mcp.example.com', removed: true, reloaded: false, reloadFailed: true });
        expect(await client.remove('mcp.example.com')).to.deep.include({ removed: true, reloadFailed: true });
        expect(calls[2].url).to.equal(`${QAAP_TENANT_EGRESS_HOSTS_PATH}?host=mcp.example.com`);
        expect(calls[2].init?.method).to.equal('DELETE');
    });

    it('throws the server message when a host is refused', async () => {
        const client = new QaapTenantEgressClient();
        respond(400, { error: 'IP addresses are not allowed; use a host name.', code: 'egress-host-ip-literal' });
        let message = '';
        await client.add('10.0.0.1').catch((error: Error) => { message = error.message; });
        expect(message).to.contain('IP addresses are not allowed');
    });
});
