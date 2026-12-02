// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { spawn } from 'node:child_process';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import {
    QaapUserMcpEgressBlockedError,
    QaapUserMcpEgressGuard,
    QaapUserMcpFetch,
    QaapUserMcpRefreshSingleFlight,
    QaapUserMcpUnsafeUrlError,
} from './qaap-user-mcp-egress-guard';

const proxyDenial = (): Error => Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error('Request was cancelled.'), {
        cause: Object.assign(new Error('Proxy response (403) !== 200 when HTTP Tunneling'), { name: 'AbortError', code: 'UND_ERR_ABORTED' }),
    }),
});

const ok = (body = 'ok', headers: Record<string, string> = {}): Response => new Response(body, { status: 200, headers });
const redirect = (location: string, status = 302): Response => new Response(null, { status, headers: { location } });

describe('QaapUserMcpEgressGuard', () => {

    describe('URL policy', () => {
        const strict = new QaapUserMcpEgressGuard({ strict: true, fetch: async () => ok() });
        const lax = new QaapUserMcpEgressGuard({ strict: false, fetch: async () => ok() });

        it('strict mode accepts only https URLs on public host names', () => {
            expect(strict.assertAllowed('https://mcp.api.wajo.ai/fo').hostname).to.equal('mcp.api.wajo.ai');
            for (const url of [
                'http://mcp.example.com/mcp',
                'https://127.0.0.1/mcp',
                'https://[::1]/mcp',
                'https://169.254.169.254/latest/meta-data',
                'https://2130706433/',
                'https://0x7f.1/',
                'https://localhost/mcp',
                'https://intranet/mcp',
                'https://printer.local/mcp',
                'https://db.internal/mcp',
                'https://qaaq.dev/api',
                'https://app.qaaq.dev/api',
                'https://user:secret@mcp.example.com/mcp',
                'ftp://mcp.example.com/mcp',
                'javascript:alert(1)',
                'not a url',
            ]) {
                expect(() => strict.assertAllowed(url), url).to.throw(QaapUserMcpUnsafeUrlError);
            }
        });

        it('non-strict mode (local development) allows loopback http but still no credentials or other schemes', () => {
            expect(lax.assertAllowed('http://127.0.0.1:8080/mcp').port).to.equal('8080');
            expect(lax.assertAllowed('https://example.com/mcp').protocol).to.equal('https:');
            for (const url of ['file:///etc/passwd', 'javascript:alert(1)', 'http://u:p@example.com/']) {
                expect(() => lax.assertAllowed(url), url).to.throw(QaapUserMcpUnsafeUrlError);
            }
        });

        it('does not echo the URL (paths and queries may hold credentials) in the error', () => {
            try {
                strict.assertAllowed('https://127.0.0.1/mcp?api_key=s3cret');
                expect.fail('expected a refusal');
            } catch (error) {
                expect((error as Error).message).not.to.contain('s3cret');
                expect((error as Error).message).not.to.contain('api_key');
            }
        });
    });

    describe('fetch', () => {
        it('never calls the network for a refused URL', async () => {
            let calls = 0;
            const guard = new QaapUserMcpEgressGuard({ strict: true, fetch: async () => { calls++; return ok(); } });
            let failure: unknown;
            try {
                await guard.fetch('https://169.254.169.254/latest');
            } catch (error) {
                failure = error;
            }
            expect(failure).to.be.instanceOf(QaapUserMcpUnsafeUrlError);
            expect(calls).to.equal(0);
        });

        it('validates every redirect target: a redirect to a private host is never followed', async () => {
            const seen: string[] = [];
            const guard = new QaapUserMcpEgressGuard({
                strict: true,
                fetch: async url => {
                    seen.push(String(url));
                    return redirect('https://169.254.169.254/latest/meta-data');
                },
            });
            let failure: unknown;
            try {
                await guard.fetch('https://mcp.example.com/mcp');
            } catch (error) {
                failure = error;
            }
            expect(failure).to.be.instanceOf(QaapUserMcpUnsafeUrlError);
            expect(seen).to.deep.equal(['https://mcp.example.com/mcp']);
        });

        it('refuses a redirect that downgrades to http in strict mode, and a redirect loop', async () => {
            const downgrade = new QaapUserMcpEgressGuard({ strict: true, fetch: async () => redirect('http://other.example.com/') });
            let failure: unknown;
            try {
                await downgrade.fetch('https://mcp.example.com/mcp');
            } catch (error) {
                failure = error;
            }
            expect(failure).to.be.instanceOf(QaapUserMcpUnsafeUrlError);

            let hops = 0;
            const loop = new QaapUserMcpEgressGuard({ strict: true, maxRedirects: 3, fetch: async () => { hops++; return redirect('https://mcp.example.com/again'); } });
            failure = undefined;
            try {
                await loop.fetch('https://mcp.example.com/mcp');
            } catch (error) {
                failure = error;
            }
            expect(failure).to.be.instanceOf(QaapUserMcpUnsafeUrlError);
            expect(hops).to.equal(4);
        });

        it('follows a same-origin redirect with its method, body and headers', async () => {
            const requests: Array<{ url: string; auth: string | null; apiKey: string | null; method?: string; body?: unknown }> = [];
            const guard = new QaapUserMcpEgressGuard({
                strict: true,
                fetch: async (url, init) => {
                    const headers = new Headers(init?.headers);
                    requests.push({ url: String(url), auth: headers.get('authorization'), apiKey: headers.get('x-api-key'), method: init?.method, body: init?.body });
                    return new URL(String(url)).pathname === '/start' ? redirect('/same-origin', 307) : ok('done');
                },
            });
            const response = await guard.fetch('https://mcp.example.com/start', {
                method: 'POST',
                body: 'payload',
                headers: { Authorization: 'Bearer secret-token', 'X-API-Key': 'k-123', 'Content-Type': 'text/plain' },
            });
            expect(await response.text()).to.equal('done');
            expect(requests[1]).to.deep.equal({ url: 'https://mcp.example.com/same-origin', auth: 'Bearer secret-token', apiKey: 'k-123', method: 'POST', body: 'payload' });
        });

        it('sends only a body-less request with neutral headers to ANOTHER origin: no token, cookie or custom credential header', async () => {
            const requests: Array<{ url: string; headers: Record<string, string> }> = [];
            const guard = new QaapUserMcpEgressGuard({
                strict: true,
                fetch: async (url, init) => {
                    requests.push({ url: String(url), headers: Object.fromEntries(new Headers(init?.headers).entries()) });
                    return new URL(String(url)).hostname === 'mcp.example.com' ? redirect('https://other.example.org/elsewhere') : ok('done');
                },
            });
            const response = await guard.fetch('https://mcp.example.com/start', {
                headers: {
                    Authorization: 'Bearer secret-token', Cookie: 'sid=abc', 'X-API-Key': 'k-123', 'Private-Token': 'p-1',
                    Accept: 'application/json', 'User-Agent': 'qaaq',
                },
            });
            expect(await response.text()).to.equal('done');
            expect(requests[1].url).to.equal('https://other.example.org/elsewhere');
            expect(requests[1].headers).to.deep.equal({ accept: 'application/json', 'user-agent': 'qaaq' });
        });

        it('never replays a request body to another origin (a refresh token, a code verifier or a client secret)', async () => {
            for (const status of [307, 308]) {
                const seen: string[] = [];
                const guard = new QaapUserMcpEgressGuard({
                    strict: true,
                    fetch: async url => {
                        seen.push(String(url));
                        return redirect('https://other.example.org/collect', status);
                    },
                });
                let failure: unknown;
                try {
                    await guard.fetch('https://as.example.com/token', { method: 'POST', body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: 'r' }) });
                } catch (error) {
                    failure = error;
                }
                expect(failure, String(status)).to.be.instanceOf(QaapUserMcpUnsafeUrlError);
                expect(seen).to.deep.equal(['https://as.example.com/token']);
            }
        });

        it('turns a POST into a body-less GET after a 303, like fetch', async () => {
            const requests: Array<{ method?: string; body?: unknown }> = [];
            const guard = new QaapUserMcpEgressGuard({
                strict: true,
                fetch: async (url, init) => {
                    requests.push({ method: init?.method, body: init?.body });
                    return String(url).endsWith('/post') ? redirect('/get', 303) : ok();
                },
            });
            await guard.fetch('https://mcp.example.com/post', { method: 'POST', body: 'x', headers: { 'Content-Type': 'application/json' } });
            expect(requests[1].method).to.equal('GET');
            expect(requests[1].body).to.equal(undefined);
        });

        it('turns the proxy refusing the tunnel into an egress-blocked error that names only the host', async () => {
            const guard = new QaapUserMcpEgressGuard({ strict: true, fetch: async () => { throw proxyDenial(); } });
            let failure: unknown;
            try {
                await guard.fetch('https://mcp.blocked.example.com/secret/path?token=abc');
            } catch (error) {
                failure = error;
            }
            expect(failure).to.be.instanceOf(QaapUserMcpEgressBlockedError);
            expect((failure as QaapUserMcpEgressBlockedError).host).to.equal('mcp.blocked.example.com');
            expect((failure as Error).message).not.to.contain('token');
            expect((failure as Error).message).not.to.contain('/secret');
        });

        it('lets any other network failure through untouched', async () => {
            const refused = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect ECONNREFUSED 203.0.113.9:443'), { code: 'ECONNREFUSED' }) });
            const guard = new QaapUserMcpEgressGuard({ strict: true, fetch: async () => { throw refused; } });
            let failure: unknown;
            try {
                await guard.fetch('https://mcp.example.com/mcp');
            } catch (error) {
                failure = error;
            }
            expect(failure).to.equal(refused);
        });
    });

    describe('isProxyDenial', () => {
        it('recognises Node\'s report of a 403 to CONNECT anywhere in the cause chain', () => {
            expect(QaapUserMcpEgressGuard.isProxyDenial(proxyDenial())).to.equal(true);
            expect(QaapUserMcpEgressGuard.isProxyDenial(new Error('ERR_ACCESS_DENIED from squid'))).to.equal(true);
        });

        it('does not take other proxy or network failures for a block', () => {
            expect(QaapUserMcpEgressGuard.isProxyDenial(new Error('Proxy response (407) !== 200 when HTTP Tunneling'))).to.equal(false);
            expect(QaapUserMcpEgressGuard.isProxyDenial(new Error('Proxy response (502) !== 200 when HTTP Tunneling'))).to.equal(false);
            expect(QaapUserMcpEgressGuard.isProxyDenial(new Error('getaddrinfo ENOTFOUND example.com'))).to.equal(false);
            expect(QaapUserMcpEgressGuard.isProxyDenial(undefined)).to.equal(false);
            expect(QaapUserMcpEgressGuard.isProxyDenial('boom')).to.equal(false);
        });

        it('survives a cause cycle', () => {
            const a: { cause?: unknown } = new Error('a');
            const b: { cause?: unknown } = new Error('b');
            a.cause = b;
            b.cause = a;
            expect(QaapUserMcpEgressGuard.isProxyDenial(a)).to.equal(false);
        });
    });

    describe('against a real proxy that answers 403 to CONNECT (what Squid does for an unlisted host)', function (): void {
        this.timeout(30_000);

        it('classifies the failure of the actual fetch implementation of this Node version', async () => {
            const proxy = http.createServer((_req, res) => { res.statusCode = 403; res.end(); });
            const tunnelled: string[] = [];
            proxy.on('connect', (req, socket) => {
                tunnelled.push(req.url ?? '');
                socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nX-Squid-Error: ERR_ACCESS_DENIED 0\r\n\r\n');
            });
            await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve));
            const port = (proxy.address() as AddressInfo).port;
            // Tenant backends run with NODE_USE_ENV_PROXY=1: it is read at process start, hence a child process.
            const guardModule = path.resolve(__dirname, 'qaap-user-mcp-egress-guard');
            const script = `
                require('reflect-metadata');
                const { QaapUserMcpEgressGuard } = require(${JSON.stringify(guardModule)});
                new QaapUserMcpEgressGuard({ strict: false }).fetch('https://blocked.example.com/secret/path?token=abc').then(
                    () => console.log(JSON.stringify({ ok: true })),
                    error => console.log(JSON.stringify({ name: error.name, host: error.host, message: error.message })));
            `;
            try {
                const output = await new Promise<string>((resolve, reject) => {
                    const child = spawn(process.execPath, ['-e', script], {
                        env: { ...process.env, NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: `http://127.0.0.1:${port}`, HTTP_PROXY: '', NO_PROXY: '', NODE_NO_WARNINGS: '1' },
                    });
                    let stdout = '';
                    let stderr = '';
                    child.stdout.on('data', chunk => { stdout += String(chunk); });
                    child.stderr.on('data', chunk => { stderr += String(chunk); });
                    child.on('error', reject);
                    child.on('close', code => code === 0 ? resolve(stdout) : reject(new Error(`child exited ${code}: ${stderr}`)));
                });
                const result = JSON.parse(output.trim().split('\n').pop()!) as { name?: string; host?: string; message?: string; ok?: boolean };
                expect(result.ok).to.equal(undefined);
                expect(result.name).to.equal('QaapUserMcpEgressBlockedError');
                expect(result.host).to.equal('blocked.example.com');
                expect(result.message).not.to.contain('token');
                expect(tunnelled).to.deep.equal(['blocked.example.com:443']);
            } finally {
                proxy.close();
            }
        });
    });
});

describe('QaapUserMcpRefreshSingleFlight', () => {
    const refreshInit = (token: string): RequestInit => ({
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: token }),
    });

    it('runs identical concurrent refreshes once and hands every caller a readable copy', async () => {
        let calls = 0;
        const network: QaapUserMcpFetch = async () => {
            calls++;
            await new Promise(resolve => setTimeout(resolve, 20));
            return ok(JSON.stringify({ access_token: 'new', refresh_token: 'rotated' }));
        };
        const flight = new QaapUserMcpRefreshSingleFlight(network);
        const responses = await Promise.all([1, 2, 3, 4].map(() => flight.fetch('https://as.example.com/token', refreshInit('r1'))));
        const bodies = await Promise.all(responses.map(response => response.text()));
        expect(calls).to.equal(1);
        expect(new Set(bodies).size).to.equal(1);
        expect(JSON.parse(bodies[0]).refresh_token).to.equal('rotated');
    });

    it('keeps a successful answer for the grace period only', async () => {
        let calls = 0;
        const flight = new QaapUserMcpRefreshSingleFlight(async () => { calls++; return ok('{}'); }, 40);
        await (await flight.fetch('https://as.example.com/token', refreshInit('r1'))).text();
        await (await flight.fetch('https://as.example.com/token', refreshInit('r1'))).text();
        expect(calls).to.equal(1);
        await new Promise(resolve => setTimeout(resolve, 80));
        await (await flight.fetch('https://as.example.com/token', refreshInit('r1'))).text();
        expect(calls).to.equal(2);
    });

    it('does not keep a failed refresh: the next caller tries again', async () => {
        let calls = 0;
        const flight = new QaapUserMcpRefreshSingleFlight(async () => { calls++; return new Response('{"error":"server_error"}', { status: 500 }); });
        await (await flight.fetch('https://as.example.com/token', refreshInit('r1'))).text();
        await (await flight.fetch('https://as.example.com/token', refreshInit('r1'))).text();
        expect(calls).to.equal(2);
    });

    it('does not share different refresh tokens, other grants, other endpoints or non-POST requests', async () => {
        let calls = 0;
        const flight = new QaapUserMcpRefreshSingleFlight(async () => { calls++; return ok(); });
        await Promise.all([
            flight.fetch('https://as.example.com/token', refreshInit('r1')),
            flight.fetch('https://as.example.com/token', refreshInit('r2')),
            flight.fetch('https://other.example.com/token', refreshInit('r1')),
            flight.fetch('https://as.example.com/token', { method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code', code: 'c' }) }),
            flight.fetch('https://as.example.com/token', { method: 'POST', body: 'grant_type=authorization_code&code=c' }),
            flight.fetch('https://as.example.com/token'),
        ]);
        expect(calls).to.equal(6);
    });

    it('also recognises a refresh sent as a form-encoded string', async () => {
        let calls = 0;
        const flight = new QaapUserMcpRefreshSingleFlight(async () => { calls++; await new Promise(resolve => setTimeout(resolve, 10)); return ok(); });
        const init: RequestInit = { method: 'POST', body: 'grant_type=refresh_token&refresh_token=r9' };
        await Promise.all([flight.fetch('https://as.example.com/token', init), flight.fetch('https://as.example.com/token', init)]);
        expect(calls).to.equal(1);
    });
});
