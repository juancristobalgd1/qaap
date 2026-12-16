// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import type { QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { QAAP_GIT_PUSH_PULL_REQUEST_API_PATH } from '@theia/qaap-shared-core/lib/common/qaap-git-review';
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
                pushCreatePr: () => { pushed += 1; },
                onRunApp: () => undefined,
                onCommitAction: () => undefined,
                hasCommittableChanges: false,
            });
            expect(host).to.exist;
            document.body.append(host!);

            const button = host!.querySelector<HTMLButtonElement>('.theia-mobile-sticky-composer-next-action.theia-mod-push-create-pr');
            expect(button).to.exist;
            expect(button!.textContent).to.equal('Push & create PR');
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
            expect(handler).to.be.a('function');

            // A running turn may still commit: the action waits.
            expect(streaming.resolveComposerPushCreatePrHandlerExtracted(ctx, github, summary, true)).to.equal(undefined);
            // A local project never gets it, even with a clean ahead state.
            expect(streaming.resolveComposerPushCreatePrHandlerExtracted(ctx, localProject, summary, false)).to.equal(undefined);
            // A dirty tree keeps the existing commit menu.
            ctx.composerPushCreatePrStateByConversationId.set('conv-1', { clean: false, canCreatePr: true });
            expect(streaming.resolveComposerPushCreatePrHandlerExtracted(ctx, github, summary, false)).to.equal(undefined);
        });

        it('calls pushAndCreateQaapPullRequest with the task root and conversation id', async () => {
            const ctx = createCtx();
            ctx.composerPushCreatePrStateByConversationId.set('conv-1', clean);
            const handler = streaming.resolveComposerPushCreatePrHandlerExtracted(ctx, github, summary, false);
            handler!();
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

        it('reads the readiness again when the conversation changed after the read (an agent commit at the end of its turn)', async () => {
            const ctx = createCtx();
            const host = ctx.host as { transcriptLastConv?: { id: string; updatedAt: number } };
            // Read during the turn: the agent has not committed yet.
            host.transcriptLastConv = { id: 'conv-1', updatedAt: 1_000 };
            changesBody = { files: [{ path: 'a.ts', status: 'M', adds: 1, dels: 0, staged: false }], prReadiness: { canCreatePr: false, aheadCount: 0 } };
            await streaming.refreshComposerPushCreatePrStateIfNeededExtracted(ctx, github, summary);
            expect(streaming.resolveComposerPushCreatePrHandlerExtracted(ctx, github, summary, false)).to.equal(undefined);
            // Same conversation version: no new read (no request per render).
            await streaming.refreshComposerPushCreatePrStateIfNeededExtracted(ctx, github, summary);
            expect(requests.filter(request => request.url.includes('/changes?root=')).length).to.equal(1);
            // The turn ends after the agent committed: the conversation is newer than the read, well within the minute.
            host.transcriptLastConv = { id: 'conv-1', updatedAt: 2_000 };
            changesBody = { files: [], prReadiness: { canCreatePr: true, aheadCount: 1, defaultBranch: 'main' } };
            await streaming.refreshComposerPushCreatePrStateIfNeededExtracted(ctx, github, summary);
            expect(requests.filter(request => request.url.includes('/changes?root=')).length).to.equal(2);
            expect(streaming.resolveComposerPushCreatePrHandlerExtracted(ctx, github, summary, false)).to.be.a('function');
        });

        it('does not read while the turn streams (updatedAt moves on every delta), then reads once when it settles', async () => {
            const ctx = createCtx();
            let working = true;
            (ctx as unknown as { isTranscriptStickyComposerAgentWorking: () => boolean }).isTranscriptStickyComposerAgentWorking = () => working;
            const host = ctx.host as { transcriptLastConv?: { id: string; updatedAt: number } };
            for (let delta = 1; delta <= 5; delta++) {
                host.transcriptLastConv = { id: 'conv-1', updatedAt: delta * 100 };
                await streaming.refreshComposerPushCreatePrStateIfNeededExtracted(ctx, github, summary);
            }
            expect(requests.filter(request => request.url.includes('/changes?root=')).length).to.equal(0);
            // The turn settles: one read, then cached for that conversation version.
            working = false;
            host.transcriptLastConv = { id: 'conv-1', updatedAt: 900 };
            await streaming.refreshComposerPushCreatePrStateIfNeededExtracted(ctx, github, summary);
            await streaming.refreshComposerPushCreatePrStateIfNeededExtracted(ctx, github, summary);
            expect(requests.filter(request => request.url.includes('/changes?root=')).length).to.equal(1);
            expect(streaming.resolveComposerPushCreatePrHandlerExtracted(ctx, github, summary, false)).to.be.a('function');
        });

        it('compares conversation versions only with each other, never with the local clock', () => {
            const read = readStickyComposerPushCreatePrState({ files: [] }, 5_000, 9_999_999_999_999);
            expect(isStickyComposerPushCreatePrStateStale(read, 5_001, 9_999_999_999_999)).to.equal(false);
            expect(isStickyComposerPushCreatePrStateStale(read, 5_001, 10_000_000_000_000)).to.equal(true);
            expect(isStickyComposerPushCreatePrStateStale(read, 5_001 + 60_000, undefined)).to.equal(true);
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
