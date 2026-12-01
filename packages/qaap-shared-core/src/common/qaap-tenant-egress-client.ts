// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { QaapUserFacingErrors } from '@theia/qaap-adapters/lib/common/qaap-user-facing-error';

/**
 * Control-plane API for the signed-in user's own egress allowlist (`GET` lists, `POST` adds,
 * `DELETE ?host=` removes). It is served by the control plane only, from the browser session: the tenant
 * backend can neither call it nor be proxied to it, so a workspace can never widen its own egress.
 */
export const QAAP_TENANT_EGRESS_HOSTS_PATH = '/qaap/api/tenant/egress/hosts';

/** At most this many extra hosts per tenant. */
export const QAAP_TENANT_EGRESS_MAX_HOSTS = 32;

/** Why a host was added; free of any meaning for enforcement, only shown to the user. */
export type QaapTenantEgressHostSource = string;

export interface QaapTenantEgressHost {
    /** Lower-case ASCII (punycode) host name, exact match only. */
    readonly host: string;
    readonly source: QaapTenantEgressHostSource;
    /** ISO timestamp. */
    readonly createdAt: string;
}

/** Outcome of a change for the tenant's running proxy. */
export interface QaapTenantEgressReloadResult {
    /** The running proxy re-read the list. */
    readonly reloaded: boolean;
    /**
     * A running proxy could not be told: it keeps the previous list until it restarts. After a removal this
     * means the host may still be reachable for now, which the UI must say.
     */
    readonly reloadFailed: boolean;
}

export interface QaapTenantEgressRemoval extends QaapTenantEgressReloadResult {
    readonly host: string;
    /** `false` when the host was not in the list (removal is idempotent). */
    readonly removed: boolean;
}

export interface QaapTenantEgressHostList {
    readonly hosts: readonly QaapTenantEgressHost[];
    readonly max: number;
}

/**
 * Typed client for {@link QAAP_TENANT_EGRESS_HOSTS_PATH}. Every method throws a
 * `QaapUserFacingError` carrying the server's message when the request is refused (invalid host,
 * limit reached, signed out).
 */
export class QaapTenantEgressClient {

    async list(): Promise<QaapTenantEgressHostList> {
        const response = await fetch(QAAP_TENANT_EGRESS_HOSTS_PATH, { credentials: 'include', headers: { Accept: 'application/json' } });
        if (!response.ok) {
            throw await QaapUserFacingErrors.fromResponse(response);
        }
        return await response.json() as QaapTenantEgressHostList;
    }

    /** Allows the user's workspace to reach `host` (exact host name). Idempotent. */
    async add(host: string, source?: QaapTenantEgressHostSource): Promise<QaapTenantEgressHost & QaapTenantEgressReloadResult> {
        const response = await fetch(QAAP_TENANT_EGRESS_HOSTS_PATH, {
            method: 'POST',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify(source === undefined ? { host } : { host, source }),
        });
        if (!response.ok) {
            throw await QaapUserFacingErrors.fromResponse(response);
        }
        return await response.json() as QaapTenantEgressHost & QaapTenantEgressReloadResult;
    }

    /** Stops allowing `host`. Idempotent. Check `reloadFailed` before telling the user the host is blocked. */
    async remove(host: string): Promise<QaapTenantEgressRemoval> {
        const response = await fetch(`${QAAP_TENANT_EGRESS_HOSTS_PATH}?host=${encodeURIComponent(host)}`, {
            method: 'DELETE',
            credentials: 'include',
            headers: { Accept: 'application/json' },
        });
        if (!response.ok) {
            throw await QaapUserFacingErrors.fromResponse(response);
        }
        return await response.json() as QaapTenantEgressRemoval;
    }
}
