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

    describe('open request', () => {
        it('is consumed once, by the mount of the opened task', () => {
            requestTaskComposerFocusOnOpen('task-a', 1000);

            expect(consumeTaskComposerFocusRequest('task-a', 1100)).to.be.true;
            // A background remount of the same task finds nothing to claim.
            expect(consumeTaskComposerFocusRequest('task-a', 1200)).to.be.false;
        });

        it('is not claimed by the mount of another task, and dies there', () => {
            requestTaskComposerFocusOnOpen('task-a', 1000);

            expect(consumeTaskComposerFocusRequest('task-b', 1100)).to.be.false;
            expect(consumeTaskComposerFocusRequest('task-a', 1200)).to.be.false;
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
});
