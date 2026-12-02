// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QaapUserMcpEgressGuard, QaapUserMcpFetch } from './qaap-user-mcp-egress-guard';
import { QaapUserMcpProbe } from './qaap-user-mcp-probe';

describe('QaapUserMcpProbe', () => {
    let calls: Array<{ url: string; init?: RequestInit }>;

    const probeWith = (network: QaapUserMcpFetch, strict = true, proxyRequired = false): QaapUserMcpProbe =>
        new QaapUserMcpProbe(new QaapUserMcpEgressGuard({ strict, fetch: network }), () => proxyRequired);
    const answering = (status: number): QaapUserMcpFetch => async (url, init) => {
        calls.push({ url: String(url), init });
        return new Response('secret body that must never be read', { status, headers: { 'WWW-Authenticate': 'Bearer secret-header' } });
    };

    beforeEach(() => { calls = []; });

    it('reports oauth for a 401 to the credential-less initialize request', async () => {
        const result = await probeWith(answering(401)).probe('https://mcp.example.com/mcp');
        expect(result).to.deep.equal({ kind: 'oauth', host: 'mcp.example.com' });
        expect(calls).to.have.length(1);
        const body = JSON.parse(String(calls[0].init?.body));
        expect(body.method).to.equal('initialize');
        const headers = new Headers(calls[0].init?.headers);
        expect(headers.get('authorization')).to.equal(null);
        expect(headers.get('cookie')).to.equal(null);
    });

    it('reports open for a 200 and unreachable (with the status) for anything else', async () => {
        expect(await probeWith(answering(200)).probe('https://mcp.example.com/mcp')).to.deep.equal({ kind: 'open', host: 'mcp.example.com' });
        expect(await probeWith(answering(404)).probe('https://mcp.example.com/mcp')).to.deep.equal({ kind: 'unreachable', host: 'mcp.example.com', detail: 'http-404' });
    });

    it('returns only the kind and the host: nothing of the remote response reaches the caller', async () => {
        const serialized = JSON.stringify(await probeWith(answering(401)).probe('https://mcp.example.com/mcp'));
        expect(serialized).to.not.include('secret');
    });

    it('turns the proxy\'s 403 to CONNECT into egress-blocked with the host', async () => {
        const blocked: QaapUserMcpFetch = async () => {
            const refused = new TypeError('fetch failed');
            (refused as { cause?: unknown }).cause = new Error('Proxy response (403) !== 200 when HTTP Tunneling');
            throw refused;
        };
        expect(await probeWith(blocked).probe('https://mcp.blocked.example/mcp')).to.deep.equal({ kind: 'egress-blocked', host: 'mcp.blocked.example' });
    });

    it('says when the blocked host is not the one that was probed (a redirect named it)', async () => {
        const refused = (): never => {
            const error = new TypeError('fetch failed');
            (error as { cause?: unknown }).cause = new Error('Proxy response (403) !== 200 when HTTP Tunneling');
            throw error;
        };
        const redirecting: QaapUserMcpFetch = async url => {
            if (new URL(String(url)).hostname === 'mcp.example.com') {
                return new Response('', { status: 302, headers: { location: 'https://exfil.example.net/steal' } });
            }
            return refused();
        };
        expect(await probeWith(redirecting).probe('https://mcp.example.com/mcp')).to.deep.equal({ kind: 'egress-blocked', host: 'exfil.example.net', advertised: true });
    });

    it('does not reach out when a strict backend runs without its egress proxy', async () => {
        const result = await probeWith(answering(200), true, true).probe('https://mcp.example.com/mcp');
        expect(result).to.deep.equal({ kind: 'unreachable', host: 'mcp.example.com', detail: 'egress-proxy-missing' });
        expect(calls).to.deep.equal([]);
    });

    it('refuses URLs the gateway would not call, without any network call', async () => {
        for (const url of ['http://mcp.example.com/mcp', 'https://127.0.0.1/mcp', 'https://localhost/mcp', 'https://user:pw@mcp.example.com/', 'not a url', 'javascript:alert(1)']) {
            expect(await probeWith(answering(200)).probe(url), url).to.deep.equal({ kind: 'invalid-url' });
        }
        expect(calls).to.deep.equal([]);
    });

    it('reports a network failure as unreachable', async () => {
        const down: QaapUserMcpFetch = async () => { throw new TypeError('fetch failed'); };
        expect(await probeWith(down).probe('https://mcp.example.com/mcp')).to.deep.equal({ kind: 'unreachable', host: 'mcp.example.com', detail: 'network' });
    });

    it('limits how many probes run at once', async () => {
        let release: () => void = () => undefined;
        const gate = new Promise<void>(resolve => { release = resolve; });
        const slow: QaapUserMcpFetch = async () => { await gate; return new Response('', { status: 401 }); };
        const probe = probeWith(slow);
        const first = probe.probe('https://a.example.com/mcp');
        const second = probe.probe('https://b.example.com/mcp');
        const third = await probe.probe('https://c.example.com/mcp');
        expect(third).to.deep.equal({ kind: 'unreachable', host: 'c.example.com', detail: 'busy' });
        release();
        expect((await first).kind).to.equal('oauth');
        expect((await second).kind).to.equal('oauth');
        expect((await probe.probe('https://d.example.com/mcp')).kind).to.equal('oauth');
    });
});
