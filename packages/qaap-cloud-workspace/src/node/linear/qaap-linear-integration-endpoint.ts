// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { createHash, randomBytes } from 'crypto';
import { inject, injectable } from '@theia/core/shared/inversify';
import type { BackendApplicationContribution } from '@theia/core/lib/node';
import type { Application, Request, Response } from '@theia/core/shared/express';
import { nls } from '@theia/core/lib/common/nls';
import { json } from 'body-parser';
import { QaapAuthSessionUser } from '@theia/qaap-adapters/lib/common/qaap-github-api-types';
import { QaapGithubAuthGuard } from '@theia/qaap-shared-core/lib/node/qaap-github-auth-guard';
import { QaapAsyncRoute } from '@theia/qaap-shared-core/lib/node/qaap-async-route';
import { fetchGithubRepositoryAccess } from '@theia/qaap-shared-core/lib/node/qaap-github-api';
import {
    QAAP_LINEAR_INTEGRATION_API_PATH,
    QAAP_LINEAR_OAUTH_CALLBACK_PATH,
    type QaapLinearIntegrationStatus,
    type QaapLinearScopeKind,
    type QaapLinearWorkspaceDto,
} from '@theia/qaap-shared-core/lib/common/qaap-linear-integration-client';
import { isExternalTaskRepositoryAllowed } from '../qaap-external-task-intake';
import { QaapExternalIntegrationStoreError, type QaapExternalIntegrationOwner } from '../qaap-external-integration-store';
import { QAAP_LINEAR_APP_SCOPES, QAAP_LINEAR_USER_SCOPES, QaapExternalIntegrationStoreProvider, QaapLinearConfig } from './qaap-linear-config';
import { QaapLinearApi } from './qaap-linear-api';
import { QaapLinearTokenService } from './qaap-linear-token-service';

const STATE_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING_STATES = 1000;
const REPOSITORY_PATTERN = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9_.-]{1,100})$/;
const ID_PATTERN = /^[A-Za-z0-9-]{1,64}$/;

interface PendingOAuth {
    readonly purpose: 'install' | 'link';
    readonly owner: QaapExternalIntegrationOwner;
    readonly verifier: string;
    readonly createdAt: number;
}

namespace QaapLinearMessages {
    export const signIn = (): string => nls.localize('qaap/linear/signIn', 'Sign in first.');
    export const browserOnly = (): string => nls.localize('qaap/linear/browserOnly', 'Use the app in the browser for this.');
    export const crossSite = (): string => nls.localize('qaap/linear/crossSite', 'Cross-site request refused.');
    export const githubIdRequired = (): string => nls.localize('qaap/linear/githubIdRequired', 'Sign out and sign in again first.');
    export const notConfigured = (): string => nls.localize('qaap/linear/notConfigured', 'Linear is not set up on this server yet.');
    export const sealing = (): string => nls.localize('qaap/linear/sealingUnavailable', 'Linear cannot be connected right now. Contact support.');
    export const notLinked = (): string => nls.localize('qaap/linear/notLinked', 'Link your Linear account in this workspace first.');
    export const notInstaller = (): string => nls.localize('qaap/linear/notInstaller', 'Only the person who installed Qaaq in this workspace can remove it here. An admin can also remove it in Linear.');
    export const invalidRepository = (): string => nls.localize('qaap/linear/invalidRepository', 'Write the repository as owner/name.');
    export const noPush = (): string => nls.localize('qaap/linear/noPush', 'You need push access to that repository.');
    export const notAllowed = (): string => nls.localize('qaap/linear/repositoryNotAllowed', 'That repository is not allowed on this server.');
    export const invalidInput = (): string => nls.localize('qaap/linear/invalidInput', 'The request is not valid.');
    export const unavailable = (): string => nls.localize('qaap/linear/unavailable', 'Linear did not answer. Try again in a moment.');
}

/**
 * Settings → Integrations → Linear, on the control plane only (`/qaap/api/integrations/linear`, a control-plane path the
 * proxy never forwards; 404 in a tenant backend and while `QAAP_EXTERNAL_TASKS_LINEAR` is off).
 *
 * Same bar as the remote SSH servers: the browser session of the owner (never a personal API token), the session's
 * stable GitHub account id, and the same-origin check on mutations. The OAuth flows (doc/qaap-external-task-linear.md,
 * "Vinculación"): the `state` is kept here, one use, ten minutes, with the PKCE verifier and the account that started it;
 * the callback is accepted only when the browser that lands on it carries that same account's session. A link URL sent
 * to someone else therefore fails instead of binding their Linear user to the sender's Qaaq account.
 */
@injectable()
export class QaapLinearIntegrationEndpoint implements BackendApplicationContribution {

    @inject(QaapGithubAuthGuard)
    protected readonly auth: QaapGithubAuthGuard;

    @inject(QaapLinearConfig)
    protected readonly config: QaapLinearConfig;

    @inject(QaapLinearApi)
    protected readonly api: QaapLinearApi;

    @inject(QaapLinearTokenService)
    protected readonly tokens: QaapLinearTokenService;

    @inject(QaapExternalIntegrationStoreProvider)
    protected readonly stores: QaapExternalIntegrationStoreProvider;

    protected readonly pending = new Map<string, PendingOAuth>();

    configure(app: Application): void {
        const base = QAAP_LINEAR_INTEGRATION_API_PATH;
        // The webhook has its own raw-body route (QaapLinearWebhookEndpoint); only the settings routes parse JSON.
        const body = json({ limit: '16kb' });
        app.get(base, QaapAsyncRoute.wrap('qaap-linear-status', (req, res) => this.handleStatus(req, res)));
        app.post(`${base}/install`, body, QaapAsyncRoute.wrap('qaap-linear-install', (req, res) => this.handleStart(req, res, 'install')));
        app.post(`${base}/link`, body, QaapAsyncRoute.wrap('qaap-linear-link', (req, res) => this.handleStart(req, res, 'link')));
        app.get(QAAP_LINEAR_OAUTH_CALLBACK_PATH, QaapAsyncRoute.wrap('qaap-linear-callback', (req, res) => this.handleCallback(req, res)));
        app.delete(`${base}/links/:workspaceId`, QaapAsyncRoute.wrap('qaap-linear-unlink', (req, res) => this.handleUnlink(req, res)));
        app.delete(`${base}/installations/:workspaceId`, QaapAsyncRoute.wrap('qaap-linear-uninstall', (req, res) => this.handleUninstall(req, res)));
        app.get(`${base}/workspaces/:workspaceId/scopes`, QaapAsyncRoute.wrap('qaap-linear-scopes', (req, res) => this.handleScopes(req, res)));
        app.put(`${base}/workspaces/:workspaceId/mappings`, body, QaapAsyncRoute.wrap('qaap-linear-map', (req, res) => this.handleSetMapping(req, res)));
        app.delete(`${base}/workspaces/:workspaceId/mappings/:scopeKind/:scopeId`, QaapAsyncRoute.wrap('qaap-linear-unmap', (req, res) => this.handleRemoveMapping(req, res)));
    }

    protected async handleStatus(req: Request, res: Response): Promise<void> {
        if (!this.config.isEnabled()) {
            // Probed on every Settings load: "off" is a 200, not a 404 in the console.
            res.json({ available: false } satisfies QaapLinearIntegrationStatus);
            return;
        }
        const owner = this.requireOwner(req, res, false);
        if (!owner) {
            return;
        }
        const store = this.stores.get();
        const links = store.listLinksFor('linear', owner);
        const workspaceIds = new Set([
            ...links.map(link => link.workspaceId),
            ...store.listInstallations('linear').filter(installation => installation.installedBy.githubId === owner.githubId).map(installation => installation.workspaceId),
        ]);
        const workspaces: QaapLinearWorkspaceDto[] = [];
        for (const workspaceId of workspaceIds) {
            const installation = store.getInstallation('linear', workspaceId);
            if (!installation) {
                continue;
            }
            const link = links.find(candidate => candidate.workspaceId === workspaceId);
            workspaces.push({
                workspaceId,
                name: installation.workspaceName,
                installedByMe: installation.installedBy.githubId === owner.githubId,
                broken: !!installation.brokenAt,
                ...(link ? { linkedAs: link.externalName } : {}),
                mappings: link ? store.listMappings('linear', workspaceId).map(mapping => ({
                    scopeKind: mapping.scopeKind as QaapLinearScopeKind,
                    scopeId: mapping.scopeId,
                    scopeName: mapping.scopeName,
                    repository: `${mapping.owner}/${mapping.repo}`,
                    setByLogin: mapping.setByLogin,
                })) : [],
            });
        }
        res.json({ available: true, configured: this.config.isConfigured(), workspaces } satisfies QaapLinearIntegrationStatus);
    }

    protected async handleStart(req: Request, res: Response, purpose: 'install' | 'link'): Promise<void> {
        const owner = this.requireOwner(req, res, true);
        if (!owner) {
            return;
        }
        const client = this.config.oauthClient();
        if (!client || !this.config.isConfigured()) {
            res.status(503).json({ error: QaapLinearMessages.notConfigured(), code: 'linear-not-configured' });
            return;
        }
        if (purpose === 'install' && !this.stores.get().canSeal()) {
            res.status(503).json({ error: QaapLinearMessages.sealing(), code: 'linear-sealing-unavailable' });
            return;
        }
        this.prunePending();
        const state = randomBytes(32).toString('base64url');
        const verifier = randomBytes(48).toString('base64url');
        this.pending.set(this.stateKey(state), { purpose, owner, verifier, createdAt: Date.now() });
        const authorizeUrl = this.api.authorizeUrl({
            clientId: client.clientId,
            redirectUri: this.config.redirectUri(),
            state,
            codeChallenge: createHash('sha256').update(verifier).digest('base64url'),
            actor: purpose === 'install' ? 'app' : 'user',
            scopes: purpose === 'install' ? QAAP_LINEAR_APP_SCOPES : QAAP_LINEAR_USER_SCOPES,
        });
        res.json({ authorizeUrl });
    }

    /** The browser lands here from Linear; it always leaves with a redirect to Settings carrying a result code. */
    protected async handleCallback(req: Request, res: Response): Promise<void> {
        if (!this.config.isEnabled()) {
            res.status(404).end();
            return;
        }
        const state = typeof req.query.state === 'string' ? req.query.state : '';
        const pending = state ? this.pending.get(this.stateKey(state)) : undefined;
        if (state) {
            this.pending.delete(this.stateKey(state));
        }
        if (!pending || Date.now() - pending.createdAt > STATE_TTL_MS) {
            this.finish(res, 'expired');
            return;
        }
        // The session in THIS browser must be the account that started the flow (CSRF of the link, see the class doc).
        const context = this.auth.authenticate(req);
        const githubId = context.kind === 'authenticated' && !context.apiTokenId ? QaapAuthSessionUser.stableGithubId(context.session.user) : undefined;
        if (githubId !== pending.owner.githubId) {
            this.finish(res, 'session-mismatch');
            return;
        }
        if (typeof req.query.error === 'string' || typeof req.query.code !== 'string' || !req.query.code) {
            this.finish(res, 'denied');
            return;
        }
        const client = this.config.oauthClient();
        if (!client) {
            this.finish(res, 'not-configured');
            return;
        }
        try {
            const tokens = await this.api.exchangeCode(client, { code: req.query.code, redirectUri: this.config.redirectUri(), codeVerifier: pending.verifier });
            const viewer = await this.api.viewer(tokens.accessToken);
            const store = this.stores.get();
            if (pending.purpose === 'install') {
                store.saveInstallation({
                    source: 'linear',
                    workspaceId: viewer.organization.id,
                    workspaceName: viewer.organization.name,
                    appUserId: viewer.id,
                    installedBy: pending.owner,
                    ...(tokens.expiresAt ? { expiresAt: tokens.expiresAt } : {}),
                }, tokens);
                console.info(`[qaap-linear] ${pending.owner.login} installed Qaaq in Linear workspace ${viewer.organization.id}`);
                this.finish(res, 'installed');
                return;
            }
            // The user token only proved who they are. It is not revoked: revoking it might end the admin's own app
            // authorization in Linear (to be confirmed on a real workspace); it is never stored and expires in a day.
            if (!store.getInstallation('linear', viewer.organization.id)) {
                this.finish(res, 'not-installed');
                return;
            }
            store.link({ source: 'linear', workspaceId: viewer.organization.id, externalUserId: viewer.id, externalName: viewer.name, owner: pending.owner });
            console.info(`[qaap-linear] ${pending.owner.login} linked Linear user ${viewer.id} in workspace ${viewer.organization.id}`);
            this.finish(res, 'linked');
        } catch (error) {
            if (error instanceof QaapExternalIntegrationStoreError) {
                this.finish(res, error.code);
                return;
            }
            console.warn(`[qaap-linear] OAuth callback failed: ${error instanceof Error ? error.message : String(error)}`);
            this.finish(res, 'failed');
        }
    }

    protected async handleUnlink(req: Request, res: Response): Promise<void> {
        const owner = this.requireOwner(req, res, true);
        const workspaceId = owner && this.requireId(req, res, 'workspaceId');
        if (!owner || !workspaceId) {
            return;
        }
        this.stores.get().unlink('linear', workspaceId, owner);
        res.status(204).end();
    }

    protected async handleUninstall(req: Request, res: Response): Promise<void> {
        const owner = this.requireOwner(req, res, true);
        const workspaceId = owner && this.requireId(req, res, 'workspaceId');
        if (!owner || !workspaceId) {
            return;
        }
        const store = this.stores.get();
        const installation = store.getInstallation('linear', workspaceId);
        if (!installation) {
            res.status(204).end();
            return;
        }
        if (installation.installedBy.githubId !== owner.githubId) {
            res.status(403).json({ error: QaapLinearMessages.notInstaller(), code: 'linear-not-installer' });
            return;
        }
        const tokens = store.openTokens('linear', workspaceId);
        if (tokens) {
            await this.api.revoke(tokens.accessToken);
        }
        store.removeWorkspace('linear', workspaceId);
        console.info(`[qaap-linear] ${owner.login} removed Qaaq from Linear workspace ${workspaceId}`);
        res.status(204).end();
    }

    protected async handleScopes(req: Request, res: Response): Promise<void> {
        const owner = this.requireOwner(req, res, false);
        const workspaceId = owner && this.requireLinkedWorkspace(req, res, owner);
        if (!owner || !workspaceId) {
            return;
        }
        try {
            const scopes = await this.tokens.withToken(workspaceId, token => this.api.teamsAndProjects(token));
            if (!scopes) {
                res.status(409).json({ error: QaapLinearMessages.unavailable(), code: 'linear-installation-unavailable' });
                return;
            }
            res.json(scopes);
        } catch {
            res.status(502).json({ error: QaapLinearMessages.unavailable(), code: 'linear-unavailable' });
        }
    }

    protected async handleSetMapping(req: Request, res: Response): Promise<void> {
        const owner = this.requireOwner(req, res, true);
        const workspaceId = owner && this.requireLinkedWorkspace(req, res, owner);
        if (!owner || !workspaceId) {
            return;
        }
        const body = (req.body ?? {}) as { scopeKind?: unknown; scopeId?: unknown; scopeName?: unknown; repository?: unknown };
        const scopeKind = body.scopeKind === 'team' || body.scopeKind === 'project' ? body.scopeKind : undefined;
        const scopeId = typeof body.scopeId === 'string' && ID_PATTERN.test(body.scopeId) ? body.scopeId : undefined;
        const scopeName = typeof body.scopeName === 'string' ? body.scopeName.slice(0, 200) : '';
        const match = typeof body.repository === 'string' ? REPOSITORY_PATTERN.exec(body.repository.trim()) : undefined;
        if (!scopeKind || !scopeId) {
            res.status(400).json({ error: QaapLinearMessages.invalidInput(), code: 'linear-invalid-input' });
            return;
        }
        if (!match) {
            res.status(400).json({ error: QaapLinearMessages.invalidRepository(), code: 'linear-invalid-repository' });
            return;
        }
        const [, repoOwner, repoName] = match;
        if (!isExternalTaskRepositoryAllowed(repoOwner, repoName)) {
            res.status(403).json({ error: QaapLinearMessages.notAllowed(), code: 'linear-repository-not-allowed' });
            return;
        }
        // A default is set only by someone who could push there themselves (a default never authorizes anyone else).
        const context = this.auth.authenticate(req);
        const token = context.kind === 'authenticated' ? context.session.accessToken : undefined;
        let access;
        try {
            access = token ? await fetchGithubRepositoryAccess(token, repoOwner, repoName) : undefined;
        } catch {
            access = undefined;
        }
        if (!access?.push || !(access.id > 0)) {
            res.status(403).json({ error: QaapLinearMessages.noPush(), code: 'linear-no-push' });
            return;
        }
        const [fullOwner, fullRepo] = access.fullName.split('/');
        this.stores.get().setMapping({
            source: 'linear', workspaceId, scopeKind, scopeId, scopeName,
            owner: fullOwner || repoOwner, repo: fullRepo || repoName, repositoryId: access.id, setByLogin: owner.login,
        });
        res.status(204).end();
    }

    protected async handleRemoveMapping(req: Request, res: Response): Promise<void> {
        const owner = this.requireOwner(req, res, true);
        const workspaceId = owner && this.requireLinkedWorkspace(req, res, owner);
        if (!owner || !workspaceId) {
            return;
        }
        const scopeKind = req.params.scopeKind === 'team' || req.params.scopeKind === 'project' ? req.params.scopeKind : undefined;
        const scopeId = ID_PATTERN.test(req.params.scopeId ?? '') ? req.params.scopeId : undefined;
        if (!scopeKind || !scopeId) {
            res.status(400).json({ error: QaapLinearMessages.invalidInput(), code: 'linear-invalid-input' });
            return;
        }
        this.stores.get().removeMapping('linear', workspaceId, scopeKind, scopeId);
        res.status(204).end();
    }

    protected finish(res: Response, result: string): void {
        res.redirect(303, `${this.config.settingsUrl()}&result=${encodeURIComponent(result)}`);
    }

    protected stateKey(state: string): string {
        return createHash('sha256').update(state).digest('hex');
    }

    protected prunePending(now: number = Date.now()): void {
        for (const [key, value] of this.pending) {
            if (now - value.createdAt > STATE_TTL_MS || this.pending.size >= MAX_PENDING_STATES) {
                this.pending.delete(key);
            }
        }
    }

    protected requireId(req: Request, res: Response, name: string): string | undefined {
        const value = req.params[name];
        if (typeof value !== 'string' || !ID_PATTERN.test(value)) {
            res.status(400).json({ error: QaapLinearMessages.invalidInput(), code: 'linear-invalid-input' });
            return undefined;
        }
        return value;
    }

    protected requireLinkedWorkspace(req: Request, res: Response, owner: QaapExternalIntegrationOwner): string | undefined {
        const workspaceId = this.requireId(req, res, 'workspaceId');
        if (!workspaceId) {
            return undefined;
        }
        if (!this.stores.get().listLinksFor('linear', owner).some(link => link.workspaceId === workspaceId)) {
            res.status(403).json({ error: QaapLinearMessages.notLinked(), code: 'linear-not-linked' });
            return undefined;
        }
        return workspaceId;
    }

    /** Same bar as the remote SSH endpoint: browser session, stable GitHub id, same-origin mutations. */
    protected requireOwner(req: Request, res: Response, mutation: boolean): QaapExternalIntegrationOwner | undefined {
        if (!this.config.isEnabled()) {
            res.status(404).end();
            return undefined;
        }
        const context = this.auth.authenticate(req);
        if (context.kind === 'unauthorized') {
            res.status(401).json({ error: QaapLinearMessages.signIn(), code: 'linear-unauthorized' });
            return undefined;
        }
        if (context.kind === 'authenticated' && context.apiTokenId) {
            res.status(403).json({ error: QaapLinearMessages.browserOnly(), code: 'linear-api-token' });
            return undefined;
        }
        if (mutation) {
            const fetchSite = req.headers['sec-fetch-site'];
            if (fetchSite !== undefined && fetchSite !== 'same-origin' && fetchSite !== 'none') {
                res.status(403).json({ error: QaapLinearMessages.crossSite(), code: 'linear-cross-site' });
                return undefined;
            }
            if (req.method !== 'DELETE' && fetchSite === undefined && !/^application\/json\s*(?:;|$)/i.test(req.headers['content-type'] ?? '')) {
                res.status(415).json({ error: QaapLinearMessages.invalidInput(), code: 'linear-json-required' });
                return undefined;
            }
        }
        const githubId = context.kind === 'authenticated' ? QaapAuthSessionUser.stableGithubId(context.session.user) : undefined;
        if (githubId === undefined) {
            res.status(403).json({ error: QaapLinearMessages.githubIdRequired(), code: 'linear-github-id-required' });
            return undefined;
        }
        return { login: context.userLogin, githubId };
    }
}
