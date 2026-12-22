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

    /**
     * The stored switches. A successful read with no value means the defaults (automatic handoff off, accepting remote tasks
     * on). A read that fails fails closed: remote tasks are refused and automatic handoff stays off.
     */
    get(): QaapAutoHandoffSettings {
        try {
            return this.readStored();
        } catch (error) {
            console.warn('[qaap-auto-handoff] settings read failed; refusing remote tasks:', error instanceof Error ? error.message : String(error));
            return { enabled: false, acceptRemoteTasks: false };
        }
    }

    /**
     * Saves the given switches; a switch left out keeps its stored value. The current value is read directly: when that read
     * fails, this throws instead of writing a fallback the user never chose.
     */
    set(settings: Partial<QaapAutoHandoffSettings>): QaapAutoHandoffSettings {
        const current = this.readStored();
        const next: QaapAutoHandoffSettings = {
            enabled: typeof settings.enabled === 'boolean' ? settings.enabled : current.enabled,
            acceptRemoteTasks: typeof settings.acceptRemoteTasks === 'boolean' ? settings.acceptRemoteTasks : current.acceptRemoteTasks,
        };
        this.getSqliteStore().set(SETTINGS_KEY, next);
        return next;
    }

    /** The stored value with defaults for absent keys; throws when the store cannot be read. */
    protected readStored(): QaapAutoHandoffSettings {
        const stored = this.getSqliteStore().get<Partial<QaapAutoHandoffSettings>>(SETTINGS_KEY);
        return { enabled: stored?.enabled === true, acceptRemoteTasks: stored?.acceptRemoteTasks !== false };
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
