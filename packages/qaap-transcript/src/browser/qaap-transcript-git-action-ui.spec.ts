// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
import {
    createComposerGitActionDisplayMarker,
    parseComposerGitActionDisplayMarker,
} from '@theia/qaap-shared-core/lib/common/qaap-composer-git-action-display';

describe('transcript git action card', () => {
    let disableJSDOM: () => void;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let createTranscriptGitActionCard: any;

    before(() => {
        disableJSDOM = enableJSDOM();
        createTranscriptGitActionCard = require('./qaap-transcript-git-action-ui').createTranscriptGitActionCard;
    });

    after(() => {
        disableJSDOM();
    });

    const reason = '"web/index.html" had uncommitted changes before this task started, and the task changed it too.';

    it('says a failed action failed and why', () => {
        const card: HTMLElement = createTranscriptGitActionCard({ action: 'commit-push', label: 'Commit & Push', status: 'failed', error: reason });
        const pill = card.querySelector('.theia-mobile-agent-transcript-git-action-pill')!;
        expect(pill.classList.contains('theia-mod-failed')).to.equal(true);
        expect(pill.classList.contains('theia-mod-running')).to.equal(false);
        expect(card.querySelector('.theia-mobile-agent-transcript-git-action-label')?.textContent).to.equal('Commit & Push failed');
        expect(card.querySelector('.theia-mobile-agent-transcript-git-action-error')?.textContent).to.equal(reason);
        expect(pill.getAttribute('aria-label')).to.contain(reason);
    });

    it('keeps the plain label while running', () => {
        const running: HTMLElement = createTranscriptGitActionCard({ action: 'commit-push', label: 'Commit & Push', status: 'running' });
        expect(running.querySelector('.theia-mobile-agent-transcript-git-action-label')?.textContent).to.equal('Commit & Push');
        expect(running.querySelectorAll('.theia-mobile-agent-transcript-git-action-error')).to.have.length(0);
    });

    it('preserves the commit hash and message on a completed card without a stale error', () => {
        const done = parseComposerGitActionDisplayMarker(createComposerGitActionDisplayMarker({
            action: 'commit-push', label: 'Commit & Push', status: 'completed', error: 'stale',
            commitHash: 'abc1234', commitMessage: 'Update the board',
        }));
        const card: HTMLElement = createTranscriptGitActionCard(done);
        expect(card.querySelector('.theia-mobile-agent-transcript-git-action-hash')?.textContent).to.equal('abc1234');
        expect(card.querySelector('.theia-mobile-agent-transcript-git-action-message')?.textContent).to.equal('Update the board');
        expect(card.querySelectorAll('.theia-mobile-agent-transcript-git-action-error')).to.have.length(0);
        expect(card.querySelector('[role="status"]')?.getAttribute('aria-label')).to.contain('abc1234, Update the board');
    });

    it('round-trips the failure reason through the transcript marker, only for failed actions', () => {
        const failed = parseComposerGitActionDisplayMarker(createComposerGitActionDisplayMarker({
            action: 'commit-push', label: 'Commit & Push', status: 'failed', error: reason,
        }));
        expect(failed?.error).to.equal(reason);
        const done = parseComposerGitActionDisplayMarker(createComposerGitActionDisplayMarker({
            action: 'commit-push', label: 'Commit & Push', status: 'completed', error: 'stale',
        }));
        expect(done?.error).to.equal(undefined);
    });
});
