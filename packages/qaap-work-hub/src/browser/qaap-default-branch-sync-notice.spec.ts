// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import {
    showDefaultBranchSyncNotice,
    type QaapDefaultBranchSyncNoticeController,
} from './qaap-default-branch-sync-notice';

disableImportJSDOM();

describe('Default branch sync notice', () => {

    useSuiteJSDOM();

    let notice: QaapDefaultBranchSyncNoticeController | undefined;
    let accepted = 0;
    let dismissed = 0;

    const show = (branch: string, behind: number): QaapDefaultBranchSyncNoticeController => {
        notice = showDefaultBranchSyncNotice({ branch, behind }, { onAccept: () => accepted++, onDismiss: () => dismissed++ });
        return notice;
    };

    beforeEach(() => {
        accepted = 0;
        dismissed = 0;
    });

    afterEach(() => {
        notice?.dispose();
        notice = undefined;
    });

    it('renders the title and a bold plural count', () => {
        const { root } = show('master', 332);
        expect(root.querySelector('.qaap-default-branch-sync-notice-title')?.textContent).to.equal('Keep master up to date?');
        const body = root.querySelector('.qaap-default-branch-sync-notice-body')!;
        expect(body.textContent).to.equal('Local master is 332 commits behind. Qaaq can sync it so AI diffs stay accurate.');
        expect(body.querySelector('strong')?.textContent).to.equal('332 commits behind');
    });

    it('uses the singular for one commit', () => {
        const { root } = show('main', 1);
        expect(root.querySelector('strong')?.textContent).to.equal('1 commit behind');
    });

    it('never parses the branch name as markup', () => {
        const { root } = show('<img src=x onerror=alert(1)>', 2);
        expect(root.querySelector('img')).to.equal(null);
        expect(root.querySelector('.qaap-default-branch-sync-notice-title')?.textContent).to.contain('<img');
    });

    it('is a non-modal dialog labelled and described by its title and body', () => {
        const { root } = show('master', 3);
        expect(root.getAttribute('role')).to.equal('dialog');
        expect(root.getAttribute('aria-modal')).to.equal('false');
        const labelledBy = root.getAttribute('aria-labelledby')!;
        const describedBy = root.getAttribute('aria-describedby')!;
        expect(root.querySelector(`#${labelledBy}`)?.className).to.contain('title');
        expect(root.querySelector(`#${describedBy}`)?.className).to.contain('body');
    });

    it('does not steal focus when shown', () => {
        const input = document.createElement('input');
        document.body.append(input);
        input.focus();
        const { root } = show('master', 3);
        expect(document.activeElement).to.equal(input);
        expect(root.contains(document.activeElement)).to.equal(false);
        input.remove();
    });

    it('has real buttons with accessible names', () => {
        const { root } = show('master', 3);
        const buttons = [...root.querySelectorAll('button')];
        expect(buttons).to.have.length(3);
        expect(buttons.every(button => button.type === 'button')).to.equal(true);
        expect(root.querySelector('.qaap-default-branch-sync-notice-close')?.getAttribute('aria-label')).to.be.a('string').and.not.equal('');
        expect(root.querySelector('.qaap-mod-later')?.textContent).to.equal('Not now');
        expect(root.querySelector('.qaap-mod-primary')?.textContent).to.equal('Keep it up to date');
    });

    it('dismisses with Not now, the close button and Escape from inside the card', () => {
        const { root } = show('master', 3);
        (root.querySelector('.qaap-mod-later') as HTMLButtonElement).click();
        (root.querySelector('.qaap-default-branch-sync-notice-close') as HTMLButtonElement).click();
        root.querySelector('.qaap-mod-primary')!.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        expect(dismissed).to.equal(3);
        expect(accepted).to.equal(0);
    });

    it('ignores Escape pressed outside the card', () => {
        show('master', 3);
        document.body.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        expect(dismissed).to.equal(0);
    });

    it('accepts with the primary button and disables both buttons while busy', () => {
        const controller = show('master', 3);
        (controller.root.querySelector('.qaap-mod-primary') as HTMLButtonElement).click();
        expect(accepted).to.equal(1);
        controller.setBusy(true);
        expect(controller.root.querySelectorAll('button:disabled')).to.have.length(2);
        controller.setBusy(false);
        expect(controller.root.querySelectorAll('button:disabled')).to.have.length(0);
    });

    it('keeps one card on screen and removes it on dispose', () => {
        show('master', 3);
        const second = show('main', 4);
        expect(document.querySelectorAll('.qaap-default-branch-sync-notice')).to.have.length(1);
        second.dispose();
        expect(document.querySelector('.qaap-default-branch-sync-notice')).to.equal(null);
    });
});
