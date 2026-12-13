// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import type { BackendApplicationContribution } from '@theia/core/lib/node';
import { QaapExternalIntegrationStoreProvider, QaapLinearConfig } from './qaap-linear-config';
import { QaapLinearApi, QaapLinearApiError } from './qaap-linear-api';

/** Refresh when the access token (24 h) has less than this left. */
const REFRESH_MARGIN_MS = 5 * 60 * 1000;
/** Linear's refresh token dies 30 days after it was issued: refresh every installation at least weekly. */
const IDLE_REFRESH_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
const SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000;

/**
 * The installation tokens of Linear workspaces (doc/qaap-external-task-linear.md, "Tokens"). Linear rotates the
 * refresh token on every refresh, so two concurrent refreshes would kill the installation: one refresh in flight per
 * workspace, and the new refresh token is stored before the new access token is used. A refusal of the refresh
 * itself marks the installation broken (an admin installs again); a transient failure keeps the old tokens.
 */
@injectable()
export class QaapLinearTokenService implements BackendApplicationContribution {

    @inject(QaapLinearApi)
    protected readonly api: QaapLinearApi;

    @inject(QaapLinearConfig)
    protected readonly config: QaapLinearConfig;

    @inject(QaapExternalIntegrationStoreProvider)
    protected readonly stores: QaapExternalIntegrationStoreProvider;

    protected readonly refreshing = new Map<string, Promise<string | undefined>>();
    protected sweepTimer: ReturnType<typeof setInterval> | undefined;

    initialize(): void {
        if (!this.config.isEnabled() || !this.config.isConfigured()) {
            return;
        }
        this.sweepTimer = setInterval(() => void this.sweep().catch(error => console.warn('[qaap-linear] token sweep failed:', error)), SWEEP_INTERVAL_MS);
        this.sweepTimer.unref?.();
    }

    onStop(): void {
        if (this.sweepTimer) {
            clearInterval(this.sweepTimer);
        }
    }

    /** A usable access token of the workspace's installation, refreshed when close to expiry; `undefined` if none. */
    async accessToken(workspaceId: string, now: number = Date.now()): Promise<string | undefined> {
        const store = this.stores.get();
        const installation = store.getInstallation('linear', workspaceId);
        if (!installation || installation.brokenAt) {
            return undefined;
        }
        const tokens = store.openTokens('linear', workspaceId);
        if (!tokens) {
            return undefined;
        }
        if (!tokens.expiresAt || tokens.expiresAt - now > REFRESH_MARGIN_MS || !tokens.refreshToken) {
            return tokens.accessToken;
        }
        return this.refresh(workspaceId);
    }

    /** Runs `call` with the workspace's token; one forced refresh and retry when Linear refuses the token itself. */
    async withToken<T>(workspaceId: string, call: (token: string) => Promise<T>): Promise<T | undefined> {
        const token = await this.accessToken(workspaceId);
        if (!token) {
            return undefined;
        }
        try {
            return await call(token);
        } catch (error) {
            if (!(error instanceof QaapLinearApiError) || !error.authFailed) {
                throw error;
            }
            // Another call may have refreshed meanwhile: use what is stored before rotating the refresh token again.
            const stored = this.stores.get().openTokens('linear', workspaceId)?.accessToken;
            const fresh = stored && stored !== token ? stored : await this.refresh(workspaceId);
            if (!fresh || fresh === token) {
                throw error;
            }
            return call(fresh);
        }
    }

    refresh(workspaceId: string): Promise<string | undefined> {
        let pending = this.refreshing.get(workspaceId);
        if (!pending) {
            pending = this.doRefresh(workspaceId).finally(() => this.refreshing.delete(workspaceId));
            this.refreshing.set(workspaceId, pending);
        }
        return pending;
    }

    /** Keeps every installation's refresh token young, so a quiet workspace does not lose its install after 30 days. */
    async sweep(now: number = Date.now()): Promise<void> {
        for (const installation of this.stores.get().listInstallations('linear')) {
            if (!installation.brokenAt && now - installation.updatedAt > IDLE_REFRESH_AFTER_MS) {
                await this.refresh(installation.workspaceId);
            }
        }
    }

    protected async doRefresh(workspaceId: string): Promise<string | undefined> {
        const client = this.config.oauthClient();
        const store = this.stores.get();
        const tokens = store.openTokens('linear', workspaceId);
        if (!client || !tokens?.refreshToken) {
            return tokens?.accessToken;
        }
        try {
            const next = await this.api.refresh(client, tokens.refreshToken);
            store.updateTokens('linear', workspaceId, next);
            return next.accessToken;
        } catch (error) {
            if (error instanceof QaapLinearApiError && error.authFailed) {
                store.markInstallationBroken('linear', workspaceId);
                console.warn(`[qaap-linear] workspace ${workspaceId}: Linear refused the refresh token; the app must be installed again`);
                return undefined;
            }
            console.warn(`[qaap-linear] workspace ${workspaceId}: token refresh failed, keeping the current token: ${error instanceof Error ? error.message : String(error)}`);
            return tokens.accessToken;
        }
    }
}
