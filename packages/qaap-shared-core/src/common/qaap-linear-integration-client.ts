// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { QaapUserFacingErrors } from '@theia/qaap-adapters/lib/common/qaap-user-facing-error';

/** Control-plane routes of the integrations (never forwarded to a tenant backend). */
export const QAAP_INTEGRATIONS_API_PATH = '/qaap/api/integrations';
/** Tasks from Linear (doc/qaap-external-task-linear.md). */
export const QAAP_LINEAR_INTEGRATION_API_PATH = `${QAAP_INTEGRATIONS_API_PATH}/linear`;
export const QAAP_LINEAR_OAUTH_CALLBACK_PATH = `${QAAP_LINEAR_INTEGRATION_API_PATH}/oauth/callback`;
export const QAAP_LINEAR_WEBHOOK_PATH = `${QAAP_LINEAR_INTEGRATION_API_PATH}/webhook`;
/** The query parameter the OAuth callback lands on (`?qaap_integration=linear&result=…`): the app opens Settings there. */
export const QAAP_INTEGRATION_RESULT_PARAM = 'qaap_integration';

export type QaapLinearScopeKind = 'team' | 'project';

export interface QaapLinearRepoMappingDto {
    readonly scopeKind: QaapLinearScopeKind;
    readonly scopeId: string;
    readonly scopeName: string;
    /** `owner/repo`. */
    readonly repository: string;
    readonly setByLogin: string;
}

export interface QaapLinearWorkspaceDto {
    readonly workspaceId: string;
    readonly name: string;
    readonly installedByMe: boolean;
    /** The token stopped refreshing: an admin has to install the app again. */
    readonly broken: boolean;
    /** The signed-in user's Linear account in this workspace, when linked. */
    readonly linkedAs?: string;
    readonly mappings: readonly QaapLinearRepoMappingDto[];
}

export interface QaapLinearIntegrationStatus {
    /** False while the server has `QAAP_EXTERNAL_TASKS_LINEAR` off: the section stays hidden. */
    readonly available: boolean;
    /** The operator set the Linear app's client id, secret and webhook secret. */
    readonly configured?: boolean;
    readonly workspaces?: readonly QaapLinearWorkspaceDto[];
}

export interface QaapLinearScopesDto {
    readonly teams: ReadonlyArray<{ readonly id: string; readonly name: string; readonly key: string }>;
    readonly projects: ReadonlyArray<{ readonly id: string; readonly name: string }>;
}

/**
 * The Settings → Integrations side of tasks from Linear: install the app in a workspace, link the signed-in user's
 * Linear account, and choose the default repository of a team or project. Everything else happens in Linear.
 */
export class QaapLinearIntegrationClient {

    async status(): Promise<QaapLinearIntegrationStatus> {
        try {
            const response = await fetch(QAAP_LINEAR_INTEGRATION_API_PATH, { credentials: 'include' });
            if (!response.ok) {
                return { available: false };
            }
            return await response.json() as QaapLinearIntegrationStatus;
        } catch {
            return { available: false };
        }
    }

    /** The Linear consent page to open: `install` adds the Qaaq agent to a workspace (admins), `link` ties your account. */
    async start(kind: 'install' | 'link'): Promise<string> {
        const body = await this.send<{ authorizeUrl: string }>('POST', `/${kind}`, {});
        return body.authorizeUrl;
    }

    async unlink(workspaceId: string): Promise<void> {
        await this.send('DELETE', `/links/${encodeURIComponent(workspaceId)}`);
    }

    async uninstall(workspaceId: string): Promise<void> {
        await this.send('DELETE', `/installations/${encodeURIComponent(workspaceId)}`);
    }

    async scopes(workspaceId: string): Promise<QaapLinearScopesDto> {
        return this.send<QaapLinearScopesDto>('GET', `/workspaces/${encodeURIComponent(workspaceId)}/scopes`);
    }

    async setMapping(workspaceId: string, mapping: { scopeKind: QaapLinearScopeKind; scopeId: string; scopeName: string; repository: string }): Promise<void> {
        await this.send('PUT', `/workspaces/${encodeURIComponent(workspaceId)}/mappings`, mapping);
    }

    async removeMapping(workspaceId: string, scopeKind: QaapLinearScopeKind, scopeId: string): Promise<void> {
        await this.send('DELETE', `/workspaces/${encodeURIComponent(workspaceId)}/mappings/${scopeKind}/${encodeURIComponent(scopeId)}`);
    }

    protected async send<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
        const response = await fetch(`${QAAP_LINEAR_INTEGRATION_API_PATH}${path}`, {
            method,
            credentials: 'include',
            ...(body !== undefined ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
        });
        if (!response.ok) {
            throw await QaapUserFacingErrors.fromResponse(response);
        }
        return (response.status === 204 ? undefined : await response.json()) as T;
    }
}
