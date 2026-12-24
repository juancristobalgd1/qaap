// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable } from '@theia/core/shared/inversify';
import * as os from 'os';
import * as path from 'path';
import { QaapSqliteStore, resolveQaapSqlitePath } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import { parseQaapNotificationKinds, type QaapNotificationKind, type QaapPushPreferences } from '@theia/qaap-shared-core/lib/common/qaap-notification-kinds';

/** Which notifications each account turned off. Lives where they are delivered from: the control plane. */
@injectable()
export class QaapPushPreferencesStore {

    protected sqlite: QaapSqliteStore | undefined;

    get(userLogin: string): QaapPushPreferences {
        return { disabled: parseQaapNotificationKinds(this.getSqlite().get<QaapPushPreferences>(this.keyOf(userLogin))?.disabled) };
    }

    set(userLogin: string, disabled: readonly QaapNotificationKind[]): QaapPushPreferences {
        this.getSqlite().set<QaapPushPreferences>(this.keyOf(userLogin), { disabled: [...disabled] });
        return this.get(userLogin);
    }

    /** An unreadable store lets the notification through: one too many beats a silent one. */
    allows(userLogin: string | undefined, kind: QaapNotificationKind | undefined): boolean {
        if (!userLogin || !kind) {
            return true;
        }
        try {
            return !this.get(userLogin).disabled.includes(kind);
        } catch (error) {
            console.warn('[qaap-web-push] could not read the notification preferences:', error instanceof Error ? error.message : String(error));
            return true;
        }
    }

    protected keyOf(userLogin: string): string {
        return userLogin.trim().toLowerCase();
    }

    protected getSqlite(): QaapSqliteStore {
        return this.sqlite ??= new QaapSqliteStore({
            databasePath: resolveQaapSqlitePath(path.join(os.homedir(), '.qaap', 'push-preferences.json')),
            namespace: 'push-preferences',
        });
    }
}
