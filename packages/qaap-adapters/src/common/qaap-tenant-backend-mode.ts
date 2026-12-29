// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/** Header added only by the authenticated control-plane → tenant-backend proxy. */
export const QAAP_TENANT_BACKEND_ASSERTION_HEADER = 'x-qaap-tenant-assertion';
export const QAAP_TENANT_BACKEND_MODE_ENV = 'QAAP_TENANT_BACKEND_MODE';
export const QAAP_TENANT_BACKEND_SECRET_ENV = 'QAAP_TENANT_BACKEND_SECRET';
export const QAAP_TENANT_LOGIN_ENV = 'QAAP_TENANT_LOGIN';

/** Whether this process is a per-tenant backend started by the Docker orchestrator (`QAAP_TENANT_BACKEND_MODE=1|true`). */
export function isQaapTenantBackendMode(env: NodeJS.ProcessEnv = process.env): boolean {
    return /^(1|true)$/i.test(env[QAAP_TENANT_BACKEND_MODE_ENV]?.trim() ?? '');
}
