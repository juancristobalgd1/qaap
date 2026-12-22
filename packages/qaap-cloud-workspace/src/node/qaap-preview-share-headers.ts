// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type * as http from 'http';
import { Transform, pipeline } from 'stream';

/**
 * Policy added to every share response. A shared page is another user's app, so it runs on an opaque
 * origin with no same-origin access, no top navigation and no escape from the sandbox. It is added next
 * to the app's own Content-Security-Policy, never in place of it.
 */
export const QAAP_PREVIEW_SHARE_SANDBOX_POLICY = 'sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads';

/** Hop-by-hop headers never cross a proxy hop (RFC 7230 section 6.1). */
const HOP_BY_HOP_HEADERS: ReadonlySet<string> = new Set([
    'connection',
    'keep-alive',
    'proxy-authenticate',
    'proxy-authorization',
    'te',
    'trailer',
    'transfer-encoding',
    'upgrade',
]);

/** Request headers that name the visitor or carry the visitor's credentials. */
const SHARE_STRIPPED_REQUEST_HEADERS: ReadonlySet<string> = new Set([
    'cookie',
    'authorization',
    'forwarded',
    'x-forwarded-for',
    'x-forwarded-host',
    'x-forwarded-proto',
    'x-forwarded-port',
    'x-forwarded-server',
    'x-real-ip',
    'x-client-ip',
    'true-client-ip',
    'cf-connecting-ip',
    'via',
]);

/** Internal Qaap and Theia markers never cross in either direction, whatever their name suffix. */
const SHARE_INTERNAL_HEADER_PREFIXES: readonly string[] = ['x-qaap-', 'x-theia-'];

/** Response headers that would store state or clear it on the main origin. */
const SHARE_STRIPPED_RESPONSE_HEADERS: ReadonlySet<string> = new Set([
    'set-cookie',
    'service-worker-allowed',
    'clear-site-data',
    // Credentials are never allowed for a share; the wildcard origin below replaces any upstream value.
    'access-control-allow-credentials',
    'access-control-allow-origin',
    // Replaced below with the share's own values, so the upstream ones never reach the visitor.
    'content-security-policy',
    'referrer-policy',
    'x-content-type-options',
    'cross-origin-opener-policy',
]);

const SHARE_CORS_ALLOW_METHODS = 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS';
const SHARE_PREFLIGHT_MAX_AGE_SECONDS = '600';

/** How much of a document is searched for the shim's insertion point; the rest streams untouched. */
export const QAAP_PREVIEW_SHARE_SHIM_SCAN_LIMIT = 64 * 1024;

const HEAD_OPEN_TAG = /<head(?:\s[^>]*)?>/i;
const HTML_OPEN_TAG = /<html(?:\s[^>]*)?>/i;
const DOCTYPE_TAG = /<!doctype[^>]*>/i;

/**
 * Storage shim for a share's opaque origin. Storage on an opaque origin throws, so apps that read it at start-up
 * crash; this gives the page an in-memory Storage (Map-backed, Proxy for property access, `in`, Object.keys) and a
 * no-op `document.cookie`. Each global is replaced only when reading it throws. Pure ASCII, no `</script`.
 */
export const QAAP_PREVIEW_SHARE_SHIM_SOURCE = `(function(){try{
function memoryStorage(){
var data=new Map();var target={};
var methods={
key:function(index){var keys=Array.from(data.keys());return index<keys.length?keys[index]:null;},
getItem:function(key){var name=String(key);return data.has(name)?data.get(name):null;},
setItem:function(key,value){data.set(String(key),String(value));},
removeItem:function(key){data.delete(String(key));},
clear:function(){data.clear();}
};
Object.keys(methods).forEach(function(name){Object.defineProperty(target,name,{value:methods[name],enumerable:false,configurable:true,writable:true});});
Object.defineProperty(target,'length',{get:function(){return data.size;},enumerable:false,configurable:true});
var own=function(p){return Object.prototype.hasOwnProperty.call(target,p);};
return new Proxy(target,{
get:function(t,p,r){if(typeof p==='string'&&!own(p)&&data.has(p)){return data.get(p);}return Reflect.get(t,p,r);},
set:function(t,p,v){if(typeof p==='string'&&!own(p)){data.set(p,String(v));}return true;},
has:function(t,p){return p in t||(typeof p==='string'&&data.has(p));},
deleteProperty:function(t,p){if(typeof p==='string'&&!own(p)){data.delete(p);}return true;},
ownKeys:function(){return Array.from(data.keys());},
getOwnPropertyDescriptor:function(t,p){if(typeof p==='string'&&!own(p)&&data.has(p)){return {value:data.get(p),writable:true,enumerable:true,configurable:true};}return Reflect.getOwnPropertyDescriptor(t,p);}
});
}
['localStorage','sessionStorage'].forEach(function(name){
var blocked;try{void window[name].length;blocked=false;}catch(e){blocked=true;}
if(blocked){var store=memoryStorage();Object.defineProperty(window,name,{configurable:true,enumerable:true,get:function(){return store;}});}
});
var cookieBlocked;try{void document.cookie;cookieBlocked=false;}catch(e){cookieBlocked=true;}
if(cookieBlocked){Object.defineProperty(document,'cookie',{configurable:true,enumerable:true,get:function(){return '';},set:function(){}});}
}catch(e){}})();`;

/** The shim as an inline script element; inserted as the first child of `<head>` (or at the first fallback point). */
export const QAAP_PREVIEW_SHARE_SHIM_TAG = `<script data-qaap-share-shim>${QAAP_PREVIEW_SHARE_SHIM_SOURCE}</script>`;

function toHeaderArray(value: string | string[] | undefined): string[] {
    if (value === undefined) {
        return [];
    }
    return Array.isArray(value) ? value : [value];
}

/** True for the Service Worker script fetch a browser makes when a page registers a worker. */
export function isQaapServiceWorkerScriptRequest(headers: http.IncomingHttpHeaders): boolean {
    const value = headers['service-worker'];
    return typeof value === 'string' && value.trim().toLowerCase() === 'script';
}

/**
 * A request for a page: a GET from navigation or a frame. Such a request asks the app for identity encoding, so the
 * HTML can be read and the shim inserted. Other requests keep their encoding.
 */
export function isQaapShareDocumentRequest(method: string | undefined, headers: http.IncomingHttpHeaders): boolean {
    if ((method ?? 'GET').toUpperCase() !== 'GET') {
        return false;
    }
    const dest = headers['sec-fetch-dest'];
    const accept = typeof headers.accept === 'string' ? headers.accept : '';
    return dest === 'document' || dest === 'iframe' || accept.includes('text/html');
}

/**
 * Request headers sent to the app of a share. The visitor's credentials, internal markers and client
 * identity are removed; everything the dev server needs for normal and upgrade requests is kept.
 * Hop-by-hop headers are dropped, so an upgrade caller must set `connection` and `upgrade` again.
 */
export function buildQaapPreviewShareRequestHeaders(incoming: http.IncomingHttpHeaders, host: string): Record<string, string | string[]> {
    const headers: Record<string, string | string[]> = {};
    for (const [key, value] of Object.entries(incoming)) {
        const name = key.toLowerCase();
        if (value === undefined || name === 'host' || HOP_BY_HOP_HEADERS.has(name)
            || SHARE_STRIPPED_REQUEST_HEADERS.has(name)
            || SHARE_INTERNAL_HEADER_PREFIXES.some(prefix => name.startsWith(prefix))) {
            continue;
        }
        headers[name] = value;
    }
    headers.host = host;
    return headers;
}

/**
 * Response headers returned to the visitor for a share, built from the app's response. Nothing that
 * stores or clears state crosses, the app's own CSP is kept with the sandbox policy added, and the
 * security headers are added when the app did not set them.
 */
export function buildQaapPreviewShareResponseHeaders(upstream: http.IncomingHttpHeaders): Record<string, string | string[]> {
    const headers: Record<string, string | string[]> = {};
    for (const [key, value] of Object.entries(upstream)) {
        const name = key.toLowerCase();
        if (value === undefined || HOP_BY_HOP_HEADERS.has(name) || SHARE_STRIPPED_RESPONSE_HEADERS.has(name)
            || SHARE_INTERNAL_HEADER_PREFIXES.some(prefix => name.startsWith(prefix))) {
            continue;
        }
        headers[name] = value;
    }
    headers['access-control-allow-origin'] = '*';
    headers['content-security-policy'] = [...toHeaderArray(upstream['content-security-policy']), QAAP_PREVIEW_SHARE_SANDBOX_POLICY];
    headers['referrer-policy'] = upstream['referrer-policy'] ?? 'no-referrer';
    headers['x-content-type-options'] = upstream['x-content-type-options'] ?? 'nosniff';
    headers['cross-origin-opener-policy'] = 'same-origin';
    return headers;
}

/**
 * Headers of the 101 answer to a share's WebSocket handshake. `Connection` and `Upgrade` are hop-by-hop, so the filter
 * above drops them; this hop must state them again or browsers (and the outer proxy) reject the handshake.
 */
export function buildQaapPreviewShareUpgradeResponseHeaders(upstream: http.IncomingHttpHeaders): Record<string, string | string[]> {
    return {
        ...buildQaapPreviewShareResponseHeaders(upstream),
        connection: 'Upgrade',
        upgrade: typeof upstream.upgrade === 'string' ? upstream.upgrade : 'websocket',
    };
}

/**
 * True when the app's own CSP lets an inline script run in the page. A policy with a script source list that has no
 * `'unsafe-inline'`, or that has a nonce or hash (which switches `'unsafe-inline'` off), blocks the shim, so such a page
 * is served unchanged.
 */
export function qaapShareCspAllowsInlineScript(csp: string | string[] | undefined): boolean {
    for (const policy of toHeaderArray(csp)) {
        const directives = new Map<string, string[]>();
        for (const part of policy.split(';')) {
            const [name, ...sources] = part.trim().split(/\s+/);
            if (name && !directives.has(name.toLowerCase())) {
                directives.set(name.toLowerCase(), sources);
            }
        }
        const sources = directives.get('script-src') ?? directives.get('default-src');
        if (sources === undefined) {
            continue;
        }
        if (!sources.includes("'unsafe-inline'") || sources.some(source => /^'(nonce-|sha(256|384|512)-)/i.test(source))) {
            return false;
        }
    }
    return true;
}

/**
 * Byte offset just after the `<head>` open tag, else after `<html>`, else after the doctype, searched in the first
 * 64 KB. Latin-1 decoding maps each byte to one character, so the offset is a byte offset whatever the page encoding.
 */
export function findQaapShareShimOffset(bytes: Buffer): number | undefined {
    const scan = bytes.subarray(0, QAAP_PREVIEW_SHARE_SHIM_SCAN_LIMIT).toString('latin1');
    for (const pattern of [HEAD_OPEN_TAG, HTML_OPEN_TAG, DOCTYPE_TAG]) {
        const match = pattern.exec(scan);
        if (match) {
            return match.index + match[0].length;
        }
    }
    return undefined;
}

/**
 * Streams a document through unchanged except for the shim. Bytes are held only until the insertion point is found
 * or 64 KB have arrived; a document with no insertion point is passed through byte for byte.
 */
export function createQaapPreviewShareShimStream(): Transform {
    let held: Buffer[] = [];
    let heldLength = 0;
    let settled = false;
    return new Transform({
        transform(chunk: Buffer, _encoding, callback): void {
            if (settled) {
                callback(null, chunk);
                return;
            }
            held.push(chunk);
            heldLength += chunk.length;
            const bytes = Buffer.concat(held);
            const offset = findQaapShareShimOffset(bytes);
            if (offset !== undefined) {
                settled = true;
                held = [];
                callback(null, Buffer.concat([bytes.subarray(0, offset), Buffer.from(QAAP_PREVIEW_SHARE_SHIM_TAG, 'utf8'), bytes.subarray(offset)]));
                return;
            }
            if (heldLength >= QAAP_PREVIEW_SHARE_SHIM_SCAN_LIMIT) {
                settled = true;
                held = [];
                callback(null, bytes);
                return;
            }
            callback();
        },
        flush(callback): void {
            if (settled || held.length === 0) {
                callback();
                return;
            }
            callback(null, Buffer.concat(held));
        },
    });
}

/** Whether a document response of this request gets the shim (its page is read, not forwarded as bytes). */
export function isQaapShareShimCandidate(
    requestMethod: string | undefined,
    requestHeaders: http.IncomingHttpHeaders,
    status: number,
    responseHeaders: http.IncomingHttpHeaders,
): boolean {
    if (!isQaapShareDocumentRequest(requestMethod, requestHeaders) || status !== 200 || requestHeaders.range !== undefined) {
        return false;
    }
    const contentType = typeof responseHeaders['content-type'] === 'string' ? responseHeaders['content-type'] : '';
    const encoding = responseHeaders['content-encoding'];
    const identity = encoding === undefined || (typeof encoding === 'string' && encoding.trim().toLowerCase() === 'identity');
    return /^text\/html\b/i.test(contentType) && identity && qaapShareCspAllowsInlineScript(responseHeaders['content-security-policy']);
}

/**
 * Writes an app response to the visitor for a share and streams its body. Document responses that can take the shim
 * drop their `Content-Length` and `ETag` (the body changes) and stream through the shim; all others stream unchanged.
 */
export function writeQaapPreviewShareResponse(
    upstream: http.IncomingMessage,
    res: http.ServerResponse,
    requestMethod: string | undefined,
    requestHeaders: http.IncomingHttpHeaders,
): void {
    const status = upstream.statusCode ?? 502;
    const headers = buildQaapPreviewShareResponseHeaders(upstream.headers);
    if (!isQaapShareShimCandidate(requestMethod, requestHeaders, status, upstream.headers)) {
        res.writeHead(status, headers);
        upstream.pipe(res);
        return;
    }
    delete headers['content-length'];
    delete headers.etag;
    res.writeHead(status, headers);
    pipeline(upstream, createQaapPreviewShareShimStream(), res, () => undefined);
}

/**
 * Sets the share headers on a response this proxy writes itself (refusals, 404, failure page). Called
 * before anything else so every path, errors and redirects included, carries them.
 */
export function applyQaapPreviewShareBaseHeaders(res: http.ServerResponse): void {
    res.setHeader('Content-Security-Policy', QAAP_PREVIEW_SHARE_SANDBOX_POLICY);
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
}

/** Answers a CORS preflight for a share without contacting the app; the share token is the only access right. */
export function answerQaapPreviewSharePreflight(req: http.IncomingMessage, res: http.ServerResponse): void {
    const requested = req.headers['access-control-request-headers'];
    res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': SHARE_CORS_ALLOW_METHODS,
        'Access-Control-Allow-Headers': typeof requested === 'string' && requested.length > 0 ? requested : '*',
        'Access-Control-Max-Age': SHARE_PREFLIGHT_MAX_AGE_SECONDS,
    });
    res.end();
}

/** Refuses a Service Worker registration from a share: a worker would outlive the share and control the main origin. */
export function refuseQaapServiceWorkerRequest(res: http.ServerResponse): void {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Service workers are not served from preview shares.');
}
