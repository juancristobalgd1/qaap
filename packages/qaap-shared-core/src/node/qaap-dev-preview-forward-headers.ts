// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as http from 'http';
import { BROWSER_TOKEN_COOKIE_NAME } from '@theia/core/lib/node/hosting/browser-connection-token';
import { ElectronSecurityToken } from '@theia/core/lib/electron-common/electron-token';
import { QAAP_AUTH_SESSION_COOKIE } from '@theia/qaap-adapters/lib/common/qaap-github-api-types';

/** Capability cookie for a preview; re-exported as `QAAP_PREVIEW_ACCESS_COOKIE` by the endpoint. */
export const QAAP_PREVIEW_ACCESS_COOKIE_NAME = 'qaap_preview_access';

/**
 * Cookies owned by Qaap itself. On same-origin preview routes the browser attaches them to every
 * preview request, so they must never reach the previewed dev server (arbitrary, possibly cloned
 * and untrusted code) and the dev server must never be able to overwrite them via `Set-Cookie`.
 */
export const QAAP_RESERVED_COOKIE_NAMES: ReadonlySet<string> = new Set([
    QAAP_AUTH_SESSION_COOKIE,
    QAAP_PREVIEW_ACCESS_COOKIE_NAME,
    BROWSER_TOKEN_COOKIE_NAME,
    // The desktop's Electron token: browsers send it to every `localhost` port, which includes a preview served on the desktop.
    ElectronSecurityToken,
]);

/**
 * Reserved by prefix: the connection cookie of an SSH server's backend is named `qaap-remote-<16 hex>` per connection (cookies of `localhost` are shared
 * by every port, so the name is what tells the connections apart). A preview of an app running on that server must not receive it either.
 */
export const QAAP_RESERVED_COOKIE_NAME_PREFIXES: readonly string[] = ['qaap-remote-'];

/**
 * On an isolated preview host (`<hostLabel>.<QAAP_PREVIEW_BASE_DOMAIN>`, its own origin) the browser never
 * sends or stores Qaap's own `theia-connection-token`: a cookie of that name there is the PREVIEWED app's.
 * A previewed Theia/Qaap app needs it to open its Socket.IO (its backend answers 403 without it), so on
 * isolated hosts only the session and capability cookies stay reserved.
 */
const QAAP_ISOLATED_HOST_RESERVED_COOKIE_NAMES: ReadonlySet<string> = new Set(
    [...QAAP_RESERVED_COOKIE_NAMES].filter(name => name !== BROWSER_TOKEN_COOKIE_NAME),
);

/** How the cookie filters treat a request: on an isolated preview host or a shared Qaap origin. */
export interface QaapPreviewCookieScope {
    /** The request is on an isolated preview host (its own origin, not Qaap's). */
    readonly isolatedHost?: boolean;
}

function reservedCookieNames(scope: QaapPreviewCookieScope | undefined): ReadonlySet<string> {
    return scope?.isolatedHost ? QAAP_ISOLATED_HOST_RESERVED_COOKIE_NAMES : QAAP_RESERVED_COOKIE_NAMES;
}

function isReservedCookie(name: string, scope: QaapPreviewCookieScope | undefined): boolean {
    return reservedCookieNames(scope).has(name) || QAAP_RESERVED_COOKIE_NAME_PREFIXES.some(prefix => name.startsWith(prefix));
}

/** `x-qaap-*` headers are internal control-plane / proxy markers (e.g. the tenant HMAC assertion). */
const QAAP_INTERNAL_HEADER_PREFIX = 'x-qaap-';

function cookieName(pair: string): string {
    const separator = pair.indexOf('=');
    return (separator === -1 ? pair : pair.slice(0, separator)).trim();
}

/** Removes Qaap-owned cookies from a `Cookie` request header, keeping the app's own cookies. */
export function stripQaapReservedCookies(cookieHeader: string | string[] | undefined, scope?: QaapPreviewCookieScope): string | undefined {
    if (cookieHeader === undefined) {
        return undefined;
    }
    const joined = Array.isArray(cookieHeader) ? cookieHeader.join('; ') : cookieHeader;
    const kept = joined
        .split(';')
        .map(pair => pair.trim())
        .filter(pair => pair.length > 0 && !isReservedCookie(cookieName(pair), scope));
    return kept.length > 0 ? kept.join('; ') : undefined;
}

/** Drops `Set-Cookie` entries from the previewed app that would overwrite a Qaap-owned cookie. */
export function filterQaapReservedSetCookies(setCookie: string | string[] | undefined, scope?: QaapPreviewCookieScope): string[] | undefined {
    if (setCookie === undefined) {
        return undefined;
    }
    const entries = Array.isArray(setCookie) ? setCookie : [setCookie];
    const kept = entries.filter(entry => !isReservedCookie(cookieName(entry.split(';')[0] ?? ''), scope));
    return kept.length > 0 ? kept : undefined;
}

/** Request headers to send to the previewed dev server. */
export function buildQaapPreviewUpstreamHeaders(
    incoming: http.IncomingHttpHeaders,
    host: string,
    scope?: QaapPreviewCookieScope,
): http.OutgoingHttpHeaders {
    const headers: http.OutgoingHttpHeaders = {};
    for (const [key, value] of Object.entries(incoming)) {
        const lowerKey = key.toLowerCase();
        if (value === undefined || lowerKey === 'cookie' || lowerKey.startsWith(QAAP_INTERNAL_HEADER_PREFIX)) {
            continue;
        }
        // A Qaap personal API token must never reach the previewed (user-controlled) dev server.
        if (lowerKey === 'authorization' && /^\s*Bearer\s+qaap_pat_/i.test(String(value))) {
            continue;
        }
        headers[key] = value;
    }
    const cookie = stripQaapReservedCookies(incoming.cookie, scope);
    if (cookie) {
        headers.cookie = cookie;
    }
    headers.host = host;
    return headers;
}

/** Applies {@link filterQaapReservedSetCookies} to a response header bag in place. */
export function sanitizeQaapPreviewResponseHeaders(headers: http.IncomingHttpHeaders | http.OutgoingHttpHeaders, scope?: QaapPreviewCookieScope): void {
    for (const key of Object.keys(headers)) {
        if (key.toLowerCase() !== 'set-cookie') {
            continue;
        }
        const filtered = filterQaapReservedSetCookies(headers[key] as string | string[] | undefined, scope);
        if (filtered) {
            headers[key] = filtered;
        } else {
            delete headers[key];
        }
    }
}
