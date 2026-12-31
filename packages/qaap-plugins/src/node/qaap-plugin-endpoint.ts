// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as path from 'path';
import { inject, injectable } from '@theia/core/shared/inversify';
import type { BackendApplicationContribution } from '@theia/core/lib/node';
import type { Application, NextFunction, Request, Response } from '@theia/core/shared/express';
import { json } from 'body-parser';
import { QaapGithubAuthGuard } from '@theia/qaap-shared-core/lib/node/qaap-github-auth-guard';
import { QaapAsyncRoute } from '@theia/qaap-shared-core/lib/node/qaap-async-route';
import { normalizeQaapPluginOwner } from '../common/qaap-plugin-owner';
import {
    QAAP_PLUGINS_API_PATH,
    QAAP_PLUGIN_CATALOG_TABS,
    QaapPluginCatalogQuery,
    QaapPluginCatalogTab,
    QaapPluginError,
    QaapPluginErrorBody,
    QaapPluginErrorCode,
    QaapPluginMarketplaceAddRequest,
} from '../common/qaap-plugin-types';
import { QaapPluginCatalogService } from './qaap-plugin-catalog-service';
import { QaapPluginInstaller } from './qaap-plugin-installer';
import { findQaapPluginIcon } from './qaap-plugin-icons';
import { QaapPluginMessages } from './qaap-plugin-messages';
import { isQaapPluginsEnabled } from './qaap-plugin-storage';

const MAX_TEXT_LENGTH = 300;

const STATUS_BY_CODE: Partial<Record<QaapPluginErrorCode, number>> = {
    'not-found': 404,
    'not-installed': 404,
    'marketplace-exists': 409,
    'already-installed': 409,
    'reserved-name': 409,
    'fetch-failed': 502,
    'limit-exceeded': 413,
    'local-sources-disabled': 403,
};

/**
 * The browser's door to plugin marketplaces and installs (`QAAP_PLUGINS_API_PATH`). Behind the `QAAP_PLUGINS`
 * flag: with the flag off every route answers 404 before anything else runs.
 *
 * - The owner is the authenticated session's login, never a request parameter.
 * - A personal API token does not count: agents never manage plugins.
 * - Mutations carry the same CSRF bar as the user MCP endpoint (same-origin fetch metadata, or JSON).
 * - Errors are `{ error: <code>, message: <localized> }`; the message never names a token, path or host secret.
 */
@injectable()
export class QaapPluginEndpoint implements BackendApplicationContribution {

    @inject(QaapGithubAuthGuard)
    protected readonly auth: QaapGithubAuthGuard;

    @inject(QaapPluginCatalogService)
    protected readonly catalog: QaapPluginCatalogService;

    @inject(QaapPluginInstaller)
    protected readonly installer: QaapPluginInstaller;

    configure(app: Application): void {
        const base = QAAP_PLUGINS_API_PATH;
        app.use(base, (req: Request, res: Response, next: NextFunction) => {
            if (isQaapPluginsEnabled()) {
                next();
                return;
            }
            res.status(404).json({ error: 'not-found', message: QaapPluginMessages.of('not-found') } satisfies QaapPluginErrorBody);
        });
        app.use(base, json({ limit: '16kb' }));
        app.get(`${base}/marketplaces`, QaapAsyncRoute.wrap('qaap-plugins-marketplaces', (req, res) => this.handleListMarketplaces(req, res)));
        app.post(`${base}/marketplaces`, QaapAsyncRoute.wrap('qaap-plugins-marketplace-add', (req, res) => this.handleAddMarketplace(req, res)));
        app.delete(`${base}/marketplaces/:name`, QaapAsyncRoute.wrap('qaap-plugins-marketplace-remove', (req, res) => this.handleRemoveMarketplace(req, res)));
        app.post(`${base}/marketplaces/:name/refresh`, QaapAsyncRoute.wrap('qaap-plugins-marketplace-refresh', (req, res) => this.handleRefreshMarketplace(req, res)));
        app.put(`${base}/marketplaces/:name`, QaapAsyncRoute.wrap('qaap-plugins-marketplace-enable', (req, res) => this.handleSetMarketplaceEnabled(req, res)));
        app.get(`${base}/catalog`, QaapAsyncRoute.wrap('qaap-plugins-catalog', (req, res) => this.handleCatalog(req, res)));
        app.get(`${base}/catalog/:id/details`, QaapAsyncRoute.wrap('qaap-plugins-details', (req, res) => this.handleDetails(req, res)));
        // Session-gated like the other routes (each route checks the owner itself, so the ownership guard sees it);
        // `private` keeps shared caches from holding a signed-in user's icon.
        const sendIcon = (extension: '.png' | '.svg', req: Request, res: Response): void => {
            const file = findQaapPluginIcon(String(req.params.name), String(req.params.marketplace));
            if (file && path.extname(file) === extension) {
                const headers: Record<string, string> = { 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, max-age=86400' };
                if (extension === '.svg') {
                    // An icon is only ever shown as an image: no scripts, no external loads if the file is opened directly.
                    headers['Content-Security-Policy'] = 'default-src \'none\'; style-src \'unsafe-inline\'';
                }
                // `dotfiles: 'allow'`: Express 5 (send v1) would otherwise 404 any path with a dot segment, such as a
                // checkout under `.claude/` or an install under `~/.qaap`. Safe here because `file` comes from
                // `findQaapPluginIcon`, which only maps names from fixed tables (`Object.hasOwn(SOURCES, name)`,
                // `QAAP_BUILTIN_PLUGINS.find`, `isQaapOfficeAppName`) to files inside this package's icon folder.
                res.set(headers).sendFile(file, { maxAge: '1d', dotfiles: 'allow' });
            } else {
                this.sendError(res, 'not-found');
            }
        };
        app.get(`${base}/icons/:marketplace/:name.png`, (req, res) => {
            if (this.requireOwner(req, res, false) !== undefined) {
                sendIcon('.png', req, res);
            }
        });
        app.get(`${base}/icons/:marketplace/:name.svg`, (req, res) => {
            if (this.requireOwner(req, res, false) !== undefined) {
                sendIcon('.svg', req, res);
            }
        });
        app.get(`${base}/installed`, QaapAsyncRoute.wrap('qaap-plugins-installed', (req, res) => this.handleListInstalled(req, res)));
        app.get(`${base}/installed/:id/apps/:surfaceId`, QaapAsyncRoute.wrap('qaap-plugins-app', (req, res) => this.handleReadApp(req, res)));
        app.post(`${base}/install`, QaapAsyncRoute.wrap('qaap-plugins-install', (req, res) => this.handleInstall(req, res)));
        app.post(`${base}/installed/:id/update`, QaapAsyncRoute.wrap('qaap-plugins-update', (req, res) => this.handleUpdate(req, res)));
        app.put(`${base}/installed/:id`, QaapAsyncRoute.wrap('qaap-plugins-installed-enable', (req, res) => this.handleSetInstalledEnabled(req, res)));
        app.delete(`${base}/installed/:id`, QaapAsyncRoute.wrap('qaap-plugins-uninstall', (req, res) => this.handleUninstall(req, res)));
    }

    protected async handleListMarketplaces(req: Request, res: Response): Promise<void> {
        const owner = this.requireOwner(req, res, false);
        if (owner) {
            await this.answer(res, async () => this.send(res, 200, {
                marketplaces: this.catalog.listMarketplaces(owner),
                capabilities: this.catalog.capabilities(),
            }));
        }
    }

    protected async handleAddMarketplace(req: Request, res: Response): Promise<void> {
        const owner = this.requireOwner(req, res, true);
        if (!owner) {
            return;
        }
        const body = this.readBody<Partial<QaapPluginMarketplaceAddRequest>>(req);
        if (typeof body.source !== 'string' || body.source.length > MAX_TEXT_LENGTH || (body.ref !== undefined && typeof body.ref !== 'string')) {
            this.sendError(res, 'invalid-input');
            return;
        }
        await this.answer(res, async () => {
            const marketplace = await this.catalog.addMarketplace(owner, body.source!.trim(), body.ref);
            this.auth.logSecurityEvent('plugin_marketplace_add', { userLogin: owner, marketplace: marketplace.name });
            this.send(res, 201, marketplace);
        });
    }

    protected async handleRemoveMarketplace(req: Request, res: Response): Promise<void> {
        const owner = this.requireOwner(req, res, true);
        if (owner) {
            await this.answer(res, async () => {
                const name = String(req.params.name);
                this.catalog.removeMarketplace(owner, name);
                this.auth.logSecurityEvent('plugin_marketplace_remove', { userLogin: owner, marketplace: name });
                this.send(res, 200, { removed: true });
            });
        }
    }

    protected async handleRefreshMarketplace(req: Request, res: Response): Promise<void> {
        const owner = this.requireOwner(req, res, true);
        if (owner) {
            await this.answer(res, async () => this.send(res, 200, await this.catalog.refreshMarketplace(owner, String(req.params.name))));
        }
    }

    protected async handleSetMarketplaceEnabled(req: Request, res: Response): Promise<void> {
        const owner = this.requireOwner(req, res, true);
        if (!owner) {
            return;
        }
        const enabled = this.readEnabled(req, res);
        if (enabled === undefined) {
            return;
        }
        await this.answer(res, async () => this.send(res, 200, this.catalog.setMarketplaceEnabled(owner, String(req.params.name), enabled)));
    }

    protected async handleCatalog(req: Request, res: Response): Promise<void> {
        const owner = this.requireOwner(req, res, false);
        if (!owner) {
            return;
        }
        const tab = req.query.tab;
        if (tab !== undefined && (typeof tab !== 'string' || !QAAP_PLUGIN_CATALOG_TABS.includes(tab as QaapPluginCatalogTab))) {
            this.sendError(res, 'invalid-input');
            return;
        }
        const q = req.query.q;
        if (q !== undefined && (typeof q !== 'string' || q.length > MAX_TEXT_LENGTH)) {
            this.sendError(res, 'invalid-input');
            return;
        }
        const query: QaapPluginCatalogQuery = { tab: tab as QaapPluginCatalogTab | undefined, q: q as string | undefined };
        await this.answer(res, async () => this.send(res, 200, { entries: await this.catalog.getCatalog(owner, query) }));
    }

    protected async handleListInstalled(req: Request, res: Response): Promise<void> {
        const owner = this.requireOwner(req, res, false);
        if (owner) {
            await this.answer(res, async () => this.send(res, 200, { plugins: this.catalog.listInstalled(owner) }));
        }
    }

    protected async handleDetails(req: Request, res: Response): Promise<void> {
        const owner = this.requireOwner(req, res, false);
        if (owner) {
            await this.answer(res, async () => this.send(res, 200, await this.installer.details(owner, String(req.params.id))));
        }
    }

    protected async handleReadApp(req: Request, res: Response): Promise<void> {
        const owner = this.requireOwner(req, res, false);
        if (owner) {
            await this.answer(res, async () => {
                const html = this.installer.readApp(owner, String(req.params.id), String(req.params.surfaceId));
                res.set('X-Content-Type-Options', 'nosniff');
                this.send(res, 200, { html });
            });
        }
    }

    protected async handleInstall(req: Request, res: Response): Promise<void> {
        const owner = this.requireOwner(req, res, true);
        if (!owner) {
            return;
        }
        const id = this.readBody<{ id?: unknown }>(req).id;
        if (typeof id !== 'string' || id.length > MAX_TEXT_LENGTH) {
            this.sendError(res, 'invalid-input');
            return;
        }
        await this.answer(res, async () => {
            const plugin = await this.installer.install(owner, id);
            this.auth.logSecurityEvent('plugin_install', { userLogin: owner, plugin: plugin.id, sha: plugin.sha });
            this.send(res, 201, this.catalog.listInstalled(owner).find(item => item.id === plugin.id));
        });
    }

    protected async handleUpdate(req: Request, res: Response): Promise<void> {
        const owner = this.requireOwner(req, res, true);
        if (owner) {
            await this.answer(res, async () => {
                const plugin = await this.installer.update(owner, String(req.params.id));
                this.auth.logSecurityEvent('plugin_update', { userLogin: owner, plugin: plugin.id, sha: plugin.sha });
                this.send(res, 200, this.catalog.listInstalled(owner).find(item => item.id === plugin.id));
            });
        }
    }

    protected async handleSetInstalledEnabled(req: Request, res: Response): Promise<void> {
        const owner = this.requireOwner(req, res, true);
        if (!owner) {
            return;
        }
        const enabled = this.readEnabled(req, res);
        if (enabled === undefined) {
            return;
        }
        await this.answer(res, async () => {
            const plugin = await this.installer.setEnabled(owner, String(req.params.id), enabled);
            this.send(res, 200, this.catalog.listInstalled(owner).find(item => item.id === plugin.id));
        });
    }

    protected async handleUninstall(req: Request, res: Response): Promise<void> {
        const owner = this.requireOwner(req, res, true);
        if (owner) {
            await this.answer(res, async () => {
                const id = String(req.params.id);
                await this.installer.uninstall(owner, id);
                this.auth.logSecurityEvent('plugin_uninstall', { userLogin: owner, plugin: id });
                this.send(res, 200, { removed: true });
            });
        }
    }

    protected readBody<T extends object>(req: Request): Partial<T> {
        return (req.body !== null && typeof req.body === 'object' ? req.body : {}) as Partial<T>;
    }

    /** The `enabled` flag of a body, or `undefined` after answering 400. */
    protected readEnabled(req: Request, res: Response): boolean | undefined {
        const enabled = this.readBody<{ enabled?: unknown }>(req).enabled;
        if (typeof enabled !== 'boolean') {
            this.sendError(res, 'invalid-input');
            return undefined;
        }
        return enabled;
    }

    /** Runs `operation`, mapping the stable plugin errors to HTTP statuses. Anything else is a server error. */
    protected async answer(res: Response, operation: () => Promise<void>): Promise<void> {
        try {
            await operation();
        } catch (error) {
            if (error instanceof QaapPluginError) {
                this.sendError(res, error.code);
                return;
            }
            throw error;
        }
    }

    protected sendError(res: Response, code: QaapPluginErrorCode): void {
        const status = STATUS_BY_CODE[code] ?? (code === 'unauthorized' ? 401 : code === 'api-token' || code === 'cross-site' ? 403 : code === 'json-required' ? 415 : 400);
        const body: QaapPluginErrorBody = { error: code, message: QaapPluginMessages.of(code) };
        res.status(status).json(body);
    }

    protected send(res: Response, status: number, body: unknown): void {
        res.set('Cache-Control', 'no-store').status(status).json(body);
    }

    /** The signed-in owner's login, or `undefined` after answering. Authentication comes before every other check. */
    protected requireOwner(req: Request, res: Response, mutation: boolean): string | undefined {
        const context = this.auth.authenticate(req);
        if (context.kind === 'unauthorized') {
            this.sendError(res, 'unauthorized');
            return undefined;
        }
        if (context.kind === 'authenticated' && context.apiTokenId) {
            this.sendError(res, 'api-token');
            return undefined;
        }
        if (mutation) {
            // `same-site` is refused too: sibling subdomains (previews of user apps) send the session cookie.
            const fetchSite = req.headers['sec-fetch-site'];
            if (fetchSite !== undefined && fetchSite !== 'same-origin' && fetchSite !== 'none') {
                this.sendError(res, 'cross-site');
                return undefined;
            }
            if (req.method !== 'DELETE' && fetchSite === undefined && !/^application\/json\s*(?:;|$)/i.test(req.headers['content-type'] ?? '')) {
                this.sendError(res, 'json-required');
                return undefined;
            }
        }
        // GitHub logins are case-insensitive: one account, one key in every owner-scoped table.
        return normalizeQaapPluginOwner(context.userLogin);
    }
}
