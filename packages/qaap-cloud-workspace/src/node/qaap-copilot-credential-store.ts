// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { interfaces } from '@theia/core/shared/inversify';
import { inject, injectable } from '@theia/core/shared/inversify';
import { ConnectionContainerModule } from '@theia/core/lib/node/messaging/connection-container-module';
import { CopilotCredentials, CopilotCredentialStore } from '@theia/ai-copilot/lib/node/copilot-credential-store';
import { isQaapHostedRuntime } from './qaap-docker-control-plane';
import { QaapWebsocketAuthRegistry } from './qaap-websocket-auth-registry';

/**
 * Keeps the Copilot sign-in of each user apart. Theia stores it under one fixed keystore account, which on a
 * backend shared by several users would hand the first user's GitHub token to everyone else. The owner is the
 * login the server authenticated for the current RPC call, never a value sent by the browser.
 */
@injectable()
export class QaapCopilotCredentialStore extends CopilotCredentialStore {

    @inject(QaapWebsocketAuthRegistry)
    protected readonly authRegistry: QaapWebsocketAuthRegistry;

    override async get(): Promise<CopilotCredentials | undefined> {
        const account = this.account();
        if (!account) {
            return undefined;
        }
        try {
            const stored = await this.keyStoreService.getPassword(CopilotCredentialStore.SERVICE, account);
            const credentials = stored ? JSON.parse(stored) as CopilotCredentials : undefined;
            return credentials?.token ? credentials : undefined;
        } catch (error) {
            this.logger.warn('Copilot: failed to read the stored credentials:', error);
            return undefined;
        }
    }

    override async set(credentials: CopilotCredentials): Promise<void> {
        const account = this.account();
        if (!account) {
            throw new Error('Refusing to store Copilot credentials without an authenticated user.');
        }
        await this.keyStoreService.setPassword(CopilotCredentialStore.SERVICE, account, JSON.stringify(credentials));
    }

    override async delete(): Promise<void> {
        const account = this.account();
        if (!account) {
            return;
        }
        try {
            await this.keyStoreService.deletePassword(CopilotCredentialStore.SERVICE, account);
        } catch (error) {
            this.logger.warn('Copilot: failed to delete the stored credentials:', error);
        }
    }

    /** The keystore account of the current user, or `undefined` when a hosted backend cannot tell who is calling. */
    protected account(): string | undefined {
        const owner = this.authRegistry.getCurrentLogin()?.trim().toLowerCase();
        if (owner) {
            return `${CopilotCredentialStore.ACCOUNT}:${encodeURIComponent(owner)}`;
        }
        return isQaapHostedRuntime(process.env) ? undefined : CopilotCredentialStore.ACCOUNT;
    }
}

/** Connection-scoped, like the upstream binding it replaces. */
export const qaapCopilotConnectionModule = ConnectionContainerModule.create(({ rebind }: { rebind: interfaces.Rebind }) => {
    rebind(CopilotCredentialStore).to(QaapCopilotCredentialStore).inSingletonScope();
});
