// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable } from '@theia/core/shared/inversify';
import { isQaapTenantBackendMode } from '@theia/qaap-adapters/lib/common/qaap-tenant-backend-auth';
import { QAAP_INTEGRATION_RESULT_PARAM, QAAP_LINEAR_OAUTH_CALLBACK_PATH } from '@theia/qaap-shared-core/lib/common/qaap-linear-integration-client';
import { isQaapExternalTasksLinearEnabled } from '../qaap-external-task-flags';
import { QaapExternalIntegrationStore } from '../qaap-external-integration-store';
import { resolveQaapUserMcpCallbackUrl } from '../user-mcp/qaap-user-mcp-oauth';
import type { QaapLinearOAuthClient } from './qaap-linear-api';

/** Scopes of the workspace install: the agent can be delegated and mentioned, and writes its activities. */
export const QAAP_LINEAR_APP_SCOPES: readonly string[] = ['read', 'write', 'app:assignable', 'app:mentionable'];
/** Scopes of "link my account": only enough to read who you are. */
export const QAAP_LINEAR_USER_SCOPES: readonly string[] = ['read'];

/**
 * The Linear app the operator created (doc/qaap-external-task-linear.md, "Puesta en marcha"): `QAAP_LINEAR_CLIENT_ID`,
 * `QAAP_LINEAR_CLIENT_SECRET` and `QAAP_LINEAR_WEBHOOK_SECRET`, read only on the control plane.
 */
@injectable()
export class QaapLinearConfig {

    protected readonly env: NodeJS.ProcessEnv = process.env;

    /** The flag is on and this process is the control plane (a tenant backend never serves Linear). */
    isEnabled(): boolean {
        return isQaapExternalTasksLinearEnabled(this.env) && !isQaapTenantBackendMode();
    }

    isConfigured(): boolean {
        return !!this.oauthClient() && !!this.webhookSecret();
    }

    oauthClient(): QaapLinearOAuthClient | undefined {
        const clientId = this.env.QAAP_LINEAR_CLIENT_ID?.trim();
        const clientSecret = this.env.QAAP_LINEAR_CLIENT_SECRET?.trim();
        return clientId && clientSecret ? { clientId, clientSecret } : undefined;
    }

    webhookSecret(): string | undefined {
        return this.env.QAAP_LINEAR_WEBHOOK_SECRET?.trim() || undefined;
    }

    /** The public origin of the app (`https://qaaq.dev`), the same one the MCP OAuth callback uses. */
    publicOrigin(): string {
        return new URL(resolveQaapUserMcpCallbackUrl(this.env)).origin;
    }

    redirectUri(): string {
        return `${this.publicOrigin()}${QAAP_LINEAR_OAUTH_CALLBACK_PATH}`;
    }

    /** Where a person opens the task in Qaaq (the deep link the handoff uses). */
    conversationUrl(conversationId: string): string {
        return `${this.publicOrigin()}/?qaap_conversation=${encodeURIComponent(conversationId)}`;
    }

    settingsUrl(): string {
        return `${this.publicOrigin()}/?${QAAP_INTEGRATION_RESULT_PARAM}=linear`;
    }
}

/**
 * Opens the integrations database on first use: nothing may touch `~/.qaap/external-integrations.sqlite` on a process
 * that never serves the feature.
 */
@injectable()
export class QaapExternalIntegrationStoreProvider {

    protected store: QaapExternalIntegrationStore | undefined;

    get(): QaapExternalIntegrationStore {
        this.store ??= new QaapExternalIntegrationStore();
        return this.store;
    }
}
