// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import type { CommandRegistry } from '@theia/core/lib/common/command';
import { MobileWorkHubUnifiedSearchDialog } from './mobile-work-hub-unified-search-dialog';

disableImportJSDOM();

describe('MobileWorkHubUnifiedSearchDialog', () => {

    // Self-contained: the dialog needs a DOM, and running this file alone must not rely on another spec's jsdom.
    let disableJSDOM: (() => void) | undefined;
    before(() => { disableJSDOM = enableJSDOM(); });
    after(() => disableJSDOM?.());

    const registered = [
        { id: 'editor.action.addCursorAbove', label: 'Add Cursor Above' },
        { id: 'qaap.workHub.toggleSidebar', label: 'Toggle sidebar', category: 'Work Hub' },
        { id: 'qaap.workHub.openSettings', label: 'Settings', category: 'Work Hub' },
        { id: 'qaap.workHub.newAgent', label: 'New task', category: 'Work Hub' },
        { id: 'qaap.workHub.openBilling', label: 'Billing', category: 'Work Hub' },
    ];
    const hidden = new Set(['qaap.workHub.openBilling']);
    const registry = {
        commands: registered,
        recent: [],
        getCommand: (id: string) => registered.find(command => command.id === id),
        isVisible: (id: string) => !hidden.has(id),
    } as unknown as CommandRegistry;

    function create(initialTab?: 'chats' | 'commands', keybindingLabel?: (id: string) => string | undefined): MobileWorkHubUnifiedSearchDialog {
        return new MobileWorkHubUnifiedSearchDialog(
            registry, [], () => undefined, () => undefined, document.createElement('button'), initialTab, keybindingLabel);
    }

    function selectedTabs(dialog: MobileWorkHubUnifiedSearchDialog): string[] {
        return Array.from(dialog.node.querySelectorAll('[role="tab"]'))
            .filter(tab => tab.getAttribute('aria-selected') === 'true')
            .map(tab => tab.textContent ?? '');
    }

    it('opens on the Chats tab by default', () => {
        const dialog = create();
        expect(selectedTabs(dialog)).to.deep.equal(['Chats']);
        expect(dialog.node.querySelector('input')?.placeholder).to.equal('Search chats');
    });

    it('shows an icon on each tab: a chat bubble on Chats and the command key on Commands', () => {
        const dialog = create();
        const tabs = Array.from(dialog.node.querySelectorAll<HTMLElement>('[role="tab"]'));
        expect(tabs.map(tab => tab.textContent)).to.deep.equal(['Chats', 'Commands']);
        for (const tab of tabs) {
            expect(tab.querySelector('svg.theia-mobile-work-hub-unified-search-tab-icon')?.getAttribute('aria-hidden')).to.equal('true');
        }
    });

    it('respects the Commands initial tab', () => {
        const dialog = create('commands');
        expect(selectedTabs(dialog)).to.deep.equal(['Commands']);
        expect(dialog.node.querySelector('input')?.placeholder).to.equal('Search commands');
    });

    it('lists only the Work Hub commands, in the Work Hub order, each with its keybinding at the right', () => {
        const keys: Record<string, string> = { 'qaap.workHub.newAgent': '⌥⌘N', 'qaap.workHub.toggleSidebar': '⌘B' };
        const dialog = create('commands', id => keys[id]);
        dialog.show();
        const rows = Array.from(dialog.node.querySelectorAll<HTMLElement>('.theia-mobile-work-hub-unified-search-result'));
        // IDE commands (Add Cursor Above) are out; hidden ones (Billing) too; the order is the Work Hub's, not alphabetical.
        expect(rows.map(row => row.querySelector('.theia-mobile-work-hub-unified-search-result-title')?.textContent))
            .to.deep.equal(['New task', 'Toggle sidebar', 'Settings']);
        const keybindings = rows.map(row => row.querySelector('.theia-mod-keybinding')?.textContent ?? '');
        expect(keybindings).to.deep.equal(['⌥⌘N', '⌘B', '']);
        // The category is no longer repeated on every row.
        expect(dialog.node.textContent).to.not.contain('Work Hub');
        dialog.dispose();
    });
});
