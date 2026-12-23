// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { normalizeQaapDesktopSettings, QaapDesktopSettingsStore } from './qaap-desktop-settings-store';

describe('QaapDesktopSettingsStore', () => {
    let directory: string;
    let filePath: string;

    const createStore = (): QaapDesktopSettingsStore => {
        const store = new QaapDesktopSettingsStore();
        Object.assign(store, { file: { filePath } });
        return store;
    };

    beforeEach(() => {
        directory = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-desktop-settings-'));
        filePath = path.join(directory, 'nested', 'settings.json');
    });

    afterEach(() => {
        fs.rmSync(directory, { recursive: true, force: true });
    });

    it('defaults to caffeinate off and restart on update on', () => {
        expect(createStore().get()).to.deep.equal({ caffeinateWhileAgentsRunning: false, restartAutomaticallyOnUpdate: true, keepRunningInBackground: true });
    });

    it('persists a change across instances and notifies listeners once', () => {
        const store = createStore();
        const seen: boolean[] = [];
        store.onDidChange(settings => seen.push(settings.caffeinateWhileAgentsRunning));
        store.set({ caffeinateWhileAgentsRunning: true });
        store.set({ caffeinateWhileAgentsRunning: true });
        expect(seen).to.deep.equal([true]);
        expect(createStore().get().caffeinateWhileAgentsRunning).to.equal(true);
        expect(createStore().get().restartAutomaticallyOnUpdate).to.equal(true);
    });

    it('survives a corrupt file and ignores non-boolean fields', () => {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, '{not json');
        expect(createStore().get().restartAutomaticallyOnUpdate).to.equal(true);
        expect(normalizeQaapDesktopSettings({ caffeinateWhileAgentsRunning: 'yes', restartAutomaticallyOnUpdate: false }))
            .to.deep.equal({ caffeinateWhileAgentsRunning: false, restartAutomaticallyOnUpdate: false, keepRunningInBackground: true });
        expect(normalizeQaapDesktopSettings(42).restartAutomaticallyOnUpdate).to.equal(true);
    });
});
