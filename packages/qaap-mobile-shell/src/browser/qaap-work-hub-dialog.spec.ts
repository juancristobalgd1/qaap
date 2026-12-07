// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
import { expect } from 'chai';
import { showWorkHubConfirmDialog, showWorkHubInputDialog } from './qaap-work-hub-dialog';

const disableJSDOM = enableJSDOM();
disableJSDOM();

describe('qaap-work-hub-dialog', () => {
    let cleanupDom: (() => void) | undefined;

    beforeEach(() => {
        cleanupDom = enableJSDOM();
    });

    afterEach(() => {
        document.querySelectorAll('.qaap-work-hub-dialog-backdrop').forEach(node => node.remove());
        cleanupDom?.();
        cleanupDom = undefined;
    });

    it('renders a centered input dialog with explicit Cancel/Confirm buttons and resolves the entered value', async () => {
        const pending = showWorkHubInputDialog({
            title: 'Create branch',
            prompt: 'Name for the new branch',
            value: 'qaap/feat-demo',
            confirmLabel: 'Create branch',
        });

        const card = document.querySelector('.qaap-work-hub-dialog-card') as HTMLElement;
        expect(card).to.not.equal(null);
        expect(card.getAttribute('role')).to.equal('dialog');

        const input = card.querySelector<HTMLInputElement>('.qaap-work-hub-dialog-input')!;
        expect(input.value).to.equal('qaap/feat-demo');
        input.value = '  qaap/my-branch  ';
        input.dispatchEvent(new window.Event('input', { bubbles: true }));

        const confirmBtn = card.querySelector<HTMLButtonElement>('.qaap-work-hub-dialog-btn.theia-mod-primary')!;
        expect(confirmBtn.textContent).to.equal('Create branch');
        confirmBtn.click();

        expect(await pending).to.equal('qaap/my-branch');
        expect(document.querySelector('.qaap-work-hub-dialog-backdrop')).to.equal(null);
    });

    it('resolves undefined when cancelled via the Cancel button or Escape', async () => {
        const first = showWorkHubInputDialog({ title: 'Create branch', value: 'feat/x' });
        document.querySelector<HTMLButtonElement>('.qaap-work-hub-dialog-btn.theia-mod-secondary')!.click();
        expect(await first).to.equal(undefined);

        const second = showWorkHubInputDialog({ title: 'Create branch', value: 'feat/y' });
        document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        expect(await second).to.equal(undefined);
    });

    it('renders a centered confirm dialog and resolves true/false on Confirm/Cancel', async () => {
        const accepted = showWorkHubConfirmDialog({
            title: 'Delete branch',
            message: 'Delete feature/old?',
            confirmLabel: 'Delete',
            destructive: true,
        });
        const confirmBtn = document.querySelector<HTMLButtonElement>('.qaap-work-hub-dialog-btn.theia-mod-danger')!;
        expect(confirmBtn.textContent).to.equal('Delete');
        confirmBtn.click();
        expect(await accepted).to.equal(true);

        const declined = showWorkHubConfirmDialog({
            title: 'Delete branch',
            message: 'Delete feature/old?',
        });
        document.querySelector<HTMLButtonElement>('.qaap-work-hub-dialog-btn.theia-mod-secondary')!.click();
        expect(await declined).to.equal(false);
    });
});
