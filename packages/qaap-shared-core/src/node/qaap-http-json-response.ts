// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as zlib from 'zlib';
import type { Request, Response } from '@theia/core/shared/express';

/** JSON responses strictly larger than this byte length are gzip-encoded when the client accepts gzip. */
export const HTTP_JSON_GZIP_THRESHOLD_BYTES = 4096;

function readFirstHeaderValue(value: string | string[] | undefined): string | undefined {
    if (typeof value === 'string') {
        return value;
    }
    if (Array.isArray(value) && typeof value[0] === 'string') {
        return value[0];
    }
    return undefined;
}

function acceptsGzipEncoding(acceptEncoding: string | undefined): boolean {
    if (!acceptEncoding) {
        return false;
    }
    for (const part of acceptEncoding.split(',')) {
        const [rawEncoding, ...params] = part.trim().toLowerCase().split(';');
        if (rawEncoding?.trim() !== 'gzip') {
            continue;
        }
        let quality = 1;
        for (const param of params) {
            const trimmed = param.trim();
            if (trimmed.startsWith('q=')) {
                const parsed = Number.parseFloat(trimmed.slice(2));
                if (Number.isFinite(parsed)) {
                    quality = parsed;
                }
            }
        }
        return quality > 0;
    }
    return false;
}

function appendVaryAcceptEncoding(res: Response): void {
    const existing = typeof res.getHeader === 'function'
        ? (res.getHeader('Vary') ?? res.getHeader('vary'))
        : undefined;
    if (typeof existing === 'string' && existing.trim().length > 0) {
        const parts = existing.split(',').map(part => part.trim().toLowerCase());
        if (!parts.includes('accept-encoding') && !parts.includes('*')) {
            res.setHeader('Vary', `${existing}, Accept-Encoding`);
        }
        return;
    }
    if (Array.isArray(existing) && existing.length > 0) {
        const joined = existing.join(', ');
        const parts = joined.split(',').map(part => part.trim().toLowerCase());
        if (!parts.includes('accept-encoding') && !parts.includes('*')) {
            res.setHeader('Vary', `${joined}, Accept-Encoding`);
        }
        return;
    }
    res.setHeader('Vary', 'Accept-Encoding');
}

function hasContentEncoding(res: Response): boolean {
    if (typeof res.getHeader !== 'function') {
        return false;
    }
    const existing = res.getHeader('Content-Encoding') ?? res.getHeader('content-encoding');
    return existing !== undefined && String(existing).trim().length > 0;
}

/**
 * Sends a JSON response, compressing it with gzip (level 1) when:
 * - the serialized UTF-8 byte length is strictly greater than {@link HTTP_JSON_GZIP_THRESHOLD_BYTES},
 * - the client sends `Accept-Encoding: gzip` (with `q > 0`),
 * - no `Content-Encoding` header is already set on the response (prevents double-encoding), and
 * - gzip actually reduces the byte length.
 *
 * Responses larger than the threshold always include `Vary: Accept-Encoding` so caches do not
 * mix compressed and plain variants. Falls back to `res.json(payload)` for minimal response stubs.
 */
export function sendJsonMaybeCompressed(req: Request, res: Response, payload: unknown): void {
    if (typeof res.setHeader !== 'function' || typeof res.end !== 'function') {
        res.json(payload);
        return;
    }
    if (hasContentEncoding(res)) {
        res.json(payload);
        return;
    }
    const json = JSON.stringify(payload);
    const raw = Buffer.from(json, 'utf8');
    if (raw.length <= HTTP_JSON_GZIP_THRESHOLD_BYTES) {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Content-Length', String(raw.length));
        res.end(raw);
        return;
    }
    appendVaryAcceptEncoding(res);
    const acceptEncoding = readFirstHeaderValue(req.headers?.['accept-encoding']);
    if (!acceptsGzipEncoding(acceptEncoding)) {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Content-Length', String(raw.length));
        res.end(raw);
        return;
    }
    zlib.gzip(raw, { level: 1 }, (error, compressed) => {
        if (res.headersSent) {
            return;
        }
        if (error || !compressed || compressed.length >= raw.length) {
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            res.setHeader('Content-Length', String(raw.length));
            res.end(raw);
            return;
        }
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Content-Encoding', 'gzip');
        res.setHeader('Content-Length', String(compressed.length));
        res.end(compressed);
    });
}
