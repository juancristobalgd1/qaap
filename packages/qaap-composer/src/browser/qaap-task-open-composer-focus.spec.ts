// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

import { expect } from 'chai';
import {
    TASK_OPEN_FOCUS_REQUEST_TTL_MS,
    clearTaskComposerFocusRequest,
    consumeTaskComposerFocusRequest,
    focusTaskComposerOnOpen,
    requestTaskComposerFocusOnOpen,
    unclaimTaskComposerFocusRequest,
} from './qaap-task-open-composer-focus';

describe('qaap-task-open-composer-focus', () => {

    let disableJSDOM: (() => void) | undefined;
    const desktop = (): boolean => false;
    const narrow = (): boolean => true;

    beforeEach(() => {
        disableJSDOM = enableJSDOM();
        clearTaskComposerFocusRequest();
    });

    afterEach(() => {
        clearTaskComposerFocusRequest();
        disableJSDOM?.();
        disableJSDOM = undefined;
    });

    function mountComposer(parent: HTMLElement = document.body): { host: HTMLElement; input: HTMLTextAreaElement } {
        const host = document.createElement('div');
        const input = document.createElement('textarea');
        input.className = 'theia-mobile-projects-sticky-composer-input';
        host.append(input);
        parent.append(host);
        return { host, input };
    }

    describe('focusTaskComposerOnOpen', () => {
        it('focuses the composer on desktop when the focus was on the sidebar row', () => {
            const row = document.createElement('button');
            document.body.append(row);
            row.focus();
            const { host, input } = mountComposer();

            expect(focusTaskComposerOnOpen(host, desktop)).to.be.true;
            expect(document.activeElement).to.equal(input);
        });

        it('focuses the composer on desktop when the focus was on <body>', () => {
            const { host, input } = mountComposer();

            expect(focusTaskComposerOnOpen(host, desktop)).to.be.true;
            expect(document.activeElement).to.equal(input);
        });

        it('does not focus on a narrow viewport (it would open the soft keyboard)', () => {
            const { host, input } = mountComposer();

            expect(focusTaskComposerOnOpen(host, narrow)).to.be.false;
            expect(document.activeElement).to.not.equal(input);
        });

        it('does not take the focus from another editable field', () => {
            const search = document.createElement('input');
            document.body.append(search);
            search.focus();
            const { host, input } = mountComposer();

            expect(focusTaskComposerOnOpen(host, desktop)).to.be.false;
            expect(document.activeElement).to.equal(search);
            expect(document.activeElement).to.not.equal(input);
        });

        it('does not take the focus from a contenteditable field', () => {
            const editable = document.createElement('div');
            editable.setAttribute('contenteditable', 'true');
            editable.tabIndex = 0;
            document.body.append(editable);
            editable.focus();
            const { host } = mountComposer();

            expect(focusTaskComposerOnOpen(host, desktop)).to.be.false;
            expect(document.activeElement).to.equal(editable);
        });

        it('does not take the focus from a dialog that does not contain the composer', () => {
            const dialog = document.createElement('div');
            dialog.setAttribute('role', 'dialog');
            const confirm = document.createElement('button');
            dialog.append(confirm);
            document.body.append(dialog);
            confirm.focus();
            const { host } = mountComposer();

            expect(focusTaskComposerOnOpen(host, desktop)).to.be.false;
            expect(document.activeElement).to.equal(confirm);
        });

        it('focuses the composer when the desktop sessions sidebar (aria-modal) stays open with the focus on a row', () => {
            const sidebar = document.createElement('div');
            sidebar.className = 'theia-mobile-work-hub-sessions-sidebar theia-mod-visible';
            sidebar.setAttribute('role', 'dialog');
            sidebar.setAttribute('aria-modal', 'true');
            sidebar.setAttribute('aria-label', 'Sessions and projects');
            const row = document.createElement('button');
            row.className = 'theia-mobile-projects-task-item';
            sidebar.append(row);
            document.body.append(sidebar);
            row.focus();
            expect(document.activeElement).to.equal(row);
            const { host, input } = mountComposer();

            expect(focusTaskComposerOnOpen(host, desktop)).to.be.true;
            expect(document.activeElement).to.equal(input);
        });

        it('still leaves the sessions sidebar search field alone', () => {
            const sidebar = document.createElement('div');
            sidebar.className = 'theia-mobile-work-hub-sessions-sidebar';
            sidebar.setAttribute('role', 'dialog');
            const search = document.createElement('input');
            sidebar.append(search);
            document.body.append(sidebar);
            search.focus();
            const { host } = mountComposer();

            expect(focusTaskComposerOnOpen(host, desktop)).to.be.false;
            expect(document.activeElement).to.equal(search);
        });

        it('does not focus while a Theia dialog is open, even with the focus on <body>', () => {
            const shade = document.createElement('div');
            shade.className = 'theia-dialog-shade';
            document.body.append(shade);
            const { host, input } = mountComposer();

            expect(focusTaskComposerOnOpen(host, desktop)).to.be.false;
            expect(document.activeElement).to.not.equal(input);
        });

        it('still focuses a composer that sits inside the task sheet, which is itself a dialog', () => {
            const sheet = document.createElement('div');
            sheet.setAttribute('role', 'dialog');
            sheet.setAttribute('aria-modal', 'true');
            const close = document.createElement('button');
            sheet.append(close);
            document.body.append(sheet);
            close.focus();
            const { host, input } = mountComposer(sheet);

            expect(focusTaskComposerOnOpen(host, desktop)).to.be.true;
            expect(document.activeElement).to.equal(input);
        });

        it('ignores a hidden dialog that stays in the DOM', () => {
            const hidden = document.createElement('div');
            hidden.setAttribute('role', 'dialog');
            hidden.hidden = true;
            document.body.append(hidden);
            const { host, input } = mountComposer();

            expect(focusTaskComposerOnOpen(host, desktop)).to.be.true;
            expect(document.activeElement).to.equal(input);
        });

        it('does nothing for a disabled or loading placeholder composer', () => {
            const { host, input } = mountComposer();
            input.disabled = true;
            expect(focusTaskComposerOnOpen(host, desktop)).to.be.false;

            input.disabled = false;
            input.classList.add('theia-mod-loading');
            expect(focusTaskComposerOnOpen(host, desktop)).to.be.false;
        });

        it('does nothing when the host has no composer', () => {
            const host = document.createElement('div');
            document.body.append(host);

            expect(focusTaskComposerOnOpen(host, desktop)).to.be.false;
        });
    });

    describe('desktop sidebar click path', () => {
        it('claims the open when the mount starts, then focuses the late composer although the clicked row was replaced meanwhile', () => {
            const sidebar = document.createElement('div');
            sidebar.className = 'theia-mobile-work-hub-sessions-sidebar theia-mod-visible';
            sidebar.setAttribute('role', 'dialog');
            sidebar.setAttribute('aria-modal', 'true');
            const list = document.createElement('div');
            const row = document.createElement('button');
            row.className = 'theia-mobile-projects-task-item';
            list.append(row);
            sidebar.append(list);
            document.body.append(sidebar);

            // The click: the row takes the focus, the open files its request.
            row.focus();
            requestTaskComposerFocusOnOpen('task-a', 1000);
            // The composer mount starts (claims the request) well after the click: still inside the TTL.
            const claimed = consumeTaskComposerFocusRequest('task-a', 1000 + TASK_OPEN_FOCUS_REQUEST_TTL_MS - 1);
            expect(claimed).to.be.true;
            // The sidebar list refresh replaces the rows: the focus falls back to <body> while the mount awaits.
            list.replaceChildren(document.createElement('button'));
            expect(document.activeElement).to.equal(document.body);
            // The composer lands, and the sidebar is still open.
            const { host, input } = mountComposer();

            expect(focusTaskComposerOnOpen(host, desktop)).to.be.true;
            expect(document.activeElement).to.equal(input);
        });
    });

    describe('open request', () => {
        it('is consumed once, by the mount of the opened task', () => {
            requestTaskComposerFocusOnOpen('task-a', 1000);

            expect(consumeTaskComposerFocusRequest('task-a', 1100)).to.be.true;
            // A background remount of the same task finds nothing to claim.
            expect(consumeTaskComposerFocusRequest('task-a', 1200)).to.be.false;
        });

        it('is not claimed by the mount of another task, and survives it', () => {
            requestTaskComposerFocusOnOpen('task-a', 1000);

            expect(consumeTaskComposerFocusRequest('task-b', 1100)).to.be.false;
            expect(consumeTaskComposerFocusRequest('task-a', 1200)).to.be.true;
        });

        it('survives the idle-shell and previous-task mounts that run between a task switch and the new task mount', () => {
            requestTaskComposerFocusOnOpen('task-b', 1000);

            expect(consumeTaskComposerFocusRequest('agents-hub-idle', 1010)).to.be.false;
            expect(consumeTaskComposerFocusRequest('task-a', 1020)).to.be.false;
            expect(consumeTaskComposerFocusRequest('task-b', 1030)).to.be.true;
        });

        it('a foreign mount does not keep an expired request alive', () => {
            requestTaskComposerFocusOnOpen('task-a', 1000);

            expect(consumeTaskComposerFocusRequest('task-b', 1000 + TASK_OPEN_FOCUS_REQUEST_TTL_MS + 1)).to.be.false;
            expect(consumeTaskComposerFocusRequest('task-a', 1000 + TASK_OPEN_FOCUS_REQUEST_TTL_MS + 2)).to.be.false;
        });

        it('expires, so a remount long after the open does not steal the focus', () => {
            requestTaskComposerFocusOnOpen('task-a', 1000);

            expect(consumeTaskComposerFocusRequest('task-a', 1000 + TASK_OPEN_FOCUS_REQUEST_TTL_MS + 1)).to.be.false;
        });

        it('a newer open replaces the earlier request', () => {
            requestTaskComposerFocusOnOpen('task-a', 1000);
            requestTaskComposerFocusOnOpen('task-b', 1050);

            expect(consumeTaskComposerFocusRequest('task-a', 1100)).to.be.false;
            requestTaskComposerFocusOnOpen('task-b', 1150);
            expect(consumeTaskComposerFocusRequest('task-b', 1200)).to.be.true;
        });

        it('without a request a mount focuses nothing', () => {
            expect(consumeTaskComposerFocusRequest('task-a')).to.be.false;
        });
    });
    describe('task switch (A to B)', () => {
        it('is handed back by a mount that was superseded, so the next mount of the task focuses', () => {
            requestTaskComposerFocusOnOpen('task-b', 1000);
            expect(consumeTaskComposerFocusRequest('task-b', 1100)).to.be.true;

            unclaimTaskComposerFocusRequest('task-b');

            expect(consumeTaskComposerFocusRequest('task-b', 1200)).to.be.true;
        });

        it('keeps the original time when handed back, so the TTL does not restart', () => {
            requestTaskComposerFocusOnOpen('task-b', 1000);
            consumeTaskComposerFocusRequest('task-b', 1100);
            unclaimTaskComposerFocusRequest('task-b');

            expect(consumeTaskComposerFocusRequest('task-b', 1000 + TASK_OPEN_FOCUS_REQUEST_TTL_MS + 1)).to.be.false;
        });

        it('does not resurrect a request once a newer open replaced it', () => {
            requestTaskComposerFocusOnOpen('task-b', 1000);
            consumeTaskComposerFocusRequest('task-b', 1100);
            requestTaskComposerFocusOnOpen('task-c', 1150);

            unclaimTaskComposerFocusRequest('task-b');

            expect(consumeTaskComposerFocusRequest('task-b', 1200)).to.be.false;
            expect(consumeTaskComposerFocusRequest('task-c', 1210)).to.be.true;
        });

        it('does not hand back a request for a different conversation', () => {
            requestTaskComposerFocusOnOpen('task-b', 1000);
            consumeTaskComposerFocusRequest('task-b', 1100);

            unclaimTaskComposerFocusRequest('task-a');

            expect(consumeTaskComposerFocusRequest('task-b', 1200)).to.be.false;
        });

        it('a not-ready placeholder composer hands the claim back, then the real composer focuses (same project)', () => {
            const taskA = mountComposer();
            taskA.input.focus();
            expect(document.activeElement).to.equal(taskA.input);
            // The click on task B: the textarea of A loses the focus, the open files its request.
            taskA.input.blur();
            requestTaskComposerFocusOnOpen('task-b', 1000);
            taskA.host.remove();

            // First mount for B only has the loading placeholder.
            expect(consumeTaskComposerFocusRequest('task-b', 1100)).to.be.true;
            const placeholder = mountComposer();
            placeholder.input.classList.add('theia-mod-loading');
            expect(focusTaskComposerOnOpen(placeholder.host, desktop, 'task-b')).to.be.false;
            placeholder.host.remove();

            // The real composer of B lands and still gets the open.
            const real = mountComposer();
            expect(consumeTaskComposerFocusRequest('task-b', 1200)).to.be.true;
            expect(focusTaskComposerOnOpen(real.host, desktop, 'task-b')).to.be.true;
            expect(document.activeElement).to.equal(real.input);
        });

        it('A to B across projects: mounts of the previous project and the idle shell do not eat the request', () => {
            const taskA = mountComposer();
            taskA.input.focus();
            taskA.input.blur();
            requestTaskComposerFocusOnOpen('task-b', 1000);

            // Remount of A's composer and the idle shell of the old project run first.
            expect(consumeTaskComposerFocusRequest('task-a', 1005)).to.be.false;
            expect(consumeTaskComposerFocusRequest('agents-hub-idle', 1010)).to.be.false;
            taskA.host.remove();

            const taskB = mountComposer();
            expect(consumeTaskComposerFocusRequest('task-b', 1020)).to.be.true;
            expect(focusTaskComposerOnOpen(taskB.host, desktop, 'task-b')).to.be.true;
            expect(document.activeElement).to.equal(taskB.input);
        });

        it('A to B still never takes the focus from another editable field or on a narrow viewport', () => {
            const search = document.createElement('input');
            document.body.append(search);
            search.focus();
            requestTaskComposerFocusOnOpen('task-b', 1000);
            consumeTaskComposerFocusRequest('task-b', 1010);
            const taskB = mountComposer();

            expect(focusTaskComposerOnOpen(taskB.host, desktop, 'task-b')).to.be.false;
            expect(document.activeElement).to.equal(search);
            search.remove();
            expect(focusTaskComposerOnOpen(taskB.host, narrow, 'task-b')).to.be.false;
        });
    });
});
