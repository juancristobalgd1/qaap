// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports
// so no suite depends on another spec file leaving jsdom behind.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';

// streaming2 pulls shell/layout modules that touch `document` at import time.

import { qaapAddProjectActions } from '@theia/qaap-shared-core/lib/browser/qaap-add-project-actions';
import { toggleSessionsSidebarAddProjectPopoverExtracted, toggleSessionsSidebarProjectSortPopoverExtracted } from './mobile-projects-sessions-sidebar-ui-streaming';
import { stampSessionsSidebarRowFingerprintsExtracted } from './mobile-projects-sessions-sidebar-ui-render';

disableImportJSDOM();

describe('sessions sidebar head popovers', () => {
    let disableJSDOM: (() => void) | undefined;

    beforeEach(() => {
        disableJSDOM = enableJSDOM();
        document.body.replaceChildren();
        window.requestAnimationFrame = callback => {
            callback(performance.now());
            return 1;
        };
    });

    afterEach(() => {
        document.body.replaceChildren();
        disableJSDOM?.();
        disableJSDOM = undefined;
    });

    it('lists registered add-project actions (Open SSH server…) after the built-in ones and runs the one clicked; none in the browser app', async () => {
        const anchor = document.createElement('button');
        document.body.append(anchor);
        let closed = 0;
        const ctx: any = {
            sessionsSidebarAddProjectPopover: undefined,
            host: {},
            closeSessionsSidebarHeadPopovers(): void {
                closed++;
                this.sessionsSidebarAddProjectPopover?.remove();
                this.sessionsSidebarAddProjectPopover = undefined;
            },
        };
        const labels = (): Array<string | undefined> => [...document.body.querySelectorAll('.theia-mobile-work-hub-sessions-sidebar-head-popover-item-label')]
            .map(label => label.textContent ?? undefined);

        toggleSessionsSidebarAddProjectPopoverExtracted(ctx, anchor);
        expect(labels()).to.not.include('Open SSH server…');
        ctx.closeSessionsSidebarHeadPopovers();

        let ran = 0;
        const registration = qaapAddProjectActions.register({ id: 'test.ssh', label: 'Open SSH server…', iconClass: 'codicon-remote', run: () => { ran++; } });
        try {
            closed = 0;
            toggleSessionsSidebarAddProjectPopoverExtracted(ctx, anchor);
            expect(labels().at(-1)).to.equal('Open SSH server…');
            const item = [...document.body.querySelectorAll<HTMLElement>('.theia-mobile-work-hub-sessions-sidebar-head-popover-item')].at(-1)!;
            expect(item.querySelector('.codicon-remote')).to.not.equal(null);
            item.click();
            await new Promise(resolve => setTimeout(resolve, 0));
            expect(closed).to.be.greaterThan(0);
            expect(ran).to.equal(1);
        } finally {
            registration.dispose();
        }
    });

    it('exposes expanded state and supports arrow, Home, End, and Escape keys', async () => {
        const anchor = document.createElement('button');
        anchor.setAttribute('aria-expanded', 'false');
        document.body.append(anchor);
        const ctx: any = {
            sessionsSidebarSortPopover: undefined,
            sessionsSidebarAddProjectPopover: undefined,
            sessionsSidebarStatusLegendPopover: undefined,
            getSessionsSidebarProjectSortMode: () => 'createdAt',
            setSessionsSidebarProjectSortMode: () => undefined,
            closeSessionsSidebarHeadPopovers(): void {
                this.sessionsSidebarSortPopover?.remove();
                this.sessionsSidebarSortPopover = undefined;
                this.sessionsSidebarAddProjectPopover?.remove();
                this.sessionsSidebarAddProjectPopover = undefined;
                this.sessionsSidebarStatusLegendPopover?.remove();
                this.sessionsSidebarStatusLegendPopover = undefined;
            },
        };

        toggleSessionsSidebarProjectSortPopoverExtracted(ctx, anchor);
        await new Promise<void>(resolve => window.requestAnimationFrame(() => resolve()));

        const items = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')];
        expect(anchor.getAttribute('aria-expanded')).to.equal('true');
        expect(items).to.have.length(4);
        expect(document.activeElement).to.equal(items[2]);

        items[2].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
        expect(document.activeElement).to.equal(items[3]);
        items[3].dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
        expect(document.activeElement).to.equal(items[0]);
        items[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
        expect(document.activeElement).to.equal(items[3]);
        items[3].dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        await new Promise<void>(resolve => window.setTimeout(resolve, 0));
        expect(anchor.getAttribute('aria-expanded')).to.equal('false');
        expect(document.activeElement).to.equal(anchor);
        expect(document.querySelector('[role="menu"]')).to.equal(null);
    });

});

describe('sessions sidebar row fingerprint stamping', () => {
    let disableJSDOM: (() => void) | undefined;

    beforeEach(() => {
        disableJSDOM = enableJSDOM();
    });

    afterEach(() => {
        disableJSDOM?.();
        disableJSDOM = undefined;
    });

    it('indexes visible rows with one DOM query instead of querying once per conversation', () => {
        const list = document.createElement('div');
        for (const id of ['conversation-a', 'conversation-b']) {
            const row = document.createElement('div');
            row.className = 'theia-mobile-projects-task-row';
            row.dataset.qaapConversationId = id;
            list.append(row);
        }
        const originalQuerySelectorAll = list.querySelectorAll.bind(list);
        let queryCount = 0;
        list.querySelectorAll = ((selectors: string) => {
            queryCount++;
            return originalQuerySelectorAll(selectors);
        }) as typeof list.querySelectorAll;
        const ctx: any = {
            collectSessionsSidebarConversationEntries: () => [
                { summary: { id: 'conversation-a' } },
                { summary: { id: 'conversation-b' } },
            ],
            buildSidebarRowFingerprint: (entry: { summary: { id: string } }) => `fingerprint:${entry.summary.id}`,
        };

        stampSessionsSidebarRowFingerprintsExtracted(ctx, list);

        expect(queryCount).to.equal(1);
        expect(list.children[0].getAttribute('data-qaap-sessions-sidebar-row-fp')).to.equal('fingerprint:conversation-a');
        expect(list.children[1].getAttribute('data-qaap-sessions-sidebar-row-fp')).to.equal('fingerprint:conversation-b');
    });
});
