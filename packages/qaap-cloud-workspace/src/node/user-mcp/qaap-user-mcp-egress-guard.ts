// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { QaapTenantEgressHostValidator } from '../qaap-tenant-egress-host-validator';

/** Same shape as the MCP SDK's `FetchLike`, declared here so this module does not depend on the SDK. */
export type QaapUserMcpFetch = (url: string | URL, init?: RequestInit) => Promise<Response>;

/** Raised instead of a network call when the URL is not one a user MCP server may reach. */
export class QaapUserMcpUnsafeUrlError extends Error {
    constructor(readonly reason: string) {
        super(`Blocked request to a user MCP endpoint: ${reason}`);
        this.name = 'QaapUserMcpUnsafeUrlError';
    }
}

/**
 * The tenant's egress proxy answered `403` to the `CONNECT` for `host`: the host is not on the allowlist.
 * Carries only the host, never the URL (paths and queries can hold credentials).
 */
export class QaapUserMcpEgressBlockedError extends Error {
    constructor(readonly host: string) {
        super(`The workspace's egress proxy does not allow ${host}`);
        this.name = 'QaapUserMcpEgressBlockedError';
    }
}

export interface QaapUserMcpEgressGuardOptions {
    /**
     * Strict mode (hosted and per-tenant backends): `https` only and only public host names, so a malicious
     * server or authorization server cannot aim the backend at loopback, a private network, an address
     * literal or one of our own hosts, whatever its discovery documents say. Non-strict (local development)
     * accepts any `http(s)` URL without embedded credentials.
     */
    readonly strict: boolean;
    /** The network call, `globalThis.fetch` unless a test replaces it. */
    readonly fetch?: QaapUserMcpFetch;
    readonly validator?: QaapTenantEgressHostValidator;
    /** Redirects followed per request, each one validated again. Default 3. */
    readonly maxRedirects?: number;
}

/**
 * Every network request of the user MCP gateway (the MCP session, the OAuth discovery documents, dynamic
 * client registration, the token and refresh calls) goes through here:
 * - the URL is checked before the call, and so is every redirect target (`redirect: 'manual'` plus an own
 *   loop: `fetch` would follow a redirect to an internal host on its own);
 * - a `403` to the proxy's `CONNECT` becomes {@link QaapUserMcpEgressBlockedError} naming the host.
 *
 * The egress proxy remains the enforcement point (it denies private destinations and unlisted hosts); this is
 * the second line and the one that explains the failure.
 */
export class QaapUserMcpEgressGuard {

    protected readonly strict: boolean;
    protected readonly network: QaapUserMcpFetch;
    protected readonly validator: QaapTenantEgressHostValidator;
    protected readonly maxRedirects: number;

    constructor(options: QaapUserMcpEgressGuardOptions) {
        this.strict = options.strict;
        this.network = options.fetch ?? ((url, init) => fetch(url, init));
        this.validator = options.validator ?? new QaapTenantEgressHostValidator();
        this.maxRedirects = options.maxRedirects ?? 3;
    }

    /** The `fetch` to hand to the SDK transports. Arrow property so it can be passed around unbound. */
    readonly fetch: QaapUserMcpFetch = async (url, init) => {
        let target = this.assertAllowed(url);
        let request: RequestInit = { ...init, redirect: 'manual' };
        for (let hop = 0; ; hop++) {
            let response: Response;
            try {
                response = await this.network(target, request);
            } catch (error) {
                if (QaapUserMcpEgressGuard.isProxyDenial(error)) {
                    throw new QaapUserMcpEgressBlockedError(target.hostname);
                }
                throw error;
            }
            const location = response.status >= 300 && response.status < 400 ? response.headers.get('location') : null;
            if (!location) {
                return response;
            }
            if (hop >= this.maxRedirects) {
                throw new QaapUserMcpUnsafeUrlError('too many redirects');
            }
            // The redirect body is never read: release the socket.
            void response.body?.cancel().catch(() => undefined);
            const next = this.assertAllowed(new URL(location, target));
            request = this.redirectedRequest(request, response.status);
            if (next.origin !== target.origin) {
                request = this.crossOriginRequest(request);
            }
            target = next;
        }
    };

    /** Throws {@link QaapUserMcpUnsafeUrlError} unless `url` is acceptable; returns it parsed. */
    assertAllowed(url: string | URL): URL {
        let parsed: URL;
        try {
            parsed = typeof url === 'string' ? new URL(url) : new URL(url.href);
        } catch {
            throw new QaapUserMcpUnsafeUrlError('the URL is not valid');
        }
        if (parsed.username || parsed.password) {
            throw new QaapUserMcpUnsafeUrlError('the URL contains credentials');
        }
        if (this.strict) {
            if (parsed.protocol !== 'https:') {
                throw new QaapUserMcpUnsafeUrlError('only https is allowed');
            }
            const verdict = this.validator.validate(parsed.hostname);
            if (!verdict.ok) {
                throw new QaapUserMcpUnsafeUrlError(`the host is not allowed (${verdict.code})`);
            }
        } else if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
            throw new QaapUserMcpUnsafeUrlError('only http(s) is allowed');
        }
        return parsed;
    }

    /**
     * What may follow a redirect to ANOTHER origin. Stricter than `fetch`, which only drops `Authorization` and
     * cookies: the user's own headers (`X-API-Key`, `Private-Token`, ...) are credentials of the first origin
     * too, and a request body (a refresh token, a code verifier, a client secret) must never be replayed to a
     * host that the first server chose. So only a body-less request goes on, carrying a short list of neutral headers.
     */
    protected crossOriginRequest(request: RequestInit): RequestInit {
        if (request.body !== undefined && request.body !== null) {
            throw new QaapUserMcpUnsafeUrlError('a request with a body was redirected to another origin');
        }
        const neutral = new Headers();
        const original = new Headers(request.headers);
        for (const name of ['accept', 'accept-language', 'user-agent', 'mcp-protocol-version']) {
            const value = original.get(name);
            if (value !== null) {
                neutral.set(name, value);
            }
        }
        return { ...request, headers: neutral };
    }

    /** Method and body of the request that follows a redirect, as `fetch` itself would choose them. */
    protected redirectedRequest(request: RequestInit, status: number): RequestInit {
        const method = (request.method ?? 'GET').toUpperCase();
        if (status === 307 || status === 308 || method === 'GET' || method === 'HEAD') {
            return request;
        }
        const { body: _body, ...rest } = request;
        const headers = new Headers(request.headers);
        headers.delete('content-type');
        headers.delete('content-length');
        return { ...rest, method: 'GET', headers };
    }

    /**
     * Whether `error` is Node's report of a proxy that refused the tunnel with `403`. `fetch` wraps it:
     * `TypeError: fetch failed` → `cause: Request was cancelled` → `cause: AbortError: Proxy response (403) !== 200
     * when HTTP Tunneling`. Looked up through the cause chain; Squid's own `ERR_ACCESS_DENIED` text counts too.
     */
    static isProxyDenial(error: unknown): boolean {
        for (let current: unknown = error, depth = 0; current && depth < 8; depth++) {
            const message = current instanceof Error ? current.message : typeof current === 'string' ? current : '';
            if (/Proxy response \(403\)/i.test(message) || /ERR_ACCESS_DENIED/.test(message)) {
                return true;
            }
            current = (current as { cause?: unknown }).cause;
        }
        return false;
    }
}

/**
 * Runs identical concurrent OAuth refresh calls once. Refresh tokens rotate: two simultaneous refreshes with
 * the same token make the second fail with `invalid_grant`, and the SDK reacts to that by deleting the stored
 * tokens, which signs the user out. Tool calls on one connection can hit an expired token together, so the
 * refresh request (`grant_type=refresh_token`) of one server is shared: every caller gets its own copy of the
 * single response. A successful response is kept for a few seconds for a caller that read the old token just
 * before the first refresh saved the new one.
 */
export class QaapUserMcpRefreshSingleFlight {

    protected readonly flights = new Map<string, Promise<Response>>();

    constructor(
        protected readonly network: QaapUserMcpFetch,
        protected readonly graceMs = 5_000,
    ) { }

    readonly fetch: QaapUserMcpFetch = async (url, init) => {
        const refreshToken = QaapUserMcpRefreshSingleFlight.refreshTokenOf(init);
        if (refreshToken === undefined) {
            return this.network(url, init);
        }
        const key = `${String(url)}\n${refreshToken}`;
        let flight = this.flights.get(key);
        if (!flight) {
            flight = this.network(url, init);
            this.flights.set(key, flight);
            const forget = (): void => {
                if (this.flights.get(key) === flight) {
                    this.flights.delete(key);
                }
            };
            flight.then(response => {
                if (response.ok) {
                    setTimeout(forget, this.graceMs).unref();
                } else {
                    forget();
                }
            }, forget);
        }
        return (await flight).clone();
    };

    /** The refresh token of a `grant_type=refresh_token` POST, or `undefined` for any other request. */
    protected static refreshTokenOf(init: RequestInit | undefined): string | undefined {
        if ((init?.method ?? 'GET').toUpperCase() !== 'POST') {
            return undefined;
        }
        const body = init?.body;
        let params: URLSearchParams | undefined;
        if (body instanceof URLSearchParams) {
            params = body;
        } else if (typeof body === 'string' && body.includes('grant_type=')) {
            params = new URLSearchParams(body);
        }
        return params?.get('grant_type') === 'refresh_token' ? params.get('refresh_token') ?? undefined : undefined;
    }
}
