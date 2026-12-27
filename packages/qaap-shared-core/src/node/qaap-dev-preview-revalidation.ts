// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * HTTP revalidation for the dev preview proxy: the browser may STORE a module, style, image or font
 * of the previewed app, but has to ask again before every reuse, and gets a 304 only when the dev
 * server that listens now says the content is unchanged. Nothing is ever served fresh from cache:
 * an agent edit, another branch or another project on the same port all show on the next load, so
 * upstream `immutable` / `max-age` are deliberately not kept (`/qaap-dev/<port>/` URLs are shared
 * by whatever project runs on that port).
 *
 * Back/forward navigation is the one load where browsers reuse stored responses without asking;
 * the injected preview diagnostics script reloads a document reached that way.
 *
 * Only ETags count. `Last-Modified` answers "not modified" for any file OLDER than the cached one,
 * which is what switching to another project or branch can produce.
 */

import { randomBytes } from 'crypto';
import type * as http from 'http';

/** Cache policy of a stored preview response: this browser only, revalidated on every use. */
export const QAAP_PREVIEW_REVALIDATE_CACHE_CONTROL = 'private, no-cache';

/**
 * Appended to every ETag the proxy lets the browser store. The stored body is the upstream one as
 * this process rewrote it, so a new backend (a deploy with other rewrite rules, another tenant's
 * backend) must not confirm it: its tag differs and the request goes upstream without a validator.
 */
const ETAG_SUFFIX = `-qaap-${randomBytes(6).toString('hex')}`;

const ENTITY_TAG_PATTERN = /(?:W\/)?"[^"]*"/g;

/** Static sub-resources only: documents are injected into, and API answers keep their own semantics. */
const REVALIDATABLE_TYPE_PATTERN = /^\s*(?:(?:text|application)\/(?:x-)?javascript|text\/css|image\/|font\/|application\/(?:wasm|font-))/i;

/**
 * Replaces the request's conditional headers with the only one the dev server may answer: the tags
 * this process handed out, without their suffix. Returns whether one is being forwarded.
 */
export function applyQaapPreviewRequestConditionals(method: string | undefined, headers: http.OutgoingHttpHeaders): boolean {
    const received = String(headers['if-none-match'] ?? '');
    delete headers['if-none-match'];
    delete headers['if-modified-since'];
    if ((method !== 'GET' && method !== 'HEAD') || headers.range !== undefined) {
        return false;
    }
    const receivedTags: readonly string[] = received.match(ENTITY_TAG_PATTERN) ?? [];
    const tags = receivedTags
        .filter(tag => tag.endsWith(`${ETAG_SUFFIX}"`))
        .map(tag => `${tag.slice(0, -(ETAG_SUFFIX.length + 1))}"`);
    if (tags.length === 0) {
        return false;
    }
    headers['if-none-match'] = tags.join(', ');
    return true;
}

/**
 * Turns a dev server answer into a storable, always-revalidated one when that is safe. Returns
 * false when the response is not eligible and must keep the no-store policy.
 */
export function applyQaapPreviewRevalidation(
    method: string | undefined,
    statusCode: number,
    upstream: http.IncomingHttpHeaders,
    responseHeaders: http.OutgoingHttpHeaders,
    forwardedConditional: boolean,
): boolean {
    const etag = upstream.etag;
    if (/\bno-store\b/i.test(upstream['cache-control'] ?? '')) {
        // Also on a 304: the server no longer wants what the browser stored earlier to be kept.
        return false;
    }
    if (statusCode === 304) {
        // Only answers to a validator we forwarded. The 304 headers update the stored response, so
        // they carry the same policy and tag as the 200 did.
        if (!forwardedConditional) {
            return false;
        }
    } else if (statusCode !== 200 || (method !== 'GET' && method !== 'HEAD')
        || !etag || !REVALIDATABLE_TYPE_PATTERN.test(upstream['content-type'] ?? '')) {
        return false;
    }
    if (etag) {
        if (!/^(?:W\/)?"[^"]*"$/.test(etag)) {
            return false;
        }
        responseHeaders.etag = `${etag.slice(0, -1)}${ETAG_SUFFIX}"`;
    }
    responseHeaders['cache-control'] = QAAP_PREVIEW_REVALIDATE_CACHE_CONTROL;
    delete responseHeaders.pragma;
    delete responseHeaders.expires;
    return true;
}
