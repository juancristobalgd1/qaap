// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import type { QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { QAAP_GIT_PUSH_PULL_REQUEST_API_PATH, type QaapGitPrReadiness } from '@theia/qaap-shared-core/lib/common/qaap-git-review';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import { MobileSnackbar } from '@theia/qaap-mobile-shell/lib/browser/mobile-snackbar';
import {
    isStickyComposerPushCreatePrOffered,
    isStickyComposerPushCreatePrStateStale,
    readStickyComposerPushCreatePrState,
    type StickyComposerPushCreatePrState,
} from './qaap-sticky-composer-push-create-pr';
import type { MobileProjectsTranscriptStickyComposerUiContext } from './mobile-projects-transcript-sticky-composer-ui-context';

const clean: StickyComposerPushCreatePrState = { clean: true, canCreatePr: true };

describe('qaap-sticky-composer-push-create-pr', () => {

    describe('readiness rules', () => {

        it('offers the action only for a GitHub project on a clean branch that is ahead', () => {
            expect(isStickyComposerPushCreatePrOffered(true, clean)).to.equal(true);
        });

        it('hides the action for a local (non-GitHub) project', () => {
            expect(isStickyComposerPushCreatePrOffered(false, clean)).to.equal(false);
        });

        it('hides the action while the tree is dirty (the commit menu owns uncommitted changes)', () => {
            expect(isStickyComposerPushCreatePrOffered(true, { clean: false, canCreatePr: true })).to.equal(false);
        });

        it('hides the action when the branch is not ahead of the default branch (or is the default branch)', () => {
            expect(isStickyComposerPushCreatePrOffered(true, { clean: true, canCreatePr: false })).to.equal(false);
        });

        it('hides the action until the state has been read', () => {
            expect(isStickyComposerPushCreatePrOffered(true, undefined)).to.equal(false);
        });

        it('reads clean and canCreatePr from the /changes body', () => {
            expect(readStickyComposerPushCreatePrState({
                files: [],
                prReadiness: { canCreatePr: true, aheadCount: 2, defaultBranch: 'main' },
            })).to.deep.equal(clean);
        });

        it('reads a dirty tree as not clean', () => {
            expect(readStickyComposerPushCreatePrState({
                files: [{ path: 'a.ts', status: 'M', adds: 1, dels: 0, staged: false }],
                prReadiness: { canCreatePr: true, aheadCount: 1 },
            })).to.deep.equal({ clean: false, canCreatePr: true });
        });

        it('never offers the action when the response carries no readiness', () => {
            expect(readStickyComposerPushCreatePrState({ files: [] })).to.deep.equal({ clean: true, canCreatePr: false });
        });
    });

    describe('activity row and handler', () => {
        useSuiteJSDOM();

        let activity: typeof import('./qaap-sticky-composer-activity-stack');
        let streaming: typeof import('./mobile-projects-transcript-sticky-composer-ui-streaming');
        let originalFetch: typeof fetch;
        let originalShow: typeof MobileSnackbar.show;
        let requests: Array<{ url: string; init?: RequestInit }>;
        let changesBody: Record<string, unknown>;
        let refreshes: number;

        const worktree = '/tmp/qaap-worktrees/alice/task-1';
        const github = { id: 'repo', name: 'repo', uri: `file://${worktree}`, github: { owner: 'o', repo: 'r' } } as unknown as MobileProjectEntry;
        const localProject = { id: 'local', name: 'local', uri: `file://${worktree}` } as unknown as MobileProjectEntry;
        const summary = { id: 'conv-1' } as unknown as QaapAgentConversationSummaryDTO;

        function createCtx(): MobileProjectsTranscriptStickyComposerUiContext & Record<string, unknown> {
            return {
                composerPushCreatePrStateByConversationId: new Map<string, StickyComposerPushCreatePrState>(),
                composerPushCreatePrRequestsInFlight: new Set<string>(),
                isComposerBackgroundWorkAllowed: () => true,
                resolveComposerWorkspaceRoot: () => worktree,
                refreshComposerActivityStack: () => { refreshes += 1; },
                host: { transcriptComposerSummary: summary },
            } as unknown as MobileProjectsTranscriptStickyComposerUiContext & Record<string, unknown>;
        }

        before(() => {
            const globals = globalThis as unknown as { DragEvent?: unknown };
            if (!globals.DragEvent) {
                globals.DragEvent = class DragEvent { };
            }
            activity = require('./qaap-sticky-composer-activity-stack');
            streaming = require('./mobile-projects-transcript-sticky-composer-ui-streaming');
        });

        beforeEach(() => {
            originalFetch = globalThis.fetch;
            originalShow = MobileSnackbar.show;
            requests = [];
            refreshes = 0;
            changesBody = { files: [], prReadiness: { canCreatePr: true, aheadCount: 1, defaultBranch: 'main' } };
            (MobileSnackbar as unknown as { show: typeof MobileSnackbar.show }).show = () => undefined;
            globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
                const url = String(input);
                requests.push({ url, init });
                const body = url.startsWith(QAAP_GIT_PUSH_PULL_REQUEST_API_PATH)
                    ? { url: 'https://github.com/o/r/pull/1', number: 1, owner: 'o', repo: 'r', branch: 'task', existing: false }
                    : changesBody;
                return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
            }) as typeof fetch;
        });

        afterEach(() => {
            globalThis.fetch = originalFetch;
            (MobileSnackbar as unknown as { show: typeof MobileSnackbar.show }).show = originalShow;
        });

        it('renders Push & create PR alone for a clean branch ahead of the default branch, with no Run app or commit group', () => {
            let pushed = 0;
            const host = activity.renderStickyComposerChangesPill({
                pushCreatePr: { label: 'Create PR', run: async () => { pushed += 1; } },
                onRunApp: () => undefined,
                onCommitAction: () => undefined,
                hasCommittableChanges: false,
            });
            expect(host).to.exist;
            document.body.append(host!);

            const button = host!.querySelector<HTMLButtonElement>('.theia-mobile-sticky-composer-next-action.theia-mod-push-create-pr');
            expect(button).to.exist;
            expect(button!.textContent).to.equal('Create PR');
            expect(host!.querySelector('.theia-mod-run')).to.equal(null);
            expect(host!.querySelector('.theia-mobile-sticky-composer-commit-group')).to.equal(null);
            button!.click();
            expect(pushed).to.equal(1);
            host!.remove();
        });

        it('keeps the commit menu and no push action for a dirty tree when no push handler is given', () => {
            const host = activity.renderStickyComposerChangesPill({
                onReview: () => undefined,
                onCommitAction: () => undefined,
                hasCommittableChanges: true,
            });
            expect(host!.querySelector('.theia-mobile-sticky-composer-commit-group')).to.exist;
            expect(host!.querySelector('.theia-mod-push-create-pr')).to.equal(null);
        });

        it('hands the push action to a GitHub project only once its clean, ahead state is known', () => {
            const ctx = createCtx();
            expect(streaming.resolveComposerPushCreatePrHandlerExtracted(ctx, github, summary, false)).to.equal(undefined);

            ctx.composerPushCreatePrStateByConversationId.set('conv-1', clean);
            const handler = streaming.resolveComposerPushCreatePrHandlerExtracted(ctx, github, summary, false);
            expect(handler?.label).to.equal('Create PR');

            // A running turn may still commit: the action waits.
            expect(streaming.resolveComposerPushCreatePrHandlerExtracted(ctx, github, summary, true)).to.equal(undefined);
            // A local project never gets it, even with a clean ahead state.
            expect(streaming.resolveComposerPushCreatePrHandlerExtracted(ctx, localProject, summary, false)).to.equal(undefined);
            // A dirty tree keeps the existing commit menu.
            ctx.composerPushCreatePrStateByConversationId.set('conv-1', { clean: false, canCreatePr: true });
            expect(streaming.resolveComposerPushCreatePrHandlerExtracted(ctx, github, summary, false)).to.equal(undefined);
        });

        it('reads the current project card, not the one the composer was mounted with', () => {
            const ctx = createCtx();
            const uri = { toString: () => 'file:///repos/o/r' };
            const mounted = { id: 'ws:file:///repos/o/r', name: 'r', uri } as unknown as MobileProjectEntry;
            const listed = { ...github, id: 'recent:file:///repos/o/r', uri } as unknown as MobileProjectEntry;
            expect(streaming.resolveLatestComposerProject(ctx, mounted)).to.equal(mounted);
            (ctx.host as unknown as { projects: MobileProjectEntry[] }).projects = [localProject, listed];
            expect(streaming.resolveLatestComposerProject(ctx, mounted)).to.equal(listed);
        });

        const ahead = { canCreatePr: true };
        const publish = (project: MobileProjectEntry, extra: object = {}, readiness: Parameters<typeof streaming.resolvePublishCommittedWorkExtracted>[4] = ahead, working = false) =>
            streaming.resolvePublishCommittedWorkExtracted(createCtx(), project, { ...summary, ...extra } as QaapAgentConversationSummaryDTO, working, readiness)?.label;

        it('has nothing to publish while a turn runs, for a local project, or while the task pull request has its own flow', () => {
            expect(publish(github)).to.equal('Create PR');
            // A task that only knows its branch has no pull request yet.
            expect(publish(github, { linkedPullRequest: { owner: 'o', repo: 'r', branch: 'task' } })).to.equal('Create PR');
            expect(publish(github, {}, ahead, true)).to.equal(undefined);
            expect(publish(github, {}, { canCreatePr: false })).to.equal(undefined);
            expect(publish(localProject)).to.equal(undefined);
            expect(publish(github, { taskPullRequest: { state: 'awaiting-consent' } })).to.equal(undefined);
            expect(publish(github, { taskPullRequest: { number: 3, state: 'open' } })).to.equal(undefined);
        });

        it('offers to push to the open pull request only the commits of its own branch that GitHub does not have', () => {
            const linkedPullRequest = { number: 20, state: 'open', branch: 'task' };
            const pushed = (unpushedCount: number, branch = 'task') => ({ ...ahead, pushed: { branch, unpushedCount } });
            expect(publish(github, { linkedPullRequest }, pushed(1))).to.equal('Push to #20');
            expect(publish(github, { linkedPullRequest }, pushed(0))).to.equal(undefined);
            expect(publish(github, { linkedPullRequest }, pushed(1, 'other'))).to.equal(undefined);
            expect(publish(github, { linkedPullRequest })).to.equal(undefined);
            // Merged or closed: further work needs a new pull request.
            expect(publish(github, { linkedPullRequest: { ...linkedPullRequest, state: 'merged' } }, pushed(1))).to.equal('Create PR');
        });

        it('offers the user\'s own commits to the pull request the task opened by itself', async () => {
            const withTaskPr = { ...summary, taskPullRequest: { number: 21, state: 'open', owner: 'o', repo: 'r', branch: 'qaap/task/conv-1' } } as unknown as QaapAgentConversationSummaryDTO;
            const originalAnswer = globalThis.fetch;
            globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
                if (!String(input).endsWith('/task-pull-request/commits')) {
                    return originalAnswer(input, init);
                }
                requests.push({ url: String(input), init });
                return new Response(JSON.stringify(init?.method === 'POST' ? { url: 'https://github.com/o/r/pull/21', number: 21, owner: 'o', repo: 'r', branch: 'b' } : { pending: true }));
            }) as typeof fetch;
            const ctx = createCtx();
            await streaming.refreshComposerPushCreatePrStateIfNeededExtracted(ctx, github, withTaskPr);
            const action = streaming.resolveComposerPushCreatePrHandlerExtracted(ctx, github, withTaskPr, false);
            expect(action?.label).to.equal('Push to #21');
            expect(streaming.resolveComposerPushCreatePrHandlerExtracted(ctx, github, withTaskPr, true)).to.equal(undefined);
            await action!.run();
            expect(requests.filter(request => request.init?.method === 'POST').map(request => request.url)).to.deep.equal(['/qaap/api/agent-conversations/conv-1/task-pull-request/commits']);
            expect(ctx.composerPushCreatePrStateByConversationId.has('conv-1')).to.equal(false);
        });

        it('offers a draft run only for Create PR, never for Push to #N', () => {
            const created = streaming.resolvePublishCommittedWorkExtracted(createCtx(), github, summary, false, ahead);
            expect(created?.label).to.equal('Create PR');
            expect(created?.runDraft).to.be.a('function');

            const linkedPullRequest = { number: 20, state: 'open', branch: 'task' };
            const pushed = { ...ahead, pushed: { branch: 'task', unpushedCount: 1 } } as Parameters<typeof streaming.resolvePublishCommittedWorkExtracted>[4];
            const openSummary = { ...summary, linkedPullRequest } as QaapAgentConversationSummaryDTO;
            const pushedTo = streaming.resolvePublishCommittedWorkExtracted(createCtx(), github, openSummary, false, pushed);
            expect(pushedTo?.label).to.equal('Push to #20');
            expect(pushedTo).to.not.have.property('runDraft');
        });

        it('runs a draft with the task root and conversation id, then reads the state again', async () => {
            const ctx = createCtx();
            ctx.composerPushCreatePrStateByConversationId.set('conv-1', clean);
            const created = streaming.resolvePublishCommittedWorkExtracted(ctx, github, summary, false, ahead);
            void created!.runDraft!();
            const push = requests.find(request => request.url.startsWith(QAAP_GIT_PUSH_PULL_REQUEST_API_PATH));
            expect(push).to.exist;
            expect(JSON.parse(String(push!.init?.body))).to.deep.equal({ root: worktree, conversationId: 'conv-1', draft: true });
            await new Promise(resolve => setTimeout(resolve, 0));
            expect(refreshes).to.be.greaterThan(0);
        });

        it('reads the branch state again after publishing', async () => {
            const ctx = createCtx();
            ctx.composerPushCreatePrStateByConversationId.set('conv-1', clean);
            await streaming.resolveComposerPushCreatePrHandlerExtracted(ctx, github, summary, false)!.run();
            expect(ctx.composerPushCreatePrStateByConversationId.has('conv-1')).to.equal(false);
            expect(refreshes).to.equal(1);
        });

        it('keeps Create PR out of the Changes panel until the turn has finalized', () => {
            const { MobileProjectsTranscriptStickyComposerUi } = require('./mobile-projects-transcript-sticky-composer-ui') as typeof import('./mobile-projects-transcript-sticky-composer-ui');
            const label = (status: string, working = false): string | undefined => {
                const ui = Object.assign(Object.create(MobileProjectsTranscriptStickyComposerUi.prototype), createCtx(), { isTranscriptStickyComposerAgentWorking: () => working });
                return ui.resolvePublishCommittedWork(github, { ...summary, status }, ahead)?.label;
            };
            expect(label('idle')).to.equal('Create PR');
            expect(label('streaming')).to.equal(undefined);
            expect(label('settled')).to.equal(undefined);
            expect(label('idle', true)).to.equal(undefined);
        });

        it('calls pushAndCreateQaapPullRequest with the task root and conversation id', async () => {
            const ctx = createCtx();
            ctx.composerPushCreatePrStateByConversationId.set('conv-1', clean);
            const handler = streaming.resolveComposerPushCreatePrHandlerExtracted(ctx, github, summary, false);
            void handler!.run();
            // pushAndCreateQaapPullRequest POSTs synchronously before its first await.
            const push = requests.find(request => request.url.startsWith(QAAP_GIT_PUSH_PULL_REQUEST_API_PATH));
            expect(push).to.exist;
            expect(push!.init?.method).to.equal('POST');
            expect(JSON.parse(String(push!.init?.body))).to.deep.equal({ root: worktree, conversationId: 'conv-1' });
        });

        it('reads the readiness once per GitHub conversation and caches it', async () => {
            const ctx = createCtx();
            await streaming.refreshComposerPushCreatePrStateIfNeededExtracted(ctx, github, summary);
            await streaming.refreshComposerPushCreatePrStateIfNeededExtracted(ctx, github, summary);

            const reads = requests.filter(request => request.url.includes('/changes?root='));
            expect(reads.length).to.equal(1);
            expect(ctx.composerPushCreatePrStateByConversationId.get('conv-1')).to.deep.include(clean);
            expect(refreshes).to.equal(1);
        });

        it('reads the readiness again once the cached state is a minute old (commits made in the IDE show up)', async () => {
            const ctx = createCtx();
            await streaming.refreshComposerPushCreatePrStateIfNeededExtracted(ctx, github, summary);
            const cached = ctx.composerPushCreatePrStateByConversationId.get('conv-1')!;
            ctx.composerPushCreatePrStateByConversationId.set('conv-1', { ...cached, readAt: Date.now() - 61_000 });
            await streaming.refreshComposerPushCreatePrStateIfNeededExtracted(ctx, github, summary);
            expect(requests.filter(request => request.url.includes('/changes?root=')).length).to.equal(2);
        });

        it('never reads the readiness for a local project', async () => {
            const ctx = createCtx();
            await streaming.refreshComposerPushCreatePrStateIfNeededExtracted(ctx, localProject, summary);
            expect(requests.length).to.equal(0);
            expect(ctx.composerPushCreatePrStateByConversationId.has('conv-1')).to.equal(false);
        });

        it('caches a hidden state when the read fails instead of retrying on every render', async () => {
            globalThis.fetch = (async () => new Response('{}', { status: 500 })) as typeof fetch;
            const ctx = createCtx();
            await streaming.refreshComposerPushCreatePrStateIfNeededExtracted(ctx, github, summary);
            await streaming.refreshComposerPushCreatePrStateIfNeededExtracted(ctx, github, summary);
            expect(ctx.composerPushCreatePrStateByConversationId.get('conv-1')).to.deep.include({ clean: false, canCreatePr: false });
            expect(ctx.composerPushCreatePrStateByConversationId.get('conv-1')!.readAt).to.be.a('number');
            expect(ctx.composerPushCreatePrRequestsInFlight.size).to.equal(0);
        });
    });
});

describe('qaap-sticky-composer publish state freshness', () => {
    useSuiteJSDOM();

    type Ctx = MobileProjectsTranscriptStickyComposerUiContext & Record<string, unknown>;

    const worktree = '/tmp/qaap-worktrees/alice/task-2';
    const github = { id: 'repo', name: 'repo', uri: `file://${worktree}`, github: { owner: 'o', repo: 'r' } } as unknown as MobileProjectEntry;
    const summary = { id: 'conv-1', cwd: worktree, status: 'idle' } as unknown as QaapAgentConversationSummaryDTO;
    const tick = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0));

    let streaming: typeof import('./mobile-projects-transcript-sticky-composer-ui-streaming');
    let originalFetch: typeof fetch;
    let originalShow: typeof MobileSnackbar.show;
    let reads: number;
    let refreshes: number;
    let gate: Promise<void> | undefined;
    let changes: (read: number) => Record<string, unknown>;

    before(() => {
        const globals = globalThis as unknown as { DragEvent?: unknown };
        if (!globals.DragEvent) {
            globals.DragEvent = class DragEvent { };
        }
        streaming = require('./mobile-projects-transcript-sticky-composer-ui-streaming');
    });

    beforeEach(() => {
        originalFetch = globalThis.fetch;
        originalShow = MobileSnackbar.show;
        (MobileSnackbar as unknown as { show: typeof MobileSnackbar.show }).show = () => undefined;
        reads = 0;
        refreshes = 0;
        gate = undefined;
        changes = () => ({ files: [], prReadiness: { canCreatePr: true, aheadCount: 1, defaultBranch: 'main' } });
        globalThis.fetch = (async (input: RequestInfo | URL) => {
            if (!String(input).includes('/changes?root=')) {
                return new Response('{}', { status: 404 });
            }
            reads += 1;
            const answer = changes(reads);
            if (gate && reads === 1) {
                await gate;
            }
            return new Response(JSON.stringify(answer), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }) as typeof fetch;
    });

    afterEach(() => {
        globalThis.fetch = originalFetch;
        (MobileSnackbar as unknown as { show: typeof MobileSnackbar.show }).show = originalShow;
        delete (document as unknown as { visibilityState?: string }).visibilityState;
    });

    function createCtx(): Ctx {
        const ctx = {
            composerPushCreatePrStateByConversationId: new Map<string, StickyComposerPushCreatePrState>(),
            composerPushCreatePrRequestsInFlight: new Set<string>(),
            isComposerBackgroundWorkAllowed: () => true,
            resolveComposerWorkspaceRoot: () => worktree,
            refreshComposerActivityStack: () => { refreshes += 1; },
            host: {
                transcriptComposerSummary: summary,
                transcriptComposerProject: github,
                transcriptLastConv: undefined,
                projects: [github],
                conversations: undefined,
                transcriptPreviewRequestRunning: false,
                transcriptPreviewRequestPending: false,
            },
            composerAgentWorkingSince: undefined,
            composerAgentTurnEndedAt: undefined,
            composerPreviewLastCheckedAt: 0,
            composerPreviewNextProbeAt: 0,
        } as unknown as Ctx;
        ctx.refreshComposerPushCreatePrStateIfNeeded = (project, conversation) =>
            streaming.refreshComposerPushCreatePrStateIfNeededExtracted(ctx, project, conversation);
        return ctx;
    }

    /** Enough of the composer for one pass of the activity-stack options (the turn-end and tab-return paths). */
    function optionsCtx(working: boolean): Ctx {
        const ctx = createCtx();
        Object.assign(ctx, {
            isTranscriptStickyComposerAgentWorking: () => working,
            resolveComposerActivityFilesForStack: () => ({ files: [] }),
            refreshComposerActivityGitFilesIfNeeded: async () => undefined,
            resolveComposerPreviewRuntime: () => ({ projectId: github.id, dependenciesInstalled: false, phase: 'idle', fallbackPreviewUrls: [] }),
            syncComposerPreviewAvailability: () => undefined,
            hasComposerFileActivity: () => false,
            hasComposerCommittableChangesFromGit: () => false,
            peekTranscriptComposerChangedFilesExpanded: () => false,
            remountTranscriptStickyComposer: () => undefined,
            verifiedComposerPreview: undefined,
        });
        return ctx;
    }

    it('the end of a turn reads the publish state again in the same pass', async () => {
        const ctx = optionsCtx(false);
        ctx.composerPushCreatePrStateByConversationId.set('conv-1', { clean: true, canCreatePr: true, readAt: Date.now() });
        ctx.composerAgentWorkingSince = Date.now() - 5_000;
        streaming.buildTranscriptComposerActivityOptionsExtracted(ctx, github, summary);
        await tick();
        expect(reads).to.equal(1);
        expect(ctx.composerPushCreatePrStateByConversationId.get('conv-1')).to.deep.include({ clean: true, canCreatePr: true });
    });

    it('drops a read that an invalidation overtook, and reads once more', async () => {
        const ctx = createCtx();
        let release!: () => void;
        gate = new Promise<void>(resolve => { release = resolve; });
        changes = read => ({ files: [], prReadiness: { canCreatePr: read === 1, aheadCount: 1 } });
        ctx.composerPushCreatePrStateByConversationId.set('conv-1', { clean: true, canCreatePr: true, readAt: Date.now() - 61_000 });
        const first = streaming.refreshComposerPushCreatePrStateIfNeededExtracted(ctx, github, summary);
        // While the first read is in flight the Changes panel reports another readiness: the state is invalidated.
        ctx.composerPushCreatePrStateByConversationId.set('conv-1', { clean: true, canCreatePr: true, readAt: Date.now() });
        streaming.reconcileComposerPublishReadinessExtracted(ctx, github, summary, { canCreatePr: false, aheadCount: 0 });
        release();
        await first;
        expect(reads).to.equal(2);
        expect(ctx.composerPushCreatePrStateByConversationId.get('conv-1')).to.deep.include({ canCreatePr: false });
    });

    it('reads again only when the Changes readiness differs from the composer\'s', async () => {
        const ctx = createCtx();
        ctx.composerPushCreatePrStateByConversationId.set('conv-1', { clean: true, canCreatePr: true, readAt: Date.now() });
        streaming.reconcileComposerPublishReadinessExtracted(ctx, github, summary, { canCreatePr: true, aheadCount: 2 });
        await tick();
        expect(reads).to.equal(0);
        streaming.reconcileComposerPublishReadinessExtracted(ctx, github, summary, { canCreatePr: false, aheadCount: 0 } as QaapGitPrReadiness);
        await tick();
        expect(reads).to.equal(1);
    });

    it('coming back to the tab reads the visible task\'s publish state again, and a hidden tab does not', () => {
        const ctx = optionsCtx(false);
        ctx.composerPushCreatePrStateByConversationId.set('conv-1', { clean: true, canCreatePr: true, readAt: Date.now() });
        streaming.buildTranscriptComposerActivityOptionsExtracted(ctx, github, summary);

        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
        document.dispatchEvent(new window.Event('visibilitychange'));
        expect(ctx.composerPushCreatePrStateByConversationId.has('conv-1')).to.equal(true);

        const before = refreshes;
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
        document.dispatchEvent(new window.Event('visibilitychange'));
        const shown = ctx.composerPushCreatePrStateByConversationId.get('conv-1');
        expect(shown?.canCreatePr, 'the button stays while it is read again').to.equal(true);
        expect(isStickyComposerPushCreatePrStateStale(shown, Date.now())).to.equal(true);
        expect(refreshes).to.be.greaterThan(before);
    });
});
