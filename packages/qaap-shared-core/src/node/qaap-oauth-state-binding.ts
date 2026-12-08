// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as crypto from 'crypto';

/**
 * Binds a GitHub OAuth `state` to the browser that started the sign-in (login CSRF): `/qaap/oauth/github/start` sets
 * an HttpOnly, SameSite=Lax cookie holding the SHA-256 of the state, and the callback accepts the state only from a
 * browser presenting the matching cookie. Without it, an attacker could finish their own sign-in in the victim's browser
 * (sending them a callback URL with the attacker's code and state) and so sign them into the attacker's account.
 *
 * Over https the cookie is `__Host-qaap_oauth` (Secure, `Path=/`, no Domain: it cannot be set by a sibling subdomain);
 * over plain http (local development) it is `qaap_oauth_state`, scoped to the OAuth paths.
 */
export namespace QaapOAuthStateBinding {

    export const SECURE_COOKIE_NAME = '__Host-qaap_oauth';
    export const INSECURE_COOKIE_NAME = 'qaap_oauth_state';
    /** As long as a state may live (see `OAUTH_STATE_MAX_AGE_MS` of the session store) and a little more. */
    export const MAX_AGE_SECONDS = 15 * 60;

    export function cookieName(secure: boolean): string {
        return secure ? SECURE_COOKIE_NAME : INSECURE_COOKIE_NAME;
    }

    export function digest(state: string): string {
        return crypto.createHash('sha256').update(state).digest('hex');
    }

    export function setCookie(state: string, secure: boolean): string {
        return `${cookieName(secure)}=${digest(state)}; ${attributes(secure)}; Max-Age=${MAX_AGE_SECONDS}`;
    }

    export function clearCookie(secure: boolean): string {
        return `${cookieName(secure)}=; ${attributes(secure)}; Max-Age=0`;
    }

    /** Constant-time check that the request's binding cookie matches `state`. */
    export function matches(cookieHeader: string | string[] | undefined, state: string | undefined, secure: boolean): boolean {
        if (!state) {
            return false;
        }
        const presented = readCookie(cookieHeader, cookieName(secure));
        if (!presented || !/^[0-9a-f]{64}$/.test(presented)) {
            return false;
        }
        return crypto.timingSafeEqual(Buffer.from(presented, 'utf8'), Buffer.from(digest(state), 'utf8'));
    }

    function attributes(secure: boolean): string {
        return secure ? 'Path=/; HttpOnly; Secure; SameSite=Lax' : 'Path=/qaap/oauth; HttpOnly; SameSite=Lax';
    }

    function readCookie(cookieHeader: string | string[] | undefined, name: string): string | undefined {
        const header = Array.isArray(cookieHeader) ? cookieHeader.join('; ') : cookieHeader ?? '';
        for (const part of header.split(';')) {
            const trimmed = part.trim();
            const eq = trimmed.indexOf('=');
            if (eq > 0 && trimmed.slice(0, eq) === name) {
                return trimmed.slice(eq + 1);
            }
        }
        return undefined;
    }
}
