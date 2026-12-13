// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import type { QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import type { MobileProjectsTranscriptStickyComposerUiContext } from './mobile-projects-transcript-sticky-composer-ui-context';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import { MobileSnackbar } from '@theia/qaap-mobile-shell/lib/browser/mobile-snackbar';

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
    let originalShow: typeof MobileSnackbar.show;
    let posts: Array<{ url: string; body: Record<string, unknown> }>;
    let toasts: Array<{ message: string; options: MobileSnackbar.ShowOptions }>;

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
        originalShow = MobileSnackbar.show;
        posts = [];
        toasts = [];
        (MobileSnackbar as unknown as { show: typeof MobileSnackbar.show }).show = (message: string, options: MobileSnackbar.ShowOptions = {}) => {
            toasts.push({ message, options });
        };
        globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
            if (init?.method === 'POST') {
                posts.push({ url: String(input), body: JSON.parse(String(init.body ?? '{}')) });
            }
            const body = String(input).endsWith('/push-pull-request')
                ? { ok: true, owner: 'alice', repo: 'DOMINIQ', branch: 'qaap/worktree/c81b761d', base: 'main', number: 5, url: 'https://github.com/alice/DOMINIQ/pull/5', title: 'task change' }
                : { ok: true, branch: 'qaap/worktree/c81b761d' };
            return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) } as Response;
        }) as typeof fetch;
    });

    afterEach(() => {
        globalThis.fetch = originalFetch;
        (MobileSnackbar as unknown as { show: typeof MobileSnackbar.show }).show = originalShow;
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
            syncComposerGitSnapshot: async () => undefined,
            recordComposerGitActionInTranscript: async () => undefined,
            markPendingGitActionFailed: () => undefined,
            composerChangesResolvedByConversationId: new Set(),
            composerCleanTreeByConversationId: new Set(),
            composerPushCreatePrStateByConversationId: new Map(),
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

    it('Approve & Commit on a GitHub project offers "Push & create PR", which calls the push-pull-request route', async () => {
        const githubProject = { ...project, github: { owner: 'alice', name: 'DOMINIQ', fullName: 'alice/DOMINIQ', htmlUrl: '', private: true } } as MobileProjectEntry;
        await streamingModule.runComposerCommitActionExtracted(createCtx(), githubProject, worktreeSummary(), 'commit');
        const committed = toasts.find(toast => toast.options.kind === 'success');
        expect(committed?.options.actionLabel).to.equal('Push & create PR');
        expect(posts.some(post => post.url.endsWith('/push-pull-request')), 'no PR before the tap').to.equal(false);

        committed!.options.onAction!();
        await new Promise(resolve => setTimeout(resolve, 0));
        const pr = posts.find(post => post.url.endsWith('/push-pull-request'));
        expect(pr?.body).to.deep.equal({ root: worktree, conversationId: 'conv-1' });
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(toasts[toasts.length - 1].options.actionLabel).to.equal('Open PR');
    });

    it('Approve & Commit on a local project (no GitHub repository) shows the local-only toast without an action', async () => {
        await streamingModule.runComposerCommitActionExtracted(createCtx(), project, worktreeSummary(), 'commit');
        const committed = toasts.find(toast => toast.options.kind === 'success');
        expect(committed, 'commit toast').to.not.equal(undefined);
        expect(committed!.options.actionLabel).to.equal(undefined);
    });

    it('Commit & Create PR commits, then pushes and opens the pull request through the route', async () => {
        const githubProject = { ...project, github: { owner: 'alice', name: 'DOMINIQ', fullName: 'alice/DOMINIQ', htmlUrl: '', private: true } } as MobileProjectEntry;
        await streamingModule.runComposerCommitActionExtracted(createCtx(), githubProject, worktreeSummary(), 'commit-create-pr');
        expect(posts.map(post => post.url.split('/').pop())).to.deep.equal(['commit-workflow', 'push-pull-request']);
        const last = toasts[toasts.length - 1];
        expect(last.options.kind).to.equal('success');
        expect(last.options.actionLabel).to.equal('Open PR');
    });
});
