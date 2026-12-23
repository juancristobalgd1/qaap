// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as fs from 'fs';
import * as path from 'path';
import { inject, injectable } from '@theia/core/shared/inversify';
import { QAAP_DESKTOP_SETTINGS_DEFAULTS, type QaapDesktopSettings } from '@theia/qaap-adapters/lib/common/qaap-desktop-settings-protocol';

/** Where the settings file lives (`app.getPath('userData')/qaap-desktop-settings.json`), bound in the main module, faked in specs. */
export const QaapDesktopSettingsFile = Symbol('QaapDesktopSettingsFile');
export interface QaapDesktopSettingsFile {
    readonly filePath: string;
}

/** Fields that are not booleans (or a file that is not an object) fall back to the defaults, field by field. */
export function normalizeQaapDesktopSettings(raw: unknown): QaapDesktopSettings {
    const source = (raw && typeof raw === 'object' ? raw : {}) as Partial<Record<keyof QaapDesktopSettings, unknown>>;
    return {
        caffeinateWhileAgentsRunning: typeof source.caffeinateWhileAgentsRunning === 'boolean'
            ? source.caffeinateWhileAgentsRunning : QAAP_DESKTOP_SETTINGS_DEFAULTS.caffeinateWhileAgentsRunning,
        restartAutomaticallyOnUpdate: typeof source.restartAutomaticallyOnUpdate === 'boolean'
            ? source.restartAutomaticallyOnUpdate : QAAP_DESKTOP_SETTINGS_DEFAULTS.restartAutomaticallyOnUpdate,
        keepRunningInBackground: typeof source.keepRunningInBackground === 'boolean'
            ? source.keepRunningInBackground : QAAP_DESKTOP_SETTINGS_DEFAULTS.keepRunningInBackground,
    };
}

/**
 * The desktop options of Settings → General, kept as a small JSON file in the app's userData directory so Electron
 * main honours them from the first moment, before any window or frontend exists. Read lazily, written on change.
 */
@injectable()
export class QaapDesktopSettingsStore {

    @inject(QaapDesktopSettingsFile)
    protected readonly file: QaapDesktopSettingsFile;

    protected current: QaapDesktopSettings | undefined;
    protected readonly listeners = new Set<(settings: QaapDesktopSettings) => void>();

    get(): QaapDesktopSettings {
        if (!this.current) {
            this.current = this.read();
        }
        return this.current;
    }

    set(patch: Partial<QaapDesktopSettings>): QaapDesktopSettings {
        const next = normalizeQaapDesktopSettings({ ...this.get(), ...patch });
        const changed = next.caffeinateWhileAgentsRunning !== this.get().caffeinateWhileAgentsRunning
            || next.restartAutomaticallyOnUpdate !== this.get().restartAutomaticallyOnUpdate
            || next.keepRunningInBackground !== this.get().keepRunningInBackground;
        this.current = next;
        if (changed) {
            this.write(next);
            for (const listener of [...this.listeners]) {
                listener(next);
            }
        }
        return next;
    }

    onDidChange(listener: (settings: QaapDesktopSettings) => void): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    protected read(): QaapDesktopSettings {
        try {
            return normalizeQaapDesktopSettings(JSON.parse(fs.readFileSync(this.file.filePath, 'utf8')));
        } catch {
            return normalizeQaapDesktopSettings(undefined);
        }
    }

    protected write(settings: QaapDesktopSettings): void {
        try {
            fs.mkdirSync(path.dirname(this.file.filePath), { recursive: true });
            const temporary = `${this.file.filePath}.tmp`;
            fs.writeFileSync(temporary, JSON.stringify(settings, undefined, 2), { mode: 0o600 });
            fs.renameSync(temporary, this.file.filePath);
        } catch (error) {
            console.warn(`[qaap-desktop-settings] could not save: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
}
