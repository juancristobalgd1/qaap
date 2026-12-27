// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { Request, Response } from '@theia/core/shared/express';
import * as http from 'http';
import { AddressInfo } from 'net';
import { QaapDevPreviewEndpoint } from './qaap-dev-preview-endpoint';
import { MAX_REWRITE_BODY_BYTES } from './qaap-dev-preview-endpoint-timeline';
import { applyQaapPreviewRequestConditionals } from './qaap-dev-preview-revalidation';

class RevalidationTestEndpoint extends QaapDevPreviewEndpoint {
    override resolveTargetHost(): Promise<string | undefined> {
        return Promise.resolve('127.0.0.1');
    }

    override resolvePublicOrigin(): string {
        return 'http://ide.test';
    }
}

interface Answer {
    status: number;
    headers: http.IncomingHttpHeaders;
    body: string;
}

describe('qaap dev preview HTTP revalidation', () => {
    const endpoint = new RevalidationTestEndpoint();
    let upstream: http.Server;
    let front: http.Server;
    let upstreamPort: number;
    let frontPort: number;
    let frontPrefix: string | undefined;
    let upstreamHandler: http.RequestListener;
    let seen: http.IncomingHttpHeaders;

    const listen = (server: http.Server): Promise<number> =>
        new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));

    /** A Vite-like answer: content ETag, 304 when it matches. */
    const serve = (body: string, etag: string, headers: http.OutgoingHttpHeaders = {}): void => {
        upstreamHandler = (req, res) => {
            const common = { 'content-type': 'text/javascript', 'cache-control': 'no-cache', etag, ...headers };
            if (req.headers['if-none-match'] === etag) {
                res.writeHead(304, { etag });
                res.end();
                return;
            }
            res.writeHead(200, common);
            res.end(body);
        };
    };

    const request = (path: string, headers: http.OutgoingHttpHeaders = {}, method = 'GET'): Promise<Answer> => new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: frontPort, method, path, headers }, res => {
            const chunks: Buffer[] = [];
            res.on('data', chunk => chunks.push(chunk));
            res.on('error', reject);
            res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
        });
        req.on('error', reject);
        req.end();
    });

    before(async () => {
        upstream = http.createServer((req, res) => {
            seen = req.headers;
            upstreamHandler(req, res);
        });
        front = http.createServer((req, res) => {
            void endpoint.forwardHttp(req as Request, res as Response, upstreamPort, req.url ?? '/', frontPrefix);
        });
        upstreamPort = await listen(upstream);
        frontPort = await listen(front);
    });

    beforeEach(() => frontPrefix = undefined);

    after(() => {
        front.closeAllConnections();
        upstream.closeAllConnections();
        front.close();
        upstream.close();
    });

    it('lets the browser store a module and answers 304 while it is unchanged', async () => {
        serve('export const a = 1;', 'W/"a1"', { 'cache-control': 'max-age=31536000,immutable', pragma: 'no-cache' });
        const first = await request('/src/a.js?v=abc');
        expect(first.headers['cache-control']).to.equal('private, no-cache');
        expect(first.headers.pragma).to.equal(undefined);
        const etag = first.headers.etag!;
        expect(etag).to.match(/^W\/"a1-qaap-[0-9a-f]+"$/);

        const again = await request('/src/a.js?v=abc', { 'if-none-match': etag, 'if-modified-since': new Date().toUTCString() });
        expect(seen['if-none-match']).to.equal('W/"a1"');
        expect(seen['if-modified-since']).to.equal(undefined);
        expect(again.status).to.equal(304);
        expect(again.body).to.equal('');
        expect(again.headers.etag).to.equal(etag);
        expect(again.headers['cache-control']).to.equal('private, no-cache');
    });

    it('serves the new content as soon as the file, project or branch changes', async () => {
        serve('export const a = 1;', 'W/"a1"');
        const etag = (await request('/src/a.js')).headers.etag!;
        serve('export const a = 2;', 'W/"a2"');
        const changed = await request('/src/a.js', { 'if-none-match': etag });
        expect(changed.status).to.equal(200);
        expect(changed.body).to.equal('export const a = 2;');
        expect(changed.headers.etag).to.not.equal(etag);
    });

    it('never confirms a body stored by another proxy process or by the dev server directly', async () => {
        serve('export const a = 1;', 'W/"a1"');
        for (const tag of ['W/"a1"', 'W/"a1-qaap-000000000000"', '*']) {
            const answer = await request('/src/a.js', { 'if-none-match': tag });
            expect(seen['if-none-match'], tag).to.equal(undefined);
            expect(answer.status, tag).to.equal(200);
        }
    });

    it('revalidates rewritten bodies, buffered and streamed', async () => {
        frontPrefix = `/qaap-dev/${upstreamPort}`;
        const line = 'import "/src/b.js";\n';
        for (const body of [line, line.repeat(Math.ceil((MAX_REWRITE_BODY_BYTES + 1) / line.length))]) {
            serve(body, `W/"${body.length}"`);
            const first = await request('/src/a.js');
            expect(first.body.startsWith(`import "/qaap-dev/${upstreamPort}/src/b.js";`)).to.equal(true);
            expect(first.headers['cache-control']).to.equal('private, no-cache');
            expect((await request('/src/a.js', { 'if-none-match': first.headers.etag })).status).to.equal(304);
        }
    });

    it('keeps documents, API answers, errors and unvalidated responses out of every cache', async () => {
        const noStore = 'private, no-store, no-cache, must-revalidate';
        const cases: Array<[string, number, http.OutgoingHttpHeaders, string | undefined]> = [
            ['html', 200, { 'content-type': 'text/html', etag: '"h"' }, noStore],
            ['json', 200, { 'content-type': 'application/json', etag: '"j"' }, noStore],
            ['text', 200, { 'content-type': 'text/plain', etag: '"t"' }, noStore],
            ['no etag', 200, { 'content-type': 'text/javascript', 'last-modified': new Date().toUTCString() }, noStore],
            ['upstream no-store', 200, { 'content-type': 'text/javascript', etag: '"s"', 'cache-control': 'no-store' }, noStore],
            ['partial', 206, { 'content-type': 'image/png', etag: '"p"' }, noStore],
            ['error page', 500, { 'content-type': 'text/javascript', etag: '"e"' }, undefined],
        ];
        for (const [name, status, headers, expected] of cases) {
            upstreamHandler = (_req, res) => {
                res.writeHead(status, headers);
                res.end('x');
            };
            const answer = await request('/x');
            expect(answer.headers['cache-control'], name).to.equal(expected);
            expect(answer.headers.etag, name).to.equal(headers.etag);
        }
    });

    it('keeps the no-store of a 304 for an asset the server stopped allowing in caches', async () => {
        serve('export const a = 1;', 'W/"a1"');
        const etag = (await request('/src/a.js')).headers.etag!;
        upstreamHandler = (_req, res) => {
            res.writeHead(304, { etag: 'W/"a1"', 'cache-control': 'no-store' });
            res.end();
        };
        const answer = await request('/src/a.js', { 'if-none-match': etag });
        expect(answer.status).to.equal(304);
        expect(answer.headers['cache-control']).to.contain('no-store');
    });

    it('never stores or revalidates a Referer-routed response', async () => {
        serve('export const a = 1;', 'W/"a1"');
        const etag = (await request('/src/a.js')).headers.etag!;
        const answer = await request('/src/a.js', { 'x-qaap-preview-referer-id': 'p', 'if-none-match': etag });
        expect(seen['if-none-match']).to.equal(undefined);
        expect(answer.headers['cache-control']).to.equal('private, no-store, no-cache, must-revalidate');
    });

    it('forwards no validator for writes or range requests', () => {
        serve('', '"a"');
        for (const [method, extra] of [['POST', {}], ['GET', { range: 'bytes=0-1' }]] as const) {
            const headers: http.OutgoingHttpHeaders = { 'if-none-match': '"a"', 'if-modified-since': 'x', ...extra };
            expect(applyQaapPreviewRequestConditionals(method, headers)).to.equal(false);
            expect(headers['if-none-match']).to.equal(undefined);
            expect(headers['if-modified-since']).to.equal(undefined);
        }
    });

    it('makes a document reached by back/forward reload before its own scripts run', async () => {
        upstreamHandler = (_req, res) => {
            res.writeHead(200, { 'content-type': 'text/html' });
            res.end('<!doctype html><html><head><script type="module" src="/a.js"></script></head><body></body></html>');
        };
        const { body } = await request('/');
        expect(body.indexOf("nav.type==='back_forward'")).to.be.greaterThan(-1);
        expect(body.indexOf("nav.type==='back_forward'")).to.be.lessThan(body.indexOf('/a.js"'));
    });

    it('cuts the response, never completes it, when the dev server drops mid-body', async () => {
        frontPrefix = `/qaap-dev/${upstreamPort}`;
        for (const type of ['text/javascript', 'image/png']) {
            for (const length of [{ 'content-length': 1000 }, {}]) {
                for (const reset of [true, false]) {
                    upstreamHandler = (_req, res) => {
                        res.writeHead(200, { 'content-type': type, etag: '"c"', ...length });
                        res.write('half', () => setImmediate(() => reset ? res.socket!.resetAndDestroy() : res.socket!.end()));
                    };
                    const answer = await request('/a').catch(() => undefined);
                    const context = `${type} ${JSON.stringify(length)} reset=${reset}: ${answer?.status}`;
                    if (answer && reset) {
                        // Windows drops what it received before a reset, headers included: the proxy then says so itself.
                        expect(answer.status, context).to.be.at.least(500);
                        expect(answer.headers.etag, context).to.equal(undefined);
                        expect(answer.headers['cache-control'], context).to.contain('no-store');
                    } else {
                        expect(answer, context).to.equal(undefined);
                    }
                }
            }
        }
    });
});
