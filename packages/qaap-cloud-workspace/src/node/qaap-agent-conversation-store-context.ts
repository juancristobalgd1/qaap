// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

// The shared contract between `QaapAgentConversationStore` and the `*Extracted` free functions in
// the `qaap-agent-conversation-store-{diff2,live-status2,render2,activity2,streaming2,timeline2,
// tool-pills2,thought-brief2}.ts` cluster. Each extracted function receives `this` (the store) typed
// as `QaapAgentConversationStoreContext` instead of `any`. Only members actually referenced through
// `ctx.` across that cluster are listed here — see `qaap-agent-conversation-store.ts`, which
// `implements` this interface, for the real implementation and documentation of each member.
//
// `import type` throughout to avoid a runtime import cycle with the extracted modules (several of
// which are imported back into `qaap-agent-conversation-store.ts`).

import type { QaapAgentEffortLevel } from '@theia/qaap-shared-core/lib/common/qaap-agent-effort';
import type { QaapAgentClosingReport } from '../common/qaap-agent-closing-report';
import type { Emitter } from '@theia/core/lib/common/event';
import type { QaapGitBufferRunResult, QaapGitRunResult } from './qaap-agent-conversation-store-git';
import type { QaapConversationEventLog, QaapConversationLogEntry } from './qaap-conversation-event-log';
import type { QaapSqliteStore } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import type { QaapTrackedConversationMap } from './qaap-tracked-conversation-map';
import type {
    QaapAgentConversation,
    QaapAgentConversationEvent,
    QaapAgentConversationStatus,
    QaapAgentMessage,
    QaapConversationCheckpoint,
    QaapCreateAgentConversationRequest,
} from '../common/qaap-agent-conversation';
import type { QaapAgentStreamAccumulator } from '@theia/qaap-shared-core/lib/common/qaap-cli-transcript-stream';
import type { QaapCliAgUiStreamEmitter } from '@theia/qaap-shared-core/lib/common/qaap-cli-ag-ui-stream';
import type { QaapWorkflowNodeOutcome } from '../common/qaap-workflow-ir';
import type { QaapExpiredStreamingTurn, QaapTurnWatchdogLimits } from '../common/qaap-agent-turn-watchdog';
import type { QaapTurnWaitLedger } from '../common/qaap-turn-wait-ledger';
import type { QaapPersistedWorkflowRun, QaapWorkflowRunStore } from './qaap-workflow-run-store';
import type { QaapAgentTask, QaapAgentTaskEvent, QaapCreateAgentTaskRequest } from '../common/qaap-agent-task';
import type { QaapAgentTaskRunner } from './qaap-agent-task-runner';
import type { QaapBillingStore } from './qaap-billing-store';
import type { QaapTenantSpawnService } from './qaap-tenant-spawn-service';
import type { QaapObservability } from './qaap-observability';
import type { QaapAgentConversationSseBatcher } from '../common/qaap-agent-conversation-sse-batcher';
import type { QaapConversationStreamMetricsCollector } from '@theia/qaap-shared-core/lib/common/qaap-agent-stream-metrics';
import type { QaapAgentMessageWireSnapshot } from '@theia/qaap-shared-core/lib/common/qaap-agent-message-wire-delta';
import type {
    QaapAgUiEvent,
    QaapAgUiTraceReducerState,
} from '@theia/qaap-shared-core/lib/common/qaap-ag-ui-transcript-adapter';
import type { QaapConversationTaskRef, QaapGoalLoopTurnSettlement } from './qaap-agent-conversation-store-constants';

/**
 * Members of {@link QaapAgentConversationStore} that the `*Extracted` helper functions access via
 * `ctx.`. This interface is the seam between the class and the free functions it delegates to —
 * see `doc/coding-guidelines.md` for why the store prefers property injection / delegated helper
 * functions over one monolithic class body.
 */
export interface QaapAgentConversationStoreContext {

    // ─── Injected services ──────────────────────────────────────────────────
    readonly taskRunner: QaapAgentTaskRunner;
    readonly billingStore: QaapBillingStore | undefined;
    readonly observability: QaapObservability | undefined;
    readonly tenantSpawn: QaapTenantSpawnService;
    readonly workflowRuns: QaapWorkflowRunStore | undefined;

    // ─── State maps / sets ──────────────────────────────────────────────────
    /**
     * Live conversations, one row each in SQLite. Invariant: a conversation object is an immutable
     * value. Change it only by building a new object and calling `set`; never mutate it in place.
     * `set` marks the row dirty. A change that bypasses it is still found by hash at the next persist
     * (ids read through `get`) or by the bounded sweep, and is logged as a bug.
     */
    readonly conversations: QaapTrackedConversationMap;
    /** Optional so narrow unit-test fakes of the context keep compiling. */
    readonly worktreeOrdinalHighWater?: Map<string, number>;
    readonly chatTurnRunByTask: Map<string, { runId: string; ownerLogin?: string; nodeId: string }>;
    readonly visualVerificationInFlight: Set<string>;
    readonly taskToConversation: Map<string, QaapConversationTaskRef>;
    readonly subtaskMailboxDelivered: Set<string>;
    readonly teamSynthesisTriggeredForLeader: Set<string>;
    readonly pendingTeamSynthesisForLeader: Set<string>;
    readonly modelFallbackTriedByUserMessage: Map<string, Set<string>>;
    readonly loopSpawnCountByUserMessage: Map<string, number>;
    readonly agentStreamByTaskId: Map<string, QaapAgentStreamAccumulator>;
    readonly agUiStreamByTaskId: Map<string, QaapCliAgUiStreamEmitter>;
    readonly lastWireMessageById: Map<string, QaapAgentMessageWireSnapshot>;
    readonly agUiReducerByAgentMessageId: Map<string, QaapAgUiTraceReducerState>;
    readonly wireMetricsBaselines: Map<string, QaapAgentConversationEvent>;
    readonly streamMetrics: QaapConversationStreamMetricsCollector;
    readonly onDidChangeEmitter: Emitter<QaapAgentConversationEvent>;
    readonly eventLog: QaapConversationEventLog;
    readonly onDidChangeStampedEmitter: Emitter<QaapConversationLogEntry>;

    drainTimers: Map<string, ReturnType<typeof setTimeout>>;
    restoreReady: Promise<void>;
    sseBatcher: QaapAgentConversationSseBatcher;
    persistTimer: ReturnType<typeof setTimeout> | undefined;
    sqliteStore: QaapSqliteStore | undefined;
    turnWatchdogTimer: ReturnType<typeof setInterval> | undefined;
    /** Tasks the turn watchdog is stopping as `interrupted`; their settle keeps the watchdog's reason. */
    readonly turnWatchdogPausedTaskIds: Set<string>;
    /** Memory-only approval-wait totals per running turn; the watchdog counts working time with them. */
    readonly turnWaitLedger: QaapTurnWaitLedger;
    persistFailureLoggedAtMs: number;
    /** Duration of the last completed store write; drives the adaptive streaming persist debounce. */
    lastPersistDurationMs: number | undefined;
    persistChain: Promise<void>;
    /** Last high-water JSON written to the v2 namespace; `undefined` forces the next write. */
    persistedHighWaterJson: string | undefined;
    /** False until the v2 migration and load finished; writes are skipped before that. */
    conversationRowsReady: boolean;
    /** Why the restore failed. Set: conversations are unavailable (HTTP 503, unhealthy `/qaap/api/health`). */
    conversationStorageFailure: string | undefined;
    /** The last write of conversation rows failed; a later successful write clears it. */
    conversationWriteFailed: boolean;
    fullSweepTimer: ReturnType<typeof setInterval> | undefined;
    /** Ids the sweep still has to look at; refilled when it runs empty. */
    conversationSweepQueue: string[];

    // ─── Persistence / lifecycle ────────────────────────────────────────────
    persist(): Promise<void>;
    /** Legacy namespace (`agent-conversations`): read for the migration and after a rollback, never written. */
    getSqliteStore(): QaapSqliteStore;
    /** Row-per-conversation namespace (`agent-conversations.v2`): the source of truth after migration. */
    getSqliteStoreV2(): QaapSqliteStore;
    schedulePersist(): void;
    flushPersist(): void;
    restoreFromDisk(): Promise<void>;
    startTurnWatchdog(): void;
    reapOrphanedChatTurnRuns(): Promise<void>;

    // ─── Conversation lookups / mutation ────────────────────────────────────
    drainPendingMessages(conversationId: string): void;
    enqueuePendingMessage(
        conv: QaapAgentConversation,
        userMessage: QaapAgentMessage,
        turnAgentId?: string,
        sealedTurnModel?: QaapCreateAgentTaskRequest['agentModel'],
        clientMessageId?: string,
    ): QaapAgentConversation;
    maybeDrainAtToolRoundBoundary(conversationId: string): void;
    interruptConversationRuns(conversationId: string): void;
    getActiveTaskIdsForConversation(conversationId: string): string[];
    hasOtherActiveTaskForConversation(conversationId: string, exceptTaskId: string): boolean;
    hasActiveTaskForUserMessage(conversationId: string, userMessageId: string, exceptTaskId: string): boolean;
    settleStatusForRun(
        conversationId: string,
        finishedTaskId: string,
        settled: QaapAgentConversationStatus,
    ): QaapAgentConversationStatus;
    postUserMessage(
        id: string,
        content: string,
        agentOverride?: string,
        agentModelOverride?: QaapCreateAgentTaskRequest['agentModel'],
        autoApproveOverride?: boolean,
        interactionModeId?: string,
        approvalPolicyId?: string,
        toolApprovalRules?: QaapCreateAgentConversationRequest['toolApprovalRules'],
        latencyMarks?: QaapCreateAgentConversationRequest['latencyMarks'],
        internal?: import('./qaap-agent-conversation-store-constants').PostUserMessageInternalOptions,
        deliveryMode?: import('../common/qaap-agent-conversation').QaapMessageDeliveryMode,
        effort?: QaapAgentEffortLevel,
    ): QaapAgentConversation;
    applyAgUiTranscriptEvent(
        conversationId: string,
        event: QaapAgUiEvent,
        run?: { readonly userMessageId: string; readonly turnAgentId?: string; agentMessageId?: string },
    ): QaapAgentConversation | undefined;
    reportPreviewBootstrapFailure(conversationId: string, reason: string): QaapAgentConversation | undefined;

    // ─── Visual verification / repair loop ──────────────────────────────────
    visualEvidenceDirectory(conversationId: string): string;
    resolveVisualEvidenceTarget(
        conv: QaapAgentConversation,
        targetAgentMessageId: string | undefined,
    ): QaapAgentMessage | undefined;
    attachVisualVerificationBlock(
        conv: QaapAgentConversation,
        target: QaapAgentMessage,
        markdown: string,
    ): QaapAgentConversation;
    resolveVisualRepairSourceUserMessage(
        conv: QaapAgentConversation,
        target: QaapAgentMessage,
    ): QaapAgentMessage | undefined;
    countVisualRepairAttempts(conv: QaapAgentConversation, rootUserMessageId: string): number;
    buildVisualRepairPrompt(target: QaapAgentMessage, attempt: number): string;
    failVisualRepairLoop(
        conv: QaapAgentConversation,
        sourceUserMessage: QaapAgentMessage,
        target: QaapAgentMessage,
        reason: string,
    ): Promise<QaapAgentConversation>;
    continueVisualRepairLoop(
        conversationId: string,
        sourceAgentMessageId: string,
        options?: { readonly propose?: boolean },
    ): Promise<QaapAgentConversation | undefined>;
    sweepUnreferencedVisualEvidence(conversationId: string): Promise<void>;

    // ─── Task lifecycle / structured output ─────────────────────────────────
    onTaskChanged(event: QaapAgentTaskEvent): void;
    recordTaskLatencyMarks(conversationId: string, task: QaapAgentTask): void;
    recordSubmitLatencyMarks(
        conversationId: string,
        latencyMarks: QaapCreateAgentConversationRequest['latencyMarks'] | undefined,
    ): void;
    deliverSubtaskMailbox(task: QaapAgentTask): Promise<void>;
    resolveLeaderTaskId(task: QaapAgentTask): string | undefined;
    findConversationIdForLeaderTask(leaderTaskId: string): string | undefined;
    findTaskById(id: string): QaapAgentTask | undefined;
    maybeTriggerTeamSynthesis(leaderTaskId: string, conversationId: string): void;
    finishLeaderTurnAndMaybeSynthesize(conversationId: string, leaderTaskId: string, next: QaapAgentConversation): void;
    applyTaskOutput(taskId: string, ref: QaapConversationTaskRef, chunk: string): void;
    applyAgUiTaskOutput(taskId: string, ref: QaapConversationTaskRef, chunk: string, agentId: string): void;
    finalizeTurnContextUsage(conv: QaapAgentConversation, taskId: string, agentId: string): QaapAgentConversation;
    ensureAgentStream(taskId: string, agentId: string): QaapAgentStreamAccumulator | undefined;
    ensureAgUiStream(taskId: string, agentId: string): QaapCliAgUiStreamEmitter;
    parseStructuredLog(agentId: string, log: string): {
        content: string;
        segments: QaapAgentMessage['segments'];
        traceEvents: QaapAgentMessage['traceEvents'];
    } | undefined;
    applyAccumulatorStructuredOutput(taskId: string, ref: QaapConversationTaskRef, agentId: string): void;
    backfillAgentMessageFromStructuredLog(message: QaapAgentMessage, agentId: string, log: string): QaapAgentMessage;
    resolveStructuredParsedTraceEvents(
        message: QaapAgentMessage,
        parsed: { segments?: QaapAgentMessage['segments']; traceEvents?: QaapAgentMessage['traceEvents'] },
    ): QaapAgentMessage['traceEvents'];
    applyTaskOutcome(ref: QaapConversationTaskRef, task: QaapAgentTask): Promise<QaapWorkflowNodeOutcome>;
    /** Tells listeners a Stop reached the conversation (even an idle one), so delegation can cancel its children. */
    notifyCancelRequested(conversationId: string): void;
    /** Reports a settled turn to an active goal loop; returns whether the loop is active (it then owns the follow-up). */
    notifyGoalLoopTurnSettled(settlement: QaapGoalLoopTurnSettlement): boolean;
    /** Ends an active goal loop as `cancelled` on the given snapshot (composer Stop). */
    cancelGoalLoopOnConversation(conv: QaapAgentConversation, reason: string): QaapAgentConversation;

    // ─── Auto-continue / model-fallback loop budget ─────────────────────────
    hasLoopSpawnBudget(userMessageId: string): boolean;
    recordLoopSpawn(userMessageId: string): void;
    resolveLoopBudgetKey(conv: QaapAgentConversation, userMessageId: string): string;
    countAutoContinueAttempts(conv: QaapAgentConversation, rootUserMessageId: string): number;
    maybeRetryTurnWithFallback(
        conversationId: string,
        userMessageId: string,
        agentMessageId: string | undefined,
        task: QaapAgentTask,
        conv: QaapAgentConversation,
        agentMessage: QaapAgentMessage | undefined,
        turnAgentId: string,
        startSha?: string,
    ): Promise<boolean>;
    maybeRetryTurnWithFallbackModel(
        conversationId: string,
        userMessageId: string,
        agentMessageId: string | undefined,
        task: QaapAgentTask,
        conv: QaapAgentConversation,
        agentMessage: QaapAgentMessage | undefined,
        turnAgentId: string,
        startSha?: string,
    ): boolean;
    postAutoContinueMessage(
        conversationId: string,
        content: string,
        conv: QaapAgentConversation,
        rootUserMessageId: string,
        turnAgentId: string,
        turnAgentModel: QaapAgentMessage['turnAgentModel'],
    ): QaapAgentConversation;
    maybeAutoContinueIncompleteTurn(
        conversationId: string,
        conv: QaapAgentConversation,
        userMessageId: string,
        agentMessageId?: string,
        turnAgentId?: string,
    ): void;

    // ─── Turn finalization / failure handling ───────────────────────────────
    appendAgentReply(conv: QaapAgentConversation, content: string, runUserMessageId?: string): QaapAgentConversation;
    failTurnBeforeSpawn(
        id: string,
        conv: QaapAgentConversation,
        userMessageId: string,
        reason: string,
    ): QaapAgentConversation;
    resolveCompletedTurnAuthFailureReason(log: string | undefined, agentId?: string): string | undefined;
    markTurnFailed(
        conv: QaapAgentConversation,
        options: {
            readonly userMessageId: string;
            readonly agentMessageId?: string;
            readonly reason: string;
            readonly failureBody?: string;
            readonly status?: QaapAgentConversationStatus;
        },
    ): { readonly conv: QaapAgentConversation; readonly agentMessageId?: string };
    finalizeStreamingAgentMessage(
        conv: QaapAgentConversation,
        agentMessageId: string | undefined,
        interruptionReason: string,
    ): QaapAgentConversation;
    clearRunActive(conv: QaapAgentConversation, agentMessageId: string | undefined): QaapAgentConversation;
    appendRunCancelledTrace(
        conv: QaapAgentConversation,
        agentMessageId: string | undefined,
        reason: string,
    ): QaapAgentConversation;
    detectAgentBlockedNeed(conv: QaapAgentConversation, agentMessageId: string | undefined): string | undefined;
    appendClosingReportTrace(
        conv: QaapAgentConversation,
        agentMessageId: string | undefined,
        report: QaapAgentClosingReport,
    ): QaapAgentConversation;
    appendCheckpointTrace(
        conv: QaapAgentConversation,
        agentMessageId: string | undefined,
        checkpoint: QaapConversationCheckpoint,
    ): QaapAgentConversation;
    publishFinalizedAgentMessage(
        conversationId: string,
        conv: QaapAgentConversation,
        agentMessageId: string | undefined,
        turnAgentId?: string,
    ): void;

    // ─── Prompt / agent routing ──────────────────────────────────────────────
    resolveAgentIdForAgentMessage(conv: QaapAgentConversation, agentMessage: QaapAgentMessage): string;
    resolveTurnAgent(conv: QaapAgentConversation, userContent: string, explicit?: string, options?: { readonly ignoreMentionRouting?: boolean }): string;
    isKnownAgentId(agentId: string): boolean;
    modelForTurnAgent(turnAgentId: string, model: QaapCreateAgentTaskRequest['agentModel'], ownerLogin?: string): QaapCreateAgentTaskRequest['agentModel'];
    extractAgentMentionFromUserMessage(content: string): string | undefined;
    prepareContextCompactionForTurn(conv: QaapAgentConversation): QaapAgentConversation;
    buildContextCompactionSummary(messages: readonly QaapAgentMessage[]): string;
    buildTaskCreateRequest(
        conv: QaapAgentConversation,
        turnAgentId: string,
        latencyMarks?: QaapCreateAgentConversationRequest['latencyMarks'],
        turnUserMessageId?: string,
    ): QaapCreateAgentTaskRequest;
    /**
     * Spawn gate that copies the composer attachments of a worktree conversation into its worktree before the turn's
     * agent starts (bounded, never rejects); undefined when there is nothing to copy. Optional so test fakes need not
     * provide it.
     */
    seedWorktreeTurnAttachments?(conv: QaapAgentConversation): Promise<void> | undefined;
    /** Prompt lines of composer attachments kept in the attachment store, for the owner `ownerLogin` (absent without one). */
    attachmentPromptLines?(refs: readonly import('@theia/qaap-shared-core/lib/common/qaap-agent-attachment-contract').QaapAgentAttachmentRef[], ownerLogin: string | undefined): string[];
    /** Absolute storage paths of the existing, agent-readable image attachments of `refs`, owned by `ownerLogin`. */
    attachmentImagePaths?(refs: readonly import('@theia/qaap-shared-core/lib/common/qaap-agent-attachment-contract').QaapAgentAttachmentRef[], ownerLogin: string | undefined): string[];
    /** Absolute owner directory of the attachments of `ownerLogin` (a harness's read-only extra directory). */
    attachmentReadDirectory?(ownerLogin: string | undefined): string | undefined;
    /** Drops a deleted conversation's references to stored attachments (files no conversation references are deleted). */
    releaseConversationAttachments?(conversationId: string): void;
    /** Records that a conversation references stored attachments (idempotent). */
    bindConversationAttachments?(conversationId: string, attachmentIds: readonly string[]): void;
    stripLeadingAgentMention(content: string): string;
    buildPrompt(conv: QaapAgentConversation, turnAgentId: string): string;
    contextPreambleWithCompaction(contextPreamble: string | undefined, summary: string): string;
    appendTeamDelegation(prompt: string, turnAgentId: string, ownerLogin?: string): string;
    filterAgentLogChunk(chunk: string): string;
    deriveTitle(seed: string): string;

    // ─── Events / streaming wire protocol ───────────────────────────────────
    fire(event: QaapAgentConversationEvent): void;
    resolveRunAgentMessageId(
        conv: QaapAgentConversation,
        run: { readonly userMessageId: string; readonly agentMessageId?: string },
    ): string | undefined;
    clearAgUiReducer(agentMessageId: string | undefined): void;
    stageWireMetricsBaseline(conversationId: string, messageId: string, baseline: QaapAgentConversationEvent): void;
    recordStreamMetrics(event: QaapAgentConversationEvent): void;
    fireAgentMessageWireUpdate(
        conversationId: string,
        cwd: string,
        agentId: string,
        message: QaapAgentMessage,
        options?: { forceFullMessage?: boolean },
    ): void;

    // ─── Git integration ─────────────────────────────────────────────────────
    /** See `QaapAgentConversationStore.readTurnStartGit`. Optional so test fakes need not provide it. */
    readTurnStartGit?(cwd: string): Promise<import('./qaap-agent-conversation-store-git').QaapTurnStartGit> | undefined;
    tryAutoLinkConversationToGitBranch(conv: QaapAgentConversation): QaapAgentConversation | undefined;
    cwdMatchesGithubRepo(cwd: string, owner: string, repo: string): boolean;
    parseGithubRepoFromCwd(cwd: string): { owner: string; name: string } | undefined;
    readGitBranch(cwd: string): string | undefined;
    mutatingGit(cwd: string, args: string[], env?: NodeJS.ProcessEnv, timeoutMs?: number, input?: string | Buffer): Promise<QaapGitRunResult>;
    mutatingGitBuffer(cwd: string, args: string[], timeoutMs?: number, env?: NodeJS.ProcessEnv, maxBuffer?: number): Promise<QaapGitBufferRunResult>;
    /** Serialize an async git job with every other checkpoint/restore job on the same repository. */
    runSerializedGit<T>(cwd: string, job: () => Promise<T>): Promise<T>;
    captureGitSha(cwd: string): string | undefined;
    computeGitDiffStats(cwd: string, startSha?: string): Promise<{ added: number; removed: number; files?: number } | undefined>;
    /** Read-only git through the tenant worker (same seam as the turn settle path). */
    readGit(cwd: string, args: readonly string[]): Promise<QaapGitRunResult>;
    /**
     * Not serialized by itself: callers wrap it (plus related git) in {@link runSerializedGit}. `treeId`
     * reuses a worktree snapshot the caller already took, so the worktree is scanned once per turn.
     */
    captureCheckpoint(
        cwd: string,
        conversationId: string,
        messageId: string,
        label: string,
        stats?: { added: number; removed: number },
        treeId?: string,
    ): Promise<QaapConversationCheckpoint | undefined>;
    /** Best-effort removal of a checkpoint ref that ended up not recorded on the conversation. */
    discardCheckpointRef(cwd: string, ref: string): Promise<void>;
    checkpointLabel(content: string): string;
    isDirectory(target: string): boolean;

    // ─── Watchdog / restart-resume (ADR-002 turn graph) ─────────────────────
    pendingApprovalSince(conv: QaapAgentConversation, turnStartMs: number): number | undefined;
    sweepZombieStreamingTurns(nowMs: number, options?: { readonly resetSurvivorsToIdle?: boolean }): boolean;
    forceStopZombieTurn(turn: QaapExpiredStreamingTurn, limits: QaapTurnWatchdogLimits): boolean;
    maybeAutoResumeInterruptedTurn(conversationId: string, nowMs: number): Promise<boolean>;
    isTurnGraphEnabled(): boolean;
    resumeInterruptedTurnViaGraph(
        conv: QaapAgentConversation,
        turnUserMessage: QaapAgentMessage,
        rootUserMessage: QaapAgentMessage,
        turnAgentId: string,
        nowMs: number,
    ): Promise<boolean>;
    settleChatTurnRun(task: QaapAgentTask, outcome?: QaapWorkflowNodeOutcome): void;
    findLiveChatTurnRun(conv: QaapAgentConversation, rootUserMessageId: string): QaapPersistedWorkflowRun | undefined;
    readTriedFallbackModels(record: QaapPersistedWorkflowRun | undefined): readonly string[];
    countDurableLoopSpawns(
        conv: QaapAgentConversation,
        rootUserMessageId: string,
        record: QaapPersistedWorkflowRun | undefined,
    ): number;
    maybeRetryTurnWithFallbackModelViaGraph(
        conversationId: string,
        userMessageId: string,
        agentMessageId: string | undefined,
        task: QaapAgentTask,
        conv: QaapAgentConversation,
        agentMessage: QaapAgentMessage | undefined,
        turnAgentId: string,
        startSha?: string,
    ): Promise<boolean>;
    interruptStreamingTurnForRestart(conversationId: string, nowMs: number): boolean;
}
