// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Desktop ↔ cloud handoff, step 1: linking a desktop app to the user's Qaaq cloud account with an OAuth 2.0
 * Device Authorization Grant (RFC 8628) style flow. See `doc/qaap-cloud-handoff.md`.
 *
 * The cloud (control plane) serves the endpoints below; the desktop app's Electron main process calls them and
 * keeps the resulting link token encrypted with Electron `safeStorage`. The renderer only ever sees the status
 * (never the token) through {@link QaapCloudLinkService}.
 */

/** Feature flag, read on both sides: the cloud endpoints answer 404 and the desktop UI stays hidden while it is off. */
export const QAAP_CLOUD_HANDOFF_FLAG_ENV = 'QAAP_CLOUD_HANDOFF';
/** Desktop only: the Qaaq cloud to link to (staging, a local control plane). Defaults to {@link QAAP_CLOUD_DEFAULT_URL}. */
export const QAAP_CLOUD_URL_ENV = 'QAAP_CLOUD_URL';
export const QAAP_CLOUD_DEFAULT_URL = 'https://qaaq.dev';

export const QAAP_HANDOFF_API_PATH = '/qaap/api/handoff';
/** `POST`, no auth: `{ deviceName }` → {@link QaapHandoffLinkStartResponse}. */
export const QAAP_HANDOFF_LINK_START_PATH = `${QAAP_HANDOFF_API_PATH}/link/start`;
/** `POST`, no auth: `{ deviceCode }` → {@link QaapHandoffLinkTokenResponse} once, or 400 {@link QaapHandoffLinkTokenErrorResponse}. */
export const QAAP_HANDOFF_LINK_TOKEN_PATH = `${QAAP_HANDOFF_API_PATH}/link/token`;
/** `DELETE`, `Bearer qaap_lnk_…`: the desktop revokes its own link (Unlink). */
export const QAAP_HANDOFF_LINK_PATH = `${QAAP_HANDOFF_API_PATH}/link`;
/** `GET`, `Bearer qaap_lnk_…` → {@link QaapHandoffWhoamiResponse}. */
export const QAAP_HANDOFF_WHOAMI_PATH = `${QAAP_HANDOFF_API_PATH}/whoami`;
/** `GET` list / `DELETE /:id` revoke, browser session only → {@link QaapHandoffDeviceListResponse}. */
export const QAAP_HANDOFF_DEVICES_PATH = `${QAAP_HANDOFF_API_PATH}/devices`;

/** Server-rendered page where the signed-in user enters the code shown on the desktop. */
export const QAAP_HANDOFF_PAGE_PATH = '/qaap/handoff/link';
/** `POST` (form, session + same origin): the code the user typed → the confirmation step. A URL alone never reaches it. */
export const QAAP_HANDOFF_CONFIRM_PATH = `${QAAP_HANDOFF_PAGE_PATH}/confirm`;
export const QAAP_HANDOFF_APPROVE_PATH = `${QAAP_HANDOFF_PAGE_PATH}/approve`;
export const QAAP_HANDOFF_DENY_PATH = `${QAAP_HANDOFF_PAGE_PATH}/deny`;
/** `POST …/devices/:id/revoke` and `…/devices/revoke-all` (form, session + same origin): the page's "Linked devices" list. */
export const QAAP_HANDOFF_PAGE_DEVICES_PATH = `${QAAP_HANDOFF_PAGE_PATH}/devices`;
export const QAAP_HANDOFF_PAGE_REVOKE_ALL_PATH = `${QAAP_HANDOFF_PAGE_DEVICES_PATH}/revoke-all`;

/** Prefix of every link token, so callers (and secret scanners) can recognise one. Distinct from `qaap_pat_`. */
export const QAAP_HANDOFF_LINK_TOKEN_PREFIX = 'qaap_lnk_';
export const QAAP_HANDOFF_DEVICE_NAME_MAX_LENGTH = 64;
/** Seconds a pending code lives, and the minimum seconds between two polls of the same device code. */
export const QAAP_HANDOFF_LINK_EXPIRES_IN_SECONDS = 600;
export const QAAP_HANDOFF_LINK_INTERVAL_SECONDS = 5;
/** Active linked devices per login; approving one more is refused until one is revoked. */
export const QAAP_HANDOFF_MAX_DEVICES_PER_LOGIN = 10;
/** Live pending codes across everyone; starting one more answers 429 until some expire or are used. */
export const QAAP_HANDOFF_MAX_PENDING_LINKS = 1000;
/** Letters only, no vowels (no words) and none that read alike (no I/O/0/1). */
export const QAAP_HANDOFF_USER_CODE_ALPHABET = 'BCDFGHJKLMNPQRSTVWXZ';

export interface QaapHandoffLinkStartResponse {
    readonly deviceCode: string;
    /** `XXXX-XXXX`. */
    readonly userCode: string;
    readonly verificationUri: string;
    readonly verificationUriComplete: string;
    readonly expiresIn: number;
    readonly interval: number;
}

export interface QaapHandoffLinkTokenResponse {
    readonly accessToken: string;
    readonly tokenType: 'Bearer';
    readonly login: string;
    readonly deviceName: string;
}

export type QaapHandoffLinkTokenError = 'authorization_pending' | 'slow_down' | 'expired_token' | 'access_denied';

export interface QaapHandoffLinkTokenErrorResponse {
    readonly error: QaapHandoffLinkTokenError;
}

export interface QaapHandoffWhoamiResponse {
    readonly login: string;
    readonly deviceName: string;
    readonly deviceId: string;
}

/** A linked device as listed to its owner: never the token. */
export interface QaapHandoffDeviceSummary {
    readonly id: string;
    readonly deviceName: string;
    readonly createdAt: number;
    readonly lastUsedAt?: number;
    readonly scope: 'handoff';
    /** Last time the desktop's long poll reached the cloud (`doc/qaap-move-to-device-handoff.md`). */
    readonly lastSeenAt?: number;
    /** The desktop polled in the last {@link QAAP_HANDOFF_DEVICE_ONLINE_MS}: "Move to <device>" is offered. */
    readonly online: boolean;
    /** The desktop answered its last poll with remote control support (`remote=1`); absent when it has not said so. */
    readonly remoteControl?: boolean;
}

/** A linked desktop counts as online when its long poll reached the cloud this recently. */
export const QAAP_HANDOFF_DEVICE_ONLINE_MS = 60_000;

export interface QaapHandoffDeviceListResponse {
    readonly devices: readonly QaapHandoffDeviceSummary[];
    readonly max: number;
}

export function isQaapCloudHandoffEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
    return /^(1|true|on|yes)$/i.test(env[QAAP_CLOUD_HANDOFF_FLAG_ENV]?.trim() ?? '');
}

/** `ABCDEFGH`, `abcd-efgh`, ` ABCD EFGH ` → `ABCD-EFGH`; `undefined` for anything that is not 8 code letters. */
export function normalizeQaapHandoffUserCode(raw: unknown): string | undefined {
    if (typeof raw !== 'string' || raw.length > 32) {
        return undefined;
    }
    const letters = raw.toUpperCase().replace(/[\s-]/g, '');
    if (letters.length !== 8 || [...letters].some(letter => !QAAP_HANDOFF_USER_CODE_ALPHABET.includes(letter))) {
        return undefined;
    }
    return `${letters.slice(0, 4)}-${letters.slice(4)}`;
}

/** Control characters dropped, whitespace collapsed, at most {@link QAAP_HANDOFF_DEVICE_NAME_MAX_LENGTH} characters. */
export function sanitizeQaapHandoffDeviceName(raw: unknown): string {
    const text = typeof raw === 'string' ? raw : '';
    // eslint-disable-next-line no-control-regex
    const cleaned = text.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    return [...cleaned].slice(0, QAAP_HANDOFF_DEVICE_NAME_MAX_LENGTH).join('').trim() || 'Qaap desktop';
}

/**
 * The only place a sign-in may come back to (`return_to` of the GitHub OAuth start): the link page, optionally
 * with a well-formed user code. Anything else is dropped, so the parameter can never redirect elsewhere.
 */
export function sanitizeQaapOAuthReturnTo(raw: unknown): string | undefined {
    if (typeof raw !== 'string' || raw.length > 64) {
        return undefined;
    }
    if (raw === QAAP_HANDOFF_PAGE_PATH) {
        return raw;
    }
    const match = /^\/qaap\/handoff\/link\?code=([A-Za-z-]{8,9})$/.exec(raw);
    const code = match ? normalizeQaapHandoffUserCode(match[1]) : undefined;
    return code ? `${QAAP_HANDOFF_PAGE_PATH}?code=${code}` : undefined;
}

/**
 * The cloud URL the desktop links to: `QAAP_CLOUD_URL` when it is an https origin (or http on a loopback host, for
 * local testing), otherwise {@link QAAP_CLOUD_DEFAULT_URL}. Always an origin without a trailing slash.
 */
export function resolveQaapCloudUrl(env: NodeJS.ProcessEnv = process.env): string {
    const raw = env[QAAP_CLOUD_URL_ENV]?.trim();
    if (!raw) {
        return QAAP_CLOUD_DEFAULT_URL;
    }
    try {
        const url = new URL(raw);
        const loopback = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]';
        if (url.username || url.password || !(url.protocol === 'https:' || (url.protocol === 'http:' && loopback))) {
            return QAAP_CLOUD_DEFAULT_URL;
        }
        return url.origin;
    } catch {
        return QAAP_CLOUD_DEFAULT_URL;
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Electron main ↔ renderer RPC. The renderer drives the UI; the main process talks to the cloud and owns the token.
// ---------------------------------------------------------------------------------------------------------------

export const QAAP_CLOUD_LINK_SERVICE_PATH = '/services/qaap-cloud-link';
export const QaapCloudLinkService = Symbol('QaapCloudLinkService');

export interface QaapCloudLinkAccount {
    readonly login: string;
    readonly deviceName: string;
}

export interface QaapCloudLinkStatus {
    /** `QAAP_CLOUD_HANDOFF` is on in the desktop app. Off: the UI shows nothing. */
    readonly enabled: boolean;
    /** Electron `safeStorage` can encrypt on this machine; without it nothing is ever stored. */
    readonly storageAvailable: boolean;
    readonly cloudUrl: string;
    readonly linked?: QaapCloudLinkAccount;
    /** The cloud said the stored link is no longer valid (revoked there); the local copy was removed. */
    readonly revokedRemotely?: boolean;
    /**
     * `false` when the connectivity check against the cloud failed (offline, timeout) and `linked` is the cached local copy.
     * Absent when the cloud answered.
     */
    readonly reachable?: boolean;
    /**
     * A link is stored on this computer but cannot be read right now, so neither `linked` nor "not linked" is true. Nothing is sent
     * to the cloud. `macos-keychain`: macOS has not granted this app keychain access yet (the user enters the password and chooses
     * Always Allow). `other`: any other reason. Absent when the link can be read or none is stored.
     */
    readonly unreadable?: 'macos-keychain' | 'other';
}

export interface QaapCloudLinkPending {
    readonly userCode: string;
    readonly verificationUri: string;
    readonly verificationUriComplete: string;
    readonly expiresIn: number;
    readonly interval: number;
}

export type QaapCloudLinkPollResult =
    | { readonly state: 'pending'; readonly interval: number }
    | { readonly state: 'linked'; readonly account: QaapCloudLinkAccount }
    | { readonly state: 'expired' }
    | { readonly state: 'denied' }
    | { readonly state: 'storage-unavailable' }
    | { readonly state: 'error'; readonly message?: string };

export interface QaapCloudLinkUnlinkResult {
    /** `false` when the cloud could not be reached: the link is gone locally and can be revoked on qaaq.dev. */
    readonly revokedRemotely: boolean;
}

export interface QaapCloudLinkService {
    getStatus(): Promise<QaapCloudLinkStatus>;
    /** Starts a new link flow (replacing a pending one) and opens the verification page in the system browser. */
    startLink(): Promise<QaapCloudLinkPending>;
    /** Opens the pending flow's verification page again. */
    openVerificationPage(): Promise<void>;
    /** Polls the pending flow; the main process enforces the server's interval whatever the caller's pace. */
    pollLink(): Promise<QaapCloudLinkPollResult>;
    cancelLink(): Promise<void>;
    unlink(): Promise<QaapCloudLinkUnlinkResult>;
}
