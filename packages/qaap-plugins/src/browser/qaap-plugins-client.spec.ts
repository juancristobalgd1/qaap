// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QaapPluginsClient } from './qaap-plugins-client';

interface Call {
    readonly url: string;
    readonly init: RequestInit;
}

describe('QaapPluginsClient', () => {

    let calls: Call[];
    let answer: () => Response | Promise<Response>;
    const original = globalThis.fetch;

    beforeEach(() => {
        calls = [];
        answer = () => new Response(JSON.stringify({ marketplaces: [] }), { status: 200 });
        globalThis.fetch = (async (url: string, init: RequestInit) => {
            calls.push({ url, init });
            return answer();
        }) as typeof fetch;
    });

    afterEach(() => {
        globalThis.fetch = original;
    });

    it('sends cookies and a JSON content type with mutations', async () => {
        const client = new QaapPluginsClient();
        await client.setMarketplaceEnabled('claude-plugins-community', true);
        expect(calls).to.have.length(1);
        expect(calls[0].url).to.equal('/qaap/api/plugins/marketplaces/claude-plugins-community');
        expect(calls[0].init.method).to.equal('PUT');
        expect(calls[0].init.credentials).to.equal('include');
        expect((calls[0].init.headers as Record<string, string>)['Content-Type']).to.equal('application/json');
        expect(JSON.parse(calls[0].init.body as string)).to.deep.equal({ enabled: true });
    });

    it('does not send a content type on reads and encodes path segments', async () => {
        const client = new QaapPluginsClient();
        answer = () => new Response(JSON.stringify({ plugins: [] }), { status: 200 });
        await client.uninstall('tool@acme/x');
        expect(calls[0].url).to.equal('/qaap/api/plugins/installed/tool%40acme%2Fx');
        expect(calls[0].init.method).to.equal('DELETE');
        await client.listInstalled();
        expect((calls[1].init.headers as Record<string, string>)['Content-Type']).to.be.undefined;
        expect(calls[1].init.body).to.be.undefined;
    });

    it('installAndEnable installs a missing plugin, falls back to the installed one, and enables only when off', async () => {
        const client = new QaapPluginsClient();
        const plugin = { id: 'a@m', name: 'a', enabled: false };
        answer = () => new Response(JSON.stringify(plugin), { status: 200 });
        await client.installAndEnable('a@m');
        expect(calls.map(call => `${call.init.method} ${call.url}`)).to.deep.equal([
            'POST /qaap/api/plugins/install',
            'PUT /qaap/api/plugins/installed/a%40m',
        ]);

        calls.length = 0;
        await client.installAndEnable('a@m', { ...plugin, enabled: true } as never);
        expect(calls).to.have.length(0);

        // Install refused because it is installed already: the installed plugin is used.
        answer = () => calls.length === 1
            ? new Response(JSON.stringify({ error: 'already-installed', message: 'x' }), { status: 409 })
            : new Response(JSON.stringify({ plugins: [{ ...plugin, enabled: true }] }), { status: 200 });
        await client.installAndEnable('a@m');
        expect(calls.map(call => `${call.init.method} ${call.url}`)).to.deep.equal([
            'POST /qaap/api/plugins/install',
            'GET /qaap/api/plugins/installed',
        ]);
    });

    it('adds the tab filter only when a tab is given', async () => {
        const client = new QaapPluginsClient();
        answer = () => new Response(JSON.stringify({ entries: [] }), { status: 200 });
        await client.catalog('community');
        await client.catalog();
        expect(calls[0].url).to.equal('/qaap/api/plugins/catalog?tab=community');
        expect(calls[1].url).to.equal('/qaap/api/plugins/catalog');
    });

    it('turns a refusal into a typed error with the backend message and code', async () => {
        const client = new QaapPluginsClient();
        answer = () => new Response(JSON.stringify({ error: 'marketplace-exists', message: 'A marketplace with that name is already added.' }), { status: 409 });
        try {
            await client.addMarketplace({ source: 'acme/tools' });
            expect.fail('expected a refusal');
        } catch (error) {
            expect((error as { message: string }).message).to.equal('A marketplace with that name is already added.');
            expect((error as { status?: number }).status).to.equal(409);
            expect((error as { code?: string }).code).to.equal('marketplace-exists');
        }
    });

    it('probes availability: 404 means unavailable, any other answer means the routes exist', async () => {
        const client = new QaapPluginsClient();
        answer = () => new Response('', { status: 404 });
        expect(await client.probeAvailable()).to.be.false;
        answer = () => new Response(JSON.stringify({ error: 'unauthorized', message: 'Sign in first.' }), { status: 401 });
        expect(await client.probeAvailable()).to.be.true;
        answer = () => new Response(JSON.stringify({ marketplaces: [] }), { status: 200 });
        expect(await client.probeAvailable()).to.be.true;
        globalThis.fetch = (async () => { throw new TypeError('network down'); }) as typeof fetch;
        expect(await client.probeAvailable()).to.be.false;
    });
});
