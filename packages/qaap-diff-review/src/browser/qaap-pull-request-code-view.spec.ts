// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import type { QaapGithubPullRequestDiffFile, QaapGithubPullRequestFilesResponse, QaapGithubPullRequestSummary } from '@theia/qaap-adapters/lib/common/qaap-github-api-types';
import { QaapPullRequestCodeView } from './qaap-pull-request-code-view';

describe('QaapPullRequestCodeView', () => {

    useSuiteJSDOM();

    const pullRequest = (overrides: Partial<QaapGithubPullRequestSummary> = {}): QaapGithubPullRequestSummary =>
        ({ owner: 'o', repo: 'r', number: 1, htmlUrl: 'https://github.com/o/r/pull/1', updatedAt: 'a', ...overrides } as QaapGithubPullRequestSummary);
    const file = (path: string, count: number, overrides: Partial<QaapGithubPullRequestDiffFile> = {}): QaapGithubPullRequestDiffFile => ({
        path, status: 'modified', adds: count, dels: 0, lines: Array.from({ length: count }, (_, index) => ({ t: 'add' as const, n: index + 1, s: `line ${index + 1}` })), ...overrides,
    });
    const settle = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0));
    const open = (view: QaapPullRequestCodeView): string[] => [...view.element.querySelectorAll('.qaap-pr-file')]
        .filter(node => node.querySelector('.qaap-pr-file-body')).map(node => node.querySelector('.qaap-pr-file-path')!.textContent!);

    let answers: Array<QaapGithubPullRequestFilesResponse | Error>;
    let asked: number;
    let view: QaapPullRequestCodeView;
    beforeEach(() => {
        asked = 0;
        view = new QaapPullRequestCodeView(async () => {
            const answer = answers[Math.min(asked++, answers.length - 1)];
            if (answer instanceof Error) {
                throw answer;
            }
            return answer;
        });
    });

    it('opens the first files, leaves the rest closed, and opens or closes all at once', async () => {
        answers = [{ files: [file('src/a.ts', 100), file('src/b.ts', 400), file('c.ts', 1)] }];
        view.show(pullRequest());
        expect(view.element.querySelector('[aria-busy]')).to.not.equal(null);
        await settle();
        expect(open(view)).to.deep.equal(['src/a.ts']);
        const toggle = (): void => view.element.querySelector<HTMLButtonElement>('.qaap-pr-code-toolbar button')!.click();
        toggle();
        expect(open(view)).to.deep.equal(['src/a.ts', 'src/b.ts', 'c.ts']);
        toggle();
        expect(open(view)).to.deep.equal([]);
    });

    it('draws a long file in steps, and says when the rest or a binary is only on GitHub', async () => {
        answers = [{ truncated: true, files: [file('big.ts', 700, { truncated: true }), file('logo.png', 0, { status: 'added' }), file('new.ts', 0, { status: 'renamed', previousPath: 'old.ts' })] }];
        view.show(pullRequest());
        await settle();
        view.element.querySelector<HTMLButtonElement>('.qaap-pr-code-toolbar button')!.click();
        expect(view.element.querySelectorAll('.qaap-pr-diff-line')).to.have.length(500);
        const more = view.element.querySelector<HTMLButtonElement>('.qaap-pr-diff-more')!;
        expect(more.textContent).to.equal('Show 200 more lines');
        more.click();
        expect(view.element.querySelectorAll('.qaap-pr-diff-line')).to.have.length(700);
        expect([...view.element.querySelectorAll('.qaap-pr-code-message')].map(node => node.textContent)).to.deep.equal([
            'This file is longer. See the rest on GitHub', 'Binary or too large to show here. See it on GitHub',
            'Renamed from old.ts, with no other change.', 'There are more files. See all of them on GitHub',
        ]);
    });

    it('reads the changes again only when the pull request changed, and keeps them when that fails', async () => {
        answers = [{ files: [file('a.ts', 1)] }, new Error('offline')];
        view.show(pullRequest());
        await settle();
        view.show(pullRequest());
        expect(asked).to.equal(1);
        view.show(pullRequest({ updatedAt: 'b' }));
        await settle();
        expect(asked).to.equal(2);
        expect(open(view)).to.deep.equal(['a.ts']);
    });

    it('offers Retry when nothing could be read', async () => {
        answers = [new Error('offline'), { files: [file('a.ts', 1)] }];
        view.show(pullRequest());
        await settle();
        expect(view.element.textContent).to.equal('offlineRetry');
        view.element.querySelector('button')!.click();
        await settle();
        expect(open(view)).to.deep.equal(['a.ts']);
    });
});
