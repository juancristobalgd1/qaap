// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
const disableJSDOM = enableJSDOM();
import { expect } from 'chai';
import { continueOpenFailedConversationWithHarnessExtracted } from './mobile-projects-panel-timeline';
import type { MobileProjectsPanelContext } from './mobile-projects-panel-context';
disableJSDOM();

describe('"Continue with <agent>" after a failed turn', () => {

    it('switches the composer of the open conversation too, without waiting for its model', async () => {
        const calls: string[] = [];
        const project = { id: 'p' };
        const summary = { id: 'c1', cwd: '/repo', status: 'failed', agentId: 'claude', source: 'qaap-agent' };
        const ctx = {
            transcriptController: { state: { transcriptOpenProject: project, transcriptOpenSummary: summary } },
            projectsService: { getProjectCwd: () => undefined },
            preparedCwdByProjectId: new Map(),
            stickyComposerAgentsUi: { resolveStickyComposerAgentModel: () => ({ provider: 'openai', vendor: 'openai', modelId: 'm' }) },
            stickyComposerRenderUi: { renderStickyComposer: () => undefined },
            transcriptComposerUi: {
                chooseTranscriptComposerAgent: (_project: unknown, target: { id: string }, agentId: string) => {
                    calls.push(`composer ${target.id} ${agentId}`);
                    return new Promise(() => undefined);
                },
            },
            conversationActionsUi: {
                onRetryConversation: async (_project: unknown, target: { id: string }, options: { agentId: string }) => { calls.push(`retry ${target.id} ${options.agentId}`); },
            },
        } as unknown as MobileProjectsPanelContext;
        await continueOpenFailedConversationWithHarnessExtracted(ctx, 'codex');
        expect(calls).to.deep.equal(['composer c1 codex', 'retry c1 codex']);
    });
});
