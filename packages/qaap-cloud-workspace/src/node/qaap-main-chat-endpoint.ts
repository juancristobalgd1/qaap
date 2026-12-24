// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import type { Application, Request, Response } from '@theia/core/shared/express';
import { BackendApplicationContribution } from '@theia/core/lib/node';
import { QAAP_MAIN_CHAT_API_PATH, type QaapMainChatStatus } from '@theia/qaap-shared-core/lib/common/qaap-main-chat';
import { QaapGithubAuthGuard } from '@theia/qaap-shared-core/lib/node/qaap-github-auth-guard';
import { QaapMainChatService } from './qaap-main-chat-service';

/** HTTP side of the main chat: whether there is one, and opening it. The user comes from the session, never from the request. */
@injectable()
export class QaapMainChatEndpoint implements BackendApplicationContribution {

    @inject(QaapGithubAuthGuard)
    protected readonly auth: QaapGithubAuthGuard;

    @inject(QaapMainChatService)
    protected readonly mainChat: QaapMainChatService;

    configure(app: Application): void {
        app.get(QAAP_MAIN_CHAT_API_PATH, (req, res) => {
            const login = this.login(req, res);
            if (login) {
                res.json({ available: this.mainChat.isAvailable(login) } satisfies QaapMainChatStatus);
            }
        });
        app.post(QAAP_MAIN_CHAT_API_PATH, (req, res) => { void this.open(req, res); });
    }

    protected async open(req: Request, res: Response): Promise<void> {
        const login = this.login(req, res);
        if (!login) {
            return;
        }
        if (!this.mainChat.isAvailable(login)) {
            res.status(404).json({ error: 'The main chat is off.' });
            return;
        }
        try {
            res.json(await this.mainChat.open(login));
        } catch (error) {
            console.warn('[qaap-main-chat] could not open it:', error instanceof Error ? error.message : String(error));
            res.status(500).json({ error: 'Could not open the main chat.' });
        }
    }

    protected login(req: Request, res: Response): string | undefined {
        const ctx = this.auth.authenticate(req);
        const login = this.auth.resolveUserLogin(ctx)?.trim();
        if (!login) {
            res.status(401).json({ error: 'Not signed in' });
        }
        return login || undefined;
    }
}
