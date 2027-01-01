// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import URI from '@theia/core/lib/common/uri';
import { MessageService } from '@theia/core/lib/common/message-service';
import type { QaapPublishCommittedWork } from '@theia/qaap-diff-review/lib/browser/qaap-git-push-pull-request';
import type { QaapGitPrReadiness } from '@theia/qaap-shared-core/lib/common/qaap-git-review';
import type { CommandRegistry } from '@theia/core/lib/common/command';
import type { QuickInputService } from '@theia/core/lib/common/quick-pick-service';
import { ChatAgentService } from '@theia/ai-chat/lib/common/chat-agent-service';
import { ChatModel } from '@theia/ai-chat';
import { Disposable } from '@theia/core/lib/common/disposable';
import {
    type QaapAgentConversationDTO,
    type QaapAgentConversationSummaryDTO,
    type QaapMessageDeliveryMode,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import type { QaapGitCommitActionFacts } from '@theia/qaap-shared-core/lib/common/qaap-git-commit-action-record';
import { type ComposerGitActionDisplayMetadata } from '@theia/qaap-shared-core/lib/common/qaap-composer-git-action-display';
import {
    type QaapAgentTaskAgentOption,
    type QaapCreateAgentTaskQaiqModel,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-task-client';
import { getQaapDefaultAgentId } from '@theia/qaap-shared-core/lib/common/qaap-default-agent-id';
import {
    collectDeliveredUserMessageIds,
    keepComputerQueueOnly,
    mergePendingUserMessagesWithLocalQueue,
    resolveQueuedFollowUpBaseConversation,
} from '@theia/qaap-shared-core/lib/common/qaap-pending-user-messages-merge';
import type { MobileComposerAttachHandlers } from './qaap-mobile-composer-device-attach';
import {
    extractConversationComposerPrefs,
} from '../common/qaap-conversation-composer-state';
import {
    type QaapAgentApprovalPolicyId,
} from '@theia/qaap-shared-core/lib/common/qaap-sticky-composer-approval-policy';
import {
    type QaapAgentToolApprovalRules,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-tool-approval-rules';
import {
    TranscriptFollowUpQueue,
    type TranscriptFollowUpEntry,
} from '@theia/qaap-transcript-overlay/lib/common/qaap-transcript-follow-up-queue';
import {
    type StickyComposerContextEntry,
} from '@theia/qaap-shared-core/lib/common/qaap-composer-context-entry';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import type { ComposerTranscriptSurfacesApi } from './qaap-composer-host-contracts';
import type { QaapDiffReviewWidget } from '@theia/qaap-diff-review/lib/browser/qaap-diff-review-widget';
import type { ChatSessionActivityApi } from '@theia/qaap-shared-core/lib/browser/mobile-projects-conversation-index-ui';
import type { MobileProjectsTranscriptVerifyHost } from '@theia/qaap-transcript/lib/browser/mobile-projects-transcript-verify-ui';
import type { MobileProjectsConversations } from '@theia/qaap-shared-core/lib/browser/mobile-projects-conversations';
import type { MobileProjectsService } from '@theia/qaap-shared-core/lib/browser/mobile-projects-service';
import type { MobileProjectsTranscriptComposerUi } from './mobile-projects-transcript-composer-ui';
import type { WorkHubTranscriptBridge } from '@theia/qaap-transcript-overlay/lib/browser/work-hub-transcript-bridge';
import {
    type QaapGitChangedFile,
    type QaapGitCommitWorkflowAction,
} from '@theia/qaap-shared-core/lib/common/qaap-git-review';
import { type StickyComposerActivityStackOptions } from './qaap-sticky-composer-activity-stack';
import { syncTranscriptQueuedBubbles } from '@theia/qaap-transcript-overlay/lib/browser/qaap-transcript-queued-bubbles';
import {
    mapGitChangedFileToComposerView as mapGitChangedFileToComposerViewHelper,
    isComposerBackgroundWorkAllowed as isComposerBackgroundWorkAllowedHelper,
} from './mobile-projects-transcript-sticky-composer-helpers';
// Re-export public API functions from the helpers module.
export { mergeFailedComposerDraft, isIdleComposerFocusStealable } from './mobile-projects-transcript-sticky-composer-helpers';
import type { QaapProjectBootstrapService } from '@theia/qaap-shared-core/lib/browser/qaap-project-bootstrap-service';
import {
    type ComposerPreviewRuntime,
} from './qaap-composer-preview-action';
import type { StickyComposerPushCreatePrState } from './qaap-sticky-composer-push-create-pr';
import { applyTranscriptComposerPrefsExtracted, applyTranscriptComposerPrefsFromConversationExtracted, ensureTranscriptComposerPrefsForMountExtracted, flushTranscriptComposerDraftExtracted, flushTranscriptComposerPrefsExtracted, hydrateTranscriptComposerPrefsExtracted, isTranscriptStickyComposerAgentWorkingExtracted, mirrorFollowUpToServerQueueExtracted, mountTranscriptStickyComposerExtracted, persistTranscriptComposerPrefsExtracted, queuePeerRunMessageExtracted, resetToProjectComposerDefaultsExtracted, schedulePersistTranscriptComposerDraftExtracted, schedulePersistTranscriptComposerPrefsExtracted, startPeerRunOrQueueExtracted, stopOpenComposerAgentLikeComposerStopExtracted, submitQueuedFollowUpEntryExtracted } from './mobile-projects-transcript-sticky-composer-ui-activity';
import { remountTranscriptStickyComposerExtracted, submitTranscriptComposerDraftExtracted } from './mobile-projects-transcript-sticky-composer-ui-live-status';
import { clearComposerPreviewHealthTimerExtracted, enqueueTranscriptFollowUpExtracted, fetchWorkspaceChangedFilesExtracted, hasComposerAgentActivityExtracted, hasComposerCommittableChangesFromGitExtracted, hasComposerFileActivityExtracted, onTranscriptComposerAttachExtracted, openComposerPreviewExtracted, resolveChangedFilesStatsExtracted, resolveComposerActivityFilesForStackExtracted, resolveComposerPreviewRuntimeExtracted, resolveComposerUploadTargetDirExtracted, resolveComposerWorkspaceRootExtracted, resolveTranscriptContextUsageTargetExtracted, resolveTranscriptTheiaChatModelExtracted, resumeComposerPreviewProbeWhenVisibleExtracted, runComposerPreviewHealthCheckExtracted, scheduleComposerPreviewHealthCheckExtracted, scheduleIdleComposerFocusRetentionExtracted, shouldRefetchComposerGitSnapshotExtracted, syncComposerPreviewAvailabilityExtracted, syncTranscriptComposerQuickActionsVisibilityExtracted } from './mobile-projects-transcript-sticky-composer-ui-render';
import type { TaskPullRequestConsentAction } from './qaap-task-pr-consent';
import { buildGitActionMetadataExtracted, buildTranscriptComposerActivityOptionsExtracted, reconcileComposerPublishReadinessExtracted, refreshComposerPushCreatePrStateIfNeededExtracted, resolveLatestComposerProject, resolvePublishCommittedWorkExtracted, launchComposerDevPreviewExtracted, refreshComposerActivityGitFilesIfNeededExtracted, runComposerCommitActionExtracted, runComposerGitFileActionExtracted, syncComposerGitSnapshotExtracted, undoAllComposerChangedFilesExtracted } from './mobile-projects-transcript-sticky-composer-ui-streaming';
import { resolveTranscriptTaskPrConsentExtracted, type ComposerGitActionRecordOptions, bindTranscriptTaskPrConsentLiveExtracted, releaseLocalQueueOfRemoteTaskExtracted, syncTranscriptCloudHandoffExtracted } from './mobile-projects-transcript-sticky-composer-ui-timeline';
import { appendRunningGitActionToTranscriptExtracted, applyGitActionTranscriptConversationExtracted, buildComposerActivityFingerprintExtracted, dispatchQueuedFollowUpInParallelExtracted, flushTranscriptFollowUpQueueExtracted, interruptQueuedFollowUpExtracted, isTranscriptFollowUpReadyExtracted, markPendingGitActionFailedExtracted, recordComposerGitActionInTranscriptExtracted, refreshComposerActivityStackExtracted, refreshTranscriptComposerActivityIfNeededExtracted, handleTranscriptQueuedMessageActionExtracted, sendQueuedFollowUpNowExtracted, syncComposerActivityFingerprintExtracted } from './mobile-projects-transcript-sticky-composer-ui-timeline';
import { mountTranscriptStickyComposerAsyncExtracted } from './mobile-projects-transcript-sticky-composer-ui-tool-pills';
import type { StickyComposerChangedFileView, TranscriptTurnResultState } from '@theia/qaap-transcript/lib/browser/qaap-transcript-host-contracts';
import {
    createTurnResultPullRequestExtracted,
    focusTurnResultComposerExtracted,
    openTurnResultPreviewExtracted,
    resolveTurnResultStateExtracted,
    runTurnResultPreviewExtracted,
} from './mobile-projects-transcript-turn-result-ui';

export const COMPOSER_PREVIEW_HEALTH_INTERVAL_MS = 5_000;

/** Preserve both a failed send and anything the user typed while it was in flight. */
/** Panel surface for transcript sticky composer mount, prefs persistence, and follow-up queue. */
export interface MobileProjectsTranscriptStickyComposerHost {
    /** Opens the harness sign-in terminal; used by the send-blocked sign-in warning. */
    openAgentSignInTerminal?(agentId?: string): void | Promise<void>;
    /** Resolves when the frontend app reached 'ready' (immediately if unwired). */
    whenFrontendReady?(): Promise<void>;
    /** Fresh resolution of the Agents Hub shell's project/summary (see submit-time re-resolution). */
    resolveAgentsHubShellProject?(): MobileProjectEntry | undefined;
    resolveAgentsHubShellSummary?(project: MobileProjectEntry): QaapAgentConversationSummaryDTO;
    transcriptComposerHost: HTMLElement | undefined;
    transcriptComposerMountKey: string | undefined;
    transcriptComposerProject: MobileProjectEntry | undefined;
    transcriptComposerSummary: QaapAgentConversationSummaryDTO | undefined;
    transcriptComposerContext: StickyComposerContextEntry[];
    transcriptComposerChangedFilesExpandedById: Map<string, boolean>;
    transcriptComposerDraft: string;
    transcriptComposerSendRefresh: (() => void) | undefined;
    stickyComposerContextUsageDispose: Disposable;
    transcriptComposerModeId: string | undefined;
    transcriptComposerApprovalPolicyId: QaapAgentApprovalPolicyId | undefined;
    transcriptComposerToolApprovalRules: QaapAgentToolApprovalRules | undefined;
    transcriptComposerPinnedAgentId: string | undefined;
    transcriptComposerAgentModel: import('@theia/qaap-shared-core/lib/common/qaap-agent-task-client').QaapCreateAgentTaskQaiqModel | undefined;
    transcriptComposerPrefsConvId: string | undefined;
    transcriptComposerDraftPersistTimer: number | undefined;
    transcriptComposerPrefsPersistTimer: number | undefined;
    transcriptLastConv: QaapAgentConversationDTO | undefined;
    transcriptLastStreamProgressAt: number | undefined;
    transcriptOpenProject: MobileProjectEntry | undefined;
    transcriptOpenSummary: QaapAgentConversationSummaryDTO | undefined;
    transcriptChatHost: HTMLElement | undefined;
    transcriptComposerBackendAgents: QaapAgentTaskAgentOption[];
    readonly stickyComposerBackendAgents?: QaapAgentTaskAgentOption[];
    agentsHubShellActive: boolean;
    transcriptFollowUpFlushInFlight: boolean;
    transcriptFollowUpQueue: TranscriptFollowUpQueue;
    transcriptTheiaSessionByConversationId: ReadonlyMap<string, string>;
    projectsService: MobileProjectsService;
    /** Removes a project through the Work Hub's confirmed remove flow (the missing-folder banner's "Remove from list"). */
    removeTranscriptProject?(project: MobileProjectEntry): void | Promise<void>;
    projectBootstrap?: QaapProjectBootstrapService;
    chatAgentService?: ChatAgentService;
    chatService?: import('@theia/ai-chat').ChatService;
    messageService?: MessageService;
    /** Quick input for the commit split-button branch-name prompt (and message fallback). */
    quickInputService?: QuickInputService;
    /** Generates commit messages automatically from the diff (Cursor-agents style). */
    commitMessageAi?: import('@theia/qaap-diff-review/lib/browser/qaap-commit-message-ai').QaapCommitMessageAi;
    /** Rewrites composer drafts via the selected language model. */
    composerPromptImprover?: import('./qaap-composer-prompt-improver').QaapComposerPromptImprover;
    /** Desktop ↔ cloud handoff (banner, read-only composer, new task in the cloud); unavailable off the desktop app. */
    cloudHandoff?: import('@theia/qaap-shared-core/lib/browser/qaap-cloud-handoff-service').QaapCloudHandoffService;
    /** Command registry for opening the Create-PR flow after a commit. */
    commands?: CommandRegistry;
    conversations?: MobileProjectsConversations;
    getComposerVariables?: unknown;
    getComposerSkills?: () => readonly { readonly name: string; readonly description?: string }[];
    getComposerSlashCommands?: (agentId?: string) => readonly import('@theia/ai-core').PromptFragment[];
    pickContextVariable?: (
        anchor: HTMLElement,
        handlers: MobileComposerAttachHandlers,
    ) => Promise<import('@theia/ai-core').AIVariableResolutionRequest[]>;
    resolveAttachmentPreview?: (
        item: import('@theia/ai-core').AIVariableResolutionRequest,
    ) => Promise<string | undefined>;
    transcriptComposerUi: MobileProjectsTranscriptComposerUi;

    onCancelConversation(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO): void;
    submitBackgroundAgentTask(
        project: MobileProjectEntry,
        draft: string,
        options: Record<string, unknown>,
    ): Promise<QaapAgentConversationSummaryDTO | undefined>;
    submitTranscriptViaBackendConversation(
        project: MobileProjectEntry,
        summary: QaapAgentConversationSummaryDTO,
        draft: string,
        options: Record<string, unknown>,
    ): Promise<boolean>;
    resolveActiveTranscriptChatHost(): HTMLElement | undefined;
    stickyComposerColumnUi: import('./mobile-projects-sticky-composer-column-ui').MobileProjectsStickyComposerColumnUi;
    stickyComposerWorkspaceUi: import('./mobile-projects-sticky-composer-workspace-ui').MobileProjectsStickyComposerWorkspaceUi;
    stickyComposerContextUi: import('./mobile-projects-sticky-composer-context-ui').MobileProjectsStickyComposerContextUi;
    stickyComposerRenderUi: import('./mobile-projects-sticky-composer-render-ui').MobileProjectsStickyComposerRenderUi;
    stickyComposerSheetsUi: import('./mobile-projects-sticky-composer-sheets-ui').MobileProjectsStickyComposerSheetsUi;
    composerHeaderUi: import('./mobile-projects-composer-header-ui').MobileProjectsComposerHeaderUi;
    updateWorkingPillChrome(): void;
    conversationIndexUi: import('@theia/qaap-shared-core/lib/browser/mobile-projects-conversation-index-ui').MobileProjectsConversationIndexUi;
    chatServiceSummariesUi: ChatSessionActivityApi;
    transcriptMessagesUi: import('@theia/qaap-transcript/lib/browser/mobile-projects-transcript-messages-ui').MobileProjectsTranscriptMessagesUi;
    handleComposerContextItemRemoved(entry: StickyComposerContextEntry): void;
    executionSurfaceTabsUi: import('@theia/qaap-transcript/lib/browser/qaap-transcript-host-contracts').TranscriptExecutionSurfaceTabsApi;
    transcriptLiveUi: import('@theia/qaap-transcript/lib/browser/mobile-projects-transcript-live-ui').MobileProjectsTranscriptLiveUi;
    beginTranscriptDevPreviewRequest(
        project: MobileProjectEntry,
        summary: QaapAgentConversationSummaryDTO,
    ): void;
    requestTranscriptPreview?(
        project: MobileProjectEntry,
        summary: QaapAgentConversationSummaryDTO,
        options?: {
            readonly revealPreviewTab?: boolean;
            readonly allowAgentFallback?: boolean;
        },
    ): Promise<void>;
    transcriptLastFingerprint: string | undefined;
    transcriptSurfacesUi: ComposerTranscriptSurfacesApi;
    projects: MobileProjectEntry[];
    preparedCwdByProjectId: Map<string, string>;
    transcriptPreviewRequestRunning: boolean;
    transcriptPreviewRequestPending: boolean;
    transcriptPreviewSuppressedByUser: boolean;
    diffReviewWidget: QaapDiffReviewWidget | undefined;
    verifyChecksLoading: boolean;
    verifyRunning: boolean;
    verifyResults: MobileProjectsTranscriptVerifyHost['verifyResults'];
}

/** Transcript overlay sticky composer: mount, prefs, follow-up queue, and submit wiring. */
export class MobileProjectsTranscriptStickyComposerUi {
    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public lastComposerActivityFingerprint = '';
    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public lastComposerChangesPillFingerprint = '';
    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public readonly composerActivityGitFilesByConversationId = new Map<string, StickyComposerChangedFileView[]>();
    /** Conversations whose changes were resolved while the git snapshot was absent or clean. */
    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public readonly composerChangesResolvedByConversationId = new Set<string>();
    /**
     * Conversations whose working tree is clean (nothing to commit) — the Commit button stays
     * hidden across a momentary snapshot gap until fresh changes appear.
     */
    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public readonly composerCleanTreeByConversationId = new Set<string>();
    /** Per-conversation "Push & create PR" state read from the backend `/changes` response (cached, not polled). */
    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public readonly composerPushCreatePrStateByConversationId = new Map<string, StickyComposerPushCreatePrState>();
    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public readonly composerPushCreatePrRequestsInFlight = new Set<string>();
    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public composerChangedFilesBulkBusy = false;
    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public composerCommitBusy = false;
    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    /** `candidate` is the runtime candidate the probe verified (a port probe answers with the identity URL). */
    public verifiedComposerPreview: { readonly projectId: string; readonly url: string; readonly candidate?: string; readonly verifiedAt?: number } | undefined;
    /** @internal When the agent turn currently in progress was first observed working (ms epoch). */
    public composerAgentWorkingSince: number | undefined;
    /** @internal When the last observed agent turn stopped working (ms epoch); cleared while one runs. */
    public composerAgentTurnEndedAt: number | undefined;
    /**
     * @internal "View Preview" needs a verification taken at/after this time (ms epoch): the running
     * turn's start, or the end of a cancelled/failed turn whose earlier verification may be stale.
     */
    public composerPreviewFreshAfter: number | undefined;
    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public composerPreviewProbeInFlight: Promise<void> | undefined;
    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public composerPreviewLastCheckedAt = 0;
    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public composerPreviewHealthTimer: number | undefined;
    /** Candidate the failure backoff below belongs to; a new candidate resets it. */
    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public composerPreviewProbeCandidate: string | undefined;
    /** Consecutive not-ready probes of {@link composerPreviewProbeCandidate}. */
    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public composerPreviewProbeFailures = 0;
    /** No probe before this epoch-ms (exponential backoff after failures). */
    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public composerPreviewNextProbeAt = 0;
    /** Pending one-shot `visibilitychange` listener that resumes probing when the tab is shown. */
    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public composerPreviewVisibilityDispose: (() => void) | undefined;
    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public pendingGitActionMessageId: string | undefined;

    /** Tracks whether the Agents Hub idle (pre-conversation) composer is currently mounted, to drive autofocus-on-ready. */
    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public agentsHubIdleComposerMounted = false;

    /** Disposer for the idle-composer focus-retention watchers (see mount). */
    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public idleComposerFocusRetentionDispose: (() => void) | undefined;

    /** Autofocus is only attempted during the boot window after construction. */
    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public readonly idleComposerAutofocusDeadline = Date.now() + 20_000;

    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public clearIdleComposerFocusRetention(): void {
        this.idleComposerFocusRetentionDispose?.();
        this.idleComposerFocusRetentionDispose = undefined;
    }

    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public scheduleIdleComposerFocusRetention(textarea: HTMLTextAreaElement): void {
        scheduleIdleComposerFocusRetentionExtracted(this, textarea);
    }

    constructor(
        /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
        public readonly host: MobileProjectsTranscriptStickyComposerHost,
        /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
        public readonly workHub: WorkHubTranscriptBridge,
    ) { }

    /**
     * Handles Send now / Edit / Remove on a queued row of the transcript: this composer owns the local
     * queue those rows paint. The transcript overlay controller wires it once both parts exist.
     */
    public handleQueuedMessageAction(...args: Parameters<typeof handleTranscriptQueuedMessageActionExtracted> extends [unknown, ...infer Rest] ? Rest : never): ReturnType<typeof handleTranscriptQueuedMessageActionExtracted> {
        return handleTranscriptQueuedMessageActionExtracted(this, ...args);
    }

    /** Preserve the agent already selected for this project when its New agent action is used. */
    public resolvePinnedAgentIdForProject(project: MobileProjectEntry): string | undefined {
        return this.host.transcriptComposerProject?.id === project.id
            ? this.host.transcriptComposerPinnedAgentId
            : undefined;
    }

    /** Preserve the active conversation's model for this project when its New task action is used. */
    public resolvePinnedAgentModelForProject(project: MobileProjectEntry): QaapCreateAgentTaskQaiqModel | undefined {
        return this.host.transcriptComposerProject?.id === project.id
            ? this.host.transcriptComposerAgentModel
            : undefined;
    }

    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public isComposerBackgroundWorkAllowed(): boolean {
        return isComposerBackgroundWorkAllowedHelper();
    }

    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public resolveComposerPreviewRuntime(project: MobileProjectEntry): ComposerPreviewRuntime {
        return resolveComposerPreviewRuntimeExtracted(this, project);
    }

    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public clearComposerPreviewHealthTimer(): void {
        clearComposerPreviewHealthTimerExtracted(this);
    }

    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public scheduleComposerPreviewHealthCheck(projectId: string, delayMs?: number): void {
        scheduleComposerPreviewHealthCheckExtracted(this, projectId, delayMs);
    }

    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public runComposerPreviewHealthCheck(projectId: string): void {
        runComposerPreviewHealthCheckExtracted(this, projectId);
    }

    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public resumeComposerPreviewProbeWhenVisible(projectId: string): void {
        resumeComposerPreviewProbeWhenVisibleExtracted(this, projectId);
    }

    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public syncComposerPreviewAvailability(project: MobileProjectEntry, candidate: string | undefined): void {
        syncComposerPreviewAvailabilityExtracted(this, project, candidate);
    }

    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public async openComposerPreview(projectId: string): Promise<void> {
        return openComposerPreviewExtracted(this, projectId);
    }

    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public peekTranscriptComposerChangedFilesExpanded(summaryId: string): boolean {
        return this.host.transcriptComposerChangedFilesExpandedById.get(summaryId) ?? true;
    }

    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public setTranscriptComposerChangedFilesExpanded(summaryId: string, expanded: boolean): void {
        this.host.transcriptComposerChangedFilesExpandedById.set(summaryId, expanded);
    }

    /** Prefer the live inline/overlay host — mount-time chatHost can go stale after renderList(). */
    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public resolveComposerTranscriptChatHost(fallback?: HTMLElement): HTMLElement | undefined {
        const active = this.host.resolveActiveTranscriptChatHost();
        if (active?.isConnected) {
            return active;
        }
        return fallback?.isConnected ? fallback : undefined;
    }

    syncTranscriptComposerQuickActionsVisibility(host: HTMLElement, summary: QaapAgentConversationSummaryDTO,): void {
        syncTranscriptComposerQuickActionsVisibilityExtracted(this, host, summary);
    }

    async onTranscriptComposerAttach(project: MobileProjectEntry, anchor: HTMLElement,): Promise<void> {
        return onTranscriptComposerAttachExtracted(this, project, anchor);
    }

    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public resolveComposerUploadTargetDir(project: MobileProjectEntry): URI | undefined {
        return resolveComposerUploadTargetDirExtracted(this, project);
    }

    resolveTranscriptContextUsageTarget(summary: QaapAgentConversationSummaryDTO,): {
        readonly summary?: QaapAgentConversationSummaryDTO;
        readonly chatModel?: ChatModel;
        readonly full?: QaapAgentConversationDTO;
    } {
        return resolveTranscriptContextUsageTargetExtracted(this, summary);
    }

    resolveTranscriptTheiaChatModel(summary: QaapAgentConversationSummaryDTO): ChatModel | undefined {
        return resolveTranscriptTheiaChatModelExtracted(this, summary);
    }

    enqueueTranscriptFollowUp(conversationId: string, entry: TranscriptFollowUpEntry,): boolean {
        return enqueueTranscriptFollowUpExtracted(this, conversationId, entry);
    }

    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public resolveComposerActivityFilesForStack(_project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO, conv: QaapAgentConversationDTO | undefined,): {
        readonly files: StickyComposerChangedFileView[];
        readonly stats?: { readonly added: number; readonly removed: number };
        readonly statsScope?: 'turn' | 'task';
        readonly statsBaselineCommit?: string;
    } {
        return resolveComposerActivityFilesForStackExtracted(this, _project, summary, conv);
    }

    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public hasComposerFileActivity(conv: QaapAgentConversationDTO | undefined): boolean {
        return hasComposerFileActivityExtracted(this, conv);
    }

    /**
     * A premature empty git snapshot during streaming must not permanently latch the tree as
     * clean — that hides the Changes / Commit row even after the agent finishes editing.
     */
    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public clearStaleComposerGitLatches(summaryId: string): void {
        this.composerCleanTreeByConversationId.delete(summaryId);
        this.composerChangesResolvedByConversationId.delete(summaryId);
    }

    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public shouldRefetchComposerGitSnapshot(summaryId: string, conv: QaapAgentConversationDTO | undefined,): boolean {
        return shouldRefetchComposerGitSnapshotExtracted(this, summaryId, conv);
    }

    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public hasComposerCommittableChangesFromGit(summary: QaapAgentConversationSummaryDTO): boolean {
        return hasComposerCommittableChangesFromGitExtracted(this, summary);
    }

    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public hasComposerAgentActivity(activityFiles: { readonly files: readonly StickyComposerChangedFileView[]; readonly stats?: { readonly added: number; readonly removed: number }; }): boolean {
        return hasComposerAgentActivityExtracted(this, activityFiles);
    }

    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public resolveChangedFilesStats(files: readonly StickyComposerChangedFileView[], fallback?: { readonly added: number; readonly removed: number },): { readonly added: number; readonly removed: number } | undefined {
        return resolveChangedFilesStatsExtracted(this, files, fallback);
    }

    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public resolveComposerWorkspaceRoot(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO,): string | undefined {
        return resolveComposerWorkspaceRootExtracted(this, project, summary);
    }

    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public async fetchWorkspaceChangedFiles(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO,): Promise<StickyComposerChangedFileView[]> {
        return fetchWorkspaceChangedFilesExtracted(this, project, summary);
    }

    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public async runComposerGitFileAction(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO, endpoint: 'stage' | 'discard', files: readonly StickyComposerChangedFileView[],): Promise<void> {
        return runComposerGitFileActionExtracted(this, project, summary, endpoint, files);
    }

    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public async syncComposerGitSnapshot(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO,): Promise<StickyComposerChangedFileView[]> {
        return syncComposerGitSnapshotExtracted(this, project, summary);
    }

    /** Cached git changes for a conversation (used by Files Changed rows when tool diffs are missing). */
    peekComposerGitChangedFiles(conversationId: string): readonly StickyComposerChangedFileView[] | undefined {
        return this.composerActivityGitFilesByConversationId.get(conversationId);
    }

    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public async undoAllComposerChangedFiles(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO,): Promise<void> {
        return undoAllComposerChangedFilesExtracted(this, project, summary);
    }

    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public mapGitChangedFileToComposerView(file: QaapGitChangedFile): StickyComposerChangedFileView {
        return mapGitChangedFileToComposerViewHelper(file);
    }

    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public async refreshComposerActivityGitFilesIfNeeded(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO, conv: QaapAgentConversationDTO | undefined, activityFiles: { readonly files: readonly StickyComposerChangedFileView[]; readonly stats?: { readonly added: number; readonly removed: number }; },): Promise<void> {
        return refreshComposerActivityGitFilesIfNeededExtracted(this, project, summary, conv, activityFiles);
    }

    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public async refreshComposerPushCreatePrStateIfNeeded(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO,): Promise<void> {
        return refreshComposerPushCreatePrStateIfNeededExtracted(this, project, summary);
    }

    /** The Changes panel read this task's publish readiness: the composer reads it again only if it differs from its own. */
    public onPublishReadinessRead(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO, readiness: QaapGitPrReadiness | undefined): void {
        reconcileComposerPublishReadinessExtracted(this, project, summary, readiness);
    }

    /** "Create PR" / "Push to #12" of the Changes panel for the task on screen, read from its latest project and summary. */
    public resolvePublishCommittedWork(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO, readiness: QaapGitPrReadiness): QaapPublishCommittedWork | undefined {
        const latestProject = resolveLatestComposerProject(this, project);
        const latest = this.host.conversations?.findSummaryById(summary.id) ?? summary;
        // `settled` is still finalizing; the composer also knows of a run that the summary does not show yet.
        const agentWorking = latest.status === 'streaming' || latest.status === 'settled'
            || (this.host.transcriptComposerSummary?.id === summary.id && this.isTranscriptStickyComposerAgentWorking());
        return resolvePublishCommittedWorkExtracted(this, latestProject, latest, agentWorking, readiness);
    }

    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public buildTranscriptComposerActivityOptions(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO,): StickyComposerActivityStackOptions {
        return buildTranscriptComposerActivityOptionsExtracted(this, project, summary);
    }

    async launchComposerDevPreview(project: MobileProjectEntry, summary?: QaapAgentConversationSummaryDTO,): Promise<void> {
        return launchComposerDevPreviewExtracted(this, project, summary);
    }

    /** The pull request of the open task that waits for the user's word, if any. */
    resolveTaskPullRequestConsent(): TaskPullRequestConsentAction | undefined {
        return resolveTranscriptTaskPrConsentExtracted(this);
    }

    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public async runComposerCommitAction(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO, action: QaapGitCommitWorkflowAction,): Promise<void> {
        return runComposerCommitActionExtracted(this, project, summary, action);
    }

    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public buildGitActionMetadata(
        action: QaapGitCommitWorkflowAction,
        status: ComposerGitActionDisplayMetadata['status'],
        options: QaapGitCommitActionFacts = {},
    ): ComposerGitActionDisplayMetadata {
        return buildGitActionMetadataExtracted(this, action, status, options);
    }

    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public appendRunningGitActionToTranscript(summary: QaapAgentConversationSummaryDTO, action: QaapGitCommitWorkflowAction,): string | undefined {
        return appendRunningGitActionToTranscriptExtracted(this, summary, action);
    }

    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public markPendingGitActionFailed(summary: QaapAgentConversationSummaryDTO, action: QaapGitCommitWorkflowAction, error?: string,): void {
        markPendingGitActionFailedExtracted(this, summary, action, error);
    }

    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public applyGitActionTranscriptConversation(summary: QaapAgentConversationSummaryDTO, conv: QaapAgentConversationDTO,): void {
        applyGitActionTranscriptConversationExtracted(this, summary, conv);
    }

    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public async recordComposerGitActionInTranscript(
        summary: QaapAgentConversationSummaryDTO,
        action: QaapGitCommitWorkflowAction,
        options: ComposerGitActionRecordOptions,
    ): Promise<void> {
        return recordComposerGitActionInTranscriptExtracted(this, summary, action, options);
    }

    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public buildComposerActivityFingerprint(summary: QaapAgentConversationSummaryDTO, activityOptions: StickyComposerActivityStackOptions, activityFiles: { readonly files: readonly StickyComposerChangedFileView[]; readonly stats?: { readonly added: number; readonly removed: number }; },): string {
        return buildComposerActivityFingerprintExtracted(this, summary, activityOptions, activityFiles);
    }

    syncComposerActivityFingerprint(summary: QaapAgentConversationSummaryDTO, project?: MobileProjectEntry, activityOptions?: StickyComposerActivityStackOptions,): void {
        syncComposerActivityFingerprintExtracted(this, summary, project, activityOptions);
    }

    refreshComposerActivityStack(): void {
        refreshComposerActivityStackExtracted(this);
    }

    /** Refresh only the empty-composer quick actions when preview startup changes state. */
    refreshComposerQuickActions(): void {
        const composerHost = this.host.transcriptComposerHost;
        const quickActions = composerHost?.querySelector<HTMLElement>(
            '.theia-mobile-projects-sticky-composer > .theia-mobile-agent-transcript-empty-actions',
        );
        if (!quickActions) {
            return;
        }
        quickActions.replaceWith(this.workHub.createAgentsHubQuickActionsBlock());
    }

    refreshTranscriptPreviewLaunchStatus(): void {
        this.host.transcriptSurfacesUi.updateTranscriptPreviewLaunchStatus?.();
    }

    /**
     * Keeps same-session queued follow-ups visible in the transcript footer (`pendingUserMessages`)
     * in lockstep with the composer queue — including optimistic local rows before the mirror POST.
     */
    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public syncTranscriptQueuedFollowUpBubbles(summary: QaapAgentConversationSummaryDTO): void {
        releaseLocalQueueOfRemoteTaskExtracted(this, summary);
        const chatHost = this.host.resolveActiveTranscriptChatHost() ?? this.host.transcriptChatHost;
        // Legacy DOM cleanup (old in-scroller queued bubbles).
        syncTranscriptQueuedBubbles(chatHost, this.host.transcriptFollowUpQueue.peek(summary.id));
        if (!chatHost?.isConnected) {
            return;
        }
        // No snapshot yet (the turn is still starting) must not hide a queued follow-up: paint it
        // over the summary so the user's message appears at once, as it does on the instant path.
        const base = resolveQueuedFollowUpBaseConversation(this.host.transcriptLastConv, summary);
        // Retire any local follow-ups already delivered in `base.messages` (single or batched) so
        // a mid-stream composer refresh never resurrects drained rows as "Queued / Send now".
        const deliveredIds = collectDeliveredUserMessageIds(base.messages);
        this.host.transcriptFollowUpQueue.pruneByIds(summary.id, deliveredIds);
        const pendingUserMessages = mergePendingUserMessagesWithLocalQueue(
            keepComputerQueueOnly(base).pendingUserMessages,
            this.host.transcriptFollowUpQueue.peek(summary.id),
            base.messages,
        );
        const next = { ...base, pendingUserMessages };
        // Avoid a no-op full re-render when the merge did not change ids/content.
        const prevKey = (base.pendingUserMessages ?? []).map(item => `${item.id}:${item.clientMessageId ?? ''}:${item.content}`).join('|');
        const nextKey = pendingUserMessages.map(item => `${item.id}:${item.clientMessageId ?? ''}:${item.content}`).join('|');
        if (prevKey === nextKey) {
            return;
        }
        this.host.transcriptLastFingerprint = undefined;
        this.host.transcriptMessagesUi.renderTranscriptMessages(chatHost, next);
    }

    /** Re-syncs the handoff banner and the composer's read-only state (a transfer started, ended or the lease changed). */
    syncTranscriptCloudHandoff(): void {
        syncTranscriptCloudHandoffExtracted(this);
        // The composer row's "Move to cloud" chip follows the same state (shown, disabled, or gone once it moves).
        this.refreshComposerActivityStack();
    }

    refreshTranscriptComposerActivityIfNeeded(conv: QaapAgentConversationDTO): void {
        refreshTranscriptComposerActivityIfNeededExtracted(this, conv);
    }

    isTranscriptFollowUpReady(summary: QaapAgentConversationSummaryDTO): boolean {
        return isTranscriptFollowUpReadyExtracted(this, summary);
    }

    async flushTranscriptFollowUpQueue(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO,): Promise<void> {
        return flushTranscriptFollowUpQueueExtracted(this, project, summary);
    }

    async sendQueuedFollowUpNow(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO, index: number,): Promise<void> {
        return sendQueuedFollowUpNowExtracted(this, project, summary, index);
    }

    async interruptQueuedFollowUp(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO, index: number,): Promise<void> {
        return interruptQueuedFollowUpExtracted(this, project, summary, index);
    }

    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public async dispatchQueuedFollowUpInParallel(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO, entry: TranscriptFollowUpEntry,): Promise<void> {
        return dispatchQueuedFollowUpInParallelExtracted(this, project, summary, entry);
    }

    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public async startPeerRunOrQueue(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO, entry: TranscriptFollowUpEntry,): Promise<boolean> {
        return startPeerRunOrQueueExtracted(this, project, summary, entry);
    }

    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public queuePeerRunMessage(summary: QaapAgentConversationSummaryDTO, entry: TranscriptFollowUpEntry,): boolean {
        return queuePeerRunMessageExtracted(this, summary, entry);
    }

    /** Resolves `false` when the mirror to durable server storage could not be confirmed. */
    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public async mirrorFollowUpToServerQueue(
        project: MobileProjectEntry,
        summary: QaapAgentConversationSummaryDTO,
        entry: TranscriptFollowUpEntry,
    ): Promise<boolean> {
        return mirrorFollowUpToServerQueueExtracted(this, project, summary, entry);
    }

    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public async submitQueuedFollowUpEntry(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO, entry: TranscriptFollowUpEntry, options: { readonly parallel?: boolean; readonly deliveryMode?: QaapMessageDeliveryMode } = {},): Promise<void> {
        return submitQueuedFollowUpEntryExtracted(this, project, summary, entry, options);
    }

    isTranscriptStickyComposerAgentWorking(): boolean {
        return isTranscriptStickyComposerAgentWorkingExtracted(this);
    }

    stopOpenComposerAgentLikeComposerStop(): boolean {
        return stopOpenComposerAgentLikeComposerStopExtracted(this);
    }

    isTranscriptStickyComposerAgentBeamIdle(): boolean {
        return false;
    }

    applyTranscriptComposerPrefsFromConversation(conv: QaapAgentConversationDTO, project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO,): void {
        applyTranscriptComposerPrefsFromConversationExtracted(this, conv, project, summary);
    }

    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public applyTranscriptComposerPrefs(prefs: ReturnType<typeof extractConversationComposerPrefs>, project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO, conversationId: string,): void {
        applyTranscriptComposerPrefsExtracted(this, prefs, project, summary, conversationId);
    }

    resetToProjectComposerDefaults(project: MobileProjectEntry, defaultAgentId: string = getQaapDefaultAgentId() ?? '',): void {
        resetToProjectComposerDefaultsExtracted(this, project, defaultAgentId);
    }

    async hydrateTranscriptComposerPrefs(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO,): Promise<boolean> {
        return hydrateTranscriptComposerPrefsExtracted(this, project, summary);
    }

    schedulePersistTranscriptComposerDraft(conversationId: string | undefined): void {
        schedulePersistTranscriptComposerDraftExtracted(this, conversationId);
    }

    flushTranscriptComposerDraft(conversationId: string | undefined): void {
        flushTranscriptComposerDraftExtracted(this, conversationId);
    }

    schedulePersistTranscriptComposerPrefs(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO,): void {
        schedulePersistTranscriptComposerPrefsExtracted(this, project, summary);
    }

    async flushTranscriptComposerPrefs(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO,): Promise<void> {
        return flushTranscriptComposerPrefsExtracted(this, project, summary);
    }

    async persistTranscriptComposerPrefs(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO,): Promise<void> {
        return persistTranscriptComposerPrefsExtracted(this, project, summary);
    }

    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public async ensureTranscriptComposerPrefsForMount(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO,): Promise<void> {
        return ensureTranscriptComposerPrefsForMountExtracted(this, project, summary);
    }

    mountTranscriptStickyComposer(host: HTMLElement, project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO, chatHost: HTMLElement,): void {
        mountTranscriptStickyComposerExtracted(this, host, project, summary, chatHost);
    }

    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    /** Turn-end result card: preview state and whether Create PR applies, for the composer's current conversation. */
    public resolveTurnResultState(conv: QaapAgentConversationDTO): TranscriptTurnResultState | undefined {
        return resolveTurnResultStateExtracted(this, conv);
    }

    public runTurnResultPreview(conv: QaapAgentConversationDTO): void {
        runTurnResultPreviewExtracted(this, conv);
    }

    public openTurnResultPreview(conv: QaapAgentConversationDTO): void {
        openTurnResultPreviewExtracted(this, conv);
    }

    public createTurnResultPullRequest(conv: QaapAgentConversationDTO): void {
        createTurnResultPullRequestExtracted(this, conv);
    }

    public focusTurnResultComposer(): void {
        focusTurnResultComposerExtracted(this);
    }

    public async mountTranscriptStickyComposerAsync(host: HTMLElement, project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO, chatHost: HTMLElement,): Promise<void> {
        return mountTranscriptStickyComposerAsyncExtracted(this, host, project, summary, chatHost);
    }

    /** @internal Used by the extracted mobile-projects-transcript-sticky-composer-ui-* modules. */
    public async submitTranscriptComposerDraft(draft: string, project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO, chatHost: HTMLElement, options: { readonly resolvedPinnedId: string; readonly showApprovalPolicy: boolean; readonly isLegacyTheiaChat: boolean; readonly forceDeliveryMode?: 'queue' | 'parallel' | 'interrupt'; readonly sent?: import('../common/qaap-composer-inline-tokens').QaapComposerSentDraft; },): Promise<void> {
        return submitTranscriptComposerDraftExtracted(this, draft, project, summary, chatHost, options);
    }

    remountTranscriptStickyComposer(): void {
        bindTranscriptTaskPrConsentLiveExtracted(this);
        remountTranscriptStickyComposerExtracted(this);
    }
}
