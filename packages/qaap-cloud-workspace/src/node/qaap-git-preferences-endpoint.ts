// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import type { Application, Request, Response } from '@theia/core/shared/express';
import { BackendApplicationContribution } from '@theia/core/lib/node';
import { json } from 'body-parser';
import {
    QAAP_GIT_PREFERENCES_API_PATH,
    parseQaapGitPreferencesUpdate,
    type QaapGitPreferences,
    type QaapGitPreferencesCapabilities,
    type QaapGitPreferencesResponse,
} from '@theia/qaap-shared-core/lib/common/qaap-git-preferences';
import { QaapGithubAuthGuard, type QaapGithubAuthContext } from '@theia/qaap-shared-core/lib/node/qaap-github-auth-guard';
import { isPullRequestAutofixEnabled, resolvePullRequestAutofixMaxAttempts } from '../common/qaap-pull-request-autofix';
import { isTaskPullRequestEnvEnabled } from './qaap-task-pull-request-flow';
import { resolveQaapWorktreeGcDays } from './qaap-git-preferences-policy';
import { QaapGitPreferencesStore } from './qaap-git-preferences-store';

const BODY_LIMIT = '2kb';

/** HTTP surface of the Git preferences (`GET` and `POST {@link QAAP_GIT_PREFERENCES_API_PATH}`). */
@injectable()
export class QaapGitPreferencesEndpoint implements BackendApplicationContribution {

    @inject(QaapGitPreferencesStore)
    protected readonly store: QaapGitPreferencesStore;

    @inject(QaapGithubAuthGuard)
    protected readonly auth: QaapGithubAuthGuard;

    configure(app: Application): void {
        app.get(QAAP_GIT_PREFERENCES_API_PATH, (req, res) => this.handleGet(req, res));
        app.post(QAAP_GIT_PREFERENCES_API_PATH, json({ limit: BODY_LIMIT }), (req, res) => this.handlePost(req, res));
    }

    protected handleGet(req: Request, res: Response): void {
        const ctx = this.requireAuth(req, res);
        if (!ctx) {
            return;
        }
        res.json(this.response(this.store.get(this.auth.resolveUserLogin(ctx))));
    }

    protected handlePost(req: Request, res: Response): void {
        const ctx = this.requireAuth(req, res);
        if (!ctx) {
            return;
        }
        const parsed = parseQaapGitPreferencesUpdate(req.body);
        if (!parsed.ok) {
            res.status(400).json({ error: parsed.error });
            return;
        }
        try {
            const preferences = this.store.update(this.auth.resolveUserLogin(ctx), parsed.patch);
            res.json(this.response(preferences));
        } catch (error) {
            console.warn('[qaap-git-preferences] update failed:', error instanceof Error ? error.message : String(error));
            res.status(500).json({ error: 'Could not save the Git preferences.' });
        }
    }

    protected response(preferences: QaapGitPreferences): QaapGitPreferencesResponse {
        return { preferences, capabilities: this.capabilities() };
    }

    /** What this deployment does with the options (the server's own flags, read per request). */
    protected capabilities(): QaapGitPreferencesCapabilities {
        return {
            autofix: isPullRequestAutofixEnabled(),
            autofixMaxAttempts: resolvePullRequestAutofixMaxAttempts(),
            taskPullRequests: isTaskPullRequestEnvEnabled(),
            worktreeRetentionDays: resolveQaapWorktreeGcDays(),
        };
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
