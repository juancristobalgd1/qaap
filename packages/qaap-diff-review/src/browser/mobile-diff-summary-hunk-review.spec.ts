// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
import type { QaapGitFileDiffResponse, QaapGitHunk } from '@theia/qaap-shared-core/lib/common/qaap-git-review';
import { attachMobileDiffHunkReview, resetMobileDiffHunkReviewStateForTests, type MobileDiffHunkReviewServices } from './mobile-diff-summary-hunk-review';

describe('mobile-diff-summary-hunk-review', () => {
    let disableJSDOM: (() => void) | undefined;
    before(() => { disableJSDOM = enableJSDOM(); });
    after(() => disableJSDOM?.());
    beforeEach(() => {
        resetMobileDiffHunkReviewStateForTests();
        document.body.replaceChildren();
    });

    const top: QaapGitHunk = { header: '@@ -1,2 +1,3 @@ function a()', lines: [{ type: 'ctx', text: 'a' }, { type: 'add', text: 'TOP' }] };
    const bottom: QaapGitHunk = { header: '@@ -9,2 +10,2 @@', lines: [{ type: 'del', text: 'old' }, { type: 'add', text: 'new' }] };
    const settle = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0));

    function mount(services: MobileDiffHunkReviewServices): { row: HTMLElement; toggle: HTMLButtonElement; panel: () => HTMLElement } {
        const list = document.createElement('div');
        const row = document.createElement('div');
        row.className = 'theia-mobile-diff-summary-file';
        list.append(row);
        document.body.append(list);
        attachMobileDiffHunkReview(row, 'src/f.ts', '/repo', services);
        return {
            row,
            toggle: row.querySelector<HTMLButtonElement>('.theia-mobile-diff-summary-hunk-toggle')!,
            panel: () => list.querySelector<HTMLElement>('.theia-mobile-diff-summary-hunks')!,
        };
    }

    it('expands a file into its hunks; Keep marks one reviewed, Reject reverts it and refreshes', async () => {
        let hunks = [top, bottom];
        const rejected: string[] = [];
        const services: MobileDiffHunkReviewServices = {
            loadFileDiff: async (): Promise<QaapGitFileDiffResponse> => ({ path: 'src/f.ts', binary: false, kind: 'text', hunks }),
            rejectHunk: async (_file, hunk) => {
                rejected.push(hunk.header);
                hunks = hunks.filter(candidate => candidate !== hunk);
            },
        };
        const { toggle, panel } = mount(services);
        expect(panel().hidden).to.equal(true);
        toggle.click();
        await settle();
        expect(toggle.getAttribute('aria-expanded')).to.equal('true');
        const blocks = (): HTMLElement[] => [...panel().querySelectorAll<HTMLElement>('.theia-mobile-diff-summary-hunk')];
        expect(blocks()).to.have.length(2);
        expect(blocks()[0].querySelector('.theia-mobile-diff-summary-hunk-header')?.textContent).to.equal('@@ -1,2 +1,3 @@');

        blocks()[0].querySelector<HTMLButtonElement>('.theia-mod-keep')!.click();
        expect(blocks()[0].classList.contains('theia-mod-kept')).to.equal(true);

        blocks()[1].querySelector<HTMLButtonElement>('.theia-mod-reject')!.click();
        await settle();
        await settle();
        expect(rejected).to.deep.equal([bottom.header]);
        expect(blocks()).to.have.length(1);
        // The kept state survives the refresh.
        expect(blocks()[0].classList.contains('theia-mod-kept')).to.equal(true);
    });

    it('re-opens a file that was expanded when the card is rendered again', async () => {
        const services: MobileDiffHunkReviewServices = {
            loadFileDiff: async () => ({ path: 'src/f.ts', binary: false, kind: 'text', hunks: [top] }),
            rejectHunk: async () => undefined,
        };
        mount(services).toggle.click();
        await settle();
        document.body.replaceChildren();
        const again = mount(services);
        await settle();
        expect(again.panel().hidden).to.equal(false);
        expect(again.panel().querySelectorAll('.theia-mobile-diff-summary-hunk')).to.have.length(1);
    });

    it('keeps the hunk and shows the error when Reject fails', async () => {
        const services: MobileDiffHunkReviewServices = {
            loadFileDiff: async () => ({ path: 'src/f.ts', binary: false, kind: 'text', hunks: [top] }),
            rejectHunk: async () => { throw new Error('Hunk no longer exists — the file changed. Refresh the diff.'); },
        };
        const { toggle, panel } = mount(services);
        toggle.click();
        await settle();
        panel().querySelector<HTMLButtonElement>('.theia-mod-reject')!.click();
        await settle();
        expect(panel().querySelector('.theia-mobile-diff-summary-hunks-status.theia-mod-error')?.textContent).to.contain('no longer exists');
        expect(panel().querySelector<HTMLButtonElement>('.theia-mod-reject')!.disabled).to.equal(false);
    });
});
