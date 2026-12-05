// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import { Application, Request, Response } from '@theia/core/shared/express';
import { BackendApplicationContribution } from '@theia/core/lib/node';
import { json } from 'body-parser';
import { QAAP_USER_COMPOSER_PREFERENCES_API_PATH } from '@theia/qaap-shared-core/lib/common/qaap-user-composer-preferences';
import { QaapGithubAuthGuard } from '@theia/qaap-shared-core/lib/node/qaap-github-auth-guard';
import { QaapUserComposerPreferencesStore } from './qaap-user-composer-preferences-store';

/** The signed-in user's composer choices, so a fresh browser starts on the harness and model they last used. */
@injectable()
export class QaapUserComposerPreferencesEndpoint implements BackendApplicationContribution {

    @inject(QaapUserComposerPreferencesStore)
    protected readonly preferences: QaapUserComposerPreferencesStore;

    @inject(QaapGithubAuthGuard)
    protected readonly auth: QaapGithubAuthGuard;

    configure(app: Application): void {
        app.get(QAAP_USER_COMPOSER_PREFERENCES_API_PATH, (req, res) => this.handleGet(req, res));
        app.put(QAAP_USER_COMPOSER_PREFERENCES_API_PATH, json({ limit: '8kb' }), (req, res) => this.handlePut(req, res));
    }

    protected handleGet(req: Request, res: Response): void {
        const ctx = this.auth.authenticate(req);
        if (ctx.kind === 'unauthorized') {
            res.status(401).json({ error: 'Not signed in' });
            return;
        }
        res.json(this.preferences.get(this.auth.resolveUserLogin(ctx)));
    }

    protected handlePut(req: Request, res: Response): void {
        const ctx = this.auth.authenticate(req);
        if (ctx.kind === 'unauthorized') {
            res.status(401).json({ error: 'Not signed in' });
            return;
        }
        res.json(this.preferences.update(this.auth.resolveUserLogin(ctx), req.body));
    }
}
