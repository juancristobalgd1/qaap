// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import type { QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import type { MobileProjectsTranscriptStickyComposerUiContext } from './mobile-projects-transcript-sticky-composer-ui-context';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';

/**
 * A task isolated in a git worktree is listed under its source project's card, so the card's root is the main
 * checkout. "Approve & Commit" used that root without a baseline and committed the main checkout's unrelated
 * dirt (prod, 1 Dec 2026). The composer must act on the task's own root and send the task baseline.
 */
describe('mobile-projects-transcript-sticky-composer commit root for a worktree task', () => {

    useSuiteJSDOM();

    let renderModule: typeof import('./mobile-projects-transcript-sticky-composer-ui-render');
    let streamingModule: typeof import('./mobile-projects-transcript-sticky-composer-ui-streaming');
    const mainCheckout = '/workspace/repos/users/alice/alice/DOMINIQ';
    const worktree = '/tmp/qaap-worktrees/alice/c81b761d';
    const baseline = 'a'.repeat(40);
    const project = { id: 'DOMINIQ', name: 'DOMINIQ', uri: `file://${mainCheckout}` } as unknown as MobileProjectEntry;
    let originalFetch: typeof fetch;
    let posts: Array<{ url: string; body: Record<string, unknown> }>;

    before(() => {
        const globals = globalThis as unknown as { DragEvent?: unknown };
        if (!globals.DragEvent) {
            globals.DragEvent = class DragEvent { };
        }
        renderModule = require('./mobile-projects-transcript-sticky-composer-ui-render');
        streamingModule = require('./mobile-projects-transcript-sticky-composer-ui-streaming');
    });

    beforeEach(() => {
        originalFetch = globalThis.fetch;
        posts = [];
        globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
            if (init?.method === 'POST') {
                posts.push({ url: String(input), body: JSON.parse(String(init.body ?? '{}')) });
            }
            return { ok: true, status: 200, json: async () => ({ ok: true, branch: 'qaap/worktree/c81b761d' }) } as Response;
        }) as typeof fetch;
    });

    afterEach(() => {
        globalThis.fetch = originalFetch;
    });

    function worktreeSummary(overrides: Partial<QaapAgentConversationSummaryDTO> = {}): QaapAgentConversationSummaryDTO {
        return {
            id: 'conv-1',
            cwd: worktree,
            parallelBaseCwd: mainCheckout,
            baselineCommit: baseline,
            title: 'QA-FO',
            status: 'idle',
            createdAt: 0,
            updatedAt: 0,
            messageCount: 2,
            ...overrides,
        } as unknown as QaapAgentConversationSummaryDTO;
    }

    function createCtx(): MobileProjectsTranscriptStickyComposerUiContext & Record<string, unknown> {
        const ctx = {
            composerCommitBusy: false,
            composerActivityGitFilesByConversationId: new Map(),
            refreshComposerActivityStack: () => undefined,
            appendRunningGitActionToTranscript: () => 'pending-1',
            settleGitActionInTranscript: () => undefined,
            host: {
                projectsService: { getProjectCwd: () => mainCheckout },
                verifyChecksLoading: false,
                verifyRunning: false,
                verifyResults: [],
                commitMessageAi: { generate: async () => ({ message: 'task change' }) },
            },
        } as unknown as MobileProjectsTranscriptStickyComposerUiContext & Record<string, unknown>;
        ctx.resolveComposerWorkspaceRoot = (p: MobileProjectEntry, s: QaapAgentConversationSummaryDTO) =>
            renderModule.resolveComposerWorkspaceRootExtracted(ctx, p, s);
        return ctx;
    }

    it('resolves a backend task to its own worktree, not the project card\'s main checkout', () => {
        expect(renderModule.resolveComposerWorkspaceRootExtracted(createCtx(), project, worktreeSummary())).to.equal(worktree);
    });

    it('keeps the project card first for a local chat (no backend task cwd)', () => {
        const summary = worktreeSummary({ source: 'theia-chat' } as Partial<QaapAgentConversationSummaryDTO>);
        expect(renderModule.resolveComposerWorkspaceRootExtracted(createCtx(), project, summary)).to.equal(mainCheckout);
    });

    it('Approve & Commit posts the worktree root and the task baseline', async () => {
        await streamingModule.runComposerCommitActionExtracted(createCtx(), project, worktreeSummary(), 'commit').catch(() => undefined);
        const commit = posts.find(post => post.url.endsWith('/commit-workflow'));
        expect(commit, 'commit-workflow POST').to.not.equal(undefined);
        expect(commit!.body.root).to.equal(worktree);
        expect(commit!.body.baseCommit).to.equal(baseline);
        expect(commit!.body.action).to.equal('commit');
    });

    it('omits baseCommit when the task has no baseline', async () => {
        await streamingModule.runComposerCommitActionExtracted(createCtx(), project, worktreeSummary({ baselineCommit: undefined }), 'commit')
            .catch(() => undefined);
        const commit = posts.find(post => post.url.endsWith('/commit-workflow'));
        expect(commit!.body).to.not.have.property('baseCommit');
    });
});
