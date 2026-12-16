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

    it('finds chats by worktree branch name or PR number and shows the branch in the row detail', () => {
        const project = { id: 'p-1', name: 'DOMINIQ', uri: 'file:///workspace/DOMINIQ' } as never;
        const chats = [
            {
                project,
                summary: {
                    id: 'conv-a',
                    cwd: '/tmp/qaap-worktrees/alice/a',
                    agentId: 'codex',
                    title: 'Fix domino state sync',
                    status: 'idle',
                    createdAt: 1,
                    updatedAt: 100,
                    messageCount: 2,
                    worktreeBranch: 'qa/dot-domino-a',
                    linkedPullRequest: { number: 764, title: 'Domino sync', url: 'https://github.com/o/r/pull/764', state: 'open' },
                },
            },
            {
                project,
                summary: {
                    id: 'conv-b',
                    cwd: '/workspace/DOMINIQ',
                    agentId: 'claude',
                    title: 'Other task',
                    status: 'idle',
                    createdAt: 1,
                    updatedAt: 50,
                    messageCount: 2,
                },
            },
        ] as never;
        const dialog = new MobileWorkHubUnifiedSearchDialog(
            registry, chats, () => undefined, () => undefined, document.createElement('button'), 'chats',
        );
        dialog.show();
        const input = dialog.node.querySelector<HTMLInputElement>('input')!;
        input.value = 'qa/dot-domino-a';
        input.dispatchEvent(new window.Event('input', { bubbles: true }));
        let rows = Array.from(dialog.node.querySelectorAll<HTMLElement>('.theia-mobile-work-hub-unified-search-result'));
        expect(rows).to.have.length(1);
        expect(rows[0].querySelector('.theia-mobile-work-hub-unified-search-result-title')?.textContent).to.equal('Fix domino state sync');
        expect(rows[0].querySelector('.theia-mobile-work-hub-unified-search-result-detail')?.textContent).to.equal('DOMINIQ · qa/dot-domino-a · codex');

        input.value = '#764';
        input.dispatchEvent(new window.Event('input', { bubbles: true }));
        rows = Array.from(dialog.node.querySelectorAll<HTMLElement>('.theia-mobile-work-hub-unified-search-result'));
        expect(rows).to.have.length(1);
        expect(rows[0].querySelector('.theia-mobile-work-hub-unified-search-result-title')?.textContent).to.equal('Fix domino state sync');
        dialog.dispose();
    });
});
