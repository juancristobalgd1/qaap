// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// The sync path reads window.location; enable jsdom for this suite only.
const disableJSDOM = enableJSDOM();

import { expect } from 'chai';
import * as sinon from 'sinon';
import { OS } from '@theia/core/lib/common/os';
import URI from '@theia/core/lib/common/uri';
import { pathsEqual } from '@theia/qaap-transcript/lib/browser/mobile-projects-transcript-surfaces-helpers';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import type { QaapAgentConversationDTO, QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import type { MobileProjectsTranscriptSurfacesUiContext } from './mobile-projects-transcript-surfaces-ui-context';
import {
    resolveTranscriptPreviewUrlExtracted,
    syncTranscriptPreviewFromConversationExtracted,
} from './mobile-projects-transcript-surfaces-ui-thought-brief';
import { bootstrapAppliesToProjectExtracted } from './mobile-projects-transcript-surfaces-ui-render';

disableJSDOM();

describe('syncTranscriptPreviewFromConversationExtracted — request chip flags', () => {

    // The function reads `window.location` when it runs, not only at import: the module-scope
    // jsdom above is already torn down by then (these specs threw `window is not defined`).
    let disableSuiteJSDOM: (() => void) | undefined;
    before(() => { disableSuiteJSDOM = enableJSDOM(); });
    after(() => { disableSuiteJSDOM?.(); });

    const project = { id: 'project-1' } as unknown as MobileProjectEntry;
    const summary = { id: 'conversation-1' } as unknown as QaapAgentConversationSummaryDTO;
    const streamingConversation = { id: 'conversation-1', status: 'streaming', messages: [] } as unknown as QaapAgentConversationDTO;

    function buildContext(flags: { pending: boolean; running: boolean }): {
        ctx: MobileProjectsTranscriptSurfacesUiContext;
        refreshComposer: sinon.SinonSpy;
        host: { transcriptPreviewRequestPending: boolean; transcriptPreviewRequestRunning: boolean };
    } {
        const refreshComposer = sinon.spy();
        const host = {
            transcriptPreviewSuppressedByUser: false,
            transcriptPreviewRequestPending: flags.pending,
            transcriptPreviewRequestRunning: flags.running,
            executionSurfaceTabsUi: { activeExecutionTab: () => 'messages' },
            transcriptStickyComposerUi: { refreshComposerActivityStack: refreshComposer },
        };
        const ctx = {
            host,
            refreshTranscriptPreviewProject: async (candidate: MobileProjectEntry) => candidate,
            resolveTranscriptPreviewUrl: () => 'http://localhost:3000/',
            scheduleTranscriptPreviewTabProbe: () => undefined,
            previewScopeId: () => 'scope',
            matchesActivePreviewSummary: () => false,
        } as unknown as MobileProjectsTranscriptSurfacesUiContext;
        return { ctx, refreshComposer, host };
    }

    it('clears both Pending and Running once the preview URL resolves', async () => {
        const { ctx, refreshComposer, host } = buildContext({ pending: true, running: true });

        await syncTranscriptPreviewFromConversationExtracted(ctx, project, summary, streamingConversation);

        expect(host.transcriptPreviewRequestPending).to.equal(false);
        expect(host.transcriptPreviewRequestRunning).to.equal(false);
        expect(refreshComposer.callCount).to.equal(1);
    });

    it('clears a Running flag left behind after Pending was already released', async () => {
        const { ctx, refreshComposer, host } = buildContext({ pending: false, running: true });

        await syncTranscriptPreviewFromConversationExtracted(ctx, project, summary, streamingConversation);

        expect(host.transcriptPreviewRequestRunning).to.equal(false);
        expect(refreshComposer.callCount).to.equal(1);
    });

    it('does not refresh the composer when no request flag was set', async () => {
        const { ctx, refreshComposer } = buildContext({ pending: false, running: false });

        await syncTranscriptPreviewFromConversationExtracted(ctx, project, summary, streamingConversation);

        expect(refreshComposer.callCount).to.equal(0);
    });

    it('preserves Pending on an idle turn without a resolved URL so post-settle relaunch can start the preview', async () => {
        const { ctx, refreshComposer, host } = buildContext({ pending: true, running: false });
        (ctx as unknown as { resolveTranscriptPreviewUrl: () => undefined }).resolveTranscriptPreviewUrl = () => undefined;
        const idleConversation = { id: 'conversation-1', status: 'idle', messages: [] } as unknown as QaapAgentConversationDTO;

        await syncTranscriptPreviewFromConversationExtracted(ctx, project, summary, idleConversation);

        expect(host.transcriptPreviewRequestPending).to.equal(true);
        expect(refreshComposer.callCount).to.equal(0);
    });
});

describe('isolated worktree (moved-to-cloud) preview isolation', () => {
    let disableSuiteJSDOM: (() => void) | undefined;
    before(() => { disableSuiteJSDOM = enableJSDOM(); });
    after(() => { disableSuiteJSDOM?.(); });

    const MAIN_REPO = '/workspace/repos/users/alice/juancristobalgd1/DOMINIQ';
    const HANDOFF_WORKTREE = '/tmp/qaap-worktrees/alice/handoff-1234';

    const makeDominiqProject = (previewUrl: string): MobileProjectEntry => ({
        id: 'github:juancristobalgd1/DOMINIQ',
        name: 'DOMINIQ',
        previewUrl,
        isCurrent: true,
    } as unknown as MobileProjectEntry);

    const handoffConv = {
        id: 'conv-handoff',
        cwd: HANDOFF_WORKTREE,
        parallelBaseCwd: MAIN_REPO,
        worktreeBranch: 'qaap/handoff/conv-handoff',
        status: 'idle',
        messages: [],
    } as unknown as QaapAgentConversationDTO;

    it('never inherits project.previewUrl (main repo old preview) for a moved-to-cloud handoff worktree', () => {
        const origin = window.location.origin;
        const oldMainPreview = `${origin}/qaap-preview/u-alice-w-main-p-dominiq-x-1-oldoldold/`;
        const newWorktreePreview = `${origin}/qaap-preview/u-alice-w-wt-p-handoff-x-2-newnewnew/`;
        const dominiqProject = makeDominiqProject(oldMainPreview);
        let verifiedWorktreeUrl: string | undefined;
        const ctx = {
            host: {
                transcriptOpenProject: dominiqProject,
                transcriptOpenSummary: handoffConv,
                transcriptPreviewRequestPending: false,
                projectBootstrap: undefined,
            },
            previewScopeId: () => 'conv-handoff',
            bootstrapRunningPreviewUrl: () => undefined,
            bootstrapAppliesToProject: () => false,
            probeReadyPreviewUrl: () => verifiedWorktreeUrl,
            mountedPreviewUrl: () => undefined,
        } as unknown as MobileProjectsTranscriptSurfacesUiContext;

        // Before the handoff worktree starts its own preview, the old main-repo URL must NOT be returned.
        expect(resolveTranscriptPreviewUrlExtracted(ctx, dominiqProject, handoffConv)).to.equal(undefined);

        // Once the handoff worktree has its own verified preview URL, that URL is returned.
        verifiedWorktreeUrl = newWorktreePreview;
        expect(resolveTranscriptPreviewUrlExtracted(ctx, dominiqProject, handoffConv)).to.equal(newWorktreePreview);
    });

    for (const backend of ['posix', 'win32']) {
        it(`matches only the handoff worktree bootstrap on a ${backend} host`, () => {
            const drive = backend === 'win32' ? 'C:' : '';
            const main = drive + MAIN_REPO;
            const worktree = drive + HANDOFF_WORKTREE;
            const project = makeDominiqProject(`${window.location.origin}/qaap-preview/u-alice-w-main-p-dominiq-x-1-oldoldold/`);
            const makeCtx = (bootstrapRoot: string): MobileProjectsTranscriptSurfacesUiContext => ({
                host: {
                    transcriptOpenProject: project,
                    transcriptOpenSummary: { ...handoffConv, cwd: worktree, parallelBaseCwd: main },
                    preparedCwdByProjectId: new Map(),
                    projectsService: { getProjectCwd: () => main },
                    projectBootstrap: { descriptor: { rootUri: URI.fromFilePath(bootstrapRoot) } },
                },
                pathsEqual,
            } as unknown as MobileProjectsTranscriptSurfacesUiContext);

            const previousWindows = OS.backend.isWindows;
            OS.backend.isWindows = backend === 'win32';
            try {
                expect(bootstrapAppliesToProjectExtracted(makeCtx(main), project)).to.equal(false);
                expect(bootstrapAppliesToProjectExtracted(makeCtx(worktree), project)).to.equal(true);
            } finally {
                OS.backend.isWindows = previousWindows;
            }
        });
    }
});
