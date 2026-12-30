// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM, enableReactActEnvironment } from '@theia/core/lib/browser/test/jsdom';
let disableJSDOM = enableJSDOM();
let disableReactActEnvironment = enableReactActEnvironment();

import { expect } from 'chai';
import * as React from '@theia/core/shared/react';
import { createRoot, Root } from '@theia/core/shared/react-dom/client';
import type { QaapGitFileDiffResponse, QaapGitHunkLine } from '@theia/qaap-shared-core/lib/common/qaap-git-review';
import {
    AGENT_DIFF_HIGHLIGHT_MAX_CHARS,
    AGENT_DIFF_LINES_PER_STEP,
    QaapAgentFileSection,
    QaapAgentFileSectionProps,
} from './qaap-diff-review-agent-file-section';

disableReactActEnvironment();
disableJSDOM();

function ctx(n: number): QaapGitHunkLine {
    return { type: 'ctx', oldNumber: n, newNumber: n, text: `line ${n}` };
}

const DIFF = {
    path: 'src/a.ts',
    binary: false,
    hunks: [{
        header: '@@ -1,6 +1,6 @@',
        lines: [ctx(1), ctx(2), ctx(3), ctx(4), { type: 'del', oldNumber: 5, text: 'old' }, { type: 'add', newNumber: 5, text: 'new' }],
    }],
} as unknown as QaapGitFileDiffResponse;

describe('QaapAgentFileSection', () => {
    let host: HTMLElement;
    let root: Root;
    let calls: string[];

    before(() => {
        disableJSDOM = enableJSDOM();
        disableReactActEnvironment = enableReactActEnvironment();
    });

    after(() => {
        disableReactActEnvironment();
        disableJSDOM();
    });

    beforeEach(() => {
        host = document.createElement('div');
        document.body.appendChild(host);
        root = createRoot(host);
        calls = [];
    });

    afterEach(() => {
        React.act(() => root.unmount());
        host.remove();
    });

    function render(overrides: Partial<QaapAgentFileSectionProps>): void {
        const props: QaapAgentFileSectionProps = {
            file: { path: 'src/a.ts', status: 'M', adds: 1, dels: 1, staged: false } as QaapAgentFileSectionProps['file'],
            diff: DIFF,
            expanded: true,
            loading: false,
            errorDetail: undefined,
            viewMode: 'unified',
            wrapLines: true,
            fileActionsEnabled: true,
            fileActionRunning: false,
            expandedContextBlocks: undefined,
            onToggleFile: path => calls.push(`toggle:${path}`),
            onDiscardFile: path => calls.push(`discard:${path}`),
            onStageFile: path => calls.push(`stage:${path}`),
            onRetryDiff: path => calls.push(`retry:${path}`),
            onStageHunk: (path, hunkIndex) => calls.push(`hunk:${path}:${hunkIndex}`),
            onToggleContextBlock: (path, blockKey) => calls.push(`ctx:${path}:${blockKey}`),
            ...overrides,
        };
        React.act(() => root.render(<QaapAgentFileSection {...props} />));
    }

    function click(selector: string): void {
        React.act(() => host.querySelector<HTMLElement>(selector)!.click());
    }

    it('does not render hunk lines while collapsed', () => {
        render({ expanded: false });
        expect(host.querySelector('.qaap-agent-changes-hunks')!.hasAttribute('hidden')).to.equal(true);
        expect(host.querySelectorAll('.qaap-diff-review-line')).to.have.length(0);
    });

    it('renders changed lines with the leading context collapsed when expanded', () => {
        render({});
        expect(host.querySelectorAll('.qaap-diff-review-line')).to.have.length(2);
        expect(host.querySelector('.qaap-diff-review-collapsed')!.getAttribute('aria-expanded')).to.equal('false');
    });

    it('shows collapsed context lines once their block is expanded', () => {
        render({ expandedContextBlocks: new Set(['0:0']) });
        expect(host.querySelectorAll('.qaap-diff-review-line')).to.have.length(6);
    });

    it('routes header, context, file and hunk actions to the path-taking handlers', () => {
        render({});
        click('.qaap-agent-changes-filehdr-toggle');
        click('.qaap-diff-review-collapsed');
        click('.qaap-agent-changes-line-stage');
        click('.qaap-agent-changes-filehdr-actions button:last-child');
        expect(calls).to.deep.equal(['toggle:src/a.ts', 'ctx:src/a.ts:0:0', 'hunk:src/a.ts:0', 'stage:src/a.ts']);
    });

    it('hides per-line stage buttons when hunk actions are unavailable', () => {
        render({ onStageHunk: undefined });
        expect(host.querySelectorAll('.qaap-agent-changes-line-stage')).to.have.length(0);
    });

    it('marks added lines and the file header when the change silences a check', () => {
        const diff = {
            path: 'src/a.ts',
            binary: false,
            hunks: [{
                header: '@@ -1,1 +1,3 @@',
                lines: [
                    { type: 'del', oldNumber: 1, text: '// @ts-ignore' },
                    { type: 'add', newNumber: 1, text: '// eslint-disable-next-line no-console' },
                    { type: 'add', newNumber: 2, text: 'console.log(x);' },
                ],
            }],
        } as unknown as QaapGitFileDiffResponse;
        render({ diff });
        expect(host.querySelector('.qaap-agent-changes-suppression-badge')).to.not.equal(null);
        const flagged = host.querySelectorAll('.qaap-diff-review-line--suppression');
        expect(flagged).to.have.length(1);
        expect(flagged[0].getAttribute('data-qaap-suppression')).to.equal('eslint-disable');
        expect(flagged[0].querySelector('.qaap-diff-review-suppression-marker')).to.not.equal(null);
    });

    it('does not flag a clean diff', () => {
        render({});
        expect(host.querySelector('.qaap-agent-changes-suppression-badge')).to.equal(null);
        expect(host.querySelectorAll('.qaap-diff-review-line--suppression')).to.have.length(0);
    });

    it('offers a retry with a human sentence and keeps the failure detail out of the text', () => {
        render({ diff: undefined, errorDetail: 'boom' });
        expect(host.textContent).to.contain('Could not load the diff for this file.');
        expect(host.textContent).not.to.contain('boom');
        expect(host.querySelector('.qaap-mod-load-failed')?.getAttribute('title')).to.equal('boom');
        click('.qaap-diff-review-inline-btn');
        expect(calls).to.deep.equal(['retry:src/a.ts']);
    });

    it('asks for a refresh when the file changed again after the task (409)', () => {
        render({ diff: undefined, errorDetail: 'diff request failed (409)', errorStale: true });
        expect(host.textContent).to.contain('This file changed again since the task finished.');
        expect(host.textContent).not.to.contain('409');
    });

    it('labels a new file with no line counts as New file', () => {
        render({ file: { path: 'src/new.ts', status: 'U', adds: 0, dels: 0, staged: false } as QaapAgentFileSectionProps['file'] });
        expect(host.textContent).to.contain('New file');
        expect(host.textContent).not.to.contain('+0');
    });

    it('renders a status glyph and keeps the full path in the row title and label', () => {
        render({ file: { path: 'packages/deep/src/a.ts', status: 'D', adds: 0, dels: 4, staged: false } as QaapAgentFileSectionProps['file'] });
        const toggle = host.querySelector('.qaap-agent-changes-filehdr-toggle')!;
        expect(host.querySelector('.qaap-agent-changes-status')!.textContent).to.equal('D');
        expect(host.querySelector('.qaap-agent-changes-status')!.classList.contains('qaap-mod-deleted')).to.equal(true);
        expect(host.querySelector('.qaap-agent-changes-path-base')!.textContent).to.equal('a.ts');
        expect(host.querySelector('.qaap-agent-changes-path-dir')!.textContent).to.equal('packages/deep/src/');
        expect(toggle.getAttribute('title')).to.equal('packages/deep/src/a.ts');
        expect(toggle.getAttribute('aria-label')).to.contain('packages/deep/src/a.ts');
    });

    it('pairs removed and added lines side by side in split mode', () => {
        render({ viewMode: 'split' });
        const rows = host.querySelectorAll('.qaap-diff-review-split-row');
        expect(rows).to.have.length(1);
        expect(rows[0].querySelector('.qaap-mod-old.qaap-diff-review-line--del')).to.not.equal(null);
        expect(rows[0].querySelector('.qaap-mod-new.qaap-diff-review-line--add')).to.not.equal(null);
        click('.qaap-agent-changes-line-stage');
        expect(calls).to.deep.equal(['hunk:src/a.ts:0']);
    });

    it('marks the diff body as not wrapping when wrap lines is off', () => {
        render({ wrapLines: false });
        expect(host.querySelector('.qaap-agent-changes-hunks')!.classList.contains('qaap-mod-nowrap')).to.equal(true);
    });

    it('renders small diffs completely with syntax highlighting intact', () => {
        const diff = {
            path: 'src/small.ts',
            binary: false,
            hunks: [{
                header: '@@ -1,1 +1,1 @@',
                lines: [{ type: 'add', newNumber: 1, text: 'export const answer = 42;' }],
            }],
        } as unknown as QaapGitFileDiffResponse;
        render({
            file: { path: 'src/small.ts', status: 'M', adds: 1, dels: 0, staged: false } as QaapAgentFileSectionProps['file'],
            diff,
        });
        expect(host.querySelector('.qaap-diff-review-pagination')).to.equal(null);
        const code = host.querySelector('.qaap-diff-review-code.theia-mobile-agent-code-text');
        expect(code).to.not.equal(null);
        expect(code!.querySelectorAll('span').length).to.be.greaterThan(0);
    });

    it('skips per-token highlighting for lines exceeding the character limit', () => {
        const longText = `const s = '${'x'.repeat(AGENT_DIFF_HIGHLIGHT_MAX_CHARS)}';`;
        const diff = {
            path: 'src/long.ts',
            binary: false,
            hunks: [{
                header: '@@ -1,1 +1,1 @@',
                lines: [{ type: 'add', newNumber: 1, text: longText }],
            }],
        } as unknown as QaapGitFileDiffResponse;
        render({
            file: { path: 'src/long.ts', status: 'M', adds: 1, dels: 0, staged: false } as QaapAgentFileSectionProps['file'],
            diff,
        });
        const code = host.querySelector('.qaap-diff-review-code');
        expect(code).to.not.equal(null);
        expect(code!.classList.contains('theia-mobile-agent-code-text')).to.equal(false);
        expect(code!.textContent).to.equal(longText);
        expect(code!.querySelectorAll('span')).to.have.length(0);
    });

    it('paginates a 5,000-line unified diff and skips token highlighting', function (): void {
        // Checks counts, not speed: rendering 5,000 lines in jsdom is slow on a loaded runner.
        this.timeout(20_000);
        const totalLines = 5000;
        const lines: QaapGitHunkLine[] = Array.from({ length: totalLines }, (_, i) => ({
            type: 'add',
            newNumber: i + 1,
            text: `const value_${i} = ${i};`,
        }));
        const diff = {
            path: 'src/huge.ts',
            binary: false,
            hunks: [{ header: `@@ -0,0 +1,${totalLines} @@`, lines }],
        } as unknown as QaapGitFileDiffResponse;
        render({
            file: { path: 'src/huge.ts', status: 'A', adds: totalLines, dels: 0, staged: false } as QaapAgentFileSectionProps['file'],
            diff,
            viewMode: 'unified',
        });

        expect(host.querySelectorAll('.qaap-diff-review-line')).to.have.length(AGENT_DIFF_LINES_PER_STEP);
        expect(host.querySelectorAll('.theia-mobile-agent-code-text')).to.have.length(0);
        expect(host.querySelector('.qaap-diff-review-more-lines')!.textContent).to.equal('Show 500 more lines');
        expect(host.querySelector('.qaap-diff-review-show-all')!.textContent).to.equal('Show all 4500 remaining lines');

        click('.qaap-diff-review-more-lines');
        expect(host.querySelectorAll('.qaap-diff-review-line')).to.have.length(AGENT_DIFF_LINES_PER_STEP * 2);
        expect(host.querySelector('.qaap-diff-review-show-all')!.textContent).to.equal('Show all 4000 remaining lines');

        click('.qaap-diff-review-show-all');
        expect(host.querySelectorAll('.qaap-diff-review-line')).to.have.length(totalLines);
        expect(host.querySelector('.qaap-diff-review-pagination')).to.equal(null);
        expect(host.textContent).to.contain(`const value_${totalLines - 1} = ${totalLines - 1};`);

        // Switching to a new diff resets pagination back to the first step.
        const nextDiff = {
            path: 'src/huge.ts',
            binary: false,
            hunks: [{ header: `@@ -0,0 +1,${totalLines} @@`, lines: [...lines] }],
        } as unknown as QaapGitFileDiffResponse;
        render({
            file: { path: 'src/huge.ts', status: 'A', adds: totalLines, dels: 0, staged: false } as QaapAgentFileSectionProps['file'],
            diff: nextDiff,
            viewMode: 'unified',
        });
        expect(host.querySelectorAll('.qaap-diff-review-line')).to.have.length(AGENT_DIFF_LINES_PER_STEP);
    });

    it('paginates a 5,000-line split diff without losing paired lines', function (): void {
        // Checks counts, not speed: rendering 5,000 lines in jsdom is slow on a loaded runner.
        this.timeout(20_000);
        const pairs = 2500;
        const lines: QaapGitHunkLine[] = [];
        for (let i = 0; i < pairs; i++) {
            lines.push({ type: 'del', oldNumber: i + 1, text: `const old_${i} = ${i};` });
            lines.push({ type: 'add', newNumber: i + 1, text: `const new_${i} = ${i};` });
        }
        const diff = {
            path: 'src/huge-split.ts',
            binary: false,
            hunks: [{ header: `@@ -1,${pairs} +1,${pairs} @@`, lines }],
        } as unknown as QaapGitFileDiffResponse;
        render({
            file: { path: 'src/huge-split.ts', status: 'M', adds: pairs, dels: pairs, staged: false } as QaapAgentFileSectionProps['file'],
            diff,
            viewMode: 'split',
        });

        expect(host.querySelectorAll('.qaap-diff-review-split-row')).to.have.length(AGENT_DIFF_LINES_PER_STEP / 2);
        expect(host.querySelectorAll('.theia-mobile-agent-code-text')).to.have.length(0);
        expect(host.querySelector('.qaap-diff-review-more-lines')!.textContent).to.equal('Show 500 more lines');
        expect(host.querySelector('.qaap-diff-review-show-all')!.textContent).to.equal('Show all 4500 remaining lines');

        click('.qaap-diff-review-show-all');
        expect(host.querySelectorAll('.qaap-diff-review-split-row')).to.have.length(pairs);
        expect(host.querySelector('.qaap-diff-review-pagination')).to.equal(null);
        expect(host.textContent).to.contain(`const old_${pairs - 1} = ${pairs - 1};`);
        expect(host.textContent).to.contain(`const new_${pairs - 1} = ${pairs - 1};`);
    });

    it('keeps a trailing collapsed context bar visible and expandable after exactly 500 visible lines', () => {
        const visibleLines: QaapGitHunkLine[] = Array.from({ length: AGENT_DIFF_LINES_PER_STEP }, (_, i) => ({
            type: 'add',
            newNumber: i + 1,
            text: `const line_${i} = ${i};`,
        }));
        const trailingCtx: QaapGitHunkLine[] = [1, 2, 3, 4, 5].map(offset => ({
            type: 'ctx',
            oldNumber: offset,
            newNumber: AGENT_DIFF_LINES_PER_STEP + offset,
            text: `trailing context ${offset}`,
        }));
        const diff = {
            path: 'src/boundary.ts',
            binary: false,
            hunks: [{ header: `@@ -1,5 +1,${AGENT_DIFF_LINES_PER_STEP + 5} @@`, lines: [...visibleLines, ...trailingCtx] }],
        } as unknown as QaapGitFileDiffResponse;
        const file = {
            path: 'src/boundary.ts',
            status: 'M',
            adds: AGENT_DIFF_LINES_PER_STEP,
            dels: 0,
            staged: false,
        } as QaapAgentFileSectionProps['file'];

        render({ file, diff });
        expect(host.querySelectorAll('.qaap-diff-review-line')).to.have.length(AGENT_DIFF_LINES_PER_STEP);
        expect(host.querySelector('.qaap-diff-review-pagination')).to.equal(null);
        const collapsedBar = host.querySelector('.qaap-diff-review-collapsed');
        expect(collapsedBar).to.not.equal(null);
        expect(collapsedBar!.textContent).to.contain('5 unmodified lines');

        click('.qaap-diff-review-collapsed');
        expect(calls).to.deep.equal(['ctx:src/boundary.ts:0:500']);

        // Re-render with that context block expanded; pagination offers the newly visible context lines.
        render({ file, diff, expandedContextBlocks: new Set(['0:500']) });
        const moreBtn = host.querySelector('.qaap-diff-review-more-lines');
        expect(moreBtn).to.not.equal(null);
        expect(moreBtn!.textContent).to.equal('Show 5 more lines');

        click('.qaap-diff-review-more-lines');
        expect(host.querySelectorAll('.qaap-diff-review-line')).to.have.length(AGENT_DIFF_LINES_PER_STEP + 5);
        expect(host.textContent).to.contain('trailing context 5');
        expect(host.querySelector('.qaap-diff-review-pagination')).to.equal(null);
    });
});
