// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as path from 'path';
import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
import { QaapLiveTaskDiff } from '@theia/qaap-shared-core/lib/common/qaap-live-task-diff';
import { buildStickyComposerChangesPillFingerprint, patchStickyComposerChangesPillHost, renderStickyComposerChangesPill, selectComposerPillChanges, STICKY_COMPOSER_RUN_APP_IN_PILL_ROW_CLASS, stickyComposerPillRowOwnsRunApp,
    syncStickyComposerRunAppOwner } from './qaap-sticky-composer-activity-stack';
import type { StickyComposerChangedFileView } from '@theia/qaap-transcript/lib/browser/qaap-transcript-host-contracts';

describe('qaap-sticky-composer-activity-stack', () => {

    it('keeps Preview and Run app at the prompt suggestion height on narrow screens', () => {
        const css = fs.readFileSync(
            path.join(__dirname, '..', '..', '..', 'qaap-work-hub', 'src', 'browser', 'style', 'mobile-workbench-work-hub.css'),
            'utf8',
        ).replace(/\r\n/g, '\n'); // Windows checkouts get CRLF
        const narrowCss = css.slice(css.indexOf('@media (max-width: 767px)'));
        expect(narrowCss).to.include(
            '/* Keep Preview / Run aligned with the empty-chat prompt suggestion chips. */\n'
            + '  .theia-mobile-sticky-composer-next-action {\n'
            + '    min-height: 30px;\n'
            + '  }',
        );
    });

    describe('selectComposerPillChanges', () => {
        const unstaged: StickyComposerChangedFileView = { path: 'a.ts', kind: 'edited', added: 3, removed: 1 };
        const staged: StickyComposerChangedFileView = { path: 'b.ts', kind: 'edited', added: 2, removed: 0, staged: true };

        it('shows staged and unstaged files, not resolved, tree dirty', () => {
            const sel = selectComposerPillChanges([unstaged, staged], false, false);
            expect(sel.hidden).to.equal(false);
            expect(sel.resolved).to.equal(false);
            expect(sel.clean).to.equal(false);
            expect(sel.files).to.deep.equal([unstaged, staged]);
        });

        it('hides the Changes pill once every change is staged (Accept), still committable for Commit', () => {
            const sel = selectComposerPillChanges([staged], false, false);
            // Accept resolved the review — the Changes pill drops, but the staged files stay committable
            // (clean === false) so the separate Commit button remains.
            expect(sel.hidden).to.equal(true);
            expect(sel.resolved).to.equal(true);
            expect(sel.clean).to.equal(false);
        });

        it('hides + resolved + clean on an empty tree (Discard leaves nothing to commit)', () => {
            const sel = selectComposerPillChanges([], false, false);
            expect(sel.hidden).to.equal(true);
            expect(sel.resolved).to.equal(true);
            expect(sel.clean).to.equal(true);
        });

        it('keeps the pill hidden and preserves the clean latch while the snapshot is absent', () => {
            const sel = selectComposerPillChanges(undefined, true, true);
            expect(sel.hidden).to.equal(true);
            expect(sel.resolved).to.equal(true);
            expect(sel.clean).to.equal(true);
        });

        it('preserves a dirty latch while the snapshot is absent (staged, resolved, still committable)', () => {
            const sel = selectComposerPillChanges(undefined, true, false);
            expect(sel.hidden).to.equal(true);
            expect(sel.resolved).to.equal(true);
            expect(sel.clean).to.equal(false);
        });

        it('falls back to the transcript view when no snapshot exists and nothing is resolved', () => {
            const sel = selectComposerPillChanges(undefined, false, false);
            expect(sel.hidden).to.equal(false);
            expect(sel.resolved).to.equal(false);
            expect(sel.files).to.equal(undefined);
        });

        it('clears resolved and marks dirty once a genuinely new unstaged change appears', () => {
            const sel = selectComposerPillChanges([unstaged], true, true);
            expect(sel.hidden).to.equal(false);
            expect(sel.resolved).to.equal(false);
            expect(sel.clean).to.equal(false);
            expect(sel.files).to.deep.equal([unstaged]);
        });

        // Regression: pill must not reappear after Accept/Discard when the snapshot is
        // momentarily absent (e.g. refreshComposerActivityGitFilesIfNeeded deleted it
        // before the re-fetch resolves).  Both latches were intentionally set by the
        // action and must survive the gap.
        it('Accept scenario: resolved+dirty latch hides pill even while snapshot is absent', () => {
            // All files staged (Accept all) → resolved=true, clean=false.
            const afterAccept = selectComposerPillChanges([staged], false, false);
            expect(afterAccept.hidden).to.equal(true);
            expect(afterAccept.resolved).to.equal(true);
            expect(afterAccept.clean).to.equal(false);

            // Snapshot temporarily absent — pill must stay hidden via the resolved latch.
            const gap = selectComposerPillChanges(undefined, afterAccept.resolved, afterAccept.clean);
            expect(gap.hidden).to.equal(true);
            expect(gap.resolved).to.equal(true);
            expect(gap.clean).to.equal(false);
        });

        it('Discard scenario: resolved+clean latch hides pill even while snapshot is absent', () => {
            // Tree cleaned (Discard all) → resolved=true, clean=true.
            const afterDiscard = selectComposerPillChanges([], false, false);
            expect(afterDiscard.hidden).to.equal(true);
            expect(afterDiscard.resolved).to.equal(true);
            expect(afterDiscard.clean).to.equal(true);

            // Snapshot temporarily absent — pill must stay hidden, Commit also gone.
            const gap = selectComposerPillChanges(undefined, afterDiscard.resolved, afterDiscard.clean);
            expect(gap.hidden).to.equal(true);
            expect(gap.resolved).to.equal(true);
            expect(gap.clean).to.equal(true);
        });

        it('new agent edits reset both latches once a real unstaged file appears (pill resurfaces)', () => {
            // Simulate: user Accept/Discarded, then agent writes new files.
            const afterNewEdit = selectComposerPillChanges([unstaged], true, true);
            expect(afterNewEdit.hidden).to.equal(false);
            expect(afterNewEdit.resolved).to.equal(false);
            expect(afterNewEdit.clean).to.equal(false);
        });
    });

    describe('diff stats scope in the Changes pill', () => {
        let disableJSDOM: () => void;

        before(() => {
            disableJSDOM = enableJSDOM();
        });

        after(() => {
            disableJSDOM();
            QaapLiveTaskDiff.clear();
        });

        beforeEach(() => QaapLiveTaskDiff.clear());

        const inlineText = (host: HTMLElement): string =>
            host.querySelector('.theia-mobile-sticky-composer-activity-inline-stats')?.textContent ?? '';

        it('labels stats that are this turn\'s own edits', () => {
            const host = renderStickyComposerChangesPill({
                changedFiles: [{ path: 'src/app.ts', kind: 'edited', added: 4, removed: 1 }],
                diffStats: { added: 4, removed: 1 },
                diffStatsScope: 'turn',
                onReview: () => undefined,
            });
            document.body.append(host!);
            expect(inlineText(host!)).to.contain('this turn');
            host!.remove();
        });

        it('a task total is not labelled as this turn', () => {
            const host = renderStickyComposerChangesPill({
                changedFiles: [{ path: 'src/app.ts', kind: 'edited', added: 4, removed: 1 }],
                diffStats: { added: 188, removed: 4 },
                diffStatsScope: 'task',
                diffStatsBaselineCommit: 'b1',
                onReview: () => undefined,
            });
            document.body.append(host!);
            expect(inlineText(host!)).to.not.contain('this turn');
            host!.remove();
        });

        it('a task total in the pill follows the live total of its baseline without a re-render', () => {
            const host = renderStickyComposerChangesPill({
                changedFiles: [{ path: 'src/app.ts', kind: 'edited', added: 4, removed: 1 }],
                diffStats: { added: 188, removed: 4 },
                diffStatsScope: 'task',
                diffStatsBaselineCommit: 'b1',
                onReview: () => undefined,
            });
            document.body.append(host!);
            expect(inlineText(host!)).to.contain('+188');
            QaapLiveTaskDiff.publish('other', { added: 1, removed: 0 });
            expect(inlineText(host!)).to.contain('+188');
            QaapLiveTaskDiff.publish('b1', { added: 185, removed: 2 });
            expect(inlineText(host!)).to.contain('+185');
            expect(inlineText(host!)).to.contain('-2');
            host!.remove();
        });
    });

    describe('renderStickyComposerChangesPill', () => {
        let disableJSDOM: () => void;

        before(() => {
            disableJSDOM = enableJSDOM();
        });

        after(() => {
            disableJSDOM();
        });

        it('renders a Changes pill that opens review on click', () => {
            let reviewCalled = false;
            const files: StickyComposerChangedFileView[] = [
                { path: 'src/app.ts', kind: 'edited', added: 4, removed: 1 },
                { path: 'docs/readme.md', kind: 'created' },
            ];

            const host = renderStickyComposerChangesPill({
                changedFiles: files,
                diffStats: { added: 5, removed: 1 },
                onReview: () => { reviewCalled = true; },
            });
            expect(host).to.exist;
            document.body.append(host!);

            expect(host!.className).to.equal('theia-mobile-sticky-composer-changes-pill-host');
            const pill = host!.querySelector<HTMLButtonElement>('.theia-mobile-sticky-composer-changes-pill');
            expect(pill).to.exist;
            expect(pill!.querySelector(':scope > .codicon-file')).to.not.equal(null);
            expect(pill!.textContent).to.not.match(/Changes|file/);
            expect(pill!.querySelector(':scope > .codicon-file')!.previousElementSibling?.className).to.equal('theia-mobile-sticky-composer-changes-pill-count');
            expect(pill!.title).to.match(/^Review .*changed file/);
            expect(pill!.querySelector('.theia-mobile-agent-diff-stat.theia-mod-added')?.textContent).to.equal('+5');
            expect(pill!.querySelector('.theia-mobile-agent-diff-stat.theia-mod-removed')?.textContent).to.equal('-1');
            expect(host!.querySelector('.theia-mobile-sticky-composer-changed-file-row')).to.equal(null);

            pill!.click();
            expect(reviewCalled).to.equal(true);
        });

        it('renders the Changes split-button menu with Accept and Discard actions', () => {
            const actions: string[] = [];
            const host = renderStickyComposerChangesPill({
                diffStats: { added: 3, removed: 1 },
                onReview: () => undefined,
                onKeepAll: () => { actions.push('accept'); },
                onUndoAll: () => { actions.push('discard'); },
            });
            document.body.append(host!);

            const group = host!.querySelector<HTMLElement>('.theia-mobile-sticky-composer-changes-group');
            expect(group).to.exist;
            const menuBtn = group!.querySelector<HTMLButtonElement>('.theia-mobile-sticky-composer-commit-menu');
            expect(menuBtn).to.exist;
            const dropdown = group!.querySelector<HTMLElement>('.theia-mobile-sticky-composer-commit-dropdown');
            expect(dropdown!.hidden).to.equal(true);

            menuBtn!.click();
            expect(dropdown!.hidden).to.equal(false);
            const items = Array.from(dropdown!.querySelectorAll<HTMLButtonElement>('.theia-mobile-sticky-composer-commit-dropdown-item'));
            expect(items.map(item => item.textContent)).to.deep.equal(['Accept', 'Discard']);

            items[0].click();
            expect(actions).to.deep.equal(['accept']);
            expect(dropdown!.hidden).to.equal(true);

            menuBtn!.click();
            items[1].click();
            expect(actions).to.deep.equal(['accept', 'discard']);
        });

        it('keeps Accept/Discard reachable even while the agent is (or looks) still working', () => {
            // Regression: a stale agentWorking signal after a finished turn (backend idle, composer
            // summary/DOM lagging) must not lock the user out of managing changes already on disk.
            const workingHost = renderStickyComposerChangesPill({
                diffStats: { added: 3, removed: 1 },
                onReview: () => undefined,
                onKeepAll: () => undefined,
                onUndoAll: () => undefined,
                agentWorking: true,
            });
            document.body.append(workingHost!);
            expect(workingHost!.querySelector<HTMLButtonElement>('.theia-mobile-sticky-composer-commit-menu')!.disabled)
                .to.equal(false);

            // A running bulk Accept/Discard is the one thing that still disables the menu.
            const bulkBusyHost = renderStickyComposerChangesPill({
                diffStats: { added: 3, removed: 1 },
                onReview: () => undefined,
                onKeepAll: () => undefined,
                onUndoAll: () => undefined,
                changedFilesBulkBusy: true,
            });
            document.body.append(bulkBusyHost!);
            expect(bulkBusyHost!.querySelector<HTMLButtonElement>('.theia-mobile-sticky-composer-commit-menu')!.disabled)
                .to.equal(true);
        });

        it('renders no Changes menu chevron without Accept/Discard handlers', () => {
            const host = renderStickyComposerChangesPill({
                diffStats: { added: 3, removed: 1 },
                onReview: () => undefined,
            });
            document.body.append(host!);

            const group = host!.querySelector<HTMLElement>('.theia-mobile-sticky-composer-changes-group');
            expect(group).to.exist;
            expect(group!.querySelector('.theia-mobile-sticky-composer-commit-menu')).to.equal(null);
        });

        it('shows the Changes pill for stats-only activity before per-file rows are available', () => {
            const host = renderStickyComposerChangesPill({
                diffStats: { added: 12, removed: 3 },
                onReview: () => undefined,
            });
            document.body.append(host!);

            expect(host!.querySelector('.theia-mobile-sticky-composer-changes-pill')).to.exist;
        });

        it('keeps Git actions in Changes and commits directly without first accepting', () => {
            const actions: string[] = [];
            const host = renderStickyComposerChangesPill({
                diffStats: { added: 4, removed: 2 },
                onReview: () => undefined,
                onCommitAction: action => { actions.push(action); },
                hasCommittableChanges: true,
            });
            document.body.append(host!);

            const commitBtn = host!.querySelector<HTMLButtonElement>('.theia-mobile-sticky-composer-commit-btn');
            expect(commitBtn).to.equal(null);
            expect(host!.querySelectorAll('.theia-mobile-sticky-composer-commit-menu')).to.have.length(1);

            const menuBtn = host!.querySelector<HTMLButtonElement>('.theia-mobile-sticky-composer-commit-menu');
            const dropdown = host!.querySelector<HTMLElement>('.theia-mobile-sticky-composer-commit-dropdown');
            expect(menuBtn).to.exist;
            expect(dropdown!.hidden).to.equal(true);
            menuBtn!.click();
            expect(dropdown!.hidden).to.equal(false);
            expect(menuBtn!.getAttribute('aria-expanded')).to.equal('true');

            const items = Array.from(dropdown!.querySelectorAll<HTMLButtonElement>('.theia-mobile-sticky-composer-commit-dropdown-item'));
            expect(items.map(item => item.textContent)).to.deep.equal([
                'Commit',
                'Create Branch & Commit',
                'Create Branch, Commit & Push',
                'Commit & Push',
                'Commit & Create PR',
            ]);
            items[0].click();
            expect(actions).to.deep.equal(['commit']);
            menuBtn!.click();
            items[1].click();
            expect(actions).to.deep.equal(['commit', 'create-branch-commit']);
            expect(dropdown!.hidden).to.equal(true);
        });

        it('puts Create PR & watch CI in the Changes menu, before Accept and Discard', () => {
            const anchors: HTMLElement[] = [];
            const host = renderStickyComposerChangesPill({
                diffStats: { added: 4, removed: 2 },
                onReview: () => undefined,
                onCommitAction: () => undefined,
                hasCommittableChanges: true,
                onKeepAll: () => undefined,
                onUndoAll: () => undefined,
                taskPrConsent: { repository: 'acme/demo', key: 't1|acme/demo', onSelect: anchor => { anchors.push(anchor); }, respond: async () => undefined },
            });
            document.body.append(host!);
            const menuBtn = host!.querySelector<HTMLButtonElement>('.theia-mobile-sticky-composer-commit-menu')!;
            menuBtn.click();
            const dropdown = document.querySelector<HTMLElement>('.theia-mobile-sticky-composer-commit-dropdown.theia-mod-portal:not([hidden])')!;
            const items = Array.from(dropdown.querySelectorAll<HTMLButtonElement>('.theia-mobile-sticky-composer-commit-dropdown-item'));
            expect(items.map(item => item.textContent)).to.deep.equal([
                'Commit',
                'Create Branch & Commit',
                'Create Branch, Commit & Push',
                'Commit & Push',
                'Commit & Create PR',
                'Create PR & watch CI',
                'Accept',
                'Discard',
            ]);
            items[5].click();
            expect(anchors).to.deep.equal([menuBtn]);
            // No separate PR button anywhere in the row.
            expect(host!.querySelector('.theia-mod-task-pr')).to.equal(null);
        });

        it('adds Create PR & watch CI to Commit options after review, and shows the inline card above the row', () => {
            const consent = { repository: 'acme/demo', key: 't1|acme/demo', onSelect: () => undefined, respond: async () => undefined };
            const committed = renderStickyComposerChangesPill({
                hasFileActivity: true,
                onCommitAction: () => undefined,
                hasCommittableChanges: true,
                taskPrConsent: consent,
            });
            document.body.append(committed!);
            const items = Array.from(committed!.querySelectorAll<HTMLButtonElement>(
                '.theia-mobile-sticky-composer-commit-group .theia-mobile-sticky-composer-commit-dropdown-item'));
            expect(items.map(item => item.textContent)).to.include('Create PR & watch CI');
            expect(committed!.querySelector('.theia-mod-task-pr')).to.equal(null);

            const clean = renderStickyComposerChangesPill({ taskPrConsent: consent });
            document.body.append(clean!);
            const card = clean!.querySelector<HTMLElement>('.theia-mobile-sticky-composer-task-pr-card');
            expect(card?.dataset.consentKey).to.equal('t1|acme/demo');
            expect(Array.from(card!.querySelectorAll('button')).map(button => button.textContent))
                .to.deep.equal(['Create PR & watch CI', 'Not now']);
            expect(card!.querySelector('.theia-mod-primary')?.textContent).to.equal('Create PR & watch CI');
            // The card sits above the row on its own line (the host stacks), and the row chip is gone.
            expect(clean!.firstElementChild).to.equal(card);
            expect(clean!.classList.contains('theia-mod-task-pr-card')).to.equal(true);
            expect(clean!.querySelector('.theia-mod-task-pr')).to.equal(null);
        });

        it('answers the inline card through the consent path and leaves once recorded', async () => {
            const answers: boolean[] = [];
            const consent = { repository: 'acme/demo', key: 't1|acme/demo', onSelect: () => undefined, respond: async (allow: boolean) => { answers.push(allow); } };
            const host = renderStickyComposerChangesPill({ taskPrConsent: consent })!;
            document.body.append(host);
            host.querySelector<HTMLButtonElement>('.theia-mobile-sticky-composer-task-pr-card button')!.click();
            await new Promise(resolve => setTimeout(resolve, 0));
            expect(answers).to.deep.equal([true]);
            expect(host.querySelector('.theia-mobile-sticky-composer-task-pr-card')).to.equal(null);
        });

        it('re-renders when the PR question appears or is answered', () => {
            const base = { diffStats: { added: 1, removed: 0 }, onReview: () => undefined, onKeepAll: () => undefined };
            const consent = { repository: 'acme/demo', key: 't1|acme/demo', onSelect: () => undefined, respond: async () => undefined };
            expect(buildStickyComposerChangesPillFingerprint(base))
                .to.not.equal(buildStickyComposerChangesPillFingerprint({ ...base, taskPrConsent: consent }));
            const host = renderStickyComposerChangesPill(base)!;
            expect(patchStickyComposerChangesPillHost(host, { ...base, taskPrConsent: consent })).to.equal(false);
        });

        it('hides Approve & Commit in Plan mode while preserving the existing commit options menu', () => {
            const host = renderStickyComposerChangesPill({
                diffStats: { added: 4, removed: 2 },
                onReview: () => undefined,
                onCommitAction: () => undefined,
                hasCommittableChanges: true,
                hideApproveCommit: true,
            });
            document.body.append(host!);

            expect(host!.querySelector('.theia-mobile-sticky-composer-commit-btn')).to.equal(null);
            expect(host!.querySelector('.theia-mobile-sticky-composer-commit-menu')).to.exist;
        });

        it('portals the commit menu to <body> while open so scroll containers cannot clip it', () => {
            const host = renderStickyComposerChangesPill({
                diffStats: { added: 1, removed: 0 },
                onReview: () => undefined,
                onCommitAction: () => undefined,
                hasCommittableChanges: true,
            });
            document.body.append(host!);

            const menuBtn = host!.querySelector<HTMLButtonElement>('.theia-mobile-sticky-composer-commit-menu');
            const dropdown = host!.querySelector<HTMLElement>('.theia-mobile-sticky-composer-commit-dropdown');
            const menuWrap = dropdown!.parentElement;

            menuBtn!.click();
            expect(dropdown!.hidden).to.equal(false);
            expect(dropdown!.parentElement).to.equal(document.body);
            expect(dropdown!.classList.contains('theia-mod-portal')).to.equal(true);

            menuBtn!.click();
            expect(dropdown!.hidden).to.equal(true);
            expect(dropdown!.parentElement).to.equal(menuWrap);
            expect(dropdown!.classList.contains('theia-mod-portal')).to.equal(false);
        });

        it('keeps the commit menu open while the surrounding layout settles', () => {
            const host = renderStickyComposerChangesPill({
                diffStats: { added: 1, removed: 0 },
                onReview: () => undefined,
                onCommitAction: () => undefined,
                hasCommittableChanges: true,
            });
            document.body.append(host!);

            const menuBtn = host!.querySelector<HTMLButtonElement>('.theia-mobile-sticky-composer-commit-menu');
            const dropdown = host!.querySelector<HTMLElement>('.theia-mobile-sticky-composer-commit-dropdown');
            menuBtn!.click();
            const view = host!.ownerDocument.defaultView!;
            view.dispatchEvent(new view.Event('scroll'));
            view.dispatchEvent(new view.Event('resize'));

            expect(dropdown!.hidden).to.equal(false);
            expect(menuBtn!.getAttribute('aria-expanded')).to.equal('true');

            menuBtn!.click();
            expect(dropdown!.hidden).to.equal(true);
        });

        it('shows only Open preview when the app is already up (preview URL available)', () => {
            const actions: string[] = [];
            const host = renderStickyComposerChangesPill({
                diffStats: { added: 10, removed: 1 },
                onReview: () => undefined,
                onRunApp: () => { actions.push('run'); },
                onOpenPreview: () => { actions.push('preview'); },
            });
            document.body.append(host!);

            const nextActions = Array.from(host!.querySelectorAll<HTMLButtonElement>('.theia-mobile-sticky-composer-next-action'));
            expect(nextActions.map(action => action.textContent)).to.deep.equal(['View Preview']);
            nextActions[0].click();
            expect(actions).to.deep.equal(['preview']);
        });

        it('shows only Run app while no preview URL exists yet', () => {
            const actions: string[] = [];
            const host = renderStickyComposerChangesPill({
                diffStats: { added: 10, removed: 1 },
                onReview: () => undefined,
                onRunApp: () => { actions.push('run'); },
            });
            document.body.append(host!);

            const nextActions = Array.from(host!.querySelectorAll<HTMLButtonElement>('.theia-mobile-sticky-composer-next-action'));
            expect(nextActions.map(action => action.textContent)).to.deep.equal(['Run app']);
            nextActions[0].click();
            expect(actions).to.deep.equal(['run']);
        });

        it('shows Run app after a settled turn that asked to run the app, even without file activity', () => {
            const actions: string[] = [];
            const host = renderStickyComposerChangesPill({
                previewRequested: true,
                onRunApp: () => { actions.push('run'); },
            });
            expect(host).to.not.equal(undefined);
            document.body.append(host!);

            const nextActions = Array.from(host!.querySelectorAll<HTMLButtonElement>('.theia-mobile-sticky-composer-next-action'));
            expect(nextActions.map(action => action.textContent)).to.deep.equal(['Run app']);
            nextActions[0].click();
            expect(actions).to.deep.equal(['run']);
        });

        it('shows Starting preview… while the autopilot starts a requested app', () => {
            const host = renderStickyComposerChangesPill({
                previewRequested: true,
                previewStarting: true,
                onRunApp: () => undefined,
            });
            document.body.append(host!);

            const nextActions = Array.from(host!.querySelectorAll<HTMLButtonElement>('.theia-mobile-sticky-composer-next-action'));
            expect(nextActions.map(action => action.textContent)).to.deep.equal(['Starting preview…']);
        });

        it('still hides the row without file activity when the turn did not ask to run the app', () => {
            const host = renderStickyComposerChangesPill({
                previewRequested: false,
                onReview: () => undefined,
                onRunApp: () => undefined,
            });
            expect(host).to.equal(undefined);
        });

        it('shows Run app as a busy colored pill while preview startup is pending', () => {
            const host = renderStickyComposerChangesPill({
                diffStats: { added: 10, removed: 1 },
                onReview: () => undefined,
                onRunApp: () => undefined,
                previewStarting: true,
            });
            document.body.append(host!);

            const button = host!.querySelector<HTMLButtonElement>('.theia-mobile-sticky-composer-next-action');
            expect(button?.textContent).to.equal('Starting preview…');
            expect(button?.classList.contains('theia-mod-preview-starting')).to.equal(true);
            expect(button?.disabled).to.equal(true);
            expect(button?.getAttribute('aria-busy')).to.equal('true');
            expect(button?.querySelector('.codicon-loading')).to.not.equal(null);
            expect(button?.querySelector('.qaap-border-beam-bloom')).to.not.equal(null);
        });

        it('keeps the starting chip clickable and stops the start when a stop handler is given', () => {
            const actions: string[] = [];
            const host = renderStickyComposerChangesPill({
                diffStats: { added: 10, removed: 1 },
                onReview: () => undefined,
                onRunApp: () => undefined,
                previewStarting: true,
                onStopPreview: () => { actions.push('stop'); },
            });
            document.body.append(host!);

            const button = host!.querySelector<HTMLButtonElement>('.theia-mobile-sticky-composer-next-action');
            expect(button?.textContent).to.equal('Starting preview…');
            expect(button?.classList.contains('theia-mod-preview-cancelable')).to.equal(true);
            expect(button?.disabled).to.equal(false);
            expect(button?.getAttribute('aria-busy')).to.equal('true');
            expect(button?.getAttribute('aria-label')).to.equal('Starting preview… Tap to stop');
            button?.click();
            expect(actions).to.deep.equal(['stop']);
        });

        it('returns to Run app as soon as the pending start is cleared, without a stop handler left behind', () => {
            const host = renderStickyComposerChangesPill({
                diffStats: { added: 10, removed: 1 },
                onReview: () => undefined,
                onRunApp: () => undefined,
                previewStarting: false,
                onStopPreview: () => undefined,
            });
            document.body.append(host!);

            const button = host!.querySelector<HTMLButtonElement>('.theia-mobile-sticky-composer-next-action');
            expect(button?.textContent).to.equal('Run app');
            expect(button?.disabled).to.equal(false);
            expect(button?.classList.contains('theia-mod-preview-cancelable')).to.equal(false);
        });

        it('puts a dot on View Preview while the preview has a newer version, and patches it away', () => {
            const base = { diffStats: { added: 2, removed: 1 }, hasFileActivity: true, onReview: () => undefined, onOpenPreview: () => undefined };
            const host = renderStickyComposerChangesPill({ ...base, previewHasNewVersion: true })!;
            document.body.append(host);
            const preview = (): HTMLButtonElement | null => host.querySelector<HTMLButtonElement>('.theia-mod-preview');
            expect(preview()?.classList.contains('theia-mod-new-version')).to.equal(true);
            expect(preview()?.querySelector('.theia-mobile-sticky-composer-next-action-dot')).to.not.equal(null);
            expect(preview()?.getAttribute('aria-label')).to.contain('newer version');

            expect(buildStickyComposerChangesPillFingerprint({ ...base, previewHasNewVersion: true }))
                .to.not.equal(buildStickyComposerChangesPillFingerprint(base));
            patchStickyComposerChangesPillHost(host, base);
            expect(preview()?.classList.contains('theia-mod-new-version')).to.equal(false);
            expect(preview()?.querySelector('.theia-mobile-sticky-composer-next-action-dot')).to.equal(null);
        });

        it('hides preview and run actions when the composer has no file activity', () => {
            const host = renderStickyComposerChangesPill({
                onRunApp: () => undefined,
                onOpenPreview: () => undefined,
            });

            expect(host).to.equal(undefined);
        });

        it('marks the commit group busy (border beam) and disables its buttons while committing', () => {
            const host = renderStickyComposerChangesPill({
                diffStats: { added: 4, removed: 2 },
                onReview: () => undefined,
                onCommitAction: () => undefined,
                hasCommittableChanges: true,
                commitBusy: true,
            });
            document.body.append(host!);

            expect(host!.querySelector('.theia-mobile-sticky-composer-commit-group')).to.equal(null);
            expect(host!.querySelector<HTMLButtonElement>('.theia-mobile-sticky-composer-changes-pill')!.disabled).to.equal(false);
            expect(host!.querySelector<HTMLButtonElement>('.theia-mobile-sticky-composer-commit-menu')!.disabled).to.equal(true);
        });

        it('does not render the commit split-button without an onCommitAction handler', () => {
            const host = renderStickyComposerChangesPill({
                diffStats: { added: 1, removed: 0 },
                onReview: () => undefined,
            });
            document.body.append(host!);

            expect(host!.querySelector('.theia-mobile-sticky-composer-commit-group')).to.equal(null);
        });

        it('keeps Commit and preview after the review is resolved, dropping only the Changes group', () => {
            // Accept/Discard resolved the review (no changed files/stats) but the agent did edit files.
            const host = renderStickyComposerChangesPill({
                hasFileActivity: true,
                onReview: () => undefined,
                onKeepAll: () => undefined,
                onUndoAll: () => undefined,
                onCommitAction: () => undefined,
                hasCommittableChanges: true,
                onOpenPreview: () => undefined,
            });
            expect(host).to.exist;
            document.body.append(host!);

            // The review "Changes" group is gone…
            expect(host!.querySelector('.theia-mobile-sticky-composer-changes-group')).to.equal(null);
            expect(host!.querySelector('.theia-mobile-sticky-composer-changes-pill')).to.equal(null);
            // …but Commit & Push and Open preview remain.
            expect(host!.querySelector('.theia-mobile-sticky-composer-commit-group')).to.exist;
            const nextActions = Array.from(host!.querySelectorAll<HTMLButtonElement>('.theia-mobile-sticky-composer-next-action'));
            expect(nextActions.map(a => a.textContent)).to.deep.equal(['View Preview']);
        });

        // Regression tests for the Accept/Discard pill-resurrection bug:
        // After the action the git snapshot is empty (or all-staged). The Changes group
        // (changesGroup) must disappear immediately; the rendering layer must not fall back
        // to transcript-derived stats while the snapshot is briefly absent.
        it('hides Changes group after Accept (all staged) even when stats were previously shown', () => {
            // Before Accept: pill shows with stats
            const before = renderStickyComposerChangesPill({
                changedFiles: [{ path: 'a.ts', kind: 'edited', added: 3, removed: 1 }],
                diffStats: { added: 3, removed: 1 },
                onReview: () => undefined,
                onKeepAll: () => undefined,
                onUndoAll: () => undefined,
                onCommitAction: () => undefined,
                hasCommittableChanges: true,
                hasFileActivity: true,
            });
            expect(before!.querySelector('.theia-mobile-sticky-composer-changes-group')).to.exist;

            // After Accept: changedFiles=[] (snapshot has staged files, but no unresolved ones),
            // hasCommittableChanges=true (staged files remain). Changes group must be gone.
            const after = renderStickyComposerChangesPill({
                changedFiles: [],
                diffStats: undefined,
                onReview: () => undefined,
                onKeepAll: () => undefined,
                onUndoAll: () => undefined,
                onCommitAction: () => undefined,
                hasCommittableChanges: true,
                hasFileActivity: true,
            });
            expect(after).to.exist; // pill host stays (Commit button remains)
            document.body.append(after!);
            expect(after!.querySelector('.theia-mobile-sticky-composer-changes-group')).to.equal(null,
                'Changes group must not render when there are no unresolved changes (Accept resolved them)');
            expect(after!.querySelector('.theia-mobile-sticky-composer-commit-group')).to.exist;
        });

        it('hides the whole Changes pill host after Discard (clean tree, no preview)', () => {
            // After Discard: changedFiles=[], hasCommittableChanges=false, no preview.
            const after = renderStickyComposerChangesPill({
                changedFiles: [],
                diffStats: undefined,
                onReview: () => undefined,
                onCommitAction: () => undefined,
                hasCommittableChanges: false,
                hasFileActivity: true,
            });
            expect(after).to.equal(undefined,
                'Pill host must be removed entirely after Discard leaves a clean tree with nothing to commit');
        });

        it('hides the whole row when the agent has no file activity, no changes, nothing to commit', () => {
            const host = renderStickyComposerChangesPill({
                onReview: () => undefined,
                onCommitAction: () => undefined,
                onRunApp: () => undefined,
            });
            expect(host).to.equal(undefined);
        });

        it('hides the whole row after commit (clean tree, hasFileActivity, no preview or run)', () => {
            // After Commit & Push the git snapshot is [], hasCommittableChanges=false.
            // The row must vanish entirely — not linger as an empty pill host.
            const host = renderStickyComposerChangesPill({
                hasFileActivity: true,
                hasCommittableChanges: false,
                onReview: () => undefined,
                onCommitAction: () => undefined,
                // no onOpenPreview, no onRunApp
            });
            expect(host).to.equal(undefined);
        });

        it('shows View Preview without file edits when the conversation started the app', () => {
            const host = renderStickyComposerChangesPill({
                hasFileActivity: false,
                previewInConversation: true,
                onOpenPreview: () => undefined,
            });
            expect(host).to.exist;
            document.body.append(host!);
            const nextActions = Array.from(host!.querySelectorAll<HTMLButtonElement>('.theia-mobile-sticky-composer-next-action'));
            expect(nextActions.map(a => a.textContent)).to.deep.equal(['View Preview']);
        });

        it('keeps a fresh conversation without edits or app intent free of the preview row', () => {
            expect(renderStickyComposerChangesPill({ hasFileActivity: false, onOpenPreview: () => undefined })).to.equal(undefined);
            expect(renderStickyComposerChangesPill({ hasFileActivity: false, previewInConversation: true })).to.equal(undefined);
        });

        it('keeps Open preview after commit when the project has a live preview URL', () => {
            const host = renderStickyComposerChangesPill({
                hasFileActivity: true,
                hasCommittableChanges: false,
                onReview: () => undefined,
                onCommitAction: () => undefined,
                onOpenPreview: () => undefined,
            });
            expect(host).to.exist;
            document.body.append(host!);
            // Changes group and Commit button must be gone…
            expect(host!.querySelector('.theia-mobile-sticky-composer-changes-group')).to.equal(null);
            expect(host!.querySelector('.theia-mobile-sticky-composer-commit-group')).to.equal(null);
            // …but Open preview remains.
            const nextActions = Array.from(host!.querySelectorAll<HTMLButtonElement>('.theia-mobile-sticky-composer-next-action'));
            expect(nextActions.map(a => a.textContent)).to.deep.equal(['View Preview']);
        });

        it('drops the Commit button once the tree is clean (Discard), keeping the preview', () => {
            const host = renderStickyComposerChangesPill({
                hasFileActivity: true,
                hasCommittableChanges: false,
                onReview: () => undefined,
                onCommitAction: () => undefined,
                onOpenPreview: () => undefined,
            });
            expect(host).to.exist;
            document.body.append(host!);

            expect(host!.querySelector('.theia-mobile-sticky-composer-changes-group')).to.equal(null);
            expect(host!.querySelector('.theia-mobile-sticky-composer-commit-group')).to.equal(null);
            const nextActions = Array.from(host!.querySelectorAll<HTMLButtonElement>('.theia-mobile-sticky-composer-next-action'));
            expect(nextActions.map(a => a.textContent)).to.deep.equal(['View Preview']);
        });

        it('patchStickyComposerChangesPillHost updates stats without replacing the pill node', () => {
            const host = renderStickyComposerChangesPill({
                diffStats: { added: 648, removed: 384 },
                onReview: () => undefined,
            });
            document.body.append(host!);
            const pill = host!.querySelector<HTMLButtonElement>('.theia-mobile-sticky-composer-changes-pill');
            expect(pill).to.exist;

            const beforeFingerprint = buildStickyComposerChangesPillFingerprint({
                diffStats: { added: 648, removed: 384 },
                onReview: () => undefined,
            });
            const afterFingerprint = buildStickyComposerChangesPillFingerprint({
                diffStats: { added: 650, removed: 384 },
                onReview: () => undefined,
            });
            expect(beforeFingerprint).to.not.equal(afterFingerprint);

            expect(patchStickyComposerChangesPillHost(host!, {
                diffStats: { added: 650, removed: 384 },
                onReview: () => undefined,
            })).to.equal(true);
            expect(host!.querySelector('.theia-mobile-sticky-composer-changes-pill')).to.equal(pill);
            expect(pill!.querySelector('.theia-mobile-agent-diff-stat.theia-mod-added')?.textContent).to.equal('+650');
        });
    });

    describe('Move to cloud chip (desktop handoff)', () => {
        let disableJSDOM: () => void;
        beforeEach(() => {
            disableJSDOM = enableJSDOM();
        });
        afterEach(() => {
            disableJSDOM();
        });

        const nextActionLabels = (host: HTMLElement): string[] => Array.from(
            host.querySelectorAll<HTMLButtonElement>('.theia-mobile-sticky-composer-next-action'),
        ).map(action => action.textContent ?? '');

        it('keeps the row for a conversation without edits, with only Move to cloud (no Run app)', () => {
            const moves: string[] = [];
            const host = renderStickyComposerChangesPill({
                onRunApp: () => undefined,
                cloudMove: { disabled: false, title: 'Move this conversation', onMove: () => { moves.push('move'); } },
            });
            expect(host).to.not.equal(undefined);
            document.body.append(host!);

            expect(nextActionLabels(host!)).to.deep.equal(['Move to cloud']);
            const chip = host!.querySelector<HTMLButtonElement>('.theia-mod-cloud-move')!;
            expect(chip.querySelector('.codicon-cloud-upload')).to.not.equal(null);
            expect(chip.title).to.equal('Move this conversation');
            chip.click();
            expect(moves).to.deep.equal(['move']);
            // The row exists only for the move: the quick-actions strip keeps its own Run app.
            expect(stickyComposerPillRowOwnsRunApp({ onRunApp: () => undefined, cloudMove: { disabled: false, title: '', onMove: () => undefined } }))
                .to.equal(false);
        });

        it('sits after Run app once the agent edited files', () => {
            const host = renderStickyComposerChangesPill({
                diffStats: { added: 25, removed: 9 },
                onReview: () => undefined,
                onRunApp: () => undefined,
                cloudMove: { disabled: false, title: 'Move', onMove: () => undefined },
            });
            document.body.append(host!);

            expect(nextActionLabels(host!)).to.deep.equal(['Run app', 'Move to cloud']);
        });

        it('puts Starting preview… and Move to cloud in the same rail, with no second row', () => {
            const moves: string[] = [];
            const options = {
                onRunApp: () => undefined,
                onStopPreview: () => undefined,
                previewStarting: true,
                cloudMove: { disabled: false, title: 'Move this conversation', onMove: () => { moves.push('move'); } },
            };
            const host = renderStickyComposerChangesPill(options);
            document.body.append(host!);

            const rows = host!.querySelectorAll('.theia-mobile-sticky-composer-changes-pill-row');
            expect(rows.length).to.equal(1);
            const group = rows[0].querySelector('.theia-mobile-sticky-composer-next-actions')!;
            expect(Array.from(group.children).map(child => child.textContent)).to.deep.equal(['Starting preview…', 'Move to cloud']);
            const chip = rows[0].querySelector<HTMLButtonElement>('.theia-mod-cloud-move')!;
            expect(chip.closest('.theia-mobile-sticky-composer-changes-pill-row')).to.equal(rows[0]);
            expect(chip.disabled).to.equal(false);
            expect(chip.title).to.equal('Move this conversation');
            chip.click();
            expect(moves).to.deep.equal(['move']);
            // The rail owns the preview chip, so the quick-actions strip drops its own.
            expect(stickyComposerPillRowOwnsRunApp(options)).to.equal(true);
        });

        it('stays visible but disabled while a turn runs, and the patch path follows the change', () => {
            const moves: string[] = [];
            const waiting = { disabled: true, title: 'Wait for the current turn to finish', onMove: () => { moves.push('move'); } };
            const host = renderStickyComposerChangesPill({ cloudMove: waiting });
            document.body.append(host!);
            const chip = (): HTMLButtonElement => host!.querySelector<HTMLButtonElement>('.theia-mod-cloud-move')!;
            expect(chip().disabled).to.equal(true);
            chip().click();
            expect(moves).to.deep.equal([]);

            const ready = { disabled: false, title: 'Move', onMove: () => { moves.push('move'); } };
            expect(buildStickyComposerChangesPillFingerprint({ cloudMove: ready }))
                .to.not.equal(buildStickyComposerChangesPillFingerprint({ cloudMove: waiting }));
            expect(patchStickyComposerChangesPillHost(host!, { cloudMove: ready })).to.equal(true);
            expect(chip().disabled).to.equal(false);
            chip().click();
            expect(moves).to.deep.equal(['move']);
        });

        it('shows "Preparing…" (busy, unclickable, reason in the tooltip) after a click, then goes back to the chip', () => {
            const moves: string[] = [];
            const ready = { disabled: false, title: 'Move', onMove: () => { moves.push('move'); } };
            const preparing = { disabled: true, busy: true, title: 'Preparing the move to Qaaq cloud…', onMove: () => { moves.push('move'); } };
            const host = renderStickyComposerChangesPill({ cloudMove: ready });
            document.body.append(host!);
            const chip = (): HTMLButtonElement => host!.querySelector<HTMLButtonElement>('.theia-mod-cloud-move')!;
            expect(buildStickyComposerChangesPillFingerprint({ cloudMove: preparing }))
                .to.not.equal(buildStickyComposerChangesPillFingerprint({ cloudMove: ready }));
            expect(patchStickyComposerChangesPillHost(host!, { cloudMove: preparing })).to.equal(true);
            expect(chip().textContent).to.equal('Preparing…');
            expect(chip().disabled).to.equal(true);
            expect(chip().getAttribute('aria-busy')).to.equal('true');
            expect(chip().getAttribute('aria-disabled')).to.equal('true');
            expect(chip().title).to.equal('Preparing the move to Qaaq cloud…');
            expect(chip().classList.contains('theia-mod-cloud-move-busy')).to.equal(true);
            chip().click();
            expect(moves).to.deep.equal([]);

            expect(patchStickyComposerChangesPillHost(host!, { cloudMove: ready })).to.equal(true);
            expect(chip().textContent).to.equal('Move to cloud');
            expect(chip().getAttribute('aria-disabled')).to.equal('false');
            chip().click();
            expect(moves).to.deep.equal(['move']);
        });

        it('a disabled chip carries its reason as tooltip and accessible name', () => {
            const host = renderStickyComposerChangesPill({ cloudMove: { disabled: true, title: 'Wait for the current turn to finish', onMove: () => undefined } });
            document.body.append(host!);
            const chip = host!.querySelector<HTMLButtonElement>('.theia-mod-cloud-move')!;
            expect(chip.title).to.equal('Wait for the current turn to finish');
            expect(chip.getAttribute('aria-label')).to.equal('Wait for the current turn to finish');
            expect(chip.getAttribute('aria-disabled')).to.equal('true');
        });

        it('drops the row once the conversation can no longer move (it moved or the handoff is off)', () => {
            expect(renderStickyComposerChangesPill({ onRunApp: () => undefined })).to.equal(undefined);
            const host = renderStickyComposerChangesPill({ cloudMove: { disabled: false, title: 'Move', onMove: () => undefined } });
            document.body.append(host!);
            // Losing the chip is structural: the caller re-renders (and then removes the empty row).
            expect(patchStickyComposerChangesPillHost(host!, {})).to.equal(false);
        });
    });

    describe('single Run app owner (no stacked duplicate above the composer)', () => {
        const noop = (): void => undefined;

        it('the pill row owns Run app once the agent edited files or the chat asked for a preview', () => {
            expect(stickyComposerPillRowOwnsRunApp({ hasFileActivity: true, onRunApp: noop })).to.equal(true);
            expect(stickyComposerPillRowOwnsRunApp({ previewRequested: true, onRunApp: noop })).to.equal(true);
            expect(stickyComposerPillRowOwnsRunApp({ previewInConversation: true, onOpenPreview: noop })).to.equal(true);
        });

        it('leaves Run app to the quick-actions strip while the pill row is absent', () => {
            expect(stickyComposerPillRowOwnsRunApp({ onRunApp: noop })).to.equal(false);
            expect(stickyComposerPillRowOwnsRunApp({ hasFileActivity: true })).to.equal(false);
        });

        it('marks the composer host so the strip hides its own Run app chip', () => {
            const disableJSDOM = enableJSDOM();
            try {
                const host = document.createElement('div');
                syncStickyComposerRunAppOwner(host, { previewRequested: true, onRunApp: noop });
                expect(host.classList.contains(STICKY_COMPOSER_RUN_APP_IN_PILL_ROW_CLASS)).to.equal(true);
                syncStickyComposerRunAppOwner(host, { onRunApp: noop });
                expect(host.classList.contains(STICKY_COMPOSER_RUN_APP_IN_PILL_ROW_CLASS)).to.equal(false);
            } finally {
                disableJSDOM();
            }
        });

        it('the stylesheet hides the strip Run app chip whenever the pill row owns it', () => {
            const css = fs.readFileSync(
                path.join(__dirname, '..', '..', '..', 'qaap-work-hub', 'src', 'browser', 'style', 'mobile-workbench-conversation.css'),
                'utf8',
            ).replace(/\r\n/g, '\n');
            expect(css).to.include(`.${STICKY_COMPOSER_RUN_APP_IN_PILL_ROW_CLASS} .theia-mobile-projects-sticky-composer>`
                + '.theia-mobile-agent-transcript-empty-actions .theia-mobile-agent-transcript-empty-action[data-quick-action="run-app"]');
            expect(css).to.include(`.${STICKY_COMPOSER_RUN_APP_IN_PILL_ROW_CLASS}.theia-mod-quick-actions-preview-only `
                + '.theia-mobile-projects-sticky-composer>.theia-mobile-agent-transcript-empty-actions {');
        });
    });
});
