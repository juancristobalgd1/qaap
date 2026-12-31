// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as http from 'http';
import { QaapTenantBusyProbe, QAAP_TENANT_BUSY_PROBE_HEADER } from './qaap-tenant-busy-probe';

/** Where a tenant backend listens, for {@link QaapTenantBackendChannel}. */
export interface QaapTenantBackendAddress {
    readonly host: string;
    readonly port: number;
    readonly tenantLogin: string;
}

/** The raw answer to a health request. */
export interface QaapTenantBackendHealthAnswer {
    readonly statusCode?: number;
    readonly body: string;
    readonly setCookie?: string[];
}

/** What one health request says about a tenant backend. */
export interface QaapTenantBackendHealth {
    readonly ready: boolean;
    /** The internal connection token, present whenever the backend sent one (also while it is not ready). */
    readonly connectionToken?: string;
    readonly build?: string;
    /** Why it is not ready. */
    readonly failure?: string;
}

/**
 * The requests the control plane itself sends to a tenant backend and how it reads the answers. Part of the
 * fingerprint of qaap-tenant-backend-contract.ts: a backend of another release has to understand them.
 */
export namespace QaapTenantBackendChannel {

    /** One liveness request, for {@link parseHealth}. Rejects when the backend does not answer within `timeoutMs`. */
    export function requestHealth(target: QaapTenantBackendAddress, connectionToken: string | undefined, timeoutMs = 2_000): Promise<QaapTenantBackendHealthAnswer> {
        return new Promise((resolve, reject) => {
            const request = http.get({
                host: target.host,
                port: target.port,
                // Liveness only: a storage problem must not keep the tenant from waking up.
                path: '/qaap/api/health?probe=liveness',
                timeout: timeoutMs,
                headers: connectionToken ? { cookie: connectionCookie(connectionToken) } : undefined,
            }, response => {
                let body = '';
                response.setEncoding('utf8');
                response.on('data', chunk => body += chunk);
                response.on('error', reject);
                response.on('end', () => resolve({ statusCode: response.statusCode, body, setCookie: response.headers['set-cookie'] }));
            });
            request.on('timeout', () => request.destroy(new Error('tenant backend health timeout')));
            request.on('error', reject);
        });
    }

    export function parseHealth({ statusCode, body, setCookie }: QaapTenantBackendHealthAnswer): QaapTenantBackendHealth {
        const connectionToken = readConnectionToken(setCookie);
        if (statusCode !== 200) {
            return { ready: false, connectionToken, failure: `HTTP ${statusCode}` };
        }
        let payload: { ready?: boolean; build?: unknown };
        try {
            payload = JSON.parse(body);
        } catch (error) {
            return { ready: false, connectionToken, failure: error instanceof Error ? error.message : String(error) };
        }
        if (payload.ready !== true) {
            return { ready: false, connectionToken, failure: `health.ready=${String(payload.ready)}` };
        }
        const build = typeof payload.build === 'string' ? payload.build.trim() : '';
        return { ready: true, connectionToken, ...(build ? { build } : {}) };
    }

    function readConnectionToken(setCookie: readonly string[] | undefined): string | undefined {
        for (const header of setCookie ?? []) {
            const match = /^theia-connection-token=([^;]+)/.exec(header);
            if (match?.[1]) {
                return decodeURIComponent(match[1]);
            }
        }
        return undefined;
    }

    function connectionCookie(token: string): string {
        return `theia-connection-token=${encodeURIComponent(token)}`;
    }

    /** GET a tenant runtime path with the tenant-scoped signed probe; `undefined` on any failure or non-200. */
    export function getSignedJson(
        target: QaapTenantBackendAddress, secret: string, connectionToken: string | undefined, requestPath: string, timeoutMs: number,
    ): Promise<unknown> {
        let probe: string;
        try {
            probe = QaapTenantBusyProbe.create(target.tenantLogin, secret);
        } catch {
            return Promise.resolve(undefined);
        }
        return new Promise(resolve => {
            const request = http.get({
                host: target.host,
                port: target.port,
                path: requestPath,
                timeout: timeoutMs,
                headers: {
                    [QAAP_TENANT_BUSY_PROBE_HEADER]: probe,
                    ...(connectionToken ? { cookie: connectionCookie(connectionToken) } : {}),
                },
            }, response => {
                let body = '';
                response.setEncoding('utf8');
                response.on('data', chunk => body += chunk);
                response.on('end', () => {
                    if (response.statusCode !== 200) {
                        resolve(undefined);
                        return;
                    }
                    try {
                        resolve(JSON.parse(body));
                    } catch {
                        resolve(undefined);
                    }
                });
            });
            request.on('timeout', () => request.destroy(new Error('tenant signed request timeout')));
            request.on('error', () => resolve(undefined));
        });
    }
}
