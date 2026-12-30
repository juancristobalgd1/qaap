// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************
import type { QaapLimitResume } from '@theia/qaap-shared-core/lib/common/qaap-limit-resume';
import { isQaapHandoffHiddenMirror } from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-transfer-protocol';
import { QaapSelfRepairOutbox } from './qaap-self-repair-outbox';
import { classifyQaapVisualCaptureFailure } from './qaap-self-repair-report';
import type { QaapAgentEffortLevel } from '@theia/qaap-shared-core/lib/common/qaap-agent-effort';
import type { QaapAgentClosingReport } from '../common/qaap-agent-closing-report';
import { Emitter, Event } from '@theia/core/lib/common/event';
import type { QaapTaskPlan } from '@theia/qaap-shared-core/lib/common/qaap-task-plan';
import {
    inject,
    injectable,
    optional,
    postConstruct,
} from '@theia/core/shared/inversify';
import { spawnSync, SpawnSyncReturns } from 'child_process';
import { QaapSqliteStore, resolveQaapSqlitePath } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import { QaapTrackedConversationMap } from './qaap-tracked-conversation-map';
import { QaapLinkedWorktree } from '@theia/qaap-shared-core/lib/node/qaap-linked-worktree';
import { QAAP_CONVERSATION_LEGACY_NAMESPACE, QAAP_CONVERSATION_ROWS_NAMESPACE, flushConversationRowsSync, stopFullConversationSweep } from './qaap-agent-conversation-store-rows';
import {
    QaapAgentConversation,
    QaapAgentConversationCwdGroup,
    QaapAgentConversationEvent,
    QaapAgentConversationStatus,
    QaapAgentConversationSummary,
    QaapAgentMessage,
    QaapConversationCheckpoint,
    QaapCreateAgentConversationRequest,
    QaapLinkConversationsByBranchRequest,
    QaapRenameAgentConversationRequest,
    QaapUpdateAgentConversationRequest,
    toConversationSummary,
} from '../common/qaap-agent-conversation';
import {
    finishGoalLoop,
    isGoalLoopActive,
    isGoalLoopPhaseTerminal,
    isGoalLoopStateActive,
    type QaapAgentGoalLoopState,
} from '../common/qaap-agent-goal-loop';
import { type QaapAgentStreamAccumulator } from '@theia/qaap-shared-core/lib/common/qaap-cli-transcript-stream';
import { type QaapCliAgUiStreamEmitter, } from '@theia/qaap-shared-core/lib/common/qaap-cli-ag-ui-stream';
import {
    QAAP_CHAT_TURN_TRIED_MODELS_ARTIFACT,
    resolveChatTurnOutcome,
} from '../common/qaap-chat-turn-workflow';
import type { QaapWorkflowNodeOutcome } from '../common/qaap-workflow-ir';
import { QaapPersistedWorkflowRun, QaapWorkflowRunStore } from './qaap-workflow-run-store';
import { appendTeamDelegationToPrompt } from '../common/qaap-team-delegation';
import { deriveConversationTitle } from '../common/qaap-conversation-title';
import type { QaapAgentTask, QaapAgentTaskEvent, QaapCreateAgentTaskRequest } from '../common/qaap-agent-task';
import { agentModelFitsAgent } from '../common/qaap-agent-task-model-routing';
import { agentSupportsModelPicker } from '@theia/qaap-shared-core/lib/common/qaap-agent-task-client';
import { QaapAgentTaskRunner } from './qaap-agent-task-runner';
import { QaapBillingStore } from './qaap-billing-store';
import { QaapTenantSpawnService } from './qaap-tenant-spawn-service';
import { QaapObservability } from './qaap-observability';
import { QaapAgentConversationSseBatcher } from '../common/qaap-agent-conversation-sse-batcher';
import { QaapConversationEventLog, type QaapConversationLogEntry } from './qaap-conversation-event-log';
import { QaapConversationStreamMetricsCollector } from '@theia/qaap-shared-core/lib/common/qaap-agent-stream-metrics';
import { type QaapAgentMessageWireSnapshot, } from '@theia/qaap-shared-core/lib/common/qaap-agent-message-wire-delta';
import {
    type QaapAgUiEvent,
    type QaapAgUiTraceReducerState,
} from '@theia/qaap-shared-core/lib/common/qaap-ag-ui-transcript-adapter';
import { type QaapPreviewVisualValidationResult } from '@theia/qaap-shared-core/lib/common/qaap-visual-verification';
import { type ComposerGitActionDisplayMetadata, } from '@theia/qaap-shared-core/lib/common/qaap-composer-git-action-display';
import { oldestApprovalSince } from './qaap-agent-approval-wait';
import type { QaapExpiredStreamingTurn, QaapTurnWatchdogLimits } from '../common/qaap-agent-turn-watchdog';
import { QaapTurnWaitLedger } from '../common/qaap-turn-wait-ledger';
import {
    visualEvidenceDirectory as visualEvidenceDirectoryHelper,
    countVisualRepairAttempts as countVisualRepairAttemptsHelper,
    buildVisualRepairPrompt as buildVisualRepairPromptHelper,
    saveVisualEvidenceImage as saveVisualEvidenceImageHelper,
    saveVisualEvidenceVideo as saveVisualEvidenceVideoHelper,
    resolveVisualVerificationFile as resolveVisualVerificationFileHelper,
    sweepUnreferencedVisualEvidence as sweepUnreferencedVisualEvidenceHelper,
} from './qaap-agent-conversation-store-visual';
import { parseGithubRepoFromCwd as parseGithubRepoFromCwdHelper, readGitBranch as readGitBranchHelper, captureGitSha as captureGitShaHelper, computeGitDiffStats as computeGitDiffStatsHelper, QaapGitCwdSerializer, QaapGitBufferRunResult, QaapGitRunResult, QaapTurnStartGit, readTurnStartGit as readTurnStartGitHelper, runGitAsync, checkpointLabel as checkpointLabelHelper, isDirectory as isDirectoryHelper, } from './qaap-agent-conversation-store-git';
import {
    resolveLoopBudgetKey as resolveLoopBudgetKeyHelper,
    countAutoContinueAttempts as countAutoContinueAttemptsHelper,
    resolveAgentIdForAgentMessage as resolveAgentIdForAgentMessageHelper,
    contextCompactionMessageText as contextCompactionMessageTextHelper,
    contextPreambleWithCompaction as contextPreambleWithCompactionHelper,
    filterAgentLogChunk as filterAgentLogChunkHelper,
    deriveTitle as deriveTitleHelper,
    isTurnGraphEnabled as isTurnGraphEnabledHelper,
    readTriedFallbackModels as readTriedFallbackModelsHelper,
} from './qaap-agent-conversation-store-utils';
import {
    resolveCompletedTurnAuthFailureReason as resolveCompletedTurnAuthFailureReasonHelper,
    listAllGroupedByCwd as listAllGroupedByCwdHelper,
    finalizeTurnContextUsage as finalizeTurnContextUsageHelper,
    ensureAgentStream as ensureAgentStreamHelper,
    ensureAgUiStream as ensureAgUiStreamHelper,
    buildContextCompactionSummary as buildContextCompactionSummaryHelper,
} from './qaap-agent-conversation-store-helpers';
import {
    INDEX_PATH,
    MAX_LOOP_SPAWNS_PER_USER_MESSAGE,
    type PostUserMessageInternalOptions,
    type QaapConversationTaskRef,
    type QaapGoalLoopStoreHooks,
    type QaapGoalLoopTurnSettlement,
} from './qaap-agent-conversation-store-constants';
// Re-export constants and error class for external consumers
export {
    MAX_CONCURRENT_CONVERSATION_RUNS,
    QAAP_MAX_CONCURRENT_RUNS_CODE,
    QaapMaxConcurrentRunsError,
    parseGitNumstat,
} from './qaap-agent-conversation-store-constants';
import { acceptPendingInLiveTurnExtracted, cancelExtracted, cancelQueuedMessageExtracted, createExtracted, dispatchQueuedMessageExtracted, drainPendingMessagesExtracted, enqueuePendingMessageExtracted, getActiveTaskIdForConversationExtracted, getActiveTaskIdsForConversationExtracted, getExtracted, hasActiveTaskForUserMessageExtracted, hasOtherActiveTaskForConversationExtracted, initExtracted, interruptConversationRunsExtracted, linkConversationsToPullRequestExtracted, listExtracted, maybeDrainAtToolRoundBoundaryExtracted, mutatingGitBufferExtracted, mutatingGitExtracted, postUserMessageExtracted, retryExtracted, settleStatusForRunExtracted, type QaapConversationRetryOptions } from './qaap-agent-conversation-store-render2';
import { attachVisualVerificationBlockExtracted, cancelRunExtracted, continueVisualRepairLoopExtracted, startVisualRepairProposalExtracted, deleteExtracted, stopForDeletionExtracted, waitForConversationProcessesExtracted, failVisualRepairLoopExtracted, forkExtracted, recordVisualVerificationExtracted, recordVisualVerificationVideoExtracted, resolveVisualEvidenceTargetExtracted, resolveVisualRepairSourceUserMessageExtracted, updateExtracted } from './qaap-agent-conversation-store-streaming2';
import { applyAgUiTaskOutputExtracted, applyTaskOutputExtracted, deliverSubtaskMailboxExtracted, findConversationIdForLeaderTaskExtracted, finishLeaderTurnAndMaybeSynthesizeExtracted, maybeTriggerTeamSynthesisExtracted, onTaskChangedExtracted, parseStructuredLogExtracted, readVisualVerificationExtracted, recordGitActionExtracted, recordSubmitLatencyMarksExtracted, recordTaskLatencyMarksExtracted, recordVisualVerificationFailureExtracted, recordVisualVerificationFlowExtracted, resolveLeaderTaskIdExtracted } from './qaap-agent-conversation-store-timeline2';
import { applyAccumulatorStructuredOutputExtracted, applyTaskOutcomeExtracted, backfillAgentMessageFromStructuredLogExtracted, maybeRetryTurnWithFallbackExtracted, resolveStructuredParsedTraceEventsExtracted } from './qaap-agent-conversation-store-activity2';
import { appendAgentReplyExtracted, appendCheckpointTraceExtracted, appendClosingReportTraceExtracted, appendRunCancelledTraceExtracted, buildTaskCreateRequestExtracted, clearRunActiveExtracted, detectAgentBlockedNeedExtracted, extractAgentMentionFromUserMessageExtracted, failTurnBeforeSpawnExtracted, finalizeStreamingAgentMessageExtracted, markTurnFailedExtracted, maybeAutoContinueIncompleteTurnExtracted, maybeRetryTurnWithFallbackModelExtracted, postAutoContinueMessageExtracted, prepareContextCompactionForTurnExtracted, publishFinalizedAgentMessageExtracted, reportPreviewBootstrapFailureExtracted, resolveTurnAgentExtracted, stripLeadingAgentMentionExtracted } from './qaap-agent-conversation-store-tool-pills2';
import { applyAgUiTranscriptEventExtracted, buildPromptExtracted, clearAgUiReducerExtracted, cwdMatchesGithubRepoExtracted, fireAgentMessageWireUpdateExtracted, flushPersistExtracted, forceStopZombieTurnExtracted, maybeAutoResumeInterruptedTurnExtracted, recordStreamMetricsExtracted, resolveRunAgentMessageIdExtracted, restoreFromDiskExtracted, schedulePersistExtracted, stageWireMetricsBaselineExtracted, startTurnWatchdogExtracted, sweepZombieStreamingTurnsExtracted, tryAutoLinkConversationToGitBranchExtracted } from './qaap-agent-conversation-store-live-status2';
import { ensureQaapLoopStallMonitor } from './qaap-loop-stall-monitor';
import { allocateQaapWorktreeOrdinal } from './qaap-worktree-ordinal-allocator';
import { captureCheckpointExtracted, discardCheckpointRefExtracted, countDurableLoopSpawnsExtracted, findLiveChatTurnRunExtracted, interruptStreamingTurnForRestartExtracted, maybeRetryTurnWithFallbackModelViaGraphExtracted, persistExtracted, reapOrphanedChatTurnRunsExtracted, resumeInterruptedTurnViaGraphExtracted, settleChatTurnRunExtracted } from './qaap-agent-conversation-store-thought-brief2';
import { previewRewindExtracted, restoreCheckpointExtracted, rewindToMessageExtracted } from './qaap-agent-conversation-store-diff2';
import type { QaapRewindPreviewDTO, QaapRewindRestoreOptions } from '@theia/qaap-shared-core/lib/common/qaap-conversation-rewind-preview';
import type { QaapAgentConversationStoreContext } from './qaap-agent-conversation-store-context';
import { recordTaskPullRequestExtracted, type QaapTaskPullRequestRecordOptions } from './qaap-agent-conversation-store-task-pr';
import { recordPullRequestWatchExtracted, type QaapPullRequestWatchRecordOptions } from './qaap-agent-conversation-store-pr-watch';
import { recordBackgroundJobsExtracted } from './qaap-agent-conversation-store-background-jobs';
import type { QaapAgentBackgroundJob } from '@theia/qaap-shared-core/lib/common/qaap-agent-background-job';
import type { QaapPullRequestWatch } from '@theia/qaap-shared-core/lib/common/qaap-pull-request-watch';
import type { QaapTaskPullRequest } from '@theia/qaap-shared-core/lib/common/qaap-task-pull-request';
import { qaapGitReadEnv } from './qaap-child-process-env';
import { QaapConversationWorktreeService } from './qaap-conversation-worktree';
import { QaapAgentAttachmentStore } from './qaap-agent-attachment-store';
import { formatQaapAgentAttachmentPromptLine, type QaapAgentAttachmentRef } from '@theia/qaap-shared-core/lib/common/qaap-agent-attachment-contract';
import { seedWorktreeTurnAttachments } from './qaap-agent-conversation-store-attachment-seed';

/** The budget of one synchronous git read (`readGitSync`). */
const TURN_START_GIT_TIMEOUT_MS = 4_000;

/**
 * Persistent multi-turn conversations with the coding agent. Each user message spawns a one-shot
 * task on {@link QaapAgentTaskRunner} with the full transcript embedded in the prompt; when the
 * task finishes, its stdout is appended as the next agent message. The store survives backend
 * restarts and workspace switches: state lives entirely on the VPS.
 */
@injectable()
export class QaapAgentConversationStore implements QaapAgentConversationStoreContext {

    @inject(QaapAgentTaskRunner)
    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public readonly taskRunner!: QaapAgentTaskRunner;
    @inject(QaapSelfRepairOutbox) @optional()
    protected readonly selfRepairOutbox: QaapSelfRepairOutbox | undefined;

    @inject(QaapBillingStore) @optional()
    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public readonly billingStore: QaapBillingStore | undefined;
    @inject(QaapObservability) @optional()
    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public readonly observability: QaapObservability | undefined;

    @inject(QaapTenantSpawnService)
    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public readonly tenantSpawn!: QaapTenantSpawnService;

    /** Copies composer attachments into a worktree conversation's worktree before each turn. Optional for test harnesses. */
    @inject(QaapConversationWorktreeService) @optional()
    protected readonly conversationWorktrees: QaapConversationWorktreeService | undefined;

    /** Composer attachments kept outside projects. Optional for test harnesses. */
    @inject(QaapAgentAttachmentStore) @optional()
    protected readonly attachmentStore: QaapAgentAttachmentStore | undefined;

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public attachmentPromptLines(refs: readonly QaapAgentAttachmentRef[], ownerLogin: string | undefined): string[] {
        const owner = QaapAgentAttachmentStore.ownerKey(ownerLogin);
        return this.attachmentStore && owner
            ? this.attachmentStore.promptLines(refs, owner)
            : refs.map(ref => formatQaapAgentAttachmentPromptLine(ref, undefined));
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public attachmentImagePaths(refs: readonly QaapAgentAttachmentRef[], ownerLogin: string | undefined): string[] {
        const owner = QaapAgentAttachmentStore.ownerKey(ownerLogin);
        return this.attachmentStore && owner ? this.attachmentStore.imagePaths(refs, owner) : [];
    }

    /** @internal Owner directory of the attachments of `ownerLogin`, a harness's read-only extra directory. */
    public attachmentReadDirectory(ownerLogin: string | undefined): string | undefined {
        const owner = QaapAgentAttachmentStore.ownerKey(ownerLogin);
        return this.attachmentStore && owner ? this.attachmentStore.agentReadDirectory(owner) : undefined;
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public bindConversationAttachments(conversationId: string, attachmentIds: readonly string[]): void {
        try {
            this.attachmentStore?.bind(conversationId, attachmentIds);
        } catch (error) {
            console.warn(`[qaap-agent-conversation] could not bind attachments of ${conversationId}: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public releaseConversationAttachments(conversationId: string): void {
        try {
            this.attachmentStore?.releaseConversation(conversationId);
        } catch (error) {
            console.warn(`[qaap-agent-conversation] could not release attachments of ${conversationId}: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public seedWorktreeTurnAttachments(conv: QaapAgentConversation): Promise<void> | undefined {
        return seedWorktreeTurnAttachments(this.conversationWorktrees, conv, id => this.conversations.get(id));
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public mutatingGit(cwd: string, args: string[], env?: NodeJS.ProcessEnv, timeoutMs?: number, input?: string | Buffer): Promise<QaapGitRunResult> {
        return mutatingGitExtracted(this, cwd, args, env, timeoutMs, input);
    }

    /** @internal Like {@link mutatingGit} but stdout is the exact bytes git wrote (patches, handoff bundles). */
    public mutatingGitBuffer(cwd: string, args: string[], timeoutMs?: number, env?: NodeJS.ProcessEnv, maxBuffer?: number): Promise<QaapGitBufferRunResult> {
        return mutatingGitBufferExtracted(this, cwd, args, timeoutMs, env, maxBuffer);
    }

    /** Per-repository chain for checkpoint/restore git sequences (see {@link QaapGitCwdSerializer}). */
    protected readonly gitSerializer = new QaapGitCwdSerializer();

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public runSerializedGit<T>(cwd: string, job: () => Promise<T>): Promise<T> {
        return this.gitSerializer.run(cwd, job);
    }

    /**
     * Durable ledger for graph-governed turns (ADR-002). Optional: unit-test harnesses construct
     * the store without DI, and the imperative path never touches it. With `QAAP_TURN_GRAPH` off
     * (the default) it stays completely unused.
     */
    @inject(QaapWorkflowRunStore) @optional()
    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public readonly workflowRuns: QaapWorkflowRunStore | undefined;

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public readonly conversations = new QaapTrackedConversationMap();
    /** Highest worktree ordinal handed out per (owner, source repo) — see qaap-worktree-ordinal-allocator. */
    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public readonly worktreeOrdinalHighWater = new Map<string, number>();
    /** Task id → the chat-turn run it is executing, so its terminal settles the run's edge. */
    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public readonly chatTurnRunByTask = new Map<string, { runId: string; ownerLogin?: string; nodeId: string }>();
    /** Serializes screenshot attachment per conversation across multiple open frontend tabs. */
    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public readonly visualVerificationInFlight = new Set<string>();
    /** Reverse index: task id → conversation turn metadata so we can route output/completion. */
    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public readonly taskToConversation = new Map<string, QaapConversationTaskRef>();
    /** Subtask ids whose completion was already appended to a leader conversation (passive mailbox). */
    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public readonly subtaskMailboxDelivered = new Set<string>();
    /** Leader turn task ids for which an auto-synthesis user message was already posted. */
    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public readonly teamSynthesisTriggeredForLeader = new Set<string>();
    /** Leader turns waiting for the in-flight agent reply before auto-synthesis can run. */
    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public readonly pendingTeamSynthesisForLeader = new Set<string>();
    /** Per user turn: model keys already attempted before a fallback retry. */
    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public readonly modelFallbackTriedByUserMessage = new Map<string, Set<string>>();
    /**
     * Per user turn: total agent re-spawns triggered by the auto-continue and model-fallback loops
     * combined. A shared ceiling so a pathological turn cannot fan out into many CLI invocations
     * (auto-continue × fallback multiply otherwise). See {@link MAX_LOOP_SPAWNS_PER_USER_MESSAGE}.
     */
    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public readonly loopSpawnCountByUserMessage = new Map<string, number>();
    /** Per-task structured stdout parsers (QAIQ, Claude, Codex JSON, OpenCode, Antigravity). */
    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public readonly agentStreamByTaskId = new Map<string, QaapAgentStreamAccumulator>();
    /** Per-task CLI stdout → native AG-UI event emitters (QAIQ, Claude, Codex, OpenCode). */
    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public readonly agUiStreamByTaskId = new Map<string, QaapCliAgUiStreamEmitter>();
    /** Last wire snapshot per agent message — drives incremental SSE deltas during streaming. */
    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public readonly lastWireMessageById = new Map<string, QaapAgentMessageWireSnapshot>();
    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public readonly agUiReducerByAgentMessageId = new Map<string, QaapAgUiTraceReducerState>();
    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public sseBatcher!: QaapAgentConversationSseBatcher;
    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public persistTimer: ReturnType<typeof setTimeout> | undefined;
    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public lastPersistDurationMs: number | undefined;
    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public sqliteStore: QaapSqliteStore | undefined;
    /** @internal Row-per-conversation store (`agent-conversations.v2`). */
    public sqliteRowsStore: QaapSqliteStore | undefined;
    /** @internal Last high-water JSON written to the row store. */
    public persistedHighWaterJson: string | undefined;
    /** @internal False until the migration and load finished; writes are skipped before that. */
    public conversationRowsReady = false;
    /** @internal Why the restore failed; conversations are unavailable while set. */
    public conversationStorageFailure: string | undefined;
    /** @internal The last write of conversation rows failed. */
    public conversationWriteFailed = false;
    /** @internal Periodic sweep that looks for rows changed without `set`. */
    public fullSweepTimer: ReturnType<typeof setInterval> | undefined;
    /** @internal Ids the sweep still has to look at. */
    public conversationSweepQueue: string[] = [];
    /** Periodic sweep that pauses turns silent past `QAAP_TURN_IDLE_MINUTES` or running past `QAAP_MAX_TURN_MINUTES`. */
    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public turnWatchdogTimer: ReturnType<typeof setInterval> | undefined;
    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public readonly turnWatchdogPausedTaskIds = new Set<string>();
    /** Approval-wait totals per running turn, kept in memory: a restart starts them again. */
    public readonly turnWaitLedger = new QaapTurnWaitLedger();
    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public readonly streamMetrics = new QaapConversationStreamMetricsCollector('server');
    /** Uncompressed wire payloads keyed by `conversationId:messageId` for compression savings. */
    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public readonly wireMetricsBaselines = new Map<string, QaapAgentConversationEvent>();

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public readonly onDidChangeEmitter = new Emitter<QaapAgentConversationEvent>();
    readonly onDidChange: Event<QaapAgentConversationEvent> = this.onDidChangeEmitter.event;
    /** Boot-scoped, bounded, sequenced log of every event the batcher emits (live protocol v2 replay). */
    public readonly eventLog = new QaapConversationEventLog();
    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public readonly onDidChangeStampedEmitter = new Emitter<QaapConversationLogEntry>();
    /** Same events as {@link onDidChange}, stamped with their sequence number (fires right after it). */
    readonly onDidChangeStamped: Event<QaapConversationLogEntry> = this.onDidChangeStampedEmitter.event;
    protected readonly onDidRequestCancelEmitter = new Emitter<string>();
    /** A Stop reached `cancel(id)` (whether or not the conversation had a live run). Lets delegation cascade it to children. */
    readonly onDidRequestCancel: Event<string> = this.onDidRequestCancelEmitter.event;
    protected readonly onDidSettleTurnEmitter = new Emitter<QaapGoalLoopTurnSettlement>();
    /** Every terminally settled turn (success, blocked, failed, cancelled), goal loop or not. */
    readonly onDidSettleTurn: Event<QaapGoalLoopTurnSettlement> = this.onDidSettleTurnEmitter.event;
    /** Resolves once {@link restoreFromDisk} finishes — consumers that reconcile against conversations should await this. */
    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public restoreReady!: Promise<void>;

    @postConstruct()
    protected init(): void {
        // Start the `[qaap-loop]` stall probe with the backend, not on the first persist (idempotent).
        ensureQaapLoopStallMonitor();
        initExtracted(this);
    }

    whenReady(): Promise<void> {
        return this.restoreReady;
    }

    list(cwd: string | undefined): QaapAgentConversationSummary[] {
        return listExtracted(this, cwd).filter(summary => !isQaapHandoffHiddenMirror(summary.handoff)).map(summary => this.withSecretRequestPending(this.withLinkedWorktreeSource(summary)));
    }

    listAllGroupedByCwd(): QaapAgentConversationCwdGroup[] {
        return listAllGroupedByCwdHelper(this.conversations).map(group => ({
            ...group,
            conversations: group.conversations.filter(summary => !isQaapHandoffHiddenMirror(summary.handoff)).map(summary => this.withSecretRequestPending(this.withLinkedWorktreeSource(summary))),
        }));
    }

    /** Clone each conversation cwd is a linked worktree of (`''`: none), read once per cwd. */
    protected readonly linkedWorktreeSourceByCwd = new Map<string, string>();

    /**
     * Adds `linkedWorktreeSourceCwd` to a summary whose cwd is a linked git worktree that is not a Qaap task worktree
     * (no `parallelBaseCwd`), e.g. one the IDE's "Git: Create Worktree" made: the Work Hub lists its conversations
     * under the source clone's card (one repository = one card). Read once per cwd from the `.git` file, never
     * throws, never runs git; `parallelBaseCwd` is never touched (task PRs, merge-back and GC key on it).
     */
    withLinkedWorktreeSource(summary: QaapAgentConversationSummary): QaapAgentConversationSummary {
        if (summary.parallelBaseCwd || summary.linkedWorktreeSourceCwd || !summary.cwd) {
            return summary;
        }
        let source = this.linkedWorktreeSourceByCwd.get(summary.cwd);
        if (source === undefined) {
            source = QaapLinkedWorktree.readSourceSync(summary.cwd) ?? '';
            if (this.linkedWorktreeSourceByCwd.size >= 4096) {
                this.linkedWorktreeSourceByCwd.delete(this.linkedWorktreeSourceByCwd.keys().next().value!);
            }
            this.linkedWorktreeSourceByCwd.set(summary.cwd, source);
        }
        return source ? { ...summary, linkedWorktreeSourceCwd: source } : summary;
    }

    get(id: string, options?: { readonly compact?: boolean }): QaapAgentConversation | undefined {
        return getExtracted(this, id, options);
    }

    getActiveTaskIdForConversation(conversationId: string): string | undefined {
        return getActiveTaskIdForConversationExtracted(this, conversationId);
    }

    getActiveTaskIdsForConversation(conversationId: string): string[] {
        return getActiveTaskIdsForConversationExtracted(this, conversationId);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public hasOtherActiveTaskForConversation(conversationId: string, exceptTaskId: string): boolean {
        return hasOtherActiveTaskForConversationExtracted(this, conversationId, exceptTaskId);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public hasActiveTaskForUserMessage(conversationId: string, userMessageId: string, exceptTaskId: string, ): boolean {
        return hasActiveTaskForUserMessageExtracted(this, conversationId, userMessageId, exceptTaskId);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public settleStatusForRun(conversationId: string, finishedTaskId: string, settled: QaapAgentConversationStatus, ): QaapAgentConversationStatus {
        return settleStatusForRunExtracted(this, conversationId, finishedTaskId, settled);
    }

    create(request: QaapCreateAgentConversationRequest, ownerLogin?: string): QaapAgentConversation {
        return createExtracted(this, request, ownerLogin);
    }

    postUserMessage(id: string, content: string, agentOverride?: string, agentModelOverride?: QaapCreateAgentTaskRequest['agentModel'], autoApproveOverride?: boolean, interactionModeId?: string, approvalPolicyId?: string, toolApprovalRules?: QaapCreateAgentConversationRequest['toolApprovalRules'], latencyMarks?: QaapCreateAgentConversationRequest['latencyMarks'], internal?: PostUserMessageInternalOptions, deliveryMode?: import('../common/qaap-agent-conversation').QaapMessageDeliveryMode, effort?: QaapAgentEffortLevel, ): QaapAgentConversation {
        return postUserMessageExtracted(this, id, content, agentOverride, agentModelOverride, autoApproveOverride, interactionModeId, approvalPolicyId, toolApprovalRules, latencyMarks, internal, deliveryMode, effort);
    }

    enqueuePendingMessage(conv: import('../common/qaap-agent-conversation').QaapAgentConversation, userMessage: import('../common/qaap-agent-conversation').QaapAgentMessage, turnAgentId?: string, sealedTurnModel?: QaapCreateAgentTaskRequest['agentModel'], clientMessageId?: string): import('../common/qaap-agent-conversation').QaapAgentConversation {
        return enqueuePendingMessageExtracted(this, conv, userMessage, turnAgentId, sealedTurnModel, clientMessageId);
    }

    drainPendingMessages(conversationId: string): void {
        return drainPendingMessagesExtracted(this, conversationId);
    }

    /** Per-conversation coalesce timers for the drain (optimization C). */
    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public drainTimers = new Map<string, ReturnType<typeof setTimeout>>();

    maybeDrainAtToolRoundBoundary(conversationId: string): void {
        return maybeDrainAtToolRoundBoundaryExtracted(this, conversationId);
    }

    /** See {@link acceptPendingInLiveTurnExtracted}. */
    acceptPendingInLiveTurn(conversationId: string, messageIds: readonly string[]): void {
        acceptPendingInLiveTurnExtracted(this, conversationId, messageIds);
    }

    interruptConversationRuns(conversationId: string): void {
        return interruptConversationRunsExtracted(this, conversationId);
    }

    cancelQueuedMessage(conversationId: string, queuedMessageId: string): import('../common/qaap-agent-conversation').QaapAgentConversation | undefined {
        return cancelQueuedMessageExtracted(this, conversationId, queuedMessageId);
    }

    dispatchQueuedMessage(conversationId: string, queuedMessageId: string, deliveryMode: import('../common/qaap-agent-conversation').QaapMessageDeliveryMode): import('../common/qaap-agent-conversation').QaapAgentConversation | undefined {
        return dispatchQueuedMessageExtracted(this, conversationId, queuedMessageId, deliveryMode);
    }

    /** Records the task pull request the backend opened or updated for `id` (see `QaapTaskPullRequestService`). */
    recordTaskPullRequest(id: string, taskPullRequest: QaapTaskPullRequest, options?: QaapTaskPullRequestRecordOptions): QaapAgentConversation | undefined {
        return recordTaskPullRequestExtracted(this, id, taskPullRequest, options);
    }

    /** Records the pull request watch state for `id` (see `QaapPullRequestWatchService`). */
    recordPullRequestWatch(id: string, pullRequestWatch: QaapPullRequestWatch, options?: QaapPullRequestWatchRecordOptions): QaapAgentConversation | undefined {
        return recordPullRequestWatchExtracted(this, id, pullRequestWatch, options);
    }

    /** Rewrites the conversation's `qaaq-bg` background jobs through `mutate`, announces and persists them. */
    recordBackgroundJobs(
        id: string,
        mutate: (jobs: readonly QaapAgentBackgroundJob[]) => readonly QaapAgentBackgroundJob[],
    ): QaapAgentConversation | undefined {
        return recordBackgroundJobsExtracted(this, id, mutate);
    }

    linkConversationsToPullRequest(input: QaapLinkConversationsByBranchRequest): number {
        return linkConversationsToPullRequestExtracted(this, input);
    }

    retry(id: string, options?: QaapConversationRetryOptions): Promise<QaapAgentConversation> {
        return retryExtracted(this, id, options);
    }

    cancel(id: string): QaapAgentConversation | undefined {
        return cancelExtracted(this, id);
    }

    cancelRun(id: string, userMessageId: string): QaapAgentConversation | undefined {
        return cancelRunExtracted(this, id, userMessageId);
    }

    rename(id: string, request: QaapRenameAgentConversationRequest): QaapAgentConversation | undefined {
        return this.update(id, { title: request.title });
    }

    update(id: string, request: QaapUpdateAgentConversationRequest): QaapAgentConversation | undefined {
        return updateExtracted(this, id, request);
    }

    fork(id: string): QaapAgentConversation | undefined {
        return forkExtracted(this, id);
    }

    /** `undefined` when no process of the conversation's tasks is alive, else whether they all exited in time. */
    waitForConversationProcesses(id: string): Promise<boolean> | undefined {
        return waitForConversationProcessesExtracted(this, id);
    }

    /** Stops what `id` runs before it is deleted; `undefined` when no process of it is left to wait for. */
    stopForDeletion(id: string): Promise<boolean> | undefined {
        return stopForDeletionExtracted(this, id);
    }

    delete(id: string): boolean {
        return deleteExtracted(this, id);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public visualEvidenceDirectory(conversationId: string): string {
        return visualEvidenceDirectoryHelper(conversationId);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public resolveVisualEvidenceTarget(conv: QaapAgentConversation, targetAgentMessageId: string | undefined, ): QaapAgentMessage | undefined {
        return resolveVisualEvidenceTargetExtracted(this, conv, targetAgentMessageId);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public attachVisualVerificationBlock(conv: QaapAgentConversation, target: QaapAgentMessage, markdown: string, ): QaapAgentConversation {
        return attachVisualVerificationBlockExtracted(this, conv, target, markdown);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public resolveVisualRepairSourceUserMessage(conv: QaapAgentConversation, target: QaapAgentMessage, ): QaapAgentMessage | undefined {
        return resolveVisualRepairSourceUserMessageExtracted(this, conv, target);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public countVisualRepairAttempts(conv: QaapAgentConversation, rootUserMessageId: string): number {
        return countVisualRepairAttemptsHelper(conv, rootUserMessageId);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public buildVisualRepairPrompt(target: QaapAgentMessage, attempt: number): string {
        return buildVisualRepairPromptHelper(target, attempt);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public async failVisualRepairLoop(conv: QaapAgentConversation, sourceUserMessage: QaapAgentMessage, target: QaapAgentMessage, reason: string, ): Promise<QaapAgentConversation> {
        return failVisualRepairLoopExtracted(this, conv, sourceUserMessage, target, reason);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public async continueVisualRepairLoop(conversationId: string, sourceAgentMessageId: string, options?: { readonly propose?: boolean }, ): Promise<QaapAgentConversation | undefined> {
        return continueVisualRepairLoopExtracted(this, conversationId, sourceAgentMessageId, options);
    }

    /** The user accepted the "Fix with agent" proposal on an evidence message. */
    async startVisualRepairProposal(conversationId: string, sourceAgentMessageId: string): Promise<QaapAgentConversation | undefined> {
        return startVisualRepairProposalExtracted(this, conversationId, sourceAgentMessageId);
    }

    async recordVisualVerification(conversationId: string, result: QaapPreviewVisualValidationResult, png: Buffer, targetAgentMessageId?: string, previewUrl?: string, ): Promise<QaapAgentConversation | undefined> {
        return recordVisualVerificationExtracted(this, conversationId, result, png, targetAgentMessageId, previewUrl);
    }

    /**
     * Stores one walked-step screenshot ahead of the flow finalize. The PNG lands on disk
     * immediately (so a dying tab cannot hold conversation state hostage) and is referenced —
     * or swept as an orphan — when {@link recordVisualVerificationFlow} runs.
     */
    async saveVisualEvidenceImage(conversationId: string, png: Buffer): Promise<string | undefined> {
        return saveVisualEvidenceImageHelper(this.conversations, conversationId, png, this.visualEvidenceDirectory(conversationId));
    }

    /**
     * Moves a recorded tour (Playwright writes the webm to a temp path) into the evidence dir.
     * Videos are capped separately from screenshots — a few seconds of webm dwarfs any PNG.
     */
    async saveVisualEvidenceVideo(conversationId: string, sourcePath: string): Promise<string | undefined> {
        return saveVisualEvidenceVideoHelper(this.conversations, conversationId, sourcePath, this.visualEvidenceDirectory(conversationId));
    }

    async recordVisualVerificationVideo(conversationId: string, videoEvidenceId: string, steps: readonly { label: string; result: QaapPreviewVisualValidationResult }[], targetAgentMessageId: string, previewUrl?: string, ): Promise<QaapAgentConversation | undefined> {
        return recordVisualVerificationVideoExtracted(this, conversationId, videoEvidenceId, steps, targetAgentMessageId, previewUrl);
    }

    /**
     * Resolves a served evidence file (`<uuid>` PNG or `<uuid>.webm` video) to its on-disk path.
     * The strict ref validation keeps the route traversal-proof.
     */
    resolveVisualVerificationFile(conversationId: string, evidenceRef: string): { path: string; contentType: string } | undefined {
        return resolveVisualVerificationFileHelper(this.conversations, conversationId, evidenceRef, this.visualEvidenceDirectory(conversationId));
    }

    async recordVisualVerificationFlow(conversationId: string, steps: readonly { label: string; evidenceId: string; result: QaapPreviewVisualValidationResult }[], targetAgentMessageId: string, previewUrl?: string, ): Promise<QaapAgentConversation | undefined> {
        return recordVisualVerificationFlowExtracted(this, conversationId, steps, targetAgentMessageId, previewUrl);
    }

    /**
     * Deletes stored PNGs that no message references and that are older than an hour —
     * leftovers of flows whose finalize never arrived (tab closed mid-walk, budget exhausted).
     * The age guard protects a concurrent tab that is still mid-upload.
     */
    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public async sweepUnreferencedVisualEvidence(conversationId: string): Promise<void> {
        return sweepUnreferencedVisualEvidenceHelper(this.conversations, conversationId, this.visualEvidenceDirectory(conversationId));
    }

    async recordVisualVerificationFailure(
        conversationId: string,
        reason: string,
        targetAgentMessageId: string,
        retryForCodeChanges: boolean = true,
    ): Promise<QaapAgentConversation | undefined> {
        const before = this.conversations.get(conversationId);
        const result = await recordVisualVerificationFailureExtracted(this, conversationId, reason, targetAgentMessageId, retryForCodeChanges);
        // A failure on Qaap's side (not the project's) is a "Qaap repair": queued for an issue in Qaap's repository
        // instead of a repair turn in the user's session. Only a newly attached note counts, not a settled duplicate.
        if (!retryForCodeChanges && result && result !== before) {
            // Only the fixed category leaves the backend: the reason may quote project output.
            this.selfRepairOutbox?.enqueue({ kind: 'visual-capture', category: classifyQaapVisualCaptureFailure(reason), harness: before?.agentId });
        }
        return result;
    }

    recordGitAction(conversationId: string, metadata: ComposerGitActionDisplayMetadata, options: { readonly messageId?: string; readonly replaceMessageId?: string; readonly baselineCommit?: string; } = {}, ): QaapAgentConversation | undefined {
        return recordGitActionExtracted(this, conversationId, metadata, options);
    }

    readVisualVerification(conversationId: string, evidenceId: string): Buffer | undefined {
        return readVisualVerificationExtracted(this, conversationId, evidenceId);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public onTaskChanged(event: QaapAgentTaskEvent): void {
        onTaskChangedExtracted(this, event);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public recordTaskLatencyMarks(conversationId: string, task: QaapAgentTask): void {
        recordTaskLatencyMarksExtracted(this, conversationId, task);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public recordSubmitLatencyMarks(conversationId: string, latencyMarks: QaapCreateAgentConversationRequest['latencyMarks'] | undefined, ): void {
        recordSubmitLatencyMarksExtracted(this, conversationId, latencyMarks);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public async deliverSubtaskMailbox(task: QaapAgentTask): Promise<void> {
        return deliverSubtaskMailboxExtracted(this, task);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public resolveLeaderTaskId(task: QaapAgentTask): string | undefined {
        return resolveLeaderTaskIdExtracted(this, task);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public findConversationIdForLeaderTask(leaderTaskId: string): string | undefined {
        return findConversationIdForLeaderTaskExtracted(this, leaderTaskId);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public findTaskById(id: string): QaapAgentTask | undefined {
        return typeof this.taskRunner.get === 'function'
            ? this.taskRunner.get(id)
            : this.taskRunner.list().find(candidate => candidate.id === id);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public maybeTriggerTeamSynthesis(leaderTaskId: string, conversationId: string): void {
        maybeTriggerTeamSynthesisExtracted(this, leaderTaskId, conversationId);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public finishLeaderTurnAndMaybeSynthesize(conversationId: string, leaderTaskId: string, next: QaapAgentConversation, ): void {
        finishLeaderTurnAndMaybeSynthesizeExtracted(this, conversationId, leaderTaskId, next);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public applyTaskOutput(taskId: string, ref: QaapConversationTaskRef, chunk: string, ): void {
        applyTaskOutputExtracted(this, taskId, ref, chunk);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public applyAgUiTaskOutput(taskId: string, ref: QaapConversationTaskRef, chunk: string, agentId: string, ): void {
        applyAgUiTaskOutputExtracted(this, taskId, ref, chunk, agentId);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public finalizeTurnContextUsage(conv: QaapAgentConversation, taskId: string, agentId: string): QaapAgentConversation {
        return finalizeTurnContextUsageHelper(conv, taskId, this.agentStreamByTaskId);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public ensureAgentStream(taskId: string, agentId: string): QaapAgentStreamAccumulator | undefined {
        return ensureAgentStreamHelper(taskId, agentId, this.agentStreamByTaskId);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public ensureAgUiStream(taskId: string, agentId: string): QaapCliAgUiStreamEmitter {
        return ensureAgUiStreamHelper(taskId, agentId, this.agUiStreamByTaskId);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public parseStructuredLog(agentId: string, log: string, ): {
        content: string;
        segments: QaapAgentMessage['segments'];
        traceEvents: QaapAgentMessage['traceEvents'];
    } | undefined {
        return parseStructuredLogExtracted(this, agentId, log);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public applyAccumulatorStructuredOutput(taskId: string, ref: QaapConversationTaskRef, agentId: string, ): void {
        applyAccumulatorStructuredOutputExtracted(this, taskId, ref, agentId);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public backfillAgentMessageFromStructuredLog(message: QaapAgentMessage, agentId: string, log: string, ): QaapAgentMessage {
        return backfillAgentMessageFromStructuredLogExtracted(this, message, agentId, log);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public resolveStructuredParsedTraceEvents(message: QaapAgentMessage, parsed: { segments?: QaapAgentMessage['segments']; traceEvents?: QaapAgentMessage['traceEvents']; }, ): QaapAgentMessage['traceEvents'] {
        return resolveStructuredParsedTraceEventsExtracted(this, message, parsed);
    }

    /**
     * Goal loop runner callbacks, registered by `QaapAgentGoalLoopRunner` at startup. Absent in
     * unit harnesses that construct the store without the runner.
     */
    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public goalLoopHooks: QaapGoalLoopStoreHooks | undefined;

    setGoalLoopHooks(hooks: QaapGoalLoopStoreHooks | undefined): void {
        this.goalLoopHooks = hooks;
    }

    /** Replaces the conversation's goal loop state and publishes it (`goal_loop` + `updated`). */
    setGoalLoop(conversationId: string, goalLoop: QaapAgentGoalLoopState | undefined): QaapAgentConversation | undefined {
        const conv = this.conversations.get(conversationId);
        if (!conv) {
            return undefined;
        }
        const next: QaapAgentConversation = { ...conv, goalLoop };
        this.conversations.set(conversationId, next);
        this.fire({ type: 'goal_loop', conversationId, cwd: next.cwd, goalLoop });
        this.fire({ type: 'updated', conversation: toConversationSummary(next) });
        if (!goalLoop || isGoalLoopPhaseTerminal(goalLoop.phase)) {
            this.flushPersist();
        } else {
            this.schedulePersist();
        }
        return next;
    }

    /** Which chat opened a thread or wrote in it last. Not activity of its own: the thread keeps its place in the lists. */
    setOpenedBy(conversationId: string, openedBy: QaapAgentConversation['openedBy']): void {
        const conv = this.conversations.get(conversationId);
        if (conv) {
            const next: QaapAgentConversation = { ...conv, openedBy };
            this.conversations.set(conversationId, next);
            this.fire({ type: 'updated', conversation: toConversationSummary(next) });
            this.flushPersist();
        }
    }

    /**
     * Replaces the delegation bookkeeping of a conversation (`delegation` on a child, `delegationParent` on a
     * parent) and persists it at once: the delegation queue and its delivered reports must survive a restart.
     */
    setDelegationState(
        conversationId: string,
        patch: Pick<Partial<QaapAgentConversation>, 'delegation' | 'delegationParent'>,
    ): QaapAgentConversation | undefined {
        const conv = this.conversations.get(conversationId);
        if (!conv) {
            return undefined;
        }
        const next: QaapAgentConversation = { ...conv, ...patch, updatedAt: Date.now() };
        this.conversations.set(conversationId, next);
        this.fire({ type: 'updated', conversation: toConversationSummary(next) });
        this.flushPersist();
        return next;
    }

    /**
     * Desktop ↔ cloud handoff (`doc/qaap-cloud-handoff.md`): inserts a conversation as a whole under its own id, or
     * replaces it, allocating a worktree ordinal so a handoff worktree stays under its project's sidebar card.
     */
    upsertHandoffConversation(conversation: QaapAgentConversation): QaapAgentConversation {
        const previous = this.conversations.get(conversation.id);
        // A mirror (`doc/qaap-auto-cloud-handoff.md`) is no cloud task yet: no ordinal, and no event until it is promoted.
        const worktreeOrdinal = conversation.worktreeOrdinal
            ?? (isQaapHandoffHiddenMirror(conversation.handoff) ? undefined
                : allocateQaapWorktreeOrdinal(this, conversation.cwd, conversation.parallelBaseCwd, conversation.ownerLogin));
        const next: QaapAgentConversation = { ...conversation, ...(worktreeOrdinal ? { worktreeOrdinal } : {}) };
        this.conversations.set(next.id, next);
        this.fireHandoffChange(previous, next);
        this.flushPersist();
        return next;
    }

    /** Desktop ↔ cloud handoff: replaces a conversation with `update(current)` and persists it at once. */
    updateHandoffConversation(id: string, update: (current: QaapAgentConversation) => QaapAgentConversation): QaapAgentConversation | undefined {
        const conv = this.conversations.get(id);
        if (!conv) {
            return undefined;
        }
        const next = update(conv);
        this.conversations.set(id, next);
        this.fireHandoffChange(conv, next);
        this.flushPersist();
        return next;
    }

    /**
     * The live view of a task the phone started on the computer: writes the accepted copy, fires one `message` event per
     * changed message, the queue events and one `remote_live` event. It never fires `updated` (the background services react to it, and
     * they must not act on a view) and never changes `status`: a `streaming` status would make a tenant restart resume
     * the turn here, while the computer runs it. Persisted on the debounced schedule, not at once.
     */
    applyRemoteLive(conversationId: string, next: QaapAgentConversation, changedMessages: readonly QaapAgentMessage[]): QaapAgentConversation | undefined {
        const previous = this.conversations.get(conversationId);
        const live = next.handoff?.live;
        if (!previous || !live || next.id !== conversationId) {
            return undefined;
        }
        const stored: QaapAgentConversation = { ...next, status: previous.status };
        this.conversations.set(conversationId, stored);
        this.fireRemoteLiveDrained(previous, stored);
        for (const message of changedMessages) {
            this.fire({ type: 'message', conversationId, cwd: stored.cwd, message });
        }
        const summary = toConversationSummary(stored);
        this.fire({
            type: 'remote_live', conversationId, cwd: stored.cwd, live, title: summary.title, updatedAt: summary.updatedAt,
            messageCount: summary.messageCount, lastMessagePreview: summary.lastMessagePreview, lastMessageRole: summary.lastMessageRole,
            ...(summary.lastTurnCancelled ? { lastTurnCancelled: true } : {}),
            ...(summary.lastTurnBlocked ? { lastTurnBlocked: true } : {}),
        });
        // After the state that counts them: a client drops the rows of a queue its newest state calls empty.
        const known = new Set((previous.pendingUserMessages ?? []).map(message => message.id));
        for (const message of stored.pendingUserMessages ?? []) {
            if (!known.has(message.id)) {
                this.fire({ type: 'pending-queued', conversationId, cwd: stored.cwd, message });
            }
        }
        this.schedulePersist();
        return stored;
    }

    /** Tells the open transcript which messages no longer wait on the computer. */
    protected fireRemoteLiveDrained(previous: QaapAgentConversation, next: QaapAgentConversation): void {
        const before = previous.pendingUserMessages ?? [];
        const after = next.pendingUserMessages ?? [];
        const drained = before.filter(message => !after.some(item => item.id === message.id));
        if (drained.length > 0) {
            const drainedClientMessageIds = drained.flatMap(message => message.clientMessageId ? [message.clientMessageId] : []);
            this.fire({
                type: 'pending-drained', conversationId: next.id, cwd: next.cwd, drainedCount: drained.length,
                drainedMessageIds: drained.map(message => message.id), ...(drainedClientMessageIds.length > 0 ? { drainedClientMessageIds } : {}),
            });
        }
    }

    /** Announces a handoff write: a mirror stays invisible, and the promotion of one is the conversation's first appearance. */
    protected fireHandoffChange(previous: QaapAgentConversation | undefined, next: QaapAgentConversation): void {
        if (isQaapHandoffHiddenMirror(next.handoff)) {
            return;
        }
        const appeared = !previous || isQaapHandoffHiddenMirror(previous.handoff);
        this.fire({ type: appeared ? 'created' : 'updated', conversation: toConversationSummary(next) });
    }

    /** Replaces the conversation's task plan (roadmap H3.1) and publishes it. */
    /** The wait for a usage limit (`QaapAgentLimitResumeService`). */
    setLimitResume(conversationId: string, limitResume: QaapLimitResume | undefined): QaapAgentConversation | undefined {
        const conv = this.conversations.get(conversationId);
        if (!conv) {
            return undefined;
        }
        const next: QaapAgentConversation = { ...conv, limitResume, updatedAt: Date.now() };
        this.conversations.set(conversationId, next);
        this.fire({ type: 'updated', conversation: toConversationSummary(next) });
        this.flushPersist();
        return next;
    }

    setTaskPlan(conversationId: string, taskPlan: QaapTaskPlan | undefined, patch: Pick<Partial<QaapAgentConversation>, 'interactionModeId'> = {}): QaapAgentConversation | undefined {
        const conv = this.conversations.get(conversationId);
        if (!conv) {
            return undefined;
        }
        const next: QaapAgentConversation = { ...conv, ...patch, taskPlan, updatedAt: Date.now() };
        this.conversations.set(conversationId, next);
        this.fire({ type: 'updated', conversation: toConversationSummary(next) });
        this.flushPersist();
        return next;
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public notifyCancelRequested(conversationId: string): void {
        // Optional: specs build the store from its prototype, without field initializers.
        this.onDidRequestCancelEmitter?.fire(conversationId);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public notifyGoalLoopTurnSettled(settlement: QaapGoalLoopTurnSettlement): boolean {
        // Optional: specs build the store from its prototype, without field initializers.
        this.onDidSettleTurnEmitter?.fire(settlement);
        if (!isGoalLoopActive(this.conversations.get(settlement.conversationId))) {
            return false;
        }
        this.goalLoopHooks?.onTurnSettled(settlement);
        return true;
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public cancelGoalLoopOnConversation(conv: QaapAgentConversation, reason: string): QaapAgentConversation {
        if (!isGoalLoopStateActive(conv.goalLoop)) {
            return conv;
        }
        return { ...conv, goalLoop: finishGoalLoop(conv.goalLoop, 'cancelled', reason, Date.now()) };
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public async applyTaskOutcome(ref: QaapConversationTaskRef, task: QaapAgentTask, ): Promise<QaapWorkflowNodeOutcome> {
        return applyTaskOutcomeExtracted(this, ref, task);
    }

    /**
     * When a model-backed agent exits before producing a real answer, retry the same user turn
     * with the next curated fallback model so the thread keeps moving without user intervention.
     */
    /** Shared re-spawn budget across the auto-continue and model-fallback loops for one user turn. */
    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public hasLoopSpawnBudget(userMessageId: string): boolean {
        return (this.loopSpawnCountByUserMessage.get(userMessageId) ?? 0) < MAX_LOOP_SPAWNS_PER_USER_MESSAGE;
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public recordLoopSpawn(userMessageId: string): void {
        this.loopSpawnCountByUserMessage.set(userMessageId, (this.loopSpawnCountByUserMessage.get(userMessageId) ?? 0) + 1);
    }

    /** Resolve every generated continuation in a chain back to the human-authored root turn. */
    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public resolveLoopBudgetKey(conv: QaapAgentConversation, userMessageId: string): string {
        return resolveLoopBudgetKeyHelper(conv, userMessageId);
    }

    /** Persisted count so a backend restart cannot reset the per-chain auto-continue ceiling. */
    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public countAutoContinueAttempts(conv: QaapAgentConversation, rootUserMessageId: string): number {
        return countAutoContinueAttemptsHelper(conv, rootUserMessageId);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public async maybeRetryTurnWithFallback(conversationId: string, userMessageId: string, agentMessageId: string | undefined, task: QaapAgentTask, conv: QaapAgentConversation, agentMessage: QaapAgentMessage | undefined, turnAgentId: string, startSha?: string, ): Promise<boolean> {
        return maybeRetryTurnWithFallbackExtracted(this, conversationId, userMessageId, agentMessageId, task, conv, agentMessage, turnAgentId, startSha);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public maybeRetryTurnWithFallbackModel(conversationId: string, userMessageId: string, agentMessageId: string | undefined, task: QaapAgentTask, conv: QaapAgentConversation, agentMessage: QaapAgentMessage | undefined, turnAgentId: string, startSha?: string, ): boolean {
        return maybeRetryTurnWithFallbackModelExtracted(this, conversationId, userMessageId, agentMessageId, task, conv, agentMessage, turnAgentId, startSha);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public postAutoContinueMessage(conversationId: string, content: string, conv: QaapAgentConversation, rootUserMessageId: string, turnAgentId: string, turnAgentModel: QaapAgentMessage['turnAgentModel'], ): QaapAgentConversation {
        return postAutoContinueMessageExtracted(this, conversationId, content, conv, rootUserMessageId, turnAgentId, turnAgentModel);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public maybeAutoContinueIncompleteTurn(conversationId: string, conv: QaapAgentConversation, userMessageId: string, agentMessageId?: string, turnAgentId?: string, ): void {
        maybeAutoContinueIncompleteTurnExtracted(this, conversationId, conv, userMessageId, agentMessageId, turnAgentId);
    }

    reportPreviewBootstrapFailure(conversationId: string, reason: string): QaapAgentConversation | undefined {
        return reportPreviewBootstrapFailureExtracted(this, conversationId, reason);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public appendAgentReply(conv: QaapAgentConversation, content: string, runUserMessageId?: string, ): QaapAgentConversation {
        return appendAgentReplyExtracted(this, conv, content, runUserMessageId);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public failTurnBeforeSpawn(id: string, conv: QaapAgentConversation, userMessageId: string, reason: string, ): QaapAgentConversation {
        return failTurnBeforeSpawnExtracted(this, id, conv, userMessageId, reason);
    }

    /**
     * Detect CLI blocking failures that exit 0 but must still open an interactive
     * failure dialog in Work Hub chat (Sign-in for auth; Task failed for quota /
     * rate limits). Covers stream-json `is_error:true` and plain-text Antigravity
     * quota lines ("Individual quota reached…").
     */
    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public resolveCompletedTurnAuthFailureReason(log: string | undefined, agentId?: string): string | undefined {
        return resolveCompletedTurnAuthFailureReasonHelper(log, agentId);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public markTurnFailed(conv: QaapAgentConversation, options: { readonly userMessageId: string; readonly agentMessageId?: string; readonly reason: string; readonly failureBody?: string; readonly status?: QaapAgentConversationStatus; }, ): { readonly conv: QaapAgentConversation; readonly agentMessageId?: string } {
        return markTurnFailedExtracted(this, conv, options);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public finalizeStreamingAgentMessage(conv: QaapAgentConversation, agentMessageId: string | undefined, interruptionReason: string, ): QaapAgentConversation {
        return finalizeStreamingAgentMessageExtracted(this, conv, agentMessageId, interruptionReason);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public clearRunActive(conv: QaapAgentConversation, agentMessageId: string | undefined, ): QaapAgentConversation {
        return clearRunActiveExtracted(this, conv, agentMessageId);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public appendRunCancelledTrace(conv: QaapAgentConversation, agentMessageId: string | undefined, reason: string, ): QaapAgentConversation {
        return appendRunCancelledTraceExtracted(this, conv, agentMessageId, reason);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public detectAgentBlockedNeed(conv: QaapAgentConversation, agentMessageId: string | undefined, ): string | undefined {
        return detectAgentBlockedNeedExtracted(this, conv, agentMessageId);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public appendClosingReportTrace(conv: QaapAgentConversation, agentMessageId: string | undefined, report: QaapAgentClosingReport, ): QaapAgentConversation {
        return appendClosingReportTraceExtracted(this, conv, agentMessageId, report);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public appendCheckpointTrace(conv: QaapAgentConversation, agentMessageId: string | undefined, checkpoint: QaapConversationCheckpoint, ): QaapAgentConversation {
        return appendCheckpointTraceExtracted(this, conv, agentMessageId, checkpoint);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public publishFinalizedAgentMessage(conversationId: string, conv: QaapAgentConversation, agentMessageId: string | undefined, turnAgentId?: string, ): void {
        publishFinalizedAgentMessageExtracted(this, conversationId, conv, agentMessageId, turnAgentId);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public resolveAgentIdForAgentMessage(conv: QaapAgentConversation, agentMessage: QaapAgentMessage): string {
        return resolveAgentIdForAgentMessageHelper(conv, agentMessage);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public resolveTurnAgent(conv: QaapAgentConversation, userContent: string, explicit?: string, options?: { readonly ignoreMentionRouting?: boolean }): string {
        return resolveTurnAgentExtracted(this, conv, userContent, explicit, options);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public isKnownAgentId(agentId: string): boolean {
        return !!this.taskRunner.normalizeAgentId(agentId);
    }

    /**
     * The model to record for a turn run by `turnAgentId`: `model` only when that harness has a picker AND
     * the model belongs to its catalog. A model chosen for another harness (a stale composer, a fallback)
     * is dropped so the transcript never claims a model the CLI never ran. Mirrors the task runner's own
     * `agentModelFitsAgent` filter.
     * @internal Used by the extracted qaap-agent-conversation-store-* modules.
     */
    public modelForTurnAgent(
        turnAgentId: string,
        model: QaapCreateAgentTaskRequest['agentModel'],
        ownerLogin?: string,
    ): QaapCreateAgentTaskRequest['agentModel'] {
        if (!model || !agentSupportsModelPicker(turnAgentId)) {
            return undefined;
        }
        return agentModelFitsAgent(turnAgentId, model, () => this.taskRunner.listModelsForAgent(turnAgentId, ownerLogin))
            ? model
            : undefined;
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public extractAgentMentionFromUserMessage(content: string): string | undefined {
        return extractAgentMentionFromUserMessageExtracted(this, content);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public prepareContextCompactionForTurn(conv: QaapAgentConversation): QaapAgentConversation {
        return prepareContextCompactionForTurnExtracted(this, conv);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public buildContextCompactionSummary(messages: readonly QaapAgentMessage[]): string {
        return buildContextCompactionSummaryHelper(messages);
    }

    protected contextCompactionMessageText(message: QaapAgentMessage): string {
        return contextCompactionMessageTextHelper(message);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public buildTaskCreateRequest(conv: QaapAgentConversation, turnAgentId: string, latencyMarks?: QaapCreateAgentConversationRequest['latencyMarks'], turnUserMessageId?: string, ): QaapCreateAgentTaskRequest {
        return buildTaskCreateRequestExtracted(this, conv, turnAgentId, latencyMarks, turnUserMessageId);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public stripLeadingAgentMention(content: string): string {
        return stripLeadingAgentMentionExtracted(this, content);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public buildPrompt(conv: QaapAgentConversation, turnAgentId = conv.agentId): string {
        return buildPromptExtracted(this, conv, turnAgentId);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public contextPreambleWithCompaction(contextPreamble: string | undefined, summary: string): string {
        return contextPreambleWithCompactionHelper(contextPreamble, summary);
    }

    /** Inject lightweight team-delegation instructions so the leader can spawn sub-tasks via `qaap-task`. */
    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public appendTeamDelegation(prompt: string, turnAgentId: string, ownerLogin?: string): string {
        const agentIds = this.taskRunner.listAgents(ownerLogin).filter(agent => agent.available).map(agent => agent.id);
        return appendTeamDelegationToPrompt(prompt, turnAgentId, agentIds);
    }

    /** Drop repetitive QAIQ/OpenClaude metadata noise from chat transcripts (still kept in task logs). */
    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public filterAgentLogChunk(chunk: string): string {
        return filterAgentLogChunkHelper(chunk);
    }

    /**
     * Derive the auto-summarized title for a conversation from its first user prompt.
     *
     * Delegates to the pure {@link deriveConversationTitle} heuristic (shared with the frontend
     * fallback). This is the single chokepoint used both when a conversation is created and when
     * the first user turn is posted, so an explicit rename ({@link rename}/{@link update}) is never
     * touched. See {@link deriveConversationTitle}'s doc for the documented LLM-title upgrade seam.
     */
    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public deriveTitle(seed: string): string {
        return deriveTitleHelper(seed);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public fire(event: QaapAgentConversationEvent): void {
        if (event.type === 'created' || event.type === 'updated') {
            event = { ...event, conversation: this.withSecretRequestPending(this.withLinkedWorktreeSource(event.conversation)) };
        }
        this.sseBatcher.enqueue(event);
    }

    /** Asks whether a conversation has a private secret request waiting (its own, or a helper's). Set by the secret endpoint. */
    protected secretRequestPendingProvider: ((conversationId: string) => boolean) | undefined;

    /** Registers the live secret-request check used for {@link QaapAgentConversationSummary.secretRequestPending}. */
    setSecretRequestPendingProvider(provider: ((conversationId: string) => boolean) | undefined): void {
        this.secretRequestPendingProvider = provider;
    }

    /**
     * Tells the clients that a conversation's live secret-request flag changed (a request was parked or ended). A flag-only
     * `secret_pending` event, not an `updated`: nothing about the conversation itself changed, so no listener that reacts
     * to conversation changes should run. Transient: the flag is never persisted, and a restart leaves none pending.
     */
    noteSecretRequestPending(conversationId: string): void {
        const conv = this.conversations.get(conversationId);
        if (conv) {
            this.fire({
                type: 'secret_pending',
                conversationId,
                cwd: conv.cwd,
                secretRequestPending: this.secretRequestPendingProvider?.(conversationId) === true,
            });
        }
    }

    /** Whether a private secret request waits for the conversation, its own or a delegated helper's. Transient, from memory. */
    hasSecretRequestPending(conversationId: string): boolean {
        return this.secretRequestPendingProvider?.(conversationId) === true;
    }

    /**
     * Sets `secretRequestPending` on a summary while a request is waiting for its conversation. Works on a copy: the
     * summary cache is shared, so it is never mutated.
     */
    protected withSecretRequestPending(summary: QaapAgentConversationSummary): QaapAgentConversationSummary {
        if (!this.secretRequestPendingProvider?.(summary.id)) {
            return summary;
        }
        return { ...summary, secretRequestPending: true };
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public resolveRunAgentMessageId(conv: QaapAgentConversation, run: { readonly userMessageId: string; readonly agentMessageId?: string }, ): string | undefined {
        return resolveRunAgentMessageIdExtracted(this, conv, run);
    }

    applyAgUiTranscriptEvent(conversationId: string, event: QaapAgUiEvent, run?: { readonly userMessageId: string; readonly turnAgentId?: string; agentMessageId?: string }, ): QaapAgentConversation | undefined {
        return applyAgUiTranscriptEventExtracted(this, conversationId, event, run);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public clearAgUiReducer(agentMessageId: string | undefined): void {
        clearAgUiReducerExtracted(this, agentMessageId);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public stageWireMetricsBaseline(conversationId: string, messageId: string, baseline: QaapAgentConversationEvent, ): void {
        stageWireMetricsBaselineExtracted(this, conversationId, messageId, baseline);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public recordStreamMetrics(event: QaapAgentConversationEvent): void {
        recordStreamMetricsExtracted(this, event);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public fireAgentMessageWireUpdate(conversationId: string, cwd: string, agentId: string, message: QaapAgentMessage, options?: { forceFullMessage?: boolean }, ): void {
        fireAgentMessageWireUpdateExtracted(this, conversationId, cwd, agentId, message, options);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public schedulePersist(): void {
        schedulePersistExtracted(this);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public flushPersist(): void {
        flushPersistExtracted(this);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public tryAutoLinkConversationToGitBranch(conv: QaapAgentConversation): QaapAgentConversation | undefined {
        return tryAutoLinkConversationToGitBranchExtracted(this, conv);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public cwdMatchesGithubRepo(cwd: string, owner: string, repo: string): boolean {
        return cwdMatchesGithubRepoExtracted(this, cwd, owner, repo);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public parseGithubRepoFromCwd(cwd: string): { owner: string; name: string } | undefined {
        return parseGithubRepoFromCwdHelper(cwd, this.readGitSync.bind(this));
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public readGitBranch(cwd: string): string | undefined {
        return readGitBranchHelper(cwd, this.readGitSync.bind(this));
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public async restoreFromDisk(): Promise<void> {
        return restoreFromDiskExtracted(this);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public startTurnWatchdog(): void {
        startTurnWatchdogExtracted(this);
    }

    /**
     * Pause every 'streaming' conversation whose turn went silent past the inactivity timeout or
     * ran past the absolute cap (see `findExpiredStreamingTurns`). Returns whether anything changed, so callers can decide
     * whether to persist.
     *
     * @param resetSurvivorsToIdle Also reset still-within-budget 'streaming' conversations to
     * 'idle' (used only at startup: after a restart the live task handle is gone either way, so a
     * turn under budget can never complete normally — same fallback the store always applied).
     */
    /** Start of the oldest outstanding approval for the current turn. */
    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public pendingApprovalSince(conv: QaapAgentConversation, turnStartMs: number): number | undefined {
        const lastUser = [...conv.messages].reverse().find(message => message.role === 'user' && message.taskId);
        if (!lastUser?.taskId) {
            return undefined;
        }
        const pending = [
            ...this.taskRunner.listPendingQaiqControlRequests(lastUser.taskId),
            ...(this.taskRunner.toolGateAsks?.list(lastUser.taskId) ?? []),
        ];
        return oldestApprovalSince(pending, turnStartMs);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public sweepZombieStreamingTurns(nowMs: number, options?: { readonly resetSurvivorsToIdle?: boolean }): boolean {
        return sweepZombieStreamingTurnsExtracted(this, nowMs, options);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public forceStopZombieTurn(turn: QaapExpiredStreamingTurn, limits: QaapTurnWatchdogLimits): boolean {
        return forceStopZombieTurnExtracted(this, turn, limits);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public async maybeAutoResumeInterruptedTurn(conversationId: string, nowMs: number): Promise<boolean> {
        return maybeAutoResumeInterruptedTurnExtracted(this, conversationId, nowMs);
    }

    /** ADR-002 turnstile: whether restart-resume is governed by the chat-turn workflow graph. */
    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public isTurnGraphEnabled(): boolean {
        return isTurnGraphEnabledHelper();
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public async resumeInterruptedTurnViaGraph(conv: QaapAgentConversation, turnUserMessage: QaapAgentMessage, rootUserMessage: QaapAgentMessage, turnAgentId: string, nowMs: number, ): Promise<boolean> {
        return resumeInterruptedTurnViaGraphExtracted(this, conv, turnUserMessage, rootUserMessage, turnAgentId, nowMs);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public settleChatTurnRun(task: QaapAgentTask, outcome: QaapWorkflowNodeOutcome = resolveChatTurnOutcome(task.state)): void {
        settleChatTurnRunExtracted(this, task, outcome);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public findLiveChatTurnRun(conv: QaapAgentConversation, rootUserMessageId: string): QaapPersistedWorkflowRun | undefined {
        return findLiveChatTurnRunExtracted(this, conv, rootUserMessageId);
    }

    /** The durable tried-model keys of a run's fallback ladder ({@link QAAP_CHAT_TURN_TRIED_MODELS_ARTIFACT}). */
    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public readTriedFallbackModels(record: QaapPersistedWorkflowRun | undefined): readonly string[] {
        return readTriedFallbackModelsHelper(record);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public countDurableLoopSpawns(conv: QaapAgentConversation, rootUserMessageId: string, record: QaapPersistedWorkflowRun | undefined, ): number {
        return countDurableLoopSpawnsExtracted(this, conv, rootUserMessageId, record);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public async maybeRetryTurnWithFallbackModelViaGraph(conversationId: string, userMessageId: string, agentMessageId: string | undefined, task: QaapAgentTask, conv: QaapAgentConversation, agentMessage: QaapAgentMessage | undefined, turnAgentId: string, startSha?: string, ): Promise<boolean> {
        return maybeRetryTurnWithFallbackModelViaGraphExtracted(this, conversationId, userMessageId, agentMessageId, task, conv, agentMessage, turnAgentId, startSha);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public async reapOrphanedChatTurnRuns(): Promise<void> {
        return reapOrphanedChatTurnRunsExtracted(this);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public interruptStreamingTurnForRestart(conversationId: string, nowMs: number): boolean {
        return interruptStreamingTurnForRestartExtracted(this, conversationId, nowMs);
    }

    /** Throttle persist-failure warnings so a sustained disk error can't spam the log every 500ms. */
    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public persistFailureLoggedAtMs = 0;
    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public persistChain: Promise<void> = Promise.resolve();

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public async persist(): Promise<void> {
        return persistExtracted(this);
    }

    /**
     * Legacy namespace (`agent-conversations`) holding the single aggregate row. It is read for the
     * migration and after a rollback, and is never written by the store.
     * @internal Used by the extracted qaap-agent-conversation-store-* modules.
     */
    public getSqliteStore(): QaapSqliteStore {
        return this.sqliteStore ??= new QaapSqliteStore({
            databasePath: resolveQaapSqlitePath(INDEX_PATH),
            namespace: QAAP_CONVERSATION_LEGACY_NAMESPACE,
            legacyPath: INDEX_PATH,
        });
    }

    /**
     * Row-per-conversation namespace (`agent-conversations.v2`) in the same database file as
     * {@link getSqliteStore}. Source of truth once the migration is recorded.
     * @internal Used by the extracted qaap-agent-conversation-store-* modules.
     */
    public getSqliteStoreV2(): QaapSqliteStore {
        return this.sqliteRowsStore ??= new QaapSqliteStore({
            databasePath: resolveQaapSqlitePath(INDEX_PATH),
            namespace: QAAP_CONVERSATION_ROWS_NAMESPACE,
        });
    }

    /**
     * Backend shutdown hook: stops the sweep and writes only the pending conversation rows,
     * synchronously and within a time budget, so what changed since the last debounced persist is not
     * lost on a clean stop.
     */
    onStop(): void {
        stopFullConversationSweep(this);
        if (this.persistTimer !== undefined) {
            clearTimeout(this.persistTimer);
            this.persistTimer = undefined;
        }
        try {
            flushConversationRowsSync(this);
        } catch (error) {
            this.conversationWriteFailed = true;
            console.error('[qaap-agent-conversation-store] failed to flush conversations on shutdown:', error);
        }
    }

    /**
     * State of the conversation storage, for the health check and the HTTP API.
     *
     * @returns the restore failure, if any, and whether the last write failed.
     */
    storageHealth(): { readonly failure: string | undefined; readonly writeFailed: boolean } {
        return { failure: this.conversationStorageFailure, writeFailed: this.conversationWriteFailed };
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public captureGitSha(cwd: string): string | undefined {
        return captureGitShaHelper(cwd, this.readGitSync.bind(this));
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public computeGitDiffStats(cwd: string, startSha?: string): Promise<{ added: number; removed: number; files?: number } | undefined> {
        return computeGitDiffStatsHelper(cwd, startSha, this.readGit.bind(this));
    }

    /** Async twin of {@link readGitSync} for the turn-settle path: same tenant worker, same 4s budget. */
    public readGit(cwd: string, args: readonly string[]): Promise<QaapGitRunResult> {
        try {
            const direct = this.tenantSpawn.startGitInSandboxDirectly?.(cwd, args);
            const wrapped = direct ? { file: 'git', args } : this.tenantSpawn.wrapGitForTenant(cwd, args);
            return runGitAsync(wrapped.file, wrapped.args, { cwd, timeoutMs: 4000, maxBuffer: 64 * 1024 * 1024, direct });
        } catch (error) {
            return Promise.resolve({ status: null, stdout: '', stderr: error instanceof Error ? error.message : String(error) });
        }
    }

    /**
     * The git values a new turn at `cwd` starts from, read off the event loop, when a task sandbox owns `cwd`: read
     * synchronously, each would start a Node process and block the backend until it ends. `undefined` elsewhere. Never fails;
     * what is not known within {@link TURN_START_GIT_TIMEOUT_MS} is left out, as when a synchronous read times out.
     */
    public readTurnStartGit(cwd: string): Promise<QaapTurnStartGit> | undefined {
        try {
            if (!this.tenantSpawn.runsShortCommandsDirectly?.(cwd)) {
                return undefined;
            }
        } catch {
            // A folder that cannot be resolved must not fail the turn: the synchronous reads answer nothing then.
            return undefined;
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        const expired = new Promise<QaapTurnStartGit>(resolve => {
            timer = setTimeout(() => resolve({}), TURN_START_GIT_TIMEOUT_MS);
        });
        return Promise.race([readTurnStartGitHelper(cwd, this.readGit.bind(this)), expired]).finally(() => clearTimeout(timer));
    }

    /** Read Git metadata through the validated tenant worker; never reopen the host Git boundary. */
    protected readGitSync(cwd: string, args: readonly string[]): SpawnSyncReturns<string> {
        const wrapped = this.tenantSpawn.wrapGitForTenant(cwd, args);
        return spawnSync(wrapped.file, wrapped.args, {
            cwd,
            encoding: 'utf8',
            timeout: 4000,
            maxBuffer: 64 * 1024 * 1024,
            env: qaapGitReadEnv(),
            stdio: ['ignore', 'pipe', 'pipe'],
        });
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public captureCheckpoint(cwd: string, conversationId: string, messageId: string, label: string, stats?: { added: number; removed: number }, treeId?: string, ): Promise<QaapConversationCheckpoint | undefined> {
        return captureCheckpointExtracted(this, cwd, conversationId, messageId, label, stats, treeId);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public discardCheckpointRef(cwd: string, ref: string): Promise<void> {
        return discardCheckpointRefExtracted(this, cwd, ref);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public checkpointLabel(content: string): string {
        return checkpointLabelHelper(content);
    }

    async rewindToMessage(conversationId: string, messageId: string, options?: QaapRewindRestoreOptions): Promise<QaapAgentConversation | undefined> {
        return rewindToMessageExtracted(this, conversationId, messageId, options);
    }

    async restoreCheckpoint(conversationId: string, checkpointId: string, options?: QaapRewindRestoreOptions): Promise<QaapAgentConversation | undefined> {
        return restoreCheckpointExtracted(this, conversationId, checkpointId, options);
    }

    /** Dry run of a checkpoint restore or message rewind: per-file safe/unsafe classification. */
    async previewRewind(
        conversationId: string,
        target: { readonly checkpointId?: string; readonly messageId?: string },
    ): Promise<QaapRewindPreviewDTO | undefined> {
        return previewRewindExtracted(this, conversationId, target);
    }

    /** @internal Used by the extracted qaap-agent-conversation-store-* modules. */
    public isDirectory(target: string): boolean {
        return isDirectoryHelper(target);
    }
}
