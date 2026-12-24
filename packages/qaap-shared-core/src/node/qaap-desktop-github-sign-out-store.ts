// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable } from '@theia/core/shared/inversify';
import { QaapSqliteStore, resolveQaapSqlitePath } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import { resolveQaapAuthStorePath } from './qaap-github-session-store';

const SIGNED_OUT_KEY = 'signed-out';

/**
 * Whether the user signed out of GitHub in the desktop app. Qaap then leaves the account of `gh` / `GH_TOKEN` alone, across
 * restarts, until they sign in again. The `gh` CLI itself stays signed in: it is not Qaap's.
 */
@injectable()
export class QaapDesktopGithubSignOutStore {

    protected sqliteStore: QaapSqliteStore | undefined;

    isSignedOut(): boolean {
        return this.getStore().get<boolean>(SIGNED_OUT_KEY) === true;
    }

    setSignedOut(signedOut: boolean): void {
        if (signedOut) {
            this.getStore().set(SIGNED_OUT_KEY, true);
        } else {
            this.getStore().delete(SIGNED_OUT_KEY);
        }
    }

    protected getStore(): QaapSqliteStore {
        return this.sqliteStore ??= new QaapSqliteStore({
            databasePath: resolveQaapSqlitePath(resolveQaapAuthStorePath()),
            namespace: 'desktop-github-sign-out',
        });
    }
}
