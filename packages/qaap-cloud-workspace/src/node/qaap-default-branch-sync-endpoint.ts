// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import type { Application, Request, Response } from '@theia/core/shared/express';
import { BackendApplicationContribution } from '@theia/core/lib/node';
import { json } from 'body-parser';
import { QAAP_CONTAINER_CWD_ERROR } from '@theia/qaap-adapters/lib/common/qaap-workspace-container-path';
import {
    QAAP_DEFAULT_BRANCH_SYNC_GLOBAL_PATH,
    QAAP_DEFAULT_BRANCH_SYNC_PREFERENCES_PATH,
    QAAP_DEFAULT_BRANCH_SYNC_PREFERENCE_PATH,
    QAAP_DEFAULT_BRANCH_SYNC_RUN_PATH,
    QAAP_DEFAULT_BRANCH_SYNC_STATUS_PATH,
    type QaapDefaultBranchSyncPreferencesResponse,
} from '@theia/qaap-shared-core/lib/common/qaap-default-branch-sync';
import { QaapGithubAuthGuard, type QaapGithubAuthContext } from '@theia/qaap-shared-core/lib/node/qaap-github-auth-guard';
import { QaapDefaultBranchSyncService } from './qaap-default-branch-sync-service';

const BODY_LIMIT = '8kb';

/** HTTP surface of "Keep <default branch> up to date" (see `qaap-default-branch-sync.ts` for the contract). */
@injectable()
export class QaapDefaultBranchSyncEndpoint implements BackendApplicationContribution {

    @inject(QaapDefaultBranchSyncService)
    protected readonly service: QaapDefaultBranchSyncService;

    @inject(QaapGithubAuthGuard)
    protected readonly auth: QaapGithubAuthGuard;

    configure(app: Application): void {
        app.post(QAAP_DEFAULT_BRANCH_SYNC_STATUS_PATH, json({ limit: BODY_LIMIT }), (req, res) => {
            void this.handle(req, res, async (cwd, login, token) => {
                res.json(await this.service.status(cwd, login, token));
            });
        });
        app.post(QAAP_DEFAULT_BRANCH_SYNC_RUN_PATH, json({ limit: BODY_LIMIT }), (req, res) => {
            void this.handle(req, res, async (cwd, login, token) => {
                res.json(await this.service.sync(cwd, login, token));
            });
        });
        app.post(QAAP_DEFAULT_BRANCH_SYNC_PREFERENCE_PATH, json({ limit: BODY_LIMIT }), (req, res) => {
            void this.handle(req, res, async (cwd, login) => {
                const body = (req.body ?? {}) as { autoSync?: unknown; snooze?: unknown; resetAutoSync?: unknown };
                const preference = await this.service.updatePreference(cwd, login, {
                    autoSync: typeof body.autoSync === 'boolean' ? body.autoSync : undefined,
                    snooze: typeof body.snooze === 'boolean' ? body.snooze : undefined,
                    resetAutoSync: body.resetAutoSync === true ? true : undefined,
                });
                if (!preference) {
                    res.status(400).json({ error: 'The project is not a git repository.' });
                    return;
                }
                res.json(preference);
            });
        });
        app.post(QAAP_DEFAULT_BRANCH_SYNC_GLOBAL_PATH, json({ limit: BODY_LIMIT }), (req, res) => {
            const ctx = this.requireAuth(req, res);
            if (!ctx) {
                return;
            }
            const body = (req.body ?? {}) as { autoSyncAll?: unknown };
            if (typeof body.autoSyncAll !== 'boolean') {
                res.status(400).json({ error: '"autoSyncAll" must be a boolean.' });
                return;
            }
            res.json({ autoSyncAll: this.service.setAutoSyncAll(this.auth.resolveUserLogin(ctx), body.autoSyncAll) });
        });
        app.get(QAAP_DEFAULT_BRANCH_SYNC_PREFERENCES_PATH, (req, res) => {
            const ctx = this.requireAuth(req, res);
            if (!ctx) {
                return;
            }
            const login = this.auth.resolveUserLogin(ctx);
            res.json({
                projects: this.service.listPreferences(login),
                autoSyncAll: this.service.getAutoSyncAll(login),
            } satisfies QaapDefaultBranchSyncPreferencesResponse);
        });
    }

    protected async handle(req: Request, res: Response,
        run: (cwd: string, login: string | undefined, token: string | undefined) => Promise<void>): Promise<void> {
        const ctx = this.requireAuth(req, res);
        if (!ctx) {
            return;
        }
        const body = (req.body ?? {}) as { cwd?: unknown };
        if (typeof body.cwd !== 'string' || !body.cwd.trim()) {
            res.status(400).json({ error: '"cwd" is required.' });
            return;
        }
        const resolved = this.auth.resolveOwnedRepositoryCwd(ctx, body.cwd);
        if (resolved.kind === 'needs-project') {
            res.status(400).json({ error: QAAP_CONTAINER_CWD_ERROR });
            return;
        }
        if (resolved.kind !== 'ok') {
            this.auth.denyForbidden(res, req, 'workspace_path', { cwd: body.cwd });
            return;
        }
        try {
            const token = ctx.kind === 'authenticated' ? ctx.session?.accessToken : undefined;
            await run(resolved.cwd, this.auth.resolveUserLogin(ctx), token);
        } catch (error) {
            console.warn('[qaap-default-branch-sync] request failed:', error instanceof Error ? error.message : String(error));
            if (!res.headersSent) {
                res.status(500).json({ error: 'Could not check the default branch.' });
            }
        }
    }

    protected requireAuth(req: Request, res: Response): QaapGithubAuthContext | undefined {
        const ctx = this.auth.authenticate(req);
        if (ctx.kind === 'unauthorized') {
            res.status(401).json({ error: 'Not signed in' });
            return undefined;
        }
        return ctx;
    }
}
