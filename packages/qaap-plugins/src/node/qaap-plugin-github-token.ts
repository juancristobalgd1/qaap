// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable, optional } from '@theia/core/shared/inversify';
import { QaapGithubOwnerTokenCache } from '@theia/qaap-shared-core/lib/node/qaap-github-owner-token-cache';
import { QaapGithubSessionStore } from '@theia/qaap-shared-core/lib/node/qaap-github-session-store';
import { isQaapTenantBackendMode } from '@theia/qaap-adapters/lib/common/qaap-tenant-backend-auth';

/**
 * The owner's GitHub token, for plugin downloads only. It is looked up the way the task pull request service
 * looks it up (doc/qaap-github-token-boundary.md): a per-tenant backend reads the request-scoped owner cache,
 * anywhere else the newest stored session of the login wins, then the owner cache. The token is handed to
 * {@link QaapPluginGithubClient} and never to an agent process, a file or a log. `undefined` means anonymous.
 */
@injectable()
export class QaapPluginGithubTokenResolver {

    @inject(QaapGithubSessionStore) @optional()
    protected readonly sessions: QaapGithubSessionStore | undefined;

    @inject(QaapGithubOwnerTokenCache) @optional()
    protected readonly ownerTokens: QaapGithubOwnerTokenCache | undefined;

    resolve(ownerLogin: string): string | undefined {
        if (isQaapTenantBackendMode()) {
            return this.ownerTokens?.get(ownerLogin);
        }
        return this.sessions?.findAccessTokenForLogin(ownerLogin) ?? this.ownerTokens?.get(ownerLogin);
    }

    /** Drops the cached token after GitHub rejected it, so the next request is anonymous until the owner signs in again. */
    forget(ownerLogin: string, token: string): void {
        this.ownerTokens?.forget(ownerLogin, token);
    }
}
