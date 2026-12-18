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

    it('includes Control Tower status filter options with live counts in the Filter and sort popover', () => {
        const anchor = document.createElement('button');
        document.body.append(anchor);
        let refreshes = 0;
        const project = { id: 'p1', name: 'DOMINIQ', status: 'idle' };
        const ctx: any = {
            sessionsSidebarSortPopover: undefined,
            sessionsSidebarAddProjectPopover: undefined,
            sessionsSidebarStatusLegendPopover: undefined,
            controlTowerSelectedBucket: undefined,
            controlTowerExpandedAll: false,
            getSessionsSidebarProjectSortMode: () => 'updatedAt',
            setSessionsSidebarProjectSortMode: () => undefined,
            compareSessionsSidebarProjectOrder: () => 0,
            refreshWorkHubSessionsSidebarList: () => { refreshes++; },
            closeSessionsSidebarHeadPopovers(): void {
                this.sessionsSidebarSortPopover?.remove();
                this.sessionsSidebarSortPopover = undefined;
            },
            host: {
                projects: [project],
                conversationIndexUi: {
                    conversationsForProject: () => [
                        { id: 'c-fail', title: 'Broken build', cwd: '/repo', status: 'failed', updatedAt: 2000, createdAt: 1000, messageCount: 2, lastMessageRole: 'agent' },
                        { id: 'c-run', title: 'Running task', cwd: '/repo', status: 'streaming', updatedAt: 3000, createdAt: 1000, messageCount: 2, lastMessageRole: 'agent' },
                    ],
                    conversationsForProjectIncludingArchived: () => [
                        { id: 'c-fail', title: 'Broken build', cwd: '/repo', status: 'failed', updatedAt: 2000, createdAt: 1000, messageCount: 2, lastMessageRole: 'agent' },
                        { id: 'c-old', title: 'Merged worktree task', cwd: '/repo', status: 'idle', updatedAt: 1500, createdAt: 1000, messageCount: 4, lastMessageRole: 'agent', archived: true },
                    ],
                    compareConversationOrder: (a: any, b: any) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0),
                    summaryToTaskView: (s: any) => ({ id: s.id, title: s.title, state: s.status === 'streaming' ? 'running' : s.status }),
                    isConversationUnread: () => false,
                },
            },
        };

        toggleSessionsSidebarProjectSortPopoverExtracted(ctx, anchor);
        const filterItems = [...document.querySelectorAll<HTMLButtonElement>('[data-qaap-sidebar-status-filter]')];
        expect(filterItems.map(el => el.dataset.qaapSidebarStatusFilter)).to.deep.equal(['all', 'needs-you', 'working', 'ready', 'archived']);
        // Archived is a picker entry, not a bucket: it shows the archived count and has no check state.
        expect(filterItems[4].textContent).to.contain('1');
        expect(filterItems[4].hasAttribute('aria-checked')).to.equal(false);
        expect(filterItems[0].getAttribute('aria-checked')).to.equal('true');
        expect(filterItems[1].disabled).to.equal(false);
        expect(filterItems[2].disabled).to.equal(false);
        expect(filterItems[3].disabled).to.equal(true); // 0 ready tasks

        filterItems[1].click();
        expect(ctx.controlTowerSelectedBucket).to.equal('needs-you');
        expect(refreshes).to.equal(1);
        expect(document.querySelector('[role="menu"]')).to.equal(null);

        // While searching, status filters are omitted so the popover matches the search-filtered list.
        ctx.host.query = 'Broken';
        toggleSessionsSidebarProjectSortPopoverExtracted(ctx, anchor);
        expect(document.querySelectorAll('[data-qaap-sidebar-status-filter]').length).to.equal(0);
        expect(document.querySelectorAll('[role="menuitemradio"]').length).to.equal(4);
        ctx.closeSessionsSidebarHeadPopovers();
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
