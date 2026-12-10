// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    clampQaapWorkHubAuxPanelWidth,
    QAAP_WORK_HUB_AUX_PANEL_MIN_CHAT_WIDTH,
    isQaapWorkHubAuxPanelKeyedKind,
    QAAP_WORK_HUB_AUX_PANEL_MIN_WIDTH,
    QAAP_WORK_HUB_AUX_PANEL_RECENT_LIMIT,
    QAAP_WORK_HUB_AUX_PANEL_TAB_KINDS,
    QAAP_WORK_HUB_AUX_PANEL_SSH_FIRST_VIEWS,
    QAAP_WORK_HUB_AUX_PANEL_STORAGE_KEY,
    QaapWorkHubAuxPanelModel,
    type QaapWorkHubAuxPanelStorage,
} from './qaap-work-hub-aux-panel-model';

describe('qaap-work-hub-aux-panel-model tab titles', () => {
    it('never shows a side chat title on a Browser tab', () => {
        const model = new QaapWorkHubAuxPanelModel();
        const sideChat = model.openView('side-chat');
        model.setTabTitle(sideChat.id, 'Dime en una frase');
        model.closeTab(sideChat.id);
        const browser = model.openView('preview');
        // A title that reaches a non-side-chat tab (stale map entry) must never be displayed there.
        model.setTabTitle(browser.id, 'Dime en una frase');
        expect(model.tabTitle(browser.id)).to.be.undefined;
        expect(model.tabTitle(sideChat.id)).to.be.undefined;
    });

    it('drops titles of tabs that a restore replaced', () => {
        const model = new QaapWorkHubAuxPanelModel();
        const sideChat = model.openView('side-chat');
        model.setTabTitle(sideChat.id, 'Dime en una frase');
        model.restore({ open: true, tabs: ['preview', 'side-chat'], activeIndex: 0 });
        expect(model.tabs.map(tab => tab.id)).to.not.include(sideChat.id);
        expect(model.tabTitle(sideChat.id)).to.be.undefined;
    });

    it('names a side chat tab with its own title', () => {
        const model = new QaapWorkHubAuxPanelModel();
        model.openView('preview');
        const sideChat = model.openView('side-chat');
        model.setTabTitle(sideChat.id, 'Why is the build red?');
        expect(model.tabTitle(sideChat.id)).to.equal('Why is the build red?');
    });
});

function memoryStorage(): QaapWorkHubAuxPanelStorage & { entries: Map<string, string> } {
    const entries = new Map<string, string>();
    return {
        entries,
        getItem: key => entries.get(key) ?? null,
        setItem: (key, value) => { entries.set(key, value); },
    };
}

describe('qaap-work-hub-aux-panel-model', () => {

    it('starts on a single "New tab" launcher', () => {
        const model = new QaapWorkHubAuxPanelModel();
        const first = model.ensureTab();
        expect(first.kind).to.equal('launcher');
        expect(model.addLauncher().id).to.equal(first.id);
        expect(model.tabs.map(tab => tab.kind)).to.deep.equal(['launcher']);
    });

    it('turns the active launcher into the picked view and appends later views', () => {
        const model = new QaapWorkHubAuxPanelModel();
        model.ensureTab();
        model.openView('preview');
        expect(model.tabs.map(tab => tab.kind)).to.deep.equal(['preview']);
        model.openView('terminal');
        expect(model.tabs.map(tab => tab.kind)).to.deep.equal(['preview', 'terminal']);
        expect(model.activeTab?.kind).to.equal('terminal');
    });

    it('keeps one tab per view and focuses it when opened again', () => {
        const model = new QaapWorkHubAuxPanelModel();
        const preview = model.openView('preview');
        model.openView('files');
        expect(model.openView('preview').id).to.equal(preview.id);
        expect(model.tabs).to.have.length(2);
        expect(model.activeTab?.id).to.equal(preview.id);
    });

    it('activates the right neighbour (else the left one) when the active tab closes', () => {
        const model = new QaapWorkHubAuxPanelModel();
        const preview = model.openView('preview');
        const files = model.openView('files');
        const terminal = model.openView('terminal');
        model.activate(files.id);
        expect(model.closeTab(files.id)?.id).to.equal(terminal.id);
        expect(model.closeTab(terminal.id)?.id).to.equal(preview.id);
        expect(model.closeTab(preview.id)).to.equal(undefined);
        expect(model.tabs).to.have.length(0);
    });

    it('closing an inactive tab keeps the active one', () => {
        const model = new QaapWorkHubAuxPanelModel();
        const preview = model.openView('preview');
        const files = model.openView('files');
        expect(model.closeTab(preview.id)?.id).to.equal(files.id);
    });

    it('records closed views newest first, deduplicated, without the launcher', () => {
        let now = 1000;
        const model = new QaapWorkHubAuxPanelModel(() => now);
        const launcher = model.addLauncher();
        const preview = model.openView('preview');
        const files = model.openView('files');
        model.addLauncher();
        model.closeTab(model.tabs.find(tab => tab.kind === 'launcher')!.id);
        expect(launcher.kind).to.equal('launcher');
        now = 2000;
        model.closeTab(preview.id);
        now = 3000;
        model.closeTab(files.id);
        expect(model.recentlyClosed).to.deep.equal([
            { kind: 'files', closedAt: 3000 },
            { kind: 'preview', closedAt: 2000 },
        ]);
        model.reopenClosed('preview');
        expect(model.activeTab?.kind).to.equal('preview');
        expect(model.recentlyClosed.map(entry => entry.kind)).to.deep.equal(['files']);
    });

    it('caps the recently closed list', () => {
        const model = new QaapWorkHubAuxPanelModel();
        for (let i = 0; i < QAAP_WORK_HUB_AUX_PANEL_RECENT_LIMIT + 4; i++) {
            const kind = (['preview', 'files', 'terminal'] as const)[i % 3];
            model.closeTab(model.openView(kind).id);
        }
        expect(model.recentlyClosed.length).to.be.at.most(QAAP_WORK_HUB_AUX_PANEL_RECENT_LIMIT);
    });

    it('searches open and recently closed tabs by label, ignoring case', () => {
        const model = new QaapWorkHubAuxPanelModel();
        model.openView('preview');
        model.closeTab(model.openView('terminal').id);
        const labels: Record<string, string> = { preview: 'Browser', terminal: 'Terminal', launcher: 'New tab', files: 'Files' };
        const result = model.search('  TERM ', kind => labels[kind]);
        expect(result.open).to.deep.equal([]);
        expect(result.recentlyClosed.map(entry => entry.kind)).to.deep.equal(['terminal']);
        expect(model.search('', kind => labels[kind]).open.map(tab => tab.kind)).to.deep.equal(['preview']);
    });

    it('round-trips through storage under its sessionStorage key', () => {
        const storage = memoryStorage();
        const model = new QaapWorkHubAuxPanelModel(() => 42);
        model.open = true;
        model.width = 612;
        model.maximized = true;
        model.openView('preview');
        model.openView('terminal');
        model.closeTab(model.openView('files').id);
        model.activate(model.tabs[0].id);
        model.save(storage);
        expect(storage.entries.has(QAAP_WORK_HUB_AUX_PANEL_STORAGE_KEY)).to.equal(true);

        const restored = new QaapWorkHubAuxPanelModel();
        restored.load(storage);
        expect(restored.open).to.equal(true);
        expect(restored.width).to.equal(612);
        expect(restored.maximized).to.equal(true);
        expect(restored.tabs.map(tab => tab.kind)).to.deep.equal(['preview', 'terminal']);
        expect(restored.activeTab?.kind).to.equal('preview');
        expect(restored.recentlyClosed).to.deep.equal([{ kind: 'files', closedAt: 42 }]);
    });

    it('ignores corrupt or unknown persisted entries', () => {
        const storage = memoryStorage();
        storage.setItem(QAAP_WORK_HUB_AUX_PANEL_STORAGE_KEY, '{not json');
        const model = new QaapWorkHubAuxPanelModel();
        model.load(storage);
        expect(model.open).to.equal(false);
        expect(model.tabs).to.have.length(0);

        model.restore({
            open: true,
            // 'review' was a standalone view in early builds; it is the Files view's mode now.
            tabs: ['preview', 'bogus' as 'preview', 'review' as 'preview', 'preview', 'files'],
            activeIndex: 9,
            width: Number.NaN,
            recentlyClosed: [{ kind: 'launcher' as 'files', closedAt: 1 }, { kind: 'terminal', closedAt: 2 }],
        });
        expect(model.tabs.map(tab => tab.kind)).to.deep.equal(['preview', 'files']);
        expect(model.activeTab?.kind).to.equal('preview');
        expect(model.width).to.equal(480);
        expect(model.recentlyClosed.map(entry => entry.kind)).to.deep.equal(['terminal']);
    });

    describe('first open views (the SSH server window)', () => {
        it('opens the panel on Files and Terminal, with the Terminal active, when the tab has no snapshot', () => {
            const model = new QaapWorkHubAuxPanelModel();
            model.load(memoryStorage(), QAAP_WORK_HUB_AUX_PANEL_SSH_FIRST_VIEWS);
            expect(model.open).to.equal(true);
            expect(model.tabs.map(tab => tab.kind)).to.deep.equal(['files', 'terminal']);
            expect(model.activeTab?.kind).to.equal('terminal');
        });

        it('starts closed and empty without first open views (the local window)', () => {
            const model = new QaapWorkHubAuxPanelModel();
            model.load(memoryStorage());
            expect(model.open).to.equal(false);
            expect(model.tabs).to.have.length(0);
        });

        it('lets a stored snapshot win, so a panel the user closed stays closed after a reload', () => {
            const storage = memoryStorage();
            const closed = new QaapWorkHubAuxPanelModel();
            closed.open = false;
            closed.openView('preview');
            closed.save(storage);

            const model = new QaapWorkHubAuxPanelModel();
            model.load(storage, QAAP_WORK_HUB_AUX_PANEL_SSH_FIRST_VIEWS);
            expect(model.open).to.equal(false);
            expect(model.tabs.map(tab => tab.kind)).to.deep.equal(['preview']);
        });
    });

    it('clamps the width between the panel minimum and the room the chat needs', () => {
        expect(clampQaapWorkHubAuxPanelWidth(100, 1600)).to.equal(QAAP_WORK_HUB_AUX_PANEL_MIN_WIDTH);
        expect(clampQaapWorkHubAuxPanelWidth(5000, 1600)).to.equal(1600 - QAAP_WORK_HUB_AUX_PANEL_MIN_CHAT_WIDTH);
        expect(clampQaapWorkHubAuxPanelWidth(500.4, 1600)).to.equal(500);
        // A cramped window still keeps the panel usable.
        expect(clampQaapWorkHubAuxPanelWidth(500, 500)).to.equal(QAAP_WORK_HUB_AUX_PANEL_MIN_WIDTH);
        expect(clampQaapWorkHubAuxPanelWidth(Number.NaN, 1600)).to.equal(480);
    });
});

describe('qaap-work-hub-aux-panel-model plugin tabs', () => {

    const alpha = 'alpha@claude-plugins-official';
    const beta = 'beta@claude-plugins-official';

    it('opens one tab per plugin and focuses the tab of a plugin that is already open', () => {
        const model = new QaapWorkHubAuxPanelModel();
        const first = model.openView('plugin', alpha);
        const second = model.openView('plugin', beta);
        expect(first.kind).to.equal('plugin');
        expect(first.key).to.equal(alpha);
        expect(model.tabs.map(tab => tab.key)).to.deep.equal([alpha, beta]);
        expect(model.openView('plugin', alpha).id).to.equal(first.id);
        expect(model.activeTab?.id).to.equal(first.id);
        expect(model.tabs).to.have.length(2);
        expect(second.key).to.equal(beta);
    });

    it('keeps the other views one per kind, whatever the plugin tabs hold', () => {
        const model = new QaapWorkHubAuxPanelModel();
        model.openView('plugin', alpha);
        const preview = model.openView('preview');
        expect(model.openView('preview').id).to.equal(preview.id);
        expect(model.tabs.map(tab => tab.kind)).to.deep.equal(['plugin', 'preview']);
    });

    it('is not a launcher kind: the launcher tiles list only the view kinds', () => {
        expect(QAAP_WORK_HUB_AUX_PANEL_TAB_KINDS).to.not.include('plugin');
        expect(isQaapWorkHubAuxPanelKeyedKind('plugin')).to.be.true;
        expect(isQaapWorkHubAuxPanelKeyedKind('preview')).to.be.false;
    });

    it('snapshots plugin tabs as {kind, key} and keeps the bare kinds of the other views', () => {
        const model = new QaapWorkHubAuxPanelModel();
        model.openView('preview');
        model.openView('plugin', alpha);
        expect(model.snapshot().tabs).to.deep.equal(['preview', { kind: 'plugin', key: alpha }]);
    });

    it('restores a snapshot with plugin tabs and still restores the bare-kind snapshots of older builds', () => {
        const model = new QaapWorkHubAuxPanelModel();
        model.restore({ open: true, tabs: ['preview', { kind: 'plugin', key: alpha }, { kind: 'plugin', key: beta }], activeIndex: 1 });
        expect(model.tabs.map(tab => [tab.kind, tab.key])).to.deep.equal([['preview', undefined], ['plugin', alpha], ['plugin', beta]]);
        expect(model.activeTab?.key).to.equal(alpha);

        const old = new QaapWorkHubAuxPanelModel();
        old.restore({ open: true, tabs: ['terminal', 'side-chat'] as never, activeIndex: 0 });
        expect(old.tabs.map(tab => tab.kind)).to.deep.equal(['terminal', 'side-chat']);
    });

    it('drops a plugin tab whose plugin is not available when it is restored', () => {
        const model = new QaapWorkHubAuxPanelModel();
        model.restore({ open: true, tabs: ['preview', { kind: 'plugin', key: alpha }, { kind: 'plugin', key: beta }], activeIndex: 1 },
            (_kind, key) => key === beta);
        expect(model.tabs.map(tab => tab.key)).to.deep.equal([undefined, beta]);
    });

    it('prunes plugin tabs once the installed list is known, and moves the active tab off a dropped one', () => {
        const model = new QaapWorkHubAuxPanelModel();
        model.restore({ open: true, tabs: ['preview', { kind: 'plugin', key: alpha }, { kind: 'plugin', key: beta }], activeIndex: 1 });
        model.prune((_kind, key) => key === beta);
        expect(model.tabs.map(tab => tab.kind)).to.deep.equal(['preview', 'plugin']);
        expect(model.tabs[1].key).to.equal(beta);
        expect(model.activeTab?.key).to.equal(beta);

        model.prune(() => false);
        expect(model.tabs.map(tab => tab.kind)).to.deep.equal(['preview']);
        expect(model.activeTab?.kind).to.equal('preview');
    });

    it('remembers a closed plugin by its key and reopens that plugin only', () => {
        const model = new QaapWorkHubAuxPanelModel(() => 1000);
        const a = model.openView('plugin', alpha);
        model.openView('plugin', beta);
        model.closeTab(a.id);
        expect(model.recentlyClosed.map(entry => entry.key)).to.deep.equal([alpha]);
        model.openView('preview');
        model.reopenClosed('plugin', beta);
        expect(model.recentlyClosed.map(entry => entry.key)).to.deep.equal([alpha]);
        expect(model.reopenClosed('plugin', alpha)?.key).to.equal(alpha);
        expect(model.tabs.map(tab => tab.key).filter(Boolean)).to.deep.equal([beta, alpha]);
    });

    it('stores closed plugins with their key and drops the closed ones the plugin list no longer holds on restore', () => {
        const model = new QaapWorkHubAuxPanelModel(() => 1000);
        model.openView('plugin', alpha);
        const closed = model.openView('plugin', beta);
        model.closeTab(closed.id);
        model.snapshot();
        const restored = new QaapWorkHubAuxPanelModel();
        restored.restore(JSON.parse(JSON.stringify(model.snapshot())), (_kind, key) => key === alpha);
        expect(restored.recentlyClosed).to.deep.equal([]);
        model.restore(JSON.parse(JSON.stringify(model.snapshot())));
        expect(model.recentlyClosed.map(entry => entry.key)).to.deep.equal([beta]);
    });
});
