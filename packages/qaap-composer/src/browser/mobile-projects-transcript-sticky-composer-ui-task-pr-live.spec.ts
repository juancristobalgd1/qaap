// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
import type { QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import type { QaapTaskPullRequest } from '@theia/qaap-shared-core/lib/common/qaap-task-pull-request';
import type { MobileProjectsTranscriptStickyComposerUiContext } from './mobile-projects-transcript-sticky-composer-ui-context';
import {
    bindTranscriptTaskPrConsentLiveExtracted,
    syncTranscriptTaskPrConsentBannerExtracted,
} from './mobile-projects-transcript-sticky-composer-ui-timeline';
import { resetTaskPullRequestConsentAnswers } from './qaap-task-pr-consent-banner';

/**
 * Live task pull request state reaches the open composer from the summary's own `updated` event: the turn has already
 * settled, so no streaming tick or message refreshes the composer for the consent question.
 */
describe('mobile-projects-transcript-sticky-composer-ui task pull request live update', () => {

    let disableJSDOM: (() => void) | undefined;

    beforeEach(() => {
        disableJSDOM = enableJSDOM();
    });

    afterEach(() => {
        resetTaskPullRequestConsentAnswers();
        disableJSDOM?.();
        disableJSDOM = undefined;
    });

    const awaiting: QaapTaskPullRequest = { owner: 'acme', repo: 'demo', branch: 'qaap/task/c1', state: 'awaiting-consent', updatedAt: 2 };

    it('re-renders the activity stack when a settled conversation gets the awaiting-consent task pull request', () => {
        const listeners: ((change: { kind: string; conversationId?: string; changedFields?: string[] }) => void)[] = [];
        let latest: Partial<QaapAgentConversationSummaryDTO> = { id: 'c1', status: 'idle' };
        const conversations = {
            onDidChangeDetail: (listener: (typeof listeners)[number]) => {
                listeners.push(listener);
                return { dispose: () => undefined };
            },
            findSummaryById: () => latest,
        };
        const composerHost = document.createElement('div');
        document.body.append(composerHost);
        let refreshes = 0;
        const ctx = {
            host: {
                conversations,
                transcriptComposerHost: composerHost,
                transcriptComposerSummary: { id: 'c1', status: 'idle' },
            },
            refreshComposerActivityStack: () => { refreshes++; },
        } as unknown as MobileProjectsTranscriptStickyComposerUiContext;

        bindTranscriptTaskPrConsentLiveExtracted(ctx);
        // The composer mounted before the question existed: its baseline has no consent action.
        syncTranscriptTaskPrConsentBannerExtracted(ctx);
        expect(refreshes).to.equal(0);

        latest = { id: 'c1', status: 'idle', taskPullRequest: awaiting, taskPullRequestEnabled: true };
        // A summary tick that does not touch the task pull request does not re-render the stack.
        listeners.forEach(listener => listener({ kind: 'updated', conversationId: 'c1', changedFields: ['updatedAt'] }));
        expect(refreshes).to.equal(0);
        // The task pull request change is the live signal the composer re-evaluates from.
        listeners.forEach(listener => listener({ kind: 'updated', conversationId: 'c1', changedFields: ['taskPullRequest'] }));
        expect(refreshes).to.equal(1);
    });

    it('ignores task pull request changes of another conversation', () => {
        const listeners: ((change: { kind: string; conversationId?: string; changedFields?: string[] }) => void)[] = [];
        const conversations = {
            onDidChangeDetail: (listener: (typeof listeners)[number]) => {
                listeners.push(listener);
                return { dispose: () => undefined };
            },
            findSummaryById: () => ({ id: 'other', taskPullRequest: awaiting }),
        };
        let refreshes = 0;
        const ctx = {
            host: {
                conversations,
                transcriptComposerHost: document.createElement('div'),
                transcriptComposerSummary: { id: 'c1', status: 'idle' },
            },
            refreshComposerActivityStack: () => { refreshes++; },
        } as unknown as MobileProjectsTranscriptStickyComposerUiContext;
        bindTranscriptTaskPrConsentLiveExtracted(ctx);
        listeners.forEach(listener => listener({ kind: 'updated', conversationId: 'other', changedFields: ['taskPullRequest'] }));
        expect(refreshes).to.equal(0);
    });
});
