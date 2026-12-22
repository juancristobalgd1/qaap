// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import { UserMcpMenuPanel } from './mobile-work-hub-user-mcp-menu-panel';

disableImportJSDOM();

describe('UserMcpMenuPanel', () => {

    useSuiteJSDOM();

    let anchor: HTMLButtonElement;
    let panel: UserMcpMenuPanel;

    beforeEach(() => {
        anchor = document.createElement('button');
        anchor.className = 'qaap-user-mcp-card-more';
        document.body.append(anchor);
        panel = new UserMcpMenuPanel({
            anchorOf: () => anchor,
            onClosed: () => undefined,
        });
    });

    afterEach(() => {
        panel.dispose();
        anchor.remove();
    });

    const populate = (menu: HTMLElement): void => {
        const item = document.createElement('button');
        item.setAttribute('role', 'menuitem');
        item.textContent = 'Disconnect';
        menu.append(item);
    };

    const escape = (target: EventTarget): void => {
        target.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    };

    it('Escape closes only the menu, even with a Settings-like document capture listener registered before it opened', () => {
        // Same shape as MobileWorkHubPreferencesSheet.onKeyDown: a document capture listener added when the sheet opens.
        const seen: string[] = [];
        const settingsKeyDown = (event: KeyboardEvent): void => {
            if (event.key === 'Escape') {
                seen.push('sheet');
            }
        };
        document.addEventListener('keydown', settingsKeyDown, true);
        try {
            panel.show('server-1', anchor, 'Server', populate);
            const menuItem = panel.element.querySelector<HTMLElement>('[role="menuitem"]')!;
            escape(menuItem);
            expect(seen).to.deep.equal([]);
            expect(panel.key).to.equal(undefined);
            expect(panel.element.isConnected).to.equal(false);
            expect(document.activeElement).to.equal(anchor);
        } finally {
            document.removeEventListener('keydown', settingsKeyDown, true);
        }
    });

    it('Escape pressed while focus is outside the menu still closes only the menu', () => {
        const seen: string[] = [];
        const settingsKeyDown = (event: KeyboardEvent): void => {
            if (event.key === 'Escape') {
                seen.push('sheet');
            }
        };
        document.addEventListener('keydown', settingsKeyDown, true);
        try {
            panel.show('server-1', anchor, 'Server', populate);
            escape(document.body);
            expect(seen).to.deep.equal([]);
            expect(panel.key).to.equal(undefined);
        } finally {
            document.removeEventListener('keydown', settingsKeyDown, true);
        }
    });

    it('other keys do not close the menu', () => {
        panel.show('server-1', anchor, 'Server', populate);
        document.body.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'a', bubbles: true }));
        expect(panel.key).to.equal('server-1');
    });
});
