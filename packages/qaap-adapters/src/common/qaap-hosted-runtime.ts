// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Process-wide hosted/production flag shared by frontend (from `/qaap/api/auth/config`)
 * and backend (from `NODE_ENV` / `QAAP_CLOUD_MODE`). Default is local/dev.
 */
let hostedRuntime = false;

export function rememberQaapHostedRuntime(hosted: boolean): void {
    hostedRuntime = hosted;
}

export function readQaapHostedRuntime(): boolean {
    return hostedRuntime;
}

/** Backend-side equivalent of the cloud package's hosted admission check for leaf packages. */
export function isQaapHostedEnvironment(env: NodeJS.ProcessEnv = process.env): boolean {
    const cloudMode = env.QAAP_CLOUD_MODE?.trim().toLowerCase();
    return env.NODE_ENV === 'production' || (!!cloudMode && cloudMode !== 'local');
}

/**
 * Whether this process is a per-tenant backend started by the Docker orchestrator
 * (`QAAP_TENANT_BACKEND_MODE=1|true`). Kept here, free of Node-only imports, so the predicates below
 * stay usable from any layer; `isQaapTenantBackendMode` in `qaap-tenant-backend-auth` delegates to it.
 */
export function isQaapTenantBackendRuntime(env: NodeJS.ProcessEnv = process.env): boolean {
    return /^(1|true)$/i.test(env.QAAP_TENANT_BACKEND_MODE?.trim() ?? '');
}

/**
 * {@link isQaapHostedEnvironment} or a per-tenant backend. The orchestrator starts tenant backends with
 * `NODE_ENV=development` and `QAAP_CLOUD_MODE=local` (so they keep single-tenant local behaviour), which
 * makes `isQaapHostedEnvironment` false there. Every gate that decides identity or isolation (run as the
 * agent uid through the tenant executor, sealed GitHub transfers, sandbox requirements) must use this:
 * a tenant backend is uid 0 inside its container, and the repositories it serves are agent-writable.
 */
export function isQaapHostedOrTenantBackendRuntime(env: NodeJS.ProcessEnv = process.env): boolean {
    return isQaapHostedEnvironment(env) || isQaapTenantBackendRuntime(env);
}
