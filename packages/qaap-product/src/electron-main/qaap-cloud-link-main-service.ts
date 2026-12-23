// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import {
    isQaapCloudHandoffEnabled,
    resolveQaapCloudUrl,
    sanitizeQaapHandoffDeviceName,
    type QaapCloudLinkPending,
    type QaapCloudLinkPollResult,
    type QaapCloudLinkService,
    type QaapCloudLinkStatus,
    type QaapCloudLinkUnlinkResult,
} from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-protocol';
import { QaapCloudHandoffClient, type QaapCloudHandoffFetch } from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-client';
import {
    isQaapHandoffTransferRoute,
    QAAP_HANDOFF_DEVICE_REQUESTS_PATH,
    QAAP_HANDOFF_MAX_BODY_BYTES,
    type QaapCloudHandoffBridgeRequest,
    type QaapCloudHandoffBridgeResponse,
    type QaapCloudHandoffBridgeStatus,
} from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-transfer-protocol';
import { QaapCloudHandoffExchange } from '@theia/qaap-shared-core/lib/node/qaap-cloud-handoff-exchange';
import { QaapCloudLinkTokenVault, type QaapSafeStorageLike } from './qaap-cloud-link-token-vault';

/** What the service needs from Electron and the OS, bound in the electron-main module and faked in tests. */
export const QaapCloudLinkEnvironment = Symbol('QaapCloudLinkEnvironment');
export interface QaapCloudLinkEnvironment {
    readonly env: NodeJS.ProcessEnv;
    readonly safeStorage: QaapSafeStorageLike;
    /** Where the encrypted token file lives (under the app's userData directory). */
    readonly tokenFilePath: string;
    /** This computer's name as the user knows it, shown on the approval page and in the device list. */
    readonly hostName: () => string;
    /** The operating system, to word an unreadable link (macOS keychain access). Defaults to `process.platform`. */
    readonly platform?: NodeJS.Platform;
    readonly openExternal: (url: string) => Promise<void>;
    readonly fetch?: QaapCloudHandoffFetch;
    readonly now?: () => number;
    /** Where handoff bodies cross to and from the desktop backend (defaults to the private temp directory). */
    readonly exchange?: QaapCloudHandoffExchange;
}

interface PendingLink {
    readonly deviceCode: string;
    readonly info: QaapCloudLinkPending;
    readonly expiresAt: number;
    interval: number;
    nextPollAt: number;
}

/**
 * Electron main side of linking the desktop app to a Qaaq cloud account (`doc/qaap-cloud-handoff.md`). It is the only
 * place that talks to the cloud's link endpoints and the only holder of the link token: the renderer gets the status,
 * the user code and the verification page, never the device code nor the token. The token is kept encrypted with
 * `safeStorage` ({@link QaapCloudLinkTokenVault}); without it the flow does not even start.
 */
/**
 * The query a transfer may carry: none, or the long poll's `wait=<seconds>` with `&remote=1` on the poll path only. Any other query
 * (on any route) is refused before the request leaves this computer.
 */
export function isQaapHandoffTransferQueryAllowed(pathOnly: string, query: string | undefined): boolean {
    return query === undefined || (pathOnly === QAAP_HANDOFF_DEVICE_REQUESTS_PATH && /^wait=\d{1,2}(?:&remote=1)?$/.test(query));
}

@injectable()
export class QaapCloudLinkMainService implements QaapCloudLinkService {

    @inject(QaapCloudLinkEnvironment)
    protected readonly environment: QaapCloudLinkEnvironment;

    protected pending: PendingLink | undefined;
    protected vaultInstance: QaapCloudLinkTokenVault | undefined;
    protected exchangeInstance: QaapCloudHandoffExchange | undefined;

    async getStatus(): Promise<QaapCloudLinkStatus> {
        const cloudUrl = this.cloudUrl();
        const enabled = this.isEnabled();
        const storageAvailable = this.vault().isAvailable();
        if (!enabled) {
            return { enabled, storageAvailable, cloudUrl };
        }
        const state = this.vault().readState();
        if (state.kind === 'unknown') {
            // The file is there but cannot be decrypted now (keychain access not granted yet, or locked): a link may exist, so this is
            // not "not linked". The cloud is not asked, and the file is kept for the next check.
            return { enabled, storageAvailable, cloudUrl, unreadable: this.unreadableReason() };
        }
        const stored = state.kind === 'linked' ? state.stored : undefined;
        if (!stored || stored.cloudUrl !== cloudUrl) {
            return { enabled, storageAvailable, cloudUrl };
        }
        try {
            const account = await this.client().whoami(stored.token);
            if (!account) {
                // Revoked on qaaq.dev (or the account is gone): the local copy is useless.
                this.vault().clear();
                return { enabled, storageAvailable, cloudUrl, revokedRemotely: true };
            }
            return { enabled, storageAvailable, cloudUrl, linked: { login: account.login, deviceName: account.deviceName || stored.deviceName } };
        } catch {
            // Offline: still linked as far as this machine knows.
            return { enabled, storageAvailable, cloudUrl, linked: { login: stored.login, deviceName: stored.deviceName }, reachable: false };
        }
    }

    /** Whether this desktop holds a link token for the configured cloud: the token vault only, never the network. */
    isLinked(): boolean {
        return this.linkStatus().linked;
    }

    /**
     * The answer to the backend's `status` question: linked, not linked, or `unknown` while the token file exists but cannot be
     * read right now (`safeStorage` unavailable, keychain locked or denied). Never changes the token file.
     */
    linkStatus(): QaapCloudHandoffBridgeStatus {
        if (!this.isEnabled()) {
            return { linked: false };
        }
        try {
            const state = this.vault().readState();
            if (state.kind === 'unknown') {
                return { linked: false, unknown: true };
            }
            return { linked: state.kind === 'linked' && state.stored.cloudUrl === this.cloudUrl() };
        } catch {
            return { linked: false, unknown: true };
        }
    }

    /** Why the stored link cannot be read: macOS keychain access is the one the user can grant right now. */
    protected unreadableReason(): NonNullable<QaapCloudLinkStatus['unreadable']> {
        return (this.environment.platform ?? process.platform) === 'darwin' ? 'macos-keychain' : 'other';
    }

    async startLink(): Promise<QaapCloudLinkPending> {
        if (!this.isEnabled()) {
            throw new Error('Linking to Qaaq cloud is not enabled.');
        }
        if (!this.vault().isAvailable()) {
            throw new Error('storage-unavailable');
        }
        const started = await this.client().start(this.deviceName());
        const cloudUrl = this.cloudUrl();
        if (!this.isCloudPage(started.verificationUri, cloudUrl) || !this.isCloudPage(started.verificationUriComplete, cloudUrl)) {
            throw new Error('Qaaq cloud answered with a verification page on another site.');
        }
        const now = this.now();
        const interval = Math.max(1, Math.min(60, Math.floor(started.interval) || 5));
        const info: QaapCloudLinkPending = {
            userCode: started.userCode,
            verificationUri: started.verificationUri,
            verificationUriComplete: started.verificationUriComplete,
            expiresIn: started.expiresIn,
            interval,
        };
        this.pending = { deviceCode: started.deviceCode, info, expiresAt: now + started.expiresIn * 1000, interval, nextPollAt: now + interval * 1000 };
        await this.openVerificationPage();
        return info;
    }

    async openVerificationPage(): Promise<void> {
        if (this.pending) {
            await this.environment.openExternal(this.pending.info.verificationUriComplete).catch(() => undefined);
        }
    }

    async pollLink(): Promise<QaapCloudLinkPollResult> {
        const pending = this.pending;
        if (!pending) {
            return { state: 'expired' };
        }
        const now = this.now();
        if (now >= pending.expiresAt) {
            this.pending = undefined;
            return { state: 'expired' };
        }
        if (now < pending.nextPollAt) {
            // Never faster than the server allows, whatever the renderer's pace.
            return { state: 'pending', interval: pending.interval };
        }
        pending.nextPollAt = now + pending.interval * 1000;
        let outcome;
        try {
            outcome = await this.client().pollToken(pending.deviceCode);
        } catch (error) {
            return { state: 'error', message: error instanceof Error ? error.message : undefined };
        }
        if (this.pending !== pending) {
            // Cancelled or restarted while the request was in flight.
            return { state: 'expired' };
        }
        if (outcome.kind === 'error') {
            switch (outcome.error) {
                case 'authorization_pending':
                    return { state: 'pending', interval: pending.interval };
                case 'slow_down':
                    pending.interval += 5;
                    pending.nextPollAt = now + pending.interval * 1000;
                    return { state: 'pending', interval: pending.interval };
                case 'access_denied':
                    this.pending = undefined;
                    return { state: 'denied' };
                case 'expired_token':
                default:
                    this.pending = undefined;
                    return { state: 'expired' };
            }
        }
        this.pending = undefined;
        const { token } = outcome;
        const deviceName = token.deviceName || this.deviceName();
        const stored = this.vault().store({ token: token.accessToken, login: token.login, deviceName, cloudUrl: this.cloudUrl(), linkedAt: now });
        if (stored === 'unavailable') {
            await this.client().revoke(token.accessToken).catch(() => undefined);
            return { state: 'storage-unavailable' };
        }
        return { state: 'linked', account: { login: token.login, deviceName } };
    }

    async cancelLink(): Promise<void> {
        this.pending = undefined;
    }

    async unlink(): Promise<QaapCloudLinkUnlinkResult> {
        const state = this.vault().readState();
        const stored = state.kind === 'linked' ? state.stored : undefined;
        this.vault().clear();
        if (state.kind === 'unknown') {
            // The token cannot be read, so it cannot be revoked from here: the cloud may still list this computer.
            return { revokedRemotely: false };
        }
        if (!stored) {
            return { revokedRemotely: true };
        }
        if (stored.cloudUrl !== this.cloudUrl()) {
            return { revokedRemotely: false };
        }
        try {
            await new QaapCloudHandoffClient(stored.cloudUrl, this.environment.fetch).revoke(stored.token);
            return { revokedRemotely: true };
        } catch {
            return { revokedRemotely: false };
        }
    }

    /**
     * Desktop ↔ cloud handoff, step 3: sends one transfer request (move / bring back / lease) for the desktop backend
     * with the link token, which never leaves this process. Only {@link QAAP_HANDOFF_TRANSFER_ROUTES} on the cloud the
     * token was issued by; bodies cross through {@link QaapCloudHandoffExchange} files, capped both ways.
     */
    async sendTransfer(request: QaapCloudHandoffBridgeRequest): Promise<QaapCloudHandoffBridgeResponse> {
        if (!this.isEnabled()) {
            return { status: 0, error: 'not_linked' };
        }
        const method = request?.method;
        const requestPath = typeof request?.path === 'string' ? request.path : '';
        // The only query a transfer carries is the long poll's `?wait=<seconds>`, with `&remote=1` once the desktop asks for remote
        // control (`doc/qaap-move-to-device-handoff.md`, `doc/qaap-remote-live-control`).
        const [pathOnly, query] = requestPath.split('?', 2);
        const queryAllowed = isQaapHandoffTransferQueryAllowed(pathOnly, query);
        if ((method !== 'GET' && method !== 'POST') || !queryAllowed || !isQaapHandoffTransferRoute(method, pathOnly)) {
            return { status: 0, error: 'bad_request' };
        }
        const cloudUrl = this.cloudUrl();
        const stored = this.vault().read();
        if (!stored || stored.cloudUrl !== cloudUrl) {
            return { status: 0, error: 'not_linked' };
        }
        const exchange = this.exchange();
        let body: Buffer | undefined;
        try {
            body = request.bodyFile && method === 'POST' ? await exchange.read(request.bodyFile) : undefined;
        } catch {
            return { status: 0, error: 'bad_request' };
        }
        const timeoutMs = Math.min(Math.max(request.timeoutMs ?? 60_000, 1_000), 15 * 60_000);
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const fetchImpl = this.environment.fetch ?? ((input: string, init?: RequestInit) => fetch(input, init));
            const response = await fetchImpl(`${cloudUrl}${requestPath}`, {
                method,
                headers: {
                    authorization: `Bearer ${stored.token}`,
                    accept: 'application/json',
                    ...(body && request.contentType ? { 'content-type': request.contentType } : {}),
                },
                ...(body ? { body: new Uint8Array(body.buffer, body.byteOffset, body.length) as unknown as BodyInit } : {}),
                redirect: 'error',
                signal: controller.signal,
            });
            const declared = Number(response.headers.get('content-length'));
            if (Number.isFinite(declared) && declared > QAAP_HANDOFF_MAX_BODY_BYTES) {
                return { status: 0, error: 'cloud_unreachable' };
            }
            const bytes = await this.readCapped(response, QAAP_HANDOFF_MAX_BODY_BYTES, controller);
            if (!bytes) {
                return { status: 0, error: 'cloud_unreachable' };
            }
            const bodyFile = bytes.length > 0 ? await exchange.write('res', bytes) : undefined;
            const contentType = response.headers.get('content-type') ?? undefined;
            return { status: response.status, ...(contentType ? { contentType } : {}), ...(bodyFile ? { bodyFile } : {}) };
        } catch {
            return { status: 0, error: 'cloud_unreachable' };
        } finally {
            clearTimeout(timer);
        }
    }

    /**
     * The response body read as a stream, aborted as soon as it passes `maxBytes` (a missing or lying `Content-Length`
     * cannot make this process buffer more). `undefined` when over the cap.
     */
    protected async readCapped(response: Response, maxBytes: number, controller: AbortController): Promise<Buffer | undefined> {
        const reader = response.body?.getReader();
        if (!reader) {
            return Buffer.alloc(0);
        }
        const chunks: Buffer[] = [];
        let size = 0;
        for (;;) {
            const { done, value } = await reader.read();
            if (done) {
                return Buffer.concat(chunks, size);
            }
            size += value.byteLength;
            if (size > maxBytes) {
                await reader.cancel().catch(() => undefined);
                controller.abort();
                return undefined;
            }
            chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
        }
    }

    protected exchange(): QaapCloudHandoffExchange {
        return this.exchangeInstance ??= this.environment.exchange ?? new QaapCloudHandoffExchange();
    }

    protected isEnabled(): boolean {
        return isQaapCloudHandoffEnabled(this.environment.env);
    }

    protected cloudUrl(): string {
        return resolveQaapCloudUrl(this.environment.env);
    }

    protected client(): QaapCloudHandoffClient {
        return new QaapCloudHandoffClient(this.cloudUrl(), this.environment.fetch);
    }

    protected vault(): QaapCloudLinkTokenVault {
        return this.vaultInstance ??= new QaapCloudLinkTokenVault(this.environment.safeStorage, this.environment.tokenFilePath);
    }

    /** `Juans-MacBook-Pro.local` → `Juans-MacBook-Pro`. */
    protected deviceName(): string {
        let host = '';
        try {
            host = this.environment.hostName().replace(/\.local$/i, '');
        } catch {
            host = '';
        }
        return sanitizeQaapHandoffDeviceName(host);
    }

    /** Only a page of the configured cloud is ever opened in the system browser. */
    protected isCloudPage(url: string, cloudUrl: string): boolean {
        try {
            return new URL(url).origin === cloudUrl;
        } catch {
            return false;
        }
    }

    protected now(): number {
        return this.environment.now?.() ?? Date.now();
    }
}
