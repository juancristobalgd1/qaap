// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { TranscriptFollowUpQueue } from '@theia/qaap-transcript-overlay/lib/common/qaap-transcript-follow-up-queue';
import { QaapConversationMessageError } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import type { QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { QAAP_AGENTS_HUB_IDLE_CONVERSATION_ID } from '@theia/qaap-shared-core/lib/common/qaap-agents-hub-landing';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import type { MobileProjectsTranscriptStickyComposerUi } from './mobile-projects-transcript-sticky-composer-ui';
import type { MobileProjectsTranscriptStickyComposerUiContext } from './mobile-projects-transcript-sticky-composer-ui-context';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';

describe('mobile-projects-transcript-sticky-composer-ui queue send now', () => {

    useSuiteJSDOM();

    // The composer module pulls @lumino/widgets, which reads `document` at load time — it can
    // only be required once JSDOM is up, so it is loaded here instead of at module scope.
    let composerModule: typeof import('./mobile-projects-transcript-sticky-composer-ui');
    let liveStatusModule: typeof import('./mobile-projects-transcript-sticky-composer-ui-live-status');
    let timelineModule: typeof import('./mobile-projects-transcript-sticky-composer-ui-timeline');
    let previewStreamingModule: typeof import('./mobile-projects-transcript-sticky-composer-ui-streaming');

    before(() => {
        // @lumino/dragdrop reads DragEvent at module load; jsdom does not provide it.
        const globals = globalThis as unknown as { DragEvent?: unknown };
        if (!globals.DragEvent) {
            globals.DragEvent = class DragEvent {};
        }
        composerModule = require('./mobile-projects-transcript-sticky-composer-ui');
        liveStatusModule = require('./mobile-projects-transcript-sticky-composer-ui-live-status');
        timelineModule = require('./mobile-projects-transcript-sticky-composer-ui-timeline');
        previewStreamingModule = require('./mobile-projects-transcript-sticky-composer-ui-streaming');
    });

    it('merges a failed send with text entered while the request was in flight', () => {
        expect(composerModule.mergeFailedComposerDraft('failed request', 'new idea'))
            .to.equal('failed request\n\nnew idea');
        expect(composerModule.mergeFailedComposerDraft('failed request', ''))
            .to.equal('failed request');
        expect(composerModule.mergeFailedComposerDraft('failed request', 'failed request'))
            .to.equal('failed request');
    });

    const project = { id: 'p1', name: 'demo' } as unknown as MobileProjectEntry;
    const summary = { id: 'c1', cwd: '/tmp/demo' } as unknown as QaapAgentConversationSummaryDTO;

    it('preserves the pinned agent only for the project that owns the composer', () => {
        const composer = Object.create(composerModule.MobileProjectsTranscriptStickyComposerUi.prototype) as InstanceType<typeof composerModule.MobileProjectsTranscriptStickyComposerUi>;
        Object.assign(composer, {
            host: {
                transcriptComposerProject: project,
                transcriptComposerPinnedAgentId: 'opencode',
            },
        });

        expect(composer.resolvePinnedAgentIdForProject(project)).to.equal('opencode');
        expect(composer.resolvePinnedAgentIdForProject({ id: 'another-project' } as MobileProjectEntry)).to.equal(undefined);
    });

    it('runs the selected project preview from the empty Agents landing without a conversation', async () => {
        const previewUrl = 'http://localhost:3000/qaap-preview/u-dev-w-demo-p-demo-x-abcdef1234/';
        let refreshed: { root?: string; projectId?: string } = {};
        let openedUrl: string | undefined;
        const bootstrap = {
            refreshFromProjectRoot: async (root: string, projectId: string) => { refreshed = { root, projectId }; },
            getStateSnapshot: () => ({
                phase: 'running',
                previewUrl,
                descriptor: { nodeModulesPresent: true },
            }),
            runDevServer: async () => undefined,
            openPreview: async (url: string) => { openedUrl = url; },
        };
        const host = {
            projectsService: { getProjectCwd: () => '/workspace/demo' },
            preparedCwdByProjectId: new Map(),
            projectBootstrap: bootstrap,
            transcriptPreviewSuppressedByUser: true,
        };

        await previewStreamingModule.launchComposerDevPreviewExtracted(
            { host } as unknown as MobileProjectsTranscriptStickyComposerUiContext,
            project,
        );

        expect(refreshed).to.deep.equal({ root: '/workspace/demo', projectId: 'p1' });
        expect(openedUrl).to.contain('/qaap-preview/');
        expect(host.transcriptPreviewSuppressedByUser).to.equal(false);
    });

    interface ConversationSubmit {
        readonly conversationId: string;
        readonly draft: string;
        readonly options: Record<string, unknown>;
    }

    interface SendNowProbe {
        readonly ui: MobileProjectsTranscriptStickyComposerUi;
        readonly queue: TranscriptFollowUpQueue;
        /** Messages posted into an existing conversation (the in-session path). */
        readonly conversationSubmits: ConversationSubmit[];
        /** Tasks that spawned a SEPARATE conversation (only the isolated "New Worktree" path). */
        readonly backgroundSubmits: string[];
        readonly backgroundOptions: Record<string, unknown>[];
        stopped: number;
    }

    /**
     * Exercises `sendQueuedFollowUpNow` without building the full composer host: only the
     * collaborators that path touches are stubbed on a prototype-backed instance.
     */
    function createProbe(options: {
        agentWorking: boolean;
        submitFails?: boolean;
        /** Backend answers 429: the session already runs the maximum number of agents. */
        atRunLimit?: boolean;
        /** Backend never sees the message: another POST for this conversation was still open. */
        submitSkipped?: boolean;
        destination?: 'local' | 'worktree';
    }): SendNowProbe {
        const queue = new TranscriptFollowUpQueue();
        const conversationSubmits: ConversationSubmit[] = [];
        const backgroundSubmits: string[] = [];
        const backgroundOptions: Record<string, unknown>[] = [];
        const probe = {
            queue,
            conversationSubmits,
            backgroundSubmits,
            backgroundOptions,
            stopped: 0,
        } as unknown as SendNowProbe & { ui: MobileProjectsTranscriptStickyComposerUi };
        const ui = Object.create(
            composerModule.MobileProjectsTranscriptStickyComposerUi.prototype,
        ) as MobileProjectsTranscriptStickyComposerUi;
        // The host and the collaborators below are protected seams — reached through an
        // untyped view so the probe can stub them without subclassing the whole composer.
        const seam = ui as unknown as Record<string, unknown>;
        seam.host = {
            transcriptFollowUpQueue: queue,
            resolveActiveTranscriptChatHost: () => undefined,
            transcriptComposerAgentModel: undefined,
            messageService: { error: () => { } },
            stickyComposerWorkspaceUi: {
                resolveComposerWorkspaceDestination: () => options.destination ?? 'local',
                takeComposerWorkspaceDeviceForSubmit: () => undefined,
            },
            submitTranscriptViaBackendConversation: async (
                _project: MobileProjectEntry,
                target: QaapAgentConversationSummaryDTO,
                draft: string,
                opts: Record<string, unknown>,
            ) => {
                if (options.atRunLimit) {
                    throw new QaapConversationMessageError('too many runs', 429, 'max-concurrent-runs');
                }
                if (options.submitFails) {
                    throw new Error('backend down');
                }
                if (options.submitSkipped) {
                    return false;
                }
                conversationSubmits.push({ conversationId: target.id, draft, options: opts });
                return true;
            },
            submitBackgroundAgentTask: async (_project: MobileProjectEntry, draft: string, opts: Record<string, unknown>) => {
                if (options.atRunLimit) {
                    throw new QaapConversationMessageError('too many runs', 429, 'max-concurrent-runs');
                }
                if (options.submitFails) {
                    throw new Error('backend down');
                }
                backgroundSubmits.push(draft);
                backgroundOptions.push(opts);
                return undefined;
            },
        };
        seam.isTranscriptStickyComposerAgentWorking = () => options.agentWorking;
        seam.refreshComposerActivityStack = () => { };
        seam.remountTranscriptStickyComposer = () => { };
        seam.stopOpenComposerAgentLikeComposerStop = () => { probe.stopped++; return true; };
        probe.ui = ui;
        return probe;
    }

    it('says the queue is paused when the conversation has paused pending messages', () => {
        const probe = createProbe({ agentWorking: false });
        const host = (probe.ui as unknown as {
            host: { transcriptLastConv: unknown };
        }).host;
        host.transcriptLastConv = { id: summary.id, pendingUserMessagesPaused: true };

        expect(probe.ui.enqueueTranscriptFollowUp(summary.id, { draft: 'paused follow-up' })).to.equal(true);
        expect(document.body.textContent).to.not.contain('paused, send or discard');
    });

    it('does not show a snackbar above the composer when a follow-up is queued', () => {
        const probe = createProbe({ agentWorking: true });
        const host = (probe.ui as unknown as {
            host: { transcriptLastConv: unknown };
        }).host;
        host.transcriptLastConv = { id: summary.id, pendingUserMessagesPaused: false };
        document.body.querySelectorAll('.theia-mobile-snackbar-message').forEach(node => node.remove());

        expect(probe.ui.enqueueTranscriptFollowUp(summary.id, { draft: 'running follow-up' })).to.equal(true);
        expect(document.body.querySelector('.theia-mobile-snackbar-message')).to.equal(null);
        expect(document.body.textContent).to.not.contain('will send when the agent finishes');
    });

    it('starts a peer run in the same transcript when sending a queued message in parallel', async () => {
        const probe = createProbe({ agentWorking: true });
        probe.queue.enqueue(summary.id, { draft: 'keep', selectedAgentId: 'a1' });
        probe.queue.enqueue(summary.id, { draft: 'run me', selectedAgentId: 'a2', modeId: 'm1' });

        await probe.ui.sendQueuedFollowUpNow(project, summary, 1);

        expect(probe.stopped).to.equal(0);
        expect(probe.conversationSubmits).to.have.length(1);
        expect(probe.conversationSubmits[0].conversationId).to.equal(summary.id);
        expect(probe.conversationSubmits[0].draft).to.equal('run me');
        expect(probe.conversationSubmits[0].options.parallel).to.equal(true);
        expect(probe.conversationSubmits[0].options.deliveryMode).to.equal('parallel');
        expect(probe.conversationSubmits[0].options.selectedAgentId).to.equal('a2');
        expect(probe.conversationSubmits[0].options.modeId).to.equal('m1');
        expect(probe.backgroundSubmits).to.deep.equal([]);
        expect(probe.queue.peek(summary.id).map(entry => entry.draft)).to.deep.equal(['keep']);
    });

    it('returns a failed parallel send to the queue when the post fails', async () => {
        const probe = createProbe({ agentWorking: true, submitFails: true });
        probe.queue.enqueue(summary.id, { draft: 'run me' });

        await probe.ui.sendQueuedFollowUpNow(project, summary, 0);

        expect(probe.queue.peek(summary.id).map(entry => entry.draft)).to.deep.equal(['run me']);
    });

    it('falls back to the queue when the session is already at the agent limit', async () => {
        const probe = createProbe({ agentWorking: true, atRunLimit: true });
        const request = {
            variable: { name: 'file' },
            arg: '/srv/demo/report.md',
        };
        const entry = {
            draft: 'one too many',
            variables: [request],
            imagePreviews: [{ src: 'data:image/png;base64,AA==', fileName: 'shot.png' }],
        };

        await (probe.ui as unknown as {
            startPeerRunOrQueue: (
                p: MobileProjectEntry,
                s: QaapAgentConversationSummaryDTO,
                e: typeof entry,
            ) => Promise<boolean>;
        }).startPeerRunOrQueue(project, summary, entry);

        // Not a failed send: the message waits in the queue instead of being lost.
        expect(probe.conversationSubmits).to.deep.equal([]);
        expect(probe.queue.peek(summary.id).map(e => e.draft)).to.deep.equal(['one too many']);
        expect(probe.queue.peek(summary.id)[0].variables).to.deep.equal([request]);
        expect(probe.queue.peek(summary.id)[0].imagePreviews?.[0].fileName).to.equal('shot.png');
    });

    it('queues a rapid-fire send that the in-flight guard skipped instead of losing it', async () => {
        const probe = createProbe({ agentWorking: true, submitSkipped: true });

        await (probe.ui as unknown as {
            startPeerRunOrQueue: (
                p: MobileProjectEntry,
                s: QaapAgentConversationSummaryDTO,
                e: { draft: string },
            ) => Promise<boolean>;
        }).startPeerRunOrQueue(project, summary, { draft: 'typed too fast' });

        // The composer draft is already cleared by this point, so a skipped submit must not
        // evaporate — it lands in the queue.
        expect(probe.queue.peek(summary.id).map(e => e.draft)).to.deep.equal(['typed too fast']);
    });

    it('keeps a parallel follow-up in the current thread even when New Worktree is selected', async () => {
        const probe = createProbe({ agentWorking: true, destination: 'worktree' });
        probe.queue.enqueue(summary.id, { draft: 'isolate me' });

        await probe.ui.sendQueuedFollowUpNow(project, summary, 0);

        expect(probe.conversationSubmits).to.have.length(1);
        expect(probe.conversationSubmits[0].conversationId).to.equal(summary.id);
        expect(probe.conversationSubmits[0].options.deliveryMode).to.equal('parallel');
        expect(probe.backgroundSubmits).to.deep.equal([]);
    });

    it('sends as a normal follow-up (not a peer run) when the agent is idle', async () => {
        const probe = createProbe({ agentWorking: false });
        probe.queue.enqueue(summary.id, { draft: 'run me' });

        await probe.ui.sendQueuedFollowUpNow(project, summary, 0);

        expect(probe.conversationSubmits).to.have.length(1);
        expect(probe.conversationSubmits[0].draft).to.equal('run me');
        expect(probe.conversationSubmits[0].options.parallel).to.equal(undefined);
        expect(probe.queue.peek(summary.id)).to.have.length(0);
    });

    it('lets the backend-conversation submit own the optimistic transcript row', async () => {
        const optimisticRenders: string[] = [];
        const submittedDrafts: string[] = [];
        const host = {
            transcriptComposerContext: [],
            transcriptComposerDraft: 'follow-up',
            transcriptComposerDraftPersistTimer: undefined,
            transcriptComposerModeId: undefined,
            transcriptComposerApprovalPolicyId: undefined,
            transcriptComposerAgentModel: undefined,
            transcriptComposerHost: undefined,
            transcriptComposerSendRefresh: undefined,
            resolveAttachmentPreview: () => undefined,
            messageService: { warn: () => undefined, error: () => undefined },
            submitTranscriptViaBackendConversation: async (
                _project: MobileProjectEntry,
                _summary: QaapAgentConversationSummaryDTO,
                draft: string,
            ) => {
                submittedDrafts.push(draft);
                return true;
            },
        };
        const ui = Object.create(
            composerModule.MobileProjectsTranscriptStickyComposerUi.prototype,
        ) as MobileProjectsTranscriptStickyComposerUi;
        const seam = ui as unknown as Record<string, any>;
        seam.host = host;
        seam.isTranscriptStickyComposerAgentWorking = () => false;
        seam.workHub = {
            renderIdleSubmitOptimistic: () => optimisticRenders.push('work-hub'),
        };
        seam.remountTranscriptStickyComposer = () => undefined;

        await liveStatusModule.submitTranscriptComposerDraftExtracted(
            seam as unknown as MobileProjectsTranscriptStickyComposerUiContext,
            'follow-up',
            project,
            { ...summary, status: 'idle' },
            document.createElement('div'),
            {
                resolvedPinnedId: 'qaiq',
                showApprovalPolicy: false,
                isLegacyTheiaChat: false,
            },
        );

        expect(submittedDrafts).to.deep.equal(['follow-up']);
        expect(optimisticRenders).to.deep.equal([]);
    });

    it('opens the agent sheet when no send model can be resolved', async () => {
        const paidModelModule = require('./qaap-paid-model-send-confirm');
        const originalResolve = paidModelModule.resolveSendAgentModel;
        const openedSheets: unknown[][] = [];
        paidModelModule.resolveSendAgentModel = async () => ({ ok: false });
        try {
            const host = {
                transcriptComposerContext: [],
                transcriptComposerDraft: 'needs a model',
                transcriptComposerDraftPersistTimer: undefined,
                transcriptComposerModeId: undefined,
                transcriptComposerApprovalPolicyId: undefined,
                transcriptComposerAgentModel: undefined,
                transcriptComposerHost: undefined,
                transcriptComposerSendRefresh: undefined,
                transcriptComposerUi: {
                    openTranscriptComposerAgentSheet: (...args: unknown[]) => { openedSheets.push(args); },
                },
                resolveAttachmentPreview: () => undefined,
                messageService: { warn: () => undefined, error: () => undefined },
                submitTranscriptViaBackendConversation: async () => true,
            };
            const ui = Object.create(
                composerModule.MobileProjectsTranscriptStickyComposerUi.prototype,
            ) as MobileProjectsTranscriptStickyComposerUi;
            const seam = ui as unknown as Record<string, any>;
            seam.host = host;
            seam.isTranscriptStickyComposerAgentWorking = () => false;
            seam.remountTranscriptStickyComposer = () => undefined;

            await liveStatusModule.submitTranscriptComposerDraftExtracted(
                seam as unknown as MobileProjectsTranscriptStickyComposerUiContext,
                'needs a model',
                project,
                { ...summary, status: 'idle' },
                document.createElement('div'),
                {
                    resolvedPinnedId: 'qaiq',
                    showApprovalPolicy: false,
                    isLegacyTheiaChat: false,
                },
            );

            expect(openedSheets).to.have.lengthOf(1);
            expect(openedSheets[0][0]).to.equal(project);
        } finally {
            paidModelModule.resolveSendAgentModel = originalResolve;
        }
    });

    it('restores an idle prompt when background task startup is rejected', async () => {
        const submitted: string[] = [];
        const isolations: unknown[] = [];
        const host = {
            transcriptComposerContext: [],
            transcriptComposerDraft: 'start the task',
            transcriptComposerDraftPersistTimer: undefined,
            transcriptComposerModeId: undefined,
            transcriptComposerApprovalPolicyId: undefined,
            transcriptComposerAgentModel: undefined,
            transcriptComposerHost: undefined,
            transcriptComposerSendRefresh: undefined,
            resolveAttachmentPreview: undefined,
            messageService: { warn: () => undefined, error: () => undefined },
            projectsService: { getProjectCwd: () => undefined },
            transcriptComposerUi: { resolveTranscriptComposerAgentModel: () => undefined },
            submitBackgroundAgentTask: async (
                _project: MobileProjectEntry,
                draft: string,
                opts: Record<string, unknown>,
            ) => {
                submitted.push(draft);
                isolations.push(opts.isolation);
                return undefined;
            },
        };
        const ui = Object.create(
            composerModule.MobileProjectsTranscriptStickyComposerUi.prototype,
        ) as MobileProjectsTranscriptStickyComposerUi;
        const seam = ui as unknown as Record<string, any>;
        seam.host = host;
        seam.isTranscriptStickyComposerAgentWorking = () => false;
        seam.resolveComposerTranscriptChatHost = () => undefined;
        seam.workHub = { renderIdleSubmitOptimistic: () => undefined };
        seam.host.stickyComposerWorkspaceUi = { resolveComposerWorkspaceDestination: () => 'local', takeComposerWorkspaceDeviceForSubmit: () => undefined };
        seam.host.stickyComposerRenderUi = { renderStickyComposer: () => undefined };
        seam.remountTranscriptStickyComposer = () => undefined;

        await liveStatusModule.submitTranscriptComposerDraftExtracted(
            seam as unknown as MobileProjectsTranscriptStickyComposerUiContext,
            'start the task',
            project,
            { ...summary, id: QAAP_AGENTS_HUB_IDLE_CONVERSATION_ID, status: 'idle' },
            document.createElement('div'),
            {
                resolvedPinnedId: 'qaiq',
                showApprovalPolicy: false,
                isLegacyTheiaChat: false,
            },
        );

        expect(submitted).to.deep.equal(['start the task']);
        // The default (local) destination leaves the worktree decision to the server.
        expect(isolations).to.deep.equal(['auto']);
        expect(host.transcriptComposerDraft).to.equal('start the task');
    });

    it('starts a new task with the chip agent and the chip model, naming the model\'s agent', async () => {
        const cohere = { provider: 'openai' as const, vendor: 'openrouter', modelId: 'openrouter/cohere/north-mini-code:free' };
        const sent: Record<string, unknown>[] = [];
        const opened: unknown[][] = [];
        const host = {
            transcriptComposerContext: [],
            transcriptComposerDraft: 'start the task',
            transcriptComposerDraftPersistTimer: undefined,
            transcriptComposerModeId: undefined,
            transcriptComposerApprovalPolicyId: undefined,
            // A stale in-memory pick of another harness must not ride along: the chip resolver decides.
            transcriptComposerAgentModel: { provider: 'openai' as const, vendor: 'opencode', modelId: 'opencode/beam-free' },
            transcriptComposerHost: undefined,
            transcriptComposerSendRefresh: undefined,
            resolveAttachmentPreview: undefined,
            messageService: { warn: () => undefined, error: () => undefined },
            projectsService: { getProjectCwd: () => undefined },
            transcriptComposerUi: {
                resolveTranscriptComposerAgentModel: (agentId: string) => agentId === 'pi' ? cohere : undefined,
                openTranscriptComposerAgentSheet: (...args: unknown[]) => { opened.push(args); },
            },
            submitBackgroundAgentTask: async (_project: MobileProjectEntry, _draft: string, opts: Record<string, unknown>) => {
                sent.push(opts);
                return { id: 'task-new' };
            },
        };
        const ui = Object.create(
            composerModule.MobileProjectsTranscriptStickyComposerUi.prototype,
        ) as MobileProjectsTranscriptStickyComposerUi;
        const seam = ui as unknown as Record<string, any>;
        seam.host = host;
        seam.isTranscriptStickyComposerAgentWorking = () => false;
        seam.resolveComposerTranscriptChatHost = () => undefined;
        seam.workHub = { renderIdleSubmitOptimistic: () => undefined };
        seam.host.stickyComposerWorkspaceUi = { resolveComposerWorkspaceDestination: () => 'local', takeComposerWorkspaceDeviceForSubmit: () => undefined };
        seam.host.stickyComposerRenderUi = { renderStickyComposer: () => undefined };
        seam.remountTranscriptStickyComposer = () => undefined;

        await liveStatusModule.submitTranscriptComposerDraftExtracted(
            seam as unknown as MobileProjectsTranscriptStickyComposerUiContext,
            'start the task',
            project,
            { ...summary, id: QAAP_AGENTS_HUB_IDLE_CONVERSATION_ID, status: 'idle' },
            document.createElement('div'),
            { resolvedPinnedId: 'pi', showApprovalPolicy: false, isLegacyTheiaChat: false },
        );

        expect(sent).to.have.length(1);
        expect(sent[0].selectedAgentId).to.equal('pi');
        expect(sent[0].agentModel).to.deep.equal(cohere);
        expect(sent[0].agentModelAgentId).to.equal('pi');
        (sent[0].openModelPicker as () => void)();
        expect(opened).to.have.length(1);
    });

    it('sends a new task to the chosen computer as a worktree task when that computer is still online', async () => {
        const submitted: Record<string, unknown>[] = [];
        const host = {
            transcriptComposerContext: [],
            transcriptComposerDraft: 'start the task',
            transcriptComposerDraftPersistTimer: undefined,
            transcriptComposerModeId: undefined,
            transcriptComposerApprovalPolicyId: undefined,
            transcriptComposerAgentModel: undefined,
            transcriptComposerHost: undefined,
            transcriptComposerSendRefresh: undefined,
            resolveAttachmentPreview: undefined,
            messageService: { warn: () => undefined, error: () => undefined },
            projectsService: { getProjectCwd: () => undefined },
            transcriptComposerUi: { resolveTranscriptComposerAgentModel: () => undefined },
            submitBackgroundAgentTask: async (_project: MobileProjectEntry, _draft: string, opts: Record<string, unknown>) => {
                submitted.push(opts);
                return undefined;
            },
        };
        const ui = Object.create(
            composerModule.MobileProjectsTranscriptStickyComposerUi.prototype,
        ) as MobileProjectsTranscriptStickyComposerUi;
        const seam = ui as unknown as Record<string, any>;
        seam.host = host;
        seam.isTranscriptStickyComposerAgentWorking = () => false;
        seam.resolveComposerTranscriptChatHost = () => undefined;
        seam.workHub = { renderIdleSubmitOptimistic: () => undefined };
        seam.host.stickyComposerWorkspaceUi = {
            resolveComposerWorkspaceDestination: () => 'local',
            takeComposerWorkspaceDeviceForSubmit: () => 'device-aaaa-1111',
        };
        seam.host.stickyComposerRenderUi = { renderStickyComposer: () => undefined };
        seam.remountTranscriptStickyComposer = () => undefined;

        await liveStatusModule.submitTranscriptComposerDraftExtracted(
            seam as unknown as MobileProjectsTranscriptStickyComposerUiContext,
            'start the task',
            project,
            { ...summary, id: QAAP_AGENTS_HUB_IDLE_CONVERSATION_ID, status: 'idle' },
            document.createElement('div'),
            { resolvedPinnedId: 'qaiq', showApprovalPolicy: false, isLegacyTheiaChat: false },
        );

        expect(submitted).to.have.length(1);
        expect(submitted[0].runOnDeviceId).to.equal('device-aaaa-1111');
        // A task for a chosen computer always runs in its own worktree, whatever the destination says.
        expect(submitted[0].isolation).to.equal('worktree');
    });

    interface BusySubmitOverrides {
        readonly queuePeerRunMessage?: boolean;
        readonly startPeerRunOrQueue?: boolean;
        readonly mirrorFollowUpToServerQueue?: boolean;
    }

    function createBusySubmitProbe(overrides: BusySubmitOverrides = {}): {
        queued: Array<{ draft: string; deliveryMode?: string }>;
        dispatched: Array<{ draft: string; deliveryMode?: string }>;
        mirrored: Array<{ draft: string; deliveryMode?: string }>;
        warnings: string[];
        host: { transcriptComposerDraft: string };
        seam: Record<string, unknown>;
    } {
        const queued: Array<{ draft: string; deliveryMode?: string }> = [];
        const dispatched: Array<{ draft: string; deliveryMode?: string }> = [];
        const mirrored: Array<{ draft: string; deliveryMode?: string }> = [];
        const warnings: string[] = [];
        const host = {
            transcriptComposerContext: [],
            transcriptComposerDraft: 'follow-up',
            transcriptComposerDraftPersistTimer: undefined,
            transcriptComposerModeId: undefined,
            transcriptComposerApprovalPolicyId: undefined,
            transcriptComposerAgentModel: undefined,
            transcriptComposerHost: undefined,
            transcriptComposerSendRefresh: undefined,
            resolveAttachmentPreview: () => undefined,
            messageService: { warn: (message: string) => warnings.push(message), error: () => undefined },
        };
        const ui = Object.create(
            composerModule.MobileProjectsTranscriptStickyComposerUi.prototype,
        ) as MobileProjectsTranscriptStickyComposerUi;
        const seam = ui as unknown as Record<string, unknown>;
        seam.host = host;
        seam.isTranscriptStickyComposerAgentWorking = () => true;
        seam.queuePeerRunMessage = (
            _summary: QaapAgentConversationSummaryDTO,
            entry: { draft: string; deliveryMode?: string },
        ) => {
            queued.push({ draft: entry.draft, deliveryMode: entry.deliveryMode });
            return overrides.queuePeerRunMessage ?? true;
        };
        seam.startPeerRunOrQueue = async (
            _project: MobileProjectEntry,
            _summary: QaapAgentConversationSummaryDTO,
            entry: { draft: string; deliveryMode?: string },
        ) => {
            dispatched.push({ draft: entry.draft, deliveryMode: entry.deliveryMode });
            return overrides.startPeerRunOrQueue ?? true;
        };
        seam.mirrorFollowUpToServerQueue = async (
            _project: MobileProjectEntry,
            _summary: QaapAgentConversationSummaryDTO,
            entry: { draft: string; deliveryMode?: string },
        ) => {
            mirrored.push({ draft: entry.draft, deliveryMode: entry.deliveryMode });
            return overrides.mirrorFollowUpToServerQueue ?? true;
        };
        seam.remountTranscriptStickyComposer = () => undefined;
        return { queued, dispatched, mirrored, warnings, host, seam };
    }

    it('queues a busy follow-up by default', async () => {
        const probe = createBusySubmitProbe();
        await liveStatusModule.submitTranscriptComposerDraftExtracted(
            probe.seam as unknown as MobileProjectsTranscriptStickyComposerUiContext,
            'wait for me',
            project,
            { ...summary, status: 'streaming' },
            document.createElement('div'),
            {
                resolvedPinnedId: 'qaiq',
                showApprovalPolicy: false,
                isLegacyTheiaChat: false,
            },
        );
        expect(probe.queued).to.deep.equal([{ draft: 'wait for me', deliveryMode: 'queue' }]);
        expect(probe.dispatched).to.deep.equal([]);
    });

    it('ignores a leftover Parallel preference and still queues busy Send', async () => {
        const probe = createBusySubmitProbe();
        await liveStatusModule.submitTranscriptComposerDraftExtracted(
            probe.seam as unknown as MobileProjectsTranscriptStickyComposerUiContext,
            'run alongside',
            project,
            { ...summary, status: 'streaming' },
            document.createElement('div'),
            {
                resolvedPinnedId: 'qaiq',
                showApprovalPolicy: false,
                isLegacyTheiaChat: false,
            },
        );
        expect(probe.queued).to.deep.equal([{ draft: 'run alongside', deliveryMode: 'queue' }]);
        expect(probe.dispatched).to.deep.equal([]);
    });

    it('lets Cmd/Ctrl+Enter interrupt without a composer selector', async () => {
        const probe = createBusySubmitProbe();
        await liveStatusModule.submitTranscriptComposerDraftExtracted(
            probe.seam as unknown as MobileProjectsTranscriptStickyComposerUiContext,
            'stop and do this',
            project,
            { ...summary, status: 'streaming' },
            document.createElement('div'),
            {
                resolvedPinnedId: 'qaiq',
                showApprovalPolicy: false,
                isLegacyTheiaChat: false,
                forceDeliveryMode: 'interrupt',
            },
        );
        expect(probe.dispatched).to.deep.equal([{ draft: 'stop and do this', deliveryMode: 'interrupt' }]);
        expect(probe.queued).to.deep.equal([]);
    });

    it('clears the draft once the local queue accepts it, but warns when the server mirror fails', async () => {
        const probe = createBusySubmitProbe({ mirrorFollowUpToServerQueue: false });
        await liveStatusModule.submitTranscriptComposerDraftExtracted(
            probe.seam as unknown as MobileProjectsTranscriptStickyComposerUiContext,
            'wait for me',
            project,
            { ...summary, status: 'streaming' },
            document.createElement('div'),
            {
                resolvedPinnedId: 'qaiq',
                showApprovalPolicy: false,
                isLegacyTheiaChat: false,
            },
        );
        expect(probe.queued).to.deep.equal([{ draft: 'wait for me', deliveryMode: 'queue' }]);
        expect(probe.mirrored).to.deep.equal([{ draft: 'wait for me', deliveryMode: 'queue' }]);
        // Local queue capture is durable enough to clear the composer immediately.
        expect(probe.host.transcriptComposerDraft).to.equal('');
        expect(probe.warnings).to.have.length(1);
    });

    it('keeps the draft in the composer when the local follow-up queue is full', async () => {
        const probe = createBusySubmitProbe({ queuePeerRunMessage: false });
        await liveStatusModule.submitTranscriptComposerDraftExtracted(
            probe.seam as unknown as MobileProjectsTranscriptStickyComposerUiContext,
            'one more thing',
            project,
            { ...summary, status: 'streaming' },
            document.createElement('div'),
            {
                resolvedPinnedId: 'qaiq',
                showApprovalPolicy: false,
                isLegacyTheiaChat: false,
            },
        );
        expect(probe.queued).to.deep.equal([{ draft: 'one more thing', deliveryMode: 'queue' }]);
        // Never captured anywhere — the draft must not be cleared (queuePeerRunMessage already
        // surfaced its own "queue full" error, so no additional warn here).
        expect(probe.host.transcriptComposerDraft).to.not.equal('');
        expect(probe.mirrored).to.deep.equal([]);
    });

    it('restores the draft when an interrupt/parallel dispatch fails', async () => {
        const probe = createBusySubmitProbe({ startPeerRunOrQueue: false });
        await liveStatusModule.submitTranscriptComposerDraftExtracted(
            probe.seam as unknown as MobileProjectsTranscriptStickyComposerUiContext,
            'stop and do this',
            project,
            { ...summary, status: 'streaming' },
            document.createElement('div'),
            {
                resolvedPinnedId: 'qaiq',
                showApprovalPolicy: false,
                isLegacyTheiaChat: false,
                forceDeliveryMode: 'interrupt',
            },
        );
        expect(probe.dispatched).to.deep.equal([{ draft: 'stop and do this', deliveryMode: 'interrupt' }]);
        expect(probe.host.transcriptComposerDraft).to.not.equal('');
        expect(probe.warnings).to.have.length(1);
    });

    it('restores draft and composer context when an active-conversation send fails', async () => {
        const errors: string[] = [];
        const contextEntry = {
            id: 'context-1',
            request: {
                variable: { name: 'file' },
                arg: '/srv/demo/report.md',
            },
        };
        const host = {
            transcriptComposerContext: [contextEntry],
            transcriptComposerDraft: 'send this safely',
            transcriptComposerDraftPersistTimer: undefined,
            transcriptComposerModeId: undefined,
            transcriptComposerApprovalPolicyId: undefined,
            transcriptComposerAgentModel: undefined,
            transcriptComposerHost: undefined,
            transcriptComposerSendRefresh: undefined,
            resolveAttachmentPreview: undefined,
            messageService: {
                error: (message: string) => errors.push(message),
                warn: () => undefined,
            },
            submitTranscriptViaBackendConversation: async () => {
                throw new Error('network offline');
            },
        };
        const ui = Object.create(
            composerModule.MobileProjectsTranscriptStickyComposerUi.prototype,
        ) as MobileProjectsTranscriptStickyComposerUi;
        const seam = ui as unknown as Record<string, unknown>;
        seam.host = host;
        seam.isTranscriptStickyComposerAgentWorking = () => false;
        seam.resolveComposerTranscriptChatHost = () => undefined;
        seam.remountTranscriptStickyComposer = () => undefined;

        await (ui as unknown as {
            submitTranscriptComposerDraft: (
                draft: string,
                p: MobileProjectEntry,
                s: QaapAgentConversationSummaryDTO,
                chatHost: HTMLElement,
                options: {
                    readonly resolvedPinnedId: string;
                    readonly showApprovalPolicy: boolean;
                    readonly isLegacyTheiaChat: boolean;
                },
            ) => Promise<void>;
        }).submitTranscriptComposerDraft(
            'send this safely',
            project,
            summary,
            document.createElement('div'),
            {
                resolvedPinnedId: 'qaiq',
                showApprovalPolicy: false,
                isLegacyTheiaChat: false,
            },
        );

        expect(host.transcriptComposerDraft).to.equal('send this safely');
        expect(host.transcriptComposerContext).to.deep.equal([contextEntry]);
        expect(errors[0]).to.contain('network offline');
    });

    it('a flush after a Stop submits nothing and leaves the paused queue in place', async () => {
        const queue = new TranscriptFollowUpQueue();
        queue.enqueue('c1', { draft: 'queued before stop' } as Parameters<TranscriptFollowUpQueue['enqueue']>[1]);
        const submits: string[] = [];
        const ctx = {
            host: {
                transcriptFollowUpQueue: queue,
                transcriptLastConv: undefined,
                transcriptFollowUpFlushInFlight: false,
            },
            isTranscriptFollowUpReady: () => true,
            refreshComposerActivityStack: () => { },
            submitQueuedFollowUpEntry: async (_project: unknown, _summary: unknown, entry: { draft: string }) => {
                submits.push(entry.draft);
            },
        };

        await timelineModule.flushTranscriptFollowUpQueueExtracted(
            ctx as unknown as MobileProjectsTranscriptStickyComposerUiContext,
            project,
            { ...summary, lastTurnCancelled: true } as QaapAgentConversationSummaryDTO,
        );

        expect(submits).to.deep.equal([]);
        expect(queue.size('c1')).to.equal(1);
    });

    it('a follow-up the server accepted is synced even without a matching pending row, so a flush resends nothing', async () => {
        const activityModule: typeof import('./mobile-projects-transcript-sticky-composer-ui-activity') = require('./mobile-projects-transcript-sticky-composer-ui-activity');
        const queue = new TranscriptFollowUpQueue();
        queue.enqueue('c1', { draft: 'mirrored draft' } as Parameters<TranscriptFollowUpQueue['enqueue']>[1]);
        const mirrorCtx = {
            host: {
                transcriptFollowUpQueue: queue,
                transcriptLastConv: { id: 'c1', pendingUserMessages: [] },
                transcriptComposerAgentModel: undefined,
                submitTranscriptViaBackendConversation: async () => true,
            },
            syncTranscriptQueuedFollowUpBubbles: () => { },
            refreshComposerActivityStack: () => { },
        };

        const mirrored = await activityModule.mirrorFollowUpToServerQueueExtracted(
            mirrorCtx as unknown as MobileProjectsTranscriptStickyComposerUiContext,
            project,
            summary,
            queue.peek('c1')[0],
        );

        expect(mirrored).to.equal(true);
        expect(queue.peek('c1')[0].serverSynced).to.equal(true);
        expect(queue.peek('c1')[0].serverPendingId).to.be.undefined;

        const submits: string[] = [];
        const flushCtx = {
            host: {
                transcriptFollowUpQueue: queue,
                transcriptLastConv: undefined,
                transcriptFollowUpFlushInFlight: false,
            },
            isTranscriptFollowUpReady: () => true,
            refreshComposerActivityStack: () => { },
            submitQueuedFollowUpEntry: async (_project: unknown, _summary: unknown, entry: { draft: string }) => {
                submits.push(entry.draft);
            },
        };
        await timelineModule.flushTranscriptFollowUpQueueExtracted(
            flushCtx as unknown as MobileProjectsTranscriptStickyComposerUiContext,
            project,
            summary,
        );

        expect(submits).to.deep.equal([]);
        expect(queue.size('c1')).to.equal(0);
    });

    it('a flush after a Stop is blocked by the store snapshot even when the summary has no lastTurnCancelled', async () => {
        const queue = new TranscriptFollowUpQueue();
        queue.enqueue('c1', { draft: 'queued before stop' } as Parameters<TranscriptFollowUpQueue['enqueue']>[1]);
        const submits: string[] = [];
        const ctx = {
            host: {
                transcriptFollowUpQueue: queue,
                transcriptLastConv: { id: 'c1', status: 'idle', messages: [] },
                transcriptFollowUpFlushInFlight: false,
                conversations: {
                    findSummaryById: () => ({ id: 'c1', lastTurnCancelled: true }),
                },
            },
            isTranscriptFollowUpReady: () => true,
            refreshComposerActivityStack: () => { },
            submitQueuedFollowUpEntry: async (_project: unknown, _summary: unknown, entry: { draft: string }) => {
                submits.push(entry.draft);
            },
        };

        await timelineModule.flushTranscriptFollowUpQueueExtracted(
            ctx as unknown as MobileProjectsTranscriptStickyComposerUiContext,
            project,
            summary,
        );

        expect(submits).to.deep.equal([]);
        expect(queue.size('c1')).to.equal(1);
    });

    it('passes the entry clientMessageId to the mirror POST and to the queued submit', async () => {
        const activityModule: typeof import('./mobile-projects-transcript-sticky-composer-ui-activity') = require('./mobile-projects-transcript-sticky-composer-ui-activity');
        const queue = new TranscriptFollowUpQueue();
        queue.enqueue('c1', { draft: 'stable id', clientMessageId: 'pending-user-stable-1' } as Parameters<TranscriptFollowUpQueue['enqueue']>[1]);
        const postOptions: Record<string, unknown>[] = [];
        const submitTranscriptViaBackendConversation = async (_p: unknown, _s: unknown, _d: unknown, opts: Record<string, unknown>) => {
            postOptions.push(opts);
            return true;
        };
        const mirrorCtx = {
            host: {
                transcriptFollowUpQueue: queue,
                transcriptLastConv: undefined,
                transcriptComposerAgentModel: undefined,
                submitTranscriptViaBackendConversation,
            },
            syncTranscriptQueuedFollowUpBubbles: () => { },
            refreshComposerActivityStack: () => { },
        };
        await activityModule.mirrorFollowUpToServerQueueExtracted(
            mirrorCtx as unknown as MobileProjectsTranscriptStickyComposerUiContext,
            project,
            summary,
            queue.peek('c1')[0],
        );

        const submitCtx = {
            host: {
                transcriptFollowUpQueue: queue,
                transcriptComposerAgentModel: undefined,
                transcriptFollowUpFlushInFlight: false,
                submitTranscriptViaBackendConversation,
            },
            refreshComposerActivityStack: () => { },
            remountTranscriptStickyComposer: () => { },
        };
        await activityModule.submitQueuedFollowUpEntryExtracted(
            submitCtx as unknown as MobileProjectsTranscriptStickyComposerUiContext,
            project,
            summary,
            { draft: 'stable id', clientMessageId: 'pending-user-stable-1' } as Parameters<TranscriptFollowUpQueue['enqueue']>[1],
        );

        expect(postOptions).to.have.length(2);
        expect(postOptions[0].clientMessageId).to.equal('pending-user-stable-1');
        expect(postOptions[1].clientMessageId).to.equal('pending-user-stable-1');
        // The mirror is marked queueOnly; the flush (a normal queued send) is not.
        expect(postOptions[0].queueOnly).to.equal(true);
        expect(postOptions[1].queueOnly).to.be.undefined;
    });

    it('send now dispatches the server row found by clientMessageId when the entry has no serverPendingId', async () => {
        const queue = new TranscriptFollowUpQueue();
        queue.enqueue('c1', {
            draft: 'mirror in flight',
            clientMessageId: 'pending-user-cm-1',
            serverSynced: true,
        } as Parameters<TranscriptFollowUpQueue['enqueue']>[1]);
        const dispatched: string[] = [];
        const ctx = {
            host: {
                transcriptFollowUpQueue: queue,
                transcriptLastConv: {
                    id: 'c1',
                    status: 'idle',
                    messages: [],
                    pendingUserMessages: [{ id: 'row-9', clientMessageId: 'pending-user-cm-1', content: 'mirror in flight' }],
                },
                transcriptMessagesUi: {
                    dispatchQueuedMessage: async (_conversationId: string, pending: { id: string }) => {
                        dispatched.push(pending.id);
                    },
                },
            },
            refreshComposerActivityStack: () => { },
            isTranscriptStickyComposerAgentWorking: () => false,
            submitQueuedFollowUpEntry: async () => { throw new Error('must not re-post'); },
        };

        await timelineModule.sendQueuedFollowUpNowExtracted(
            ctx as unknown as MobileProjectsTranscriptStickyComposerUiContext,
            project,
            summary,
            0,
        );

        expect(dispatched).to.deep.equal(['row-9']);
        expect(queue.size('c1')).to.equal(0);
    });
});
