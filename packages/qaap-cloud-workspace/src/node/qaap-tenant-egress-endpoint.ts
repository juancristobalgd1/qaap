// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import type { BackendApplicationContribution } from '@theia/core/lib/node';
import type { Application, Request, Response } from '@theia/core/shared/express';
import { isQaapTenantBackendMode } from '@theia/qaap-adapters/lib/common/qaap-tenant-backend-auth';
import { QaapGithubAuthGuard } from '@theia/qaap-shared-core/lib/node/qaap-github-auth-guard';
import { QaapAsyncRoute } from '@theia/qaap-shared-core/lib/node/qaap-async-route';
import {
    QAAP_TENANT_EGRESS_HOSTS_PATH,
    QAAP_TENANT_EGRESS_MAX_HOSTS,
    type QaapTenantEgressHostList,
} from '@theia/qaap-shared-core/lib/common/qaap-tenant-egress-client';
import { QaapDockerOrchestrator } from './qaap-docker-orchestrator';
import { QaapTenantEgressAllowlist } from './qaap-tenant-egress-allowlist';
import { QaapTenantEgressHostValidator } from './qaap-tenant-egress-host-validator';

const DEFAULT_SOURCE = 'manual';

type QaapTenantEgressReloadState = 'reloaded' | 'not-running' | 'failed';
const SOURCE_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/**
 * The signed-in user's own extra egress hosts (`GET`/`POST`/`DELETE /qaap/api/tenant/egress/hosts`).
 *
 * Security model: only the BROWSER SESSION of the owner can widen the owner's egress.
 * - It is a control-plane path (see `isControlPlanePath` in the tenant proxy): the proxy never forwards it
 *   to a tenant backend, and a tenant backend that somehow runs this module answers 404.
 * - The owner is always the session's login. A `login` parameter is never read.
 * - The tenant-backend assertion header, a personal API token and skip-auth do not count as a session
 *   (401 / 403), so neither a workspace nor an agent holding a token can add hosts.
 * - Mutations carry the same CSRF bar as the other cookie-authenticated mutations (`Sec-Fetch-Site` same-origin
 *   or JSON content type), checked after authentication.
 */
@injectable()
export class QaapTenantEgressEndpoint implements BackendApplicationContribution {

    @inject(QaapGithubAuthGuard)
    protected readonly auth: QaapGithubAuthGuard;

    @inject(QaapTenantEgressAllowlist)
    protected readonly allowlist: QaapTenantEgressAllowlist;

    @inject(QaapTenantEgressHostValidator)
    protected readonly validator: QaapTenantEgressHostValidator;

    @inject(QaapDockerOrchestrator)
    protected readonly docker: QaapDockerOrchestrator;

    configure(app: Application): void {
        app.get(QAAP_TENANT_EGRESS_HOSTS_PATH, QaapAsyncRoute.wrap('qaap-tenant-egress-list', (req, res) => this.handleList(req, res)));
        app.post(QAAP_TENANT_EGRESS_HOSTS_PATH, QaapAsyncRoute.wrap('qaap-tenant-egress-add', (req, res) => this.handleAdd(req, res)));
        app.delete(QAAP_TENANT_EGRESS_HOSTS_PATH, QaapAsyncRoute.wrap('qaap-tenant-egress-remove', (req, res) => this.handleRemove(req, res)));
    }

    protected async handleList(req: Request, res: Response): Promise<void> {
        const login = this.requireOwnerSession(req, res, false);
        if (!login) {
            return;
        }
        const body: QaapTenantEgressHostList = { hosts: this.allowlist.list(login), max: QAAP_TENANT_EGRESS_MAX_HOSTS };
        res.set('Cache-Control', 'no-store').json(body);
    }

    protected async handleAdd(req: Request, res: Response): Promise<void> {
        const login = this.requireOwnerSession(req, res, true);
        if (!login) {
            return;
        }
        const body = (req.body ?? {}) as { host?: unknown; source?: unknown };
        const verdict = this.validator.validate(body.host);
        if (!verdict.ok) {
            res.status(400).json({ error: verdict.message, code: `egress-host-${verdict.code}` });
            return;
        }
        const source = typeof body.source === 'string' && SOURCE_PATTERN.test(body.source) ? body.source : DEFAULT_SOURCE;
        const result = this.allowlist.add(login, verdict.host, source);
        if (result.status === 'limit') {
            res.status(409).json({
                error: `At most ${QAAP_TENANT_EGRESS_MAX_HOSTS} extra hosts can be allowed; remove one first.`,
                code: 'egress-host-limit',
            });
            return;
        }
        let reload: QaapTenantEgressReloadState;
        try {
            reload = await this.apply(login);
        } catch (error) {
            if (result.status === 'added') {
                // Never leave a host the proxy could not be told about.
                this.allowlist.remove(login, verdict.host);
                await this.allowlist.materialize(login).catch(() => undefined);
            }
            throw error;
        }
        if (result.status === 'added') {
            this.auth.logSecurityEvent('tenant_egress_host_add', { userLogin: login, host: verdict.host, source });
        }
        res.set('Cache-Control', 'no-store').status(result.status === 'added' ? 201 : 200)
            .json({ ...result.entry, reloaded: reload === 'reloaded', reloadFailed: reload === 'failed' });
    }

    protected async handleRemove(req: Request, res: Response): Promise<void> {
        const login = this.requireOwnerSession(req, res, true);
        if (!login) {
            return;
        }
        const requested = typeof req.query.host === 'string' ? req.query.host : (req.body as { host?: unknown } | undefined)?.host;
        const verdict = this.validator.validate(requested);
        if (!verdict.ok) {
            res.status(400).json({ error: verdict.message, code: `egress-host-${verdict.code}` });
            return;
        }
        const removed = this.allowlist.remove(login, verdict.host);
        if (removed) {
            this.auth.logSecurityEvent('tenant_egress_host_remove', { userLogin: login, host: verdict.host });
        }
        const reload = await this.apply(login);
        // `reloadFailed`: the host is gone from the file, but the RUNNING proxy may keep allowing it until its
        // next restart. A removal is a revocation, so the caller must be able to tell the user.
        res.set('Cache-Control', 'no-store').status(200)
            .json({ host: verdict.host, removed, reloaded: reload === 'reloaded', reloadFailed: reload === 'failed' });
    }

    /**
     * Writes the tenant's list to disk, then tells its Squid (if running) to read it again.
     * `not-running`: no proxy to signal (it reads the file when it starts); `failed`: a proxy may be running
     * with the previous list.
     */
    protected async apply(login: string): Promise<QaapTenantEgressReloadState> {
        await this.allowlist.materialize(login);
        try {
            return await this.docker.reloadTenantEgressProxy(login) ? 'reloaded' : 'not-running';
        } catch (error) {
            // The file is current: a proxy that missed the signal reads it at its next (re)start.
            console.warn(`[qaap-tenant-egress] could not signal the Squid proxy of ${login}: ${error instanceof Error ? error.message : String(error)}`);
            return 'failed';
        }
    }

    /**
     * The login of the signed-in BROWSER session, or `undefined` after answering the request.
     * Authentication comes first, so a caller without a session always sees 401 whatever else it sent.
     */
    protected requireOwnerSession(req: Request, res: Response, mutation: boolean): string | undefined {
        if (isQaapTenantBackendMode()) {
            res.status(404).end();
            return undefined;
        }
        if (this.auth.hasBearerApiToken(req)) {
            res.status(403).json({ error: 'API tokens cannot change the egress allowlist; sign in with the browser.' });
            return undefined;
        }
        const session = this.auth.resolveGithubSession(req);
        if (!session) {
            res.status(401).json({ error: 'Sign in first.' });
            return undefined;
        }
        if (mutation) {
            // `same-site` is refused too: sibling subdomains (previews of user apps) send the session cookie.
            const fetchSite = req.headers['sec-fetch-site'];
            if (fetchSite !== undefined && fetchSite !== 'same-origin' && fetchSite !== 'none') {
                res.status(403).json({ error: 'Cross-site request refused.' });
                return undefined;
            }
            if (req.method === 'POST' && fetchSite === undefined && !/^application\/json\s*(?:;|$)/i.test(req.headers['content-type'] ?? '')) {
                res.status(415).json({ error: 'Send the request as application/json.' });
                return undefined;
            }
        }
        return session.stored.user.login;
    }
}
