// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import {
    QAAP_HANDOFF_LINK_PATH,
    QAAP_HANDOFF_LINK_START_PATH,
    QAAP_HANDOFF_LINK_TOKEN_PATH,
    QAAP_HANDOFF_WHOAMI_PATH,
    type QaapHandoffLinkStartResponse,
    type QaapHandoffLinkTokenError,
    type QaapHandoffLinkTokenResponse,
    type QaapHandoffWhoamiResponse,
} from './qaap-cloud-handoff-protocol';

export type QaapCloudHandoffFetch = (input: string, init?: RequestInit) => Promise<Response>;

export type QaapCloudHandoffTokenPoll =
    | { readonly kind: 'token'; readonly token: QaapHandoffLinkTokenResponse }
    | { readonly kind: 'error'; readonly error: QaapHandoffLinkTokenError };

/** A call to the cloud that failed for a reason other than an RFC 8628 answer (network, 404 flag off, 5xx). */
export class QaapCloudHandoffRequestError extends Error {
    constructor(message: string, readonly status?: number) {
        super(message);
        this.name = 'QaapCloudHandoffRequestError';
    }
}

const TOKEN_ERRORS: ReadonlySet<string> = new Set(['authorization_pending', 'slow_down', 'expired_token', 'access_denied']);

/**
 * HTTP client of the cloud link endpoints, used by the desktop's Electron main process (Node `fetch`, no CORS).
 * Never logs a device code or a token.
 */
export class QaapCloudHandoffClient {

    constructor(
        protected readonly cloudUrl: string,
        protected readonly fetchImpl: QaapCloudHandoffFetch = (input, init) => fetch(input, init),
        protected readonly timeoutMs = 15_000,
    ) { }

    async start(deviceName: string): Promise<QaapHandoffLinkStartResponse> {
        const response = await this.request(QAAP_HANDOFF_LINK_START_PATH, { method: 'POST', body: JSON.stringify({ deviceName }) });
        const body = await this.readJson(response);
        if (!response.ok || !isStartResponse(body)) {
            throw new QaapCloudHandoffRequestError(`Link start failed (${response.status})`, response.status);
        }
        return body;
    }

    async pollToken(deviceCode: string): Promise<QaapCloudHandoffTokenPoll> {
        const response = await this.request(QAAP_HANDOFF_LINK_TOKEN_PATH, { method: 'POST', body: JSON.stringify({ deviceCode }) });
        const body = await this.readJson(response) as Partial<QaapHandoffLinkTokenResponse & { error: string }> | undefined;
        if (response.status === 400 && typeof body?.error === 'string' && TOKEN_ERRORS.has(body.error)) {
            return { kind: 'error', error: body.error as QaapHandoffLinkTokenError };
        }
        if (response.ok && typeof body?.accessToken === 'string' && typeof body.login === 'string') {
            return {
                kind: 'token',
                token: { accessToken: body.accessToken, tokenType: 'Bearer', login: body.login, deviceName: typeof body.deviceName === 'string' ? body.deviceName : '' },
            };
        }
        throw new QaapCloudHandoffRequestError(`Link token poll failed (${response.status})`, response.status);
    }

    /** `undefined` when the cloud no longer accepts the token (401): the link was revoked there. */
    async whoami(token: string): Promise<QaapHandoffWhoamiResponse | undefined> {
        const response = await this.request(QAAP_HANDOFF_WHOAMI_PATH, { method: 'GET', headers: { authorization: `Bearer ${token}` } });
        if (response.status === 401) {
            return undefined;
        }
        const body = await this.readJson(response) as Partial<QaapHandoffWhoamiResponse> | undefined;
        if (!response.ok || typeof body?.login !== 'string') {
            throw new QaapCloudHandoffRequestError(`Link check failed (${response.status})`, response.status);
        }
        return { login: body.login, deviceName: typeof body.deviceName === 'string' ? body.deviceName : '', deviceId: typeof body.deviceId === 'string' ? body.deviceId : '' };
    }

    /** Revokes the link the token belongs to. A token the cloud no longer knows counts as revoked. */
    async revoke(token: string): Promise<void> {
        const response = await this.request(QAAP_HANDOFF_LINK_PATH, { method: 'DELETE', headers: { authorization: `Bearer ${token}` } });
        if (!response.ok && response.status !== 401) {
            throw new QaapCloudHandoffRequestError(`Link revoke failed (${response.status})`, response.status);
        }
    }

    protected async request(path: string, init: RequestInit): Promise<Response> {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), this.timeoutMs);
        try {
            return await this.fetchImpl(`${this.cloudUrl}${path}`, {
                ...init,
                headers: { accept: 'application/json', 'content-type': 'application/json', ...(init.headers as Record<string, string> | undefined) },
                redirect: 'error',
                signal: controller.signal,
            });
        } catch (error) {
            throw new QaapCloudHandoffRequestError(error instanceof Error && error.name === 'AbortError' ? 'Qaaq cloud did not answer in time' : 'Could not reach Qaaq cloud');
        } finally {
            clearTimeout(timer);
        }
    }

    protected async readJson(response: Response): Promise<unknown> {
        try {
            return await response.json();
        } catch {
            return undefined;
        }
    }
}

function isStartResponse(body: unknown): body is QaapHandoffLinkStartResponse {
    const value = body as Partial<QaapHandoffLinkStartResponse> | undefined;
    return typeof value?.deviceCode === 'string' && typeof value.userCode === 'string'
        && typeof value.verificationUri === 'string' && typeof value.verificationUriComplete === 'string'
        && typeof value.expiresIn === 'number' && typeof value.interval === 'number';
}
