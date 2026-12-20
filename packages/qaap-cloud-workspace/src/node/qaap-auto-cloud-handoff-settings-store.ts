// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as os from 'os';
import * as path from 'path';
import { injectable } from '@theia/core/shared/inversify';
import { QaapSqliteStore, resolveQaapSqlitePath } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import type { QaapAutoHandoffSettings } from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-transfer-protocol';

const SETTINGS_KEY = 'settings';

/**
 * The desktop's opt-in for the automatic cloud handoff (`doc/qaap-auto-cloud-handoff.md`), kept in the desktop
 * backend's SQLite file like the other small `qaap-*` stores. Off until the user turns it on.
 */
@injectable()
export class QaapAutoCloudHandoffSettingsStore {

    protected sqliteStore: QaapSqliteStore | undefined;

    get(): QaapAutoHandoffSettings {
        try {
            const stored = this.getSqliteStore().get<Partial<QaapAutoHandoffSettings>>(SETTINGS_KEY);
            return { enabled: stored?.enabled === true };
        } catch (error) {
            console.warn('[qaap-auto-handoff] settings read failed:', error instanceof Error ? error.message : String(error));
            return { enabled: false };
        }
    }

    set(settings: QaapAutoHandoffSettings): QaapAutoHandoffSettings {
        const next: QaapAutoHandoffSettings = { enabled: settings.enabled === true };
        this.getSqliteStore().set(SETTINGS_KEY, next);
        return next;
    }

    protected resolveDatabasePath(): string {
        return resolveQaapSqlitePath(path.join(os.homedir(), '.qaap', 'auto-cloud-handoff.json'));
    }

    protected getSqliteStore(): QaapSqliteStore {
        return this.sqliteStore ??= new QaapSqliteStore({
            databasePath: this.resolveDatabasePath(),
            namespace: 'auto-cloud-handoff',
        });
    }
}
