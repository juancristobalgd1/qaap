// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { QaapNotificationKind } from '@theia/qaap-shared-core/lib/common/qaap-notification-kinds';

export const QAAP_CLOUD_API_PATH = '/qaap/api/cloud';
/** Tenant runtime lifecycle, activity and FinOps control-plane API. */
export const QAAP_TENANT_RUNTIME_API_PATH = `${QAAP_CLOUD_API_PATH}/runtime`;
/**
 * Tenant-backend push outbox (pull model): the control plane drains it with the signed busy-probe
 * header. Served under the runtime prefix, so the browser proxy never reaches it.
 */
export const QAAP_TENANT_PUSH_OUTBOX_PATH = `${QAAP_TENANT_RUNTIME_API_PATH}/push/outbox`;
/** Tenant-runtime outbox of "Qaap repair" reports the control plane drains (`qaap-self-repair-drainer.ts`). */
export const QAAP_TENANT_SELF_REPAIR_OUTBOX_PATH = `${QAAP_TENANT_RUNTIME_API_PATH}/self-repair/outbox`;
/**
 * "Update now" action for the signed-in user's tenant backend (`POST`). What is pending is reported by
 * `updatePending` in the runtime status (`QAAP_TENANT_RUNTIME_API_PATH/status`). Served by the control
 * plane only (outside `/qaap/api/cloud/`, so the action never counts as tenant activity).
 */
export const QAAP_TENANT_UPDATE_API_PATH = '/qaap/api/tenant-update';
/**
 * `POST {frontendId}`: the page with that frontend id was unloaded (reload, tab closed), so the backend frees its
 * connection context (plugin host, language servers) now instead of after the reconnect grace. Sent as a
 * `pagehide` beacon; served by whichever backend holds the page's websocket (the tenant backend when per-tenant).
 */
export const QAAP_FRONTEND_CONNECTION_RELEASE_API_PATH = '/qaap/api/frontend-connection/release';
/** Shape of a frontend id (`generateUuid()` in `BrowserFrontendIdProvider`). */
export const QAAP_FRONTEND_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Web Push routes owned by the control plane (subscriptions and VAPID keys never leave it). */
export const QAAP_PUSH_VAPID_PATH = `${QAAP_CLOUD_API_PATH}/push/vapid`;
export const QAAP_PUSH_SUBSCRIBE_PATH = `${QAAP_CLOUD_API_PATH}/push/subscribe`;
export const QAAP_PUSH_NOTIFY_PATH = `${QAAP_CLOUD_API_PATH}/push/notify`;
/** Signed-in billing entitlements for the Starter / Pro plans. */
export const QAAP_BILLING_API_PATH = '/qaap/api/billing';
/** Create a Whop hosted subscription checkout for the Starter or Pro monthly plan. */
export const QAAP_BILLING_CHECKOUT_API_PATH = '/qaap/api/billing/checkout';
/** Confirm a completed checkout (`checkoutId`, from the return URL) after the hosted page redirects back (idempotent with webhook). */
export const QAAP_BILLING_CONFIRM_CHECKOUT_API_PATH = '/qaap/api/billing/confirm-checkout';
/** Cancel the signed-in account's Whop subscription. */
export const QAAP_BILLING_CANCEL_API_PATH = '/qaap/api/billing/cancel';
/**
 * Read-only billing details of the signed-in user (renewal date, card on file, invoices), read from Whop
 * for the account's own customer / subscription. A part the provider cannot supply is absent from the response.
 */
export const QAAP_BILLING_DETAILS_API_PATH = '/qaap/api/billing/details';
/** GET `?id=<payment id>`: the receipt of one of the signed-in user's own payments, as a PDF download. */
export const QAAP_BILLING_INVOICE_PDF_API_PATH = '/qaap/api/billing/invoice-pdf';
/** Whop webhook (raw body, Standard Webhooks signature) for subscription lifecycle. */
export const QAAP_BILLING_WEBHOOK_API_PATH = '/qaap/api/billing/webhook';
/** Dev-only plan activate when Whop billing is not configured. */
export const QAAP_BILLING_DEV_ACTIVATE_API_PATH = '/qaap/api/billing/dev-activate';

/**
 * Default CDP endpoint AppTester's `chrome-devtools-mcp` MCP server connects to. Must point at a
 * Chrome running with `--remote-debugging-port=9222` on the *backend* host (same machine as the
 * MCP process), not the user's browser.
 */
export const QAAP_CDP_PROBE_URL = 'http://127.0.0.1:9222/json/version';

export interface QaapCdpStatusResponse {
    readonly reachable: boolean;
    readonly endpoint: string;
}

export type QaapCloudWorkspaceStatus = 'provisioning' | 'ready' | 'stopped' | 'error';

export type QaapTenantRuntimeState =
    | 'active'
    | 'idle'
    | 'starting'
    | 'stopped'
    | 'destroyed'
    | 'error';

export type QaapTenantActivityReason =
    | 'agent'
    | 'terminal'
    | 'websocket'
    | 'workspace'
    | 'preview'
    | 'job'
    | 'deploy'
    | 'user';

export interface QaapTenantRuntimeStatus {
    readonly tenantLogin: string;
    readonly state: QaapTenantRuntimeState;
    readonly lastActivityAt?: string;
    readonly idleSince?: string;
    readonly stoppedAt?: string;
    readonly destroyAfter?: string;
    /** Epoch ms when the sleeping runtime has work of its own and is woken. */
    readonly wakeAt?: number;
    readonly protectedUntil?: string;
    readonly workerContainerId?: string;
    readonly backendContainerId?: string;
    readonly lastError?: string;
    readonly reaperEnabled: boolean;
}

/**
 * Whether the signed-in user's backend runs an older build than the control plane. Reported in
 * `GET {QAAP_TENANT_RUNTIME_API_PATH}/status` next to `runtime`; `updatePending` is true while a
 * newer build waits to be applied, and `reason` says why it has not been applied yet.
 */
export interface QaapTenantBackendUpdateStatus {
    /** `QAAP_BUILD_SHA` the user's running backend reported; undefined when not known in memory. */
    readonly backendBuild?: string;
    /** `QAAP_BUILD_SHA` of the control plane serving this request. */
    readonly controlPlaneBuild?: string;
    readonly updatePending: boolean;
    /** Only `agent-turns-running`: the stale backend is kept until its running agent turns finish. */
    readonly reason?: 'agent-turns-running';
    /** Only while `updatePending`: agent turns running in the backend now. */
    readonly runningTasks?: number;
    /** The backend runs but did not say which turns it has: ask before ending them. */
    readonly runningTasksUnknown?: true;
    /** Only while `updatePending`: reloading the page does not bring the new build, only "Update now" does. */
    readonly reloadKeepsBuild?: true;
}

export interface QaapTenantRuntimeMetrics {
    readonly scans: number;
    readonly candidates: number;
    readonly stops: number;
    readonly destroys: number;
    readonly stopFailures: number;
    readonly destroyFailures: number;
    readonly coldStarts: number;
    readonly coldStartTotalMs: number;
    readonly lastScanAt?: string;
}

export interface QaapCloudWorkspaceSummary {
    readonly id: string;
    readonly repoKey: string;
    readonly status: QaapCloudWorkspaceStatus;
    readonly provider: 'local-sandbox' | 'docker' | 'remote';
    readonly workspaceUri?: string;
    readonly containerRef?: string;
    readonly previewPort?: number;
    readonly lastOpenedAt?: string;
    readonly error?: string;
    readonly ownerLogin?: string;
}

export interface QaapDeployRunRequest {
    readonly provider: 'vercel' | 'cloudflare-pages';
    readonly workspaceKey: string;
    readonly workspaceRoot: string;
    readonly projectName?: string;
}

export interface QaapDeployRunResponse {
    readonly ok: boolean;
    readonly provider: string;
    readonly exitCode: number;
    readonly stdout: string;
    readonly stderr: string;
    readonly deployUrl?: string;
}

export interface QaapPushSubscriptionJson {
    readonly endpoint: string;
    readonly keys: {
        readonly p256dh: string;
        readonly auth: string;
    };
}

export interface QaapPushSubscribeRequest {
    readonly subscription: QaapPushSubscriptionJson;
    readonly userLogin?: string;
}

export interface QaapPushNotifyRequest {
    readonly title: string;
    readonly body: string;
    readonly tag?: string;
    readonly userLogin?: string;
    /** In-app destination to open when the notification is clicked. */
    readonly route?: 'conversation';
    /** Agent conversation the notification refers to — the app opens its Work Hub session on click. */
    readonly conversationId?: string;
    /** Working directory of the task/conversation — helps the app resolve the owning project. */
    readonly cwd?: string;
    /** Same-origin relative path (`/…`) to open on click; anything else is dropped by the control plane. */
    readonly url?: string;
    /** Lets the user turn it off; without one it is always delivered. */
    readonly kind?: QaapNotificationKind;
}

export interface QaapPushVapidResponse {
    readonly publicKey: string;
    readonly enabled: boolean;
}

export interface QaapCloudWorkspacesResponse {
    readonly workspaces: QaapCloudWorkspaceSummary[];
}

export interface QaapCloudWorkspaceEnsureRequest {
    readonly repoKey: string;
    readonly workspaceUri?: string;
    readonly githubFullName?: string;
}

export interface QaapPreviewShareCreateRequest {
    readonly port: number;
    readonly repoKey?: string;
}

export interface QaapPreviewShareSummary {
    readonly token: string;
    readonly port: number;
    readonly publicUrl: string;
    readonly createdAt: string;
}

export interface QaapTerminalSessionRecord {
    readonly id: string;
    readonly title: string;
    readonly cwd?: string;
    readonly lastCommand?: string;
}

export interface QaapTerminalSessionsResponse {
    readonly workspaceKey: string;
    readonly terminals: QaapTerminalSessionRecord[];
}

export interface QaapTerminalSessionsUpsertRequest {
    readonly workspaceKey: string;
    readonly terminals: QaapTerminalSessionRecord[];
}

export interface QaapDeployEnvVar {
    readonly key: string;
    readonly value: string;
}

export interface QaapDeployEnvResponse {
    readonly vars: QaapDeployEnvVar[];
}
