// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import type { Readable } from 'stream';
import {
    QAAP_HANDOFF_FRAMING_MAGIC,
    QAAP_HANDOFF_FRAMING_PREFIX_BYTES,
    QAAP_HANDOFF_MAX_BODY_BYTES,
    QAAP_HANDOFF_MAX_BUNDLE_BYTES,
    QAAP_HANDOFF_MAX_HEADER_BYTES,
} from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-transfer-protocol';
import { QaapHandoffError } from './qaap-handoff-snapshot';

/**
 * Framing of a handoff body (`doc/qaap-cloud-handoff.md`): `QHO1`, the JSON header's length as a uint32 big-endian,
 * the UTF-8 JSON header, then the raw git bundle to the end of the body (possibly empty).
 */
export function encodeQaapHandoffFrame(header: unknown, bundle: Buffer = Buffer.alloc(0)): Buffer {
    const json = Buffer.from(JSON.stringify(header), 'utf8');
    if (json.length > QAAP_HANDOFF_MAX_HEADER_BYTES) {
        throw new QaapHandoffError('bundle_too_large', nls.localize('theia/qaap/handoff/theConversationIsTooLarge', 'The conversation is too large to move.'));
    }
    if (bundle.length > QAAP_HANDOFF_MAX_BUNDLE_BYTES) {
        throw new QaapHandoffError('bundle_too_large', nls.localize('theia/qaap/handoff/theChangesToMoveAre', 'The changes to move are too large.'));
    }
    const prefix = Buffer.alloc(QAAP_HANDOFF_FRAMING_PREFIX_BYTES);
    prefix.write(QAAP_HANDOFF_FRAMING_MAGIC, 0, 'ascii');
    prefix.writeUInt32BE(json.length, 4);
    return Buffer.concat([prefix, json, bundle]);
}

export interface QaapDecodedHandoffFrame<T = unknown> {
    readonly header: T;
    readonly bundle: Buffer;
}

/** Splits a framed body; `bundle_invalid` on a malformed frame, `bundle_too_large` beyond the limits. */
export function decodeQaapHandoffFrame<T = unknown>(body: Buffer): QaapDecodedHandoffFrame<T> {
    if (body.length < QAAP_HANDOFF_FRAMING_PREFIX_BYTES || body.toString('ascii', 0, 4) !== QAAP_HANDOFF_FRAMING_MAGIC) {
        throw new QaapHandoffError('bundle_invalid', nls.localize('theia/qaap/handoff/notAHandoffBody', 'Not a handoff body.'));
    }
    const headerLength = body.readUInt32BE(4);
    if (headerLength > QAAP_HANDOFF_MAX_HEADER_BYTES) {
        throw new QaapHandoffError('bundle_too_large', nls.localize('theia/qaap/handoff/theConversationIsTooLarge', 'The conversation is too large to move.'));
    }
    const headerEnd = QAAP_HANDOFF_FRAMING_PREFIX_BYTES + headerLength;
    if (body.length < headerEnd) {
        throw new QaapHandoffError('bundle_invalid', nls.localize('theia/qaap/handoff/truncatedHandoffBody', 'Truncated handoff body.'));
    }
    if (body.length - headerEnd > QAAP_HANDOFF_MAX_BUNDLE_BYTES) {
        throw new QaapHandoffError('bundle_too_large', nls.localize('theia/qaap/handoff/theChangesToMoveAre', 'The changes to move are too large.'));
    }
    let header: T;
    try {
        header = JSON.parse(body.toString('utf8', QAAP_HANDOFF_FRAMING_PREFIX_BYTES, headerEnd)) as T;
    } catch {
        throw new QaapHandoffError('bundle_invalid', nls.localize('theia/qaap/handoff/malformedHandoffHeader', 'Malformed handoff header.'));
    }
    return { header, bundle: body.subarray(headerEnd) };
}

/**
 * Reads a request or response stream into memory with a hard cap, refusing early on a `Content-Length` above it and
 * destroying the stream as soon as it grows past it (never `json()` / unbounded buffering).
 */
export function readQaapHandoffBody(stream: Readable & { headers?: Record<string, unknown> }, maxBytes = QAAP_HANDOFF_MAX_BODY_BYTES): Promise<Buffer> {
    const declared = Number(stream.headers?.['content-length']);
    if (Number.isFinite(declared) && declared > maxBytes) {
        stream.resume();
        return Promise.reject(new QaapHandoffError('bundle_too_large', nls.localize('theia/qaap/handoff/theHandoffBodyIsToo', 'The handoff body is too large.')));
    }
    return new Promise<Buffer>((resolve, reject) => {
        const chunks: Buffer[] = [];
        let size = 0;
        let settled = false;
        const fail = (error: Error): void => {
            if (!settled) {
                settled = true;
                reject(error);
            }
        };
        stream.on('data', (chunk: Buffer | string) => {
            if (settled) {
                return;
            }
            const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
            size += buffer.length;
            if (size > maxBytes) {
                fail(new QaapHandoffError('bundle_too_large', nls.localize('theia/qaap/handoff/theHandoffBodyIsToo', 'The handoff body is too large.')));
                stream.destroy();
                return;
            }
            chunks.push(buffer);
        });
        stream.once('end', () => {
            if (!settled) {
                settled = true;
                resolve(Buffer.concat(chunks, size));
            }
        });
        stream.once('error', error => fail(error));
        stream.once('close', () => fail(new QaapHandoffError('bundle_invalid', nls.localize('theia/qaap/handoff/theHandoffBodyWasCut', 'The handoff body was cut off.'))));
    });
}
