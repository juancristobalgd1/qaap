// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as http from 'http';
import * as zlib from 'zlib';
import type { Request, Response } from '@theia/core/shared/express';
import {
    HTTP_JSON_GZIP_THRESHOLD_BYTES,
    sendJsonMaybeCompressed,
} from './qaap-http-json-response';

interface RecordedResponse {
    headers: Record<string, string | string[]>;
    body?: Buffer;
    jsonPayload?: unknown;
    headersSent: boolean;
    res: Response;
}

function createMockResponse(initialHeaders: Record<string, string | string[]> = {}): RecordedResponse {
    const headers: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(initialHeaders)) {
        headers[k.toLowerCase()] = v;
    }
    const recorded: RecordedResponse = {
        headers,
        headersSent: false,
        res: undefined as unknown as Response,
    };
    recorded.res = {
        get headersSent(): boolean { return recorded.headersSent; },
        getHeader: (name: string) => headers[name.toLowerCase()],
        setHeader: (name: string, value: string | string[]) => {
            headers[name.toLowerCase()] = value;
            return recorded.res;
        },
        json: (payload: unknown) => {
            recorded.jsonPayload = payload;
            recorded.headersSent = true;
            return recorded.res;
        },
        end: (chunk?: string | Buffer) => {
            if (chunk !== undefined) {
                recorded.body = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
            }
            recorded.headersSent = true;
            return recorded.res;
        },
    } as unknown as Response;
    return recorded;
}

function makeLargePayload(): { items: Array<{ id: number; text: string }> } {
    return {
        items: Array.from({ length: 120 }, (_, i) => ({
            id: i,
            text: `Repeated payload entry number ${i} with enough content to compress well.`,
        })),
    };
}

describe('sendJsonMaybeCompressed', () => {

    it('sends responses <= 4 KB uncompressed even when Accept-Encoding includes gzip', () => {
        const small = { ok: true, padding: 'a'.repeat(HTTP_JSON_GZIP_THRESHOLD_BYTES - 30) };
        const rawBytes = Buffer.byteLength(JSON.stringify(small), 'utf8');
        expect(rawBytes).to.be.at.most(HTTP_JSON_GZIP_THRESHOLD_BYTES);

        const rec = createMockResponse();
        const req = { headers: { 'accept-encoding': 'gzip, deflate, br' } } as unknown as Request;
        sendJsonMaybeCompressed(req, rec.res, small);

        expect(rec.headers['content-encoding']).to.equal(undefined);
        expect(rec.headers['content-type']).to.equal('application/json; charset=utf-8');
        expect(rec.headers['content-length']).to.equal(String(rawBytes));
        expect(JSON.parse(rec.body!.toString('utf8'))).to.deep.equal(small);
    });

    it('gzip-compresses responses > 4 KB when client accepts gzip', async () => {
        const payload = makeLargePayload();
        const raw = Buffer.from(JSON.stringify(payload), 'utf8');
        expect(raw.length).to.be.greaterThan(HTTP_JSON_GZIP_THRESHOLD_BYTES);

        const rec = createMockResponse();
        const req = { headers: { 'accept-encoding': 'br, gzip;q=0.8' } } as unknown as Request;
        await new Promise<void>(resolve => {
            const origEnd = rec.res.end;
            rec.res.end = ((chunk?: string | Buffer) => {
                origEnd.call(rec.res, chunk);
                resolve();
                return rec.res;
            }) as Response['end'];
            sendJsonMaybeCompressed(req, rec.res, payload);
        });

        expect(rec.headers['content-encoding']).to.equal('gzip');
        expect(rec.headers['vary']).to.equal('Accept-Encoding');
        expect(rec.headers['content-type']).to.equal('application/json; charset=utf-8');
        expect(rec.headers['content-length']).to.equal(String(rec.body!.length));
        expect(rec.body!.length).to.be.lessThan(raw.length);
        const decoded = JSON.parse(zlib.gunzipSync(rec.body!).toString('utf8'));
        expect(decoded).to.deep.equal(payload);
    });

    it('sends plain JSON when Accept-Encoding is absent or gzip;q=0, setting Vary: Accept-Encoding', () => {
        const payload = makeLargePayload();
        for (const acceptEncoding of [undefined, 'identity', 'gzip;q=0, deflate']) {
            const rec = createMockResponse();
            const req = { headers: acceptEncoding ? { 'accept-encoding': acceptEncoding } : {} } as unknown as Request;
            sendJsonMaybeCompressed(req, rec.res, payload);

            expect(rec.headers['content-encoding']).to.equal(undefined);
            expect(rec.headers['vary']).to.equal('Accept-Encoding');
            expect(JSON.parse(rec.body!.toString('utf8'))).to.deep.equal(payload);
        }
    });

    it('preserves existing Vary values without duplicating Accept-Encoding', () => {
        const payload = makeLargePayload();
        const rec = createMockResponse({ Vary: 'Origin' });
        const req = { headers: {} } as unknown as Request;
        sendJsonMaybeCompressed(req, rec.res, payload);
        expect(rec.headers['vary']).to.equal('Origin, Accept-Encoding');

        const recAlready = createMockResponse({ Vary: 'Origin, Accept-Encoding' });
        sendJsonMaybeCompressed(req, recAlready.res, payload);
        expect(recAlready.headers['vary']).to.equal('Origin, Accept-Encoding');
    });

    it('never double-compresses when Content-Encoding is already set', () => {
        const payload = makeLargePayload();
        const rec = createMockResponse({ 'Content-Encoding': 'br' });
        const req = { headers: { 'accept-encoding': 'gzip' } } as unknown as Request;
        sendJsonMaybeCompressed(req, rec.res, payload);
        expect(rec.headers['content-encoding']).to.equal('br');
        expect(rec.jsonPayload).to.deep.equal(payload);
    });

    it('falls back to res.json for minimal response stubs', () => {
        let received: unknown;
        const req = { headers: { 'accept-encoding': 'gzip' } } as unknown as Request;
        const res = { json: (body: unknown) => { received = body; } } as unknown as Response;
        const payload = makeLargePayload();
        sendJsonMaybeCompressed(req, res, payload);
        expect(received).to.deep.equal(payload);
    });

    it('round-trips cleanly over real HTTP with and without Accept-Encoding: gzip', async () => {
        const payload = makeLargePayload();
        const server = http.createServer((req, res) => {
            sendJsonMaybeCompressed(req as unknown as Request, res as unknown as Response, payload);
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
        const port = (server.address() as { port: number }).port;
        try {
            const fetchRaw = (headers: http.OutgoingHttpHeaders): Promise<{ headers: http.IncomingHttpHeaders; body: Buffer }> =>
                new Promise((resolve, reject) => {
                    const req = http.request({ host: '127.0.0.1', port, path: '/', headers }, res => {
                        const chunks: Buffer[] = [];
                        res.on('data', c => chunks.push(c));
                        res.on('end', () => resolve({ headers: res.headers, body: Buffer.concat(chunks) }));
                    });
                    req.on('error', reject);
                    req.end();
                });

            const gzRes = await fetchRaw({ 'accept-encoding': 'gzip' });
            expect(gzRes.headers['content-encoding']).to.equal('gzip');
            expect(gzRes.headers['vary']).to.equal('Accept-Encoding');
            expect(JSON.parse(zlib.gunzipSync(gzRes.body).toString('utf8'))).to.deep.equal(payload);

            const plainRes = await fetchRaw({ 'accept-encoding': 'identity' });
            expect(plainRes.headers['content-encoding']).to.equal(undefined);
            expect(plainRes.headers['vary']).to.equal('Accept-Encoding');
            expect(JSON.parse(plainRes.body.toString('utf8'))).to.deep.equal(payload);
        } finally {
            await new Promise<void>(resolve => server.close(() => resolve()));
        }
    });
});
