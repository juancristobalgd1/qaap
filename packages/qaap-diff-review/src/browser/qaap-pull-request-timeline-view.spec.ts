// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import type { QaapGithubPullRequestTimelineEvent } from '@theia/qaap-adapters/lib/common/qaap-github-api-types';
import { renderGithubMarkdown } from './qaap-github-markdown';
import { QaapPullRequestTimelineView } from './qaap-pull-request-timeline-view';

describe('QaapPullRequestTimelineView', () => {

    useSuiteJSDOM();

    const commit = (actor: string, text: string): QaapGithubPullRequestTimelineEvent => ({ kind: 'committed', actor, text, url: `https://github.com/o/r/commit/${text}` });
    const create = (events: QaapGithubPullRequestTimelineEvent[], openedCommits = new Set<string>()): HTMLElement =>
        QaapPullRequestTimelineView.create({ events, openedCommits, createAvatar: () => document.createElement('i'), formatTime: () => '3h ago' });
    const lines = (view: HTMLElement): string[] => [...view.querySelectorAll('.qaap-pr-timeline-line')].map(node => [...node.children].map(child => child.textContent).filter(Boolean).join(' '));

    it('puts commits pushed in a row by one person together', () => {
        const view = create([commit('ana', 'a'), commit('ana', 'b'), commit('bob', 'c'), { kind: 'merged', actor: 'ana', createdAt: '2026-12-24T00:00:00Z' }]);
        expect(lines(view)).to.deep.equal(['ana pushed 2 commits', 'bob pushed a commit', 'ana merged this pull request 3h ago']);
    });

    it('shows the newest commits of a long push, and keeps it open once opened', () => {
        const events = Array.from({ length: 9 }, (_, index) => commit('ana', `c${index}`));
        const opened = new Set<string>();
        const commits = (view: HTMLElement): string[] => [...view.querySelectorAll('.qaap-pr-timeline-commits li')].map(node => node.textContent!);
        const view = create(events, opened);
        expect(commits(view)).to.deep.equal(['Show 4 earlier commits', 'c4', 'c5', 'c6', 'c7', 'c8']);
        view.querySelector<HTMLButtonElement>('.qaap-pr-text-button')!.click();
        expect(commits(view)).to.have.length(9);
        expect(commits(create(events, opened))).to.have.length(9);
    });

    it('marks a bot, a verdict and a comment that goes on at GitHub', () => {
        const view = create([
            { kind: 'commented', actor: 'codex[bot]', text: 'long', textTruncated: true, url: 'https://github.com/o/r/pull/1#c' },
            { kind: 'reviewed', actor: 'ana', reviewState: 'changes_requested', text: 'no' },
        ]);
        expect(lines(view)).to.deep.equal(['codex bot commented', 'ana requested changes']);
        expect(view.querySelector<HTMLAnchorElement>('.qaap-pr-timeline-rest')?.href).to.equal('https://github.com/o/r/pull/1#c');
        expect(view.querySelector('.theia-mod-changes_requested .codicon-request-changes')).to.not.equal(null);
    });

    it('renders the HTML GitHub allows without anything that runs, submits or restyles the app', () => {
        const host = document.createElement('div');
        renderGithubMarkdown(host, '<sub>**P2**</sub> <!-- hidden --> [x](https://a.dev)\nnext\n\n<img src=x onerror="alert(1)"><script>alert(1)</script>'
            + '<form><button class="qaap" style="position:fixed">Go</button></form>\n\n- [x] done\n- [ ] todo');
        expect(host.innerHTML).to.not.match(/onerror|script|<form|<button|style=|hidden/);
        expect(host.querySelector('sub')?.textContent).to.contain('P2');
        expect(host.querySelector('br')).to.not.equal(null);
        expect(host.querySelector('a')?.target).to.equal('_blank');
        expect([...host.querySelectorAll('li')].map(item => `${item.querySelector('.codicon-pass-filled') ? 'x' : '-'}${item.textContent!.trim()}`)).to.deep.equal(['xdone', '-todo']);
    });
});
