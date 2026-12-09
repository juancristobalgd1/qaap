// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable } from '@theia/core/shared/inversify';

/** `https://api.linear.app` (GraphQL at `/graphql`, OAuth at `/oauth/*`); a stub in the local e2e. */
export const QAAP_LINEAR_API_BASE_URL_ENV = 'QAAP_LINEAR_API_BASE_URL';
/** `https://linear.app/oauth/authorize`; a stub in the local e2e. */
export const QAAP_LINEAR_AUTHORIZE_URL_ENV = 'QAAP_LINEAR_AUTHORIZE_URL';

const DEFAULT_API_BASE_URL = 'https://api.linear.app';
const DEFAULT_AUTHORIZE_URL = 'https://linear.app/oauth/authorize';
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

/** An https URL, or http only on the loopback (local e2e stubs). Anything else falls back to Linear itself. */
function trustedUrl(raw: string | undefined, fallback: string): string {
    const value = raw?.trim();
    if (!value) {
        return fallback;
    }
    try {
        const url = new URL(value);
        const loopback = url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]';
        if (url.protocol === 'https:' || (url.protocol === 'http:' && loopback)) {
            return value.replace(/\/+$/, '');
        }
    } catch {
        // Not a URL.
    }
    return fallback;
}

export class QaapLinearApiError extends Error {
    constructor(
        message: string,
        readonly status: number,
        /** Linear refused the credential itself (401, or an `AUTHENTICATION_ERROR`). */
        readonly authFailed: boolean = status === 401,
    ) {
        super(message);
        this.name = 'QaapLinearApiError';
    }
}

export interface QaapLinearTokenSet {
    readonly accessToken: string;
    readonly refreshToken?: string;
    readonly expiresAt?: number;
}

export interface QaapLinearOAuthClient {
    readonly clientId: string;
    readonly clientSecret: string;
}

export interface QaapLinearViewer {
    readonly id: string;
    readonly name: string;
    readonly organization: { readonly id: string; readonly name: string };
}

/** The facts the intake confirms about a session before anything runs. */
export interface QaapLinearSessionContext {
    readonly id: string;
    readonly creatorId?: string;
    readonly appUserId?: string;
    readonly comment?: { readonly id: string; readonly body: string; readonly userId?: string };
    readonly issue?: {
        readonly id: string;
        readonly identifier: string;
        readonly title: string;
        readonly description: string;
        readonly url: string;
        readonly teamId: string;
        readonly projectId?: string;
        /** The person who created the issue; absent for issues created by an integration or an app. */
        readonly creator?: { readonly id: string; readonly guest: boolean; readonly app: boolean };
        /** Created through an integration (Intercom, Asks, an API app …) or by an external user. */
        readonly createdByIntegration: boolean;
        /** Who changed the description after it was created (`undefined`: an integration, the system, or unknown). */
        readonly descriptionEditors: ReadonlyArray<string | undefined>;
        /** Who renamed the issue after it was created (`undefined`: an integration, the system, or unknown). */
        readonly titleEditors: ReadonlyArray<string | undefined>;
        /** People who delegated the issue to the app user (`toDelegate`), proving they asked for the work themselves. */
        readonly delegatedBy: ReadonlyArray<string>;
        /** The history has more pages than were read: older edits are unknown, so the text is treated as edited. */
        readonly historyTruncated: boolean;
    };
}

export type QaapLinearActivityContent =
    | { readonly type: 'thought' | 'response' | 'error' | 'elicitation'; readonly body: string };

/**
 * Linear's OAuth and GraphQL API, as the control plane uses it (doc/qaap-external-task-linear.md). Every call has a
 * timeout and a response size cap; tokens never appear in an error message.
 */
@injectable()
export class QaapLinearApi {

    protected readonly env: NodeJS.ProcessEnv = process.env;

    apiBaseUrl(): string {
        return trustedUrl(this.env[QAAP_LINEAR_API_BASE_URL_ENV], DEFAULT_API_BASE_URL);
    }

    authorizeUrl(params: {
        clientId: string;
        redirectUri: string;
        state: string;
        codeChallenge: string;
        actor: 'app' | 'user';
        scopes: readonly string[];
    }): string {
        const url = new URL(trustedUrl(this.env[QAAP_LINEAR_AUTHORIZE_URL_ENV], DEFAULT_AUTHORIZE_URL));
        url.searchParams.set('client_id', params.clientId);
        url.searchParams.set('redirect_uri', params.redirectUri);
        url.searchParams.set('response_type', 'code');
        url.searchParams.set('scope', params.scopes.join(','));
        url.searchParams.set('state', params.state);
        url.searchParams.set('code_challenge', params.codeChallenge);
        url.searchParams.set('code_challenge_method', 'S256');
        // Always ask: an approval Linear would skip silently is what a forged link would rely on.
        url.searchParams.set('prompt', 'consent');
        if (params.actor === 'app') {
            url.searchParams.set('actor', 'app');
        }
        return url.toString();
    }

    async exchangeCode(client: QaapLinearOAuthClient, params: { code: string; redirectUri: string; codeVerifier: string }): Promise<QaapLinearTokenSet> {
        return this.tokenRequest({
            grant_type: 'authorization_code',
            code: params.code,
            redirect_uri: params.redirectUri,
            code_verifier: params.codeVerifier,
            client_id: client.clientId,
            client_secret: client.clientSecret,
        });
    }

    async refresh(client: QaapLinearOAuthClient, refreshToken: string): Promise<QaapLinearTokenSet> {
        return this.tokenRequest({
            grant_type: 'refresh_token',
            refresh_token: refreshToken,
            client_id: client.clientId,
            client_secret: client.clientSecret,
        });
    }

    /** Best effort: an uninstall still forgets the token when Linear cannot be reached. */
    async revoke(token: string): Promise<void> {
        try {
            await this.request('/oauth/revoke', {
                method: 'POST',
                headers: { 'content-type': 'application/x-www-form-urlencoded', authorization: `Bearer ${token}` },
                body: new URLSearchParams({ token }).toString(),
            });
        } catch (error) {
            console.warn(`[qaap-linear] token revocation failed: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    async viewer(token: string): Promise<QaapLinearViewer> {
        const data = await this.graphql<{ viewer?: { id?: string; name?: string; organization?: { id?: string; name?: string } } }>(token,
            'query QaapViewer { viewer { id name organization { id name } } }');
        const viewer = data.viewer;
        if (!viewer?.id || !viewer.organization?.id) {
            throw new QaapLinearApiError('Linear returned no viewer', 502, false);
        }
        return { id: viewer.id, name: viewer.name ?? '', organization: { id: viewer.organization.id, name: viewer.organization.name ?? '' } };
    }

    async sessionContext(token: string, sessionId: string): Promise<QaapLinearSessionContext | undefined> {
        interface Raw {
            agentSession?: {
                id?: string;
                creator?: { id?: string } | null;
                appUser?: { id?: string } | null;
                comment?: { id?: string; body?: string; user?: { id?: string } | null } | null;
                issue?: {
                    id?: string; identifier?: string; title?: string; description?: string | null; url?: string;
                    team?: { id?: string }; project?: { id?: string } | null;
                    creator?: { id?: string; guest?: boolean; app?: boolean } | null;
                    botActor?: { type?: string } | null;
                    externalUserCreator?: { id?: string } | null;
                    history?: {
                        nodes?: Array<{
                            actorId?: string | null;
                            updatedDescription?: boolean | null;
                            descriptionUpdatedBy?: Array<{ id?: string }> | null;
                            toTitle?: string | null;
                            toDelegate?: { id?: string } | null;
                        }>;
                        pageInfo?: { hasNextPage?: boolean };
                    };
                } | null;
            } | null;
        }
        const data = await this.graphql<Raw>(token, `query QaapAgentSession($id: String!) {
            agentSession(id: $id) {
                id
                creator { id }
                appUser { id }
                comment { id body user { id } }
                issue {
                    id identifier title description url
                    team { id }
                    project { id }
                    creator { id guest app }
                    botActor { type }
                    externalUserCreator { id }
                    history(first: 100) {
                        nodes { actorId updatedDescription descriptionUpdatedBy { id } toTitle toDelegate { id } }
                        pageInfo { hasNextPage }
                    }
                }
            }
        }`, { id: sessionId });
        const session = data.agentSession;
        if (!session?.id) {
            return undefined;
        }
        const issue = session.issue;
        return {
            id: session.id,
            ...(session.creator?.id ? { creatorId: session.creator.id } : {}),
            ...(session.appUser?.id ? { appUserId: session.appUser.id } : {}),
            ...(session.comment?.id ? {
                comment: { id: session.comment.id, body: session.comment.body ?? '', ...(session.comment.user?.id ? { userId: session.comment.user.id } : {}) },
            } : {}),
            ...(issue?.id && issue.identifier && issue.team?.id ? {
                issue: {
                    id: issue.id,
                    identifier: issue.identifier,
                    title: issue.title ?? '',
                    description: issue.description ?? '',
                    url: issue.url ?? '',
                    teamId: issue.team.id,
                    ...(issue.project?.id ? { projectId: issue.project.id } : {}),
                    ...(issue.creator?.id ? { creator: { id: issue.creator.id, guest: issue.creator.guest === true, app: issue.creator.app === true } } : {}),
                    createdByIntegration: !!issue.botActor || !!issue.externalUserCreator?.id,
                    descriptionEditors: (issue.history?.nodes ?? []).filter(node => node.updatedDescription === true).flatMap(node => {
                        const editors = (node.descriptionUpdatedBy ?? []).map(user => user.id).filter((id): id is string => !!id);
                        return editors.length ? editors : [node.actorId ?? undefined];
                    }),
                    titleEditors: (issue.history?.nodes ?? []).filter(node => typeof node.toTitle === 'string').map(node => node.actorId ?? undefined),
                    delegatedBy: (issue.history?.nodes ?? [])
                        .filter(node => !!node.toDelegate?.id && node.toDelegate.id === session.appUser?.id && !!node.actorId)
                        .map(node => node.actorId!),
                    historyTruncated: issue.history?.pageInfo?.hasNextPage === true,
                },
            } : {}),
        };
    }

    async createActivity(token: string, sessionId: string, content: QaapLinearActivityContent, ephemeral: boolean = false): Promise<void> {
        await this.graphql(token, `mutation QaapActivity($input: AgentActivityCreateInput!) {
            agentActivityCreate(input: $input) { success }
        }`, { input: { agentSessionId: sessionId, content, ...(ephemeral ? { ephemeral: true } : {}) } });
    }

    async addExternalUrl(token: string, sessionId: string, label: string, url: string): Promise<void> {
        await this.graphql(token, `mutation QaapSessionLink($id: String!, $input: AgentSessionUpdateInput!) {
            agentSessionUpdate(id: $id, input: $input) { success }
        }`, { id: sessionId, input: { addedExternalUrls: [{ label, url }] } });
    }

    /** Teams and projects, for the repository defaults in Settings. */
    async teamsAndProjects(token: string): Promise<{ teams: Array<{ id: string; name: string; key: string }>; projects: Array<{ id: string; name: string }> }> {
        const data = await this.graphql<{
            teams?: { nodes?: Array<{ id?: string; name?: string; key?: string }> };
            projects?: { nodes?: Array<{ id?: string; name?: string }> };
        }>(token, 'query QaapTeams { teams(first: 100) { nodes { id name key } } projects(first: 100) { nodes { id name } } }');
        return {
            teams: (data.teams?.nodes ?? []).filter(team => !!team.id).map(team => ({ id: team.id!, name: team.name ?? '', key: team.key ?? '' })),
            projects: (data.projects?.nodes ?? []).filter(project => !!project.id).map(project => ({ id: project.id!, name: project.name ?? '' })),
        };
    }

    async graphql<T>(token: string, query: string, variables: Record<string, unknown> = {}): Promise<T> {
        const { status, json } = await this.request('/graphql', {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
            body: JSON.stringify({ query, variables }),
        });
        const payload = json as { data?: T; errors?: Array<{ message?: string; extensions?: { type?: string; code?: string } }> } | undefined;
        const errors = payload?.errors ?? [];
        const authFailed = status === 401 || errors.some(error => /authentication/i.test(`${error.extensions?.type ?? ''} ${error.extensions?.code ?? ''}`));
        if (status !== 200 || errors.length || !payload?.data) {
            const message = errors.map(error => error.message ?? '').filter(Boolean).join('; ').slice(0, 300) || `HTTP ${status}`;
            throw new QaapLinearApiError(`Linear API: ${message}`, status === 200 ? (authFailed ? 401 : 400) : status, authFailed);
        }
        return payload.data;
    }

    protected async tokenRequest(form: Record<string, string>): Promise<QaapLinearTokenSet> {
        const { status, json } = await this.request('/oauth/token', {
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams(form).toString(),
        });
        const body = json as { access_token?: string; refresh_token?: string; expires_in?: number; error?: string } | undefined;
        if (status !== 200 || !body?.access_token) {
            // Only `invalid_grant` (the code or refresh token is spent or revoked) is permanent. `invalid_client` is our
            // configuration (a wrong secret) and must not break every installation for good.
            throw new QaapLinearApiError(`Linear OAuth: ${body?.error ?? `HTTP ${status}`}`, status, body?.error === 'invalid_grant');
        }
        return {
            accessToken: body.access_token,
            ...(body.refresh_token ? { refreshToken: body.refresh_token } : {}),
            ...(typeof body.expires_in === 'number' && body.expires_in > 0 ? { expiresAt: Date.now() + body.expires_in * 1000 } : {}),
        };
    }

    protected async request(path: string, init: { method: string; headers: Record<string, string>; body: string }): Promise<{ status: number; json: unknown }> {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
        try {
            const response = await fetch(`${this.apiBaseUrl()}${path}`, { ...init, signal: controller.signal, redirect: 'error' });
            const text = await response.text();
            if (text.length > MAX_RESPONSE_BYTES) {
                throw new QaapLinearApiError('Linear response too large', 502, false);
            }
            let json: unknown;
            try {
                json = text ? JSON.parse(text) : undefined;
            } catch {
                json = undefined;
            }
            return { status: response.status, json };
        } catch (error) {
            if (error instanceof QaapLinearApiError) {
                throw error;
            }
            throw new QaapLinearApiError(`Linear unreachable: ${error instanceof Error ? error.name : 'error'}`, 503, false);
        } finally {
            clearTimeout(timer);
        }
    }
}
