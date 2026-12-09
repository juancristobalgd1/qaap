// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
import type { QaapGitFileDiffResponse, QaapGitHunk } from '@theia/qaap-shared-core/lib/common/qaap-git-review';
import {
    attachMobileDiffHunkReview,
    createMobileDiffHunkReviewHttpServices,
    MobileDiffHunkLoadError,
    resetMobileDiffHunkReviewStateForTests,
    type MobileDiffHunkReviewServices,
} from './mobile-diff-summary-hunk-review';
import { createMobileDiffSummaryElement } from './mobile-diff-summary-renderer';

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
    it('sends the git endpoints a repo-relative path for an absolute tool path, and labels the row with the short path', async () => {
        const calls: Array<{ url: string; body?: string }> = [];
        const fetchStub = (async (url: string, init?: { body?: string }) => {
            calls.push({ url, body: init?.body });
            return {
                ok: true,
                status: 200,
                json: async () => ({ path: 'server.js', binary: false, kind: 'text', hunks: [top] }),
            };
        }) as unknown as typeof fetch;
        const root = '/work/_dev/qa-sandbox/notes-mobile';
        const services = createMobileDiffHunkReviewHttpServices(root, fetchStub);
        await services.loadFileDiff(`${root}/server.js`);
        await services.rejectHunk(`${root}/server.js`, top);
        expect(new URL(calls[0].url, 'http://x').searchParams.get('file')).to.equal('server.js');
        expect(JSON.parse(calls[1].body!).file).to.equal('server.js');

        let outside: unknown;
        await services.loadFileDiff('/elsewhere/server.js').catch(error => { outside = error; });
        expect(outside).to.be.instanceOf(MobileDiffHunkLoadError);
        expect((outside as MobileDiffHunkLoadError).local).to.equal(true);
        expect(calls).to.have.length(2);

        const list = document.createElement('div');
        const row = document.createElement('div');
        list.append(row);
        document.body.append(list);
        attachMobileDiffHunkReview(row, `${root}/server.js`, root, services, 'qa-sandbox/notes-mobile/server.js');
        expect(row.querySelector('.theia-mobile-diff-summary-hunk-toggle')!.getAttribute('title')).to.contain('qa-sandbox/notes-mobile/server.js');
    });
    it('says the workspace is gone only for a 410 or a file outside the repository; a 400/503 offers a retry', async () => {
        const gone = 'The workspace of this turn is no longer available.';
        const failed = 'Could not load the changes of this file.';
        const statusFor = async (error: unknown): Promise<HTMLElement> => {
            resetMobileDiffHunkReviewStateForTests();
            document.body.replaceChildren();
            const { toggle, panel } = mount({ loadFileDiff: async () => { throw error; }, rejectHunk: async () => undefined });
            toggle.click();
            await settle();
            return panel();
        };
        expect((await statusFor(new MobileDiffHunkLoadError(410))).textContent).to.equal(gone);
        expect((await statusFor(new MobileDiffHunkLoadError(404, true))).textContent).to.equal(gone);
        for (const status of [400, 404, 503, 500]) {
            const panel = await statusFor(new MobileDiffHunkLoadError(status));
            expect(panel.textContent, String(status)).to.contain(failed);
            expect(panel.textContent, String(status)).not.to.contain(gone);
            expect(panel.querySelector('.theia-mod-retry'), String(status)).to.not.equal(null);
        }

        let attempts = 0;
        resetMobileDiffHunkReviewStateForTests();
        document.body.replaceChildren();
        const { toggle, panel } = mount({
            loadFileDiff: async () => {
                attempts += 1;
                if (attempts === 1) {
                    throw new MobileDiffHunkLoadError(503);
                }
                return { path: 'src/f.ts', binary: false, kind: 'text', hunks: [top] };
            },
            rejectHunk: async () => undefined,
        });
        toggle.click();
        await settle();
        panel().querySelector<HTMLButtonElement>('.theia-mod-retry')!.click();
        await settle();
        expect(attempts).to.equal(2);
        expect(panel().querySelectorAll('.theia-mobile-diff-summary-hunk')).to.have.length(1);
    });

    it('expands the hunks from anywhere on the row, while the file name opens the file in Changes', async () => {
        const opened: string[] = [];
        const services: MobileDiffHunkReviewServices = {
            loadFileDiff: async () => ({ path: 'src/f.ts', binary: false, kind: 'text', hunks: [top] }),
            rejectHunk: async () => undefined,
        };
        const card = createMobileDiffSummaryElement(1, 0, 1, 0,
            [{ name: 'f.ts', path: 'src/f.ts', type: 'modify', added: 1 }],
            undefined,
            { hunkReview: { scope: '/repo', services }, onOpenFile: file => opened.push(file) });
        document.body.append(card);
        const row = card.querySelector<HTMLElement>('.theia-mobile-diff-summary-file')!;
        const panel = (): HTMLElement => card.querySelector<HTMLElement>('.theia-mobile-diff-summary-hunks')!;
        expect(panel().hidden).to.equal(true);
        expect(row.getAttribute('aria-expanded')).to.equal('false');

        row.querySelector<HTMLElement>('.theia-mobile-diff-summary-file-tail')!.click();
        await settle();
        expect(panel().hidden).to.equal(false);
        expect(row.getAttribute('aria-expanded')).to.equal('true');
        expect(opened).to.deep.equal([]);

        row.querySelector<HTMLElement>('.theia-mobile-diff-summary-file-name')!.click();
        expect(opened).to.deep.equal(['src/f.ts']);
        expect(panel().hidden).to.equal(false);

        row.click();
        expect(panel().hidden).to.equal(true);
        expect(row.getAttribute('aria-expanded')).to.equal('false');
    });
});
