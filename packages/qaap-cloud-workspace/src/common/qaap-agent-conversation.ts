// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { QaapAgentClosingReport } from './qaap-agent-closing-report';
import type { QaapExternalTaskOrigin } from './qaap-external-task';
import type { QaapDelegationIsolation } from './qaap-agent-delegation-protocol';
import type { QaapTurnUsage } from './qaap-turn-usage';
import type { QaapAgentAttachmentRef } from '@theia/qaap-shared-core/lib/common/qaap-agent-attachment-contract';
import type { QaapProviderRetryStatus } from '@theia/qaap-shared-core/lib/common/qaap-pi-json-stream';
import { buildConversationListMetrics } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-list-metrics';
import { agentActivityField, excerptConversationMessageError, isLastTurnBlocked, isLastTurnCancelled } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import type { QaapAgentConversationIsolation, QaapAgentModelFallbackReason } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { resolveMessagePreviewText } from '@theia/qaap-shared-core/lib/common/qaap-agent-message-content';
import { sideChatVisibleTitle } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-side-chat';
import { isSuccessfulAgentMessageInConversation } from '@theia/qaap-shared-core/lib/common/qaap-agent-turn-outcome';
import {
    agentMessageHasVisualVerificationMarker,
    conversationLikelyNeedsVisualVerification,
} from '@theia/qaap-shared-core/lib/common/qaap-visual-verification';
import {
    DEFAULT_QAAP_CONTEXT_WINDOW,
    estimateConversationContextBreakdown,
    type QaapAgentContextUsage,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-context-usage';
import type { QaapLinkedPullRequest } from '@theia/qaap-adapters/lib/common/qaap-github-api-types';
import type { QaapTaskPullRequest } from '@theia/qaap-shared-core/lib/common/qaap-task-pull-request';
import {
    summarizePullRequestWatch,
    type QaapPullRequestWatch,
    type QaapPullRequestWatchSummary,
} from '@theia/qaap-shared-core/lib/common/qaap-pull-request-watch';
import type { QaapTaskPlan } from '@theia/qaap-shared-core/lib/common/qaap-task-plan';
import {
    lastUserMessageAt,
    summarizeDisplayedBackgroundJobs,
    type QaapAgentBackgroundJob,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-background-job';
import type { QaapAgentMessageWireDelta } from '@theia/qaap-shared-core/lib/common/qaap-agent-message-wire-delta';
import type { QaapAgentTaskReview, QaapAgentTaskState, QaapAgentTaskVerification, QaapCreateAgentTaskQaiqModel } from './qaap-agent-task';
import type { QaapTurnLatencyMark } from '@theia/qaap-shared-core/lib/common/qaap-agent-stream-metrics';
import type { QaapAgentGoalLoopPhase, QaapAgentGoalLoopState } from './qaap-agent-goal-loop';
import type { QaapAgentEffortLevel } from '@theia/qaap-shared-core/lib/common/qaap-agent-effort';
import type { QaapConversationHandoffState } from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-transfer-protocol';
import type { QaapRemoteLiveView } from '@theia/qaap-adapters/lib/common/qaap-remote-control-protocol';
import type { QaapLimitResume } from '@theia/qaap-shared-core/lib/common/qaap-limit-resume';
import { promptSuggestionSummaryField, type QaapPromptSuggestion } from '@theia/qaap-shared-core/lib/common/qaap-prompt-suggestion';

/** Where a conversation came from when it is not a plain thread: only a side chat today. */
export type QaapAgentConversationOrigin = 'side-chat';

/** HTTP base path for the persistent agent-conversation endpoints. */
export const QAAP_AGENT_CONVERSATION_API_PATH = '/qaap/api/agent-conversations';

// ─── Delivery modes ──────────────────────────────────────────────────────────

/**
 * How a user message is delivered when the conversation already has an agent running.
 *
 * Inspired by the patterns used by Cursor ("Send after current message" / "Stop & send" /
 * Multitask), Claude Code (`pendingMessages` drained at tool-round boundaries), and Codex
 * (`delivery: "queued"` vs `steer`). See `PLAN_MULTITASK_DELIVERY_MODES.md` for the full
 * design rationale.
 *
 * - `'queue'` (default): the message is enqueued in `pendingUserMessages` and processed
 *   when the running agent finishes its turn. Multiple queued messages may be batched into
 *   a single agent turn (optimization B).
 * - `'parallel'`: spawn a **new conversation** in an isolated git worktree (never a
 *   second agent on the same tree). No write conflicts; the original turn keeps going.
 * - `'interrupt'`: the running agent is cancelled and the new message is processed
 *   immediately. Equivalent to Cursor "Stop & send" / Codex "Steer".
 */
export type QaapMessageDeliveryMode = 'queue' | 'parallel' | 'interrupt';

/** Default delivery mode when the client does not specify one. */
export const QAAP_DEFAULT_DELIVERY_MODE: QaapMessageDeliveryMode = 'queue';

/**
 * A user message enqueued while an agent was already running. Drained when the agent
 * finishes its turn (mode `'queue'`). Multiple pending messages may be batched into a
 * single agent turn.
 */
export interface QaapPendingUserMessage {
    readonly pluginIds?: readonly string[];
    /** Composer attachments kept in the attachment store (never in the project); refs come from the store, not the client. */
    readonly attachments?: readonly QaapAgentAttachmentRef[];
    readonly id: string;
    readonly content: string;
    readonly createdAt: number;
    readonly turnAgentId?: string;
    readonly turnAgentModel?: QaapCreateAgentTaskQaiqModel;
    readonly clientMessageId?: string;
}

/** Optional auto-approve scopes under the {@code approve-for-me} preset. File edits are always included. */
export interface QaapAgentToolApprovalRules {
    readonly shell?: boolean;
    readonly network?: boolean;
}

export type QaapAgentConversationStatus =
    /** No turn is in flight; ready to accept the next user message. */
    | 'idle'
    /** A user message is being processed by the agent. */
    | 'streaming'
    /** The agent turn is visually settled (tools done, answer shown) but the backend VPS task is still attached. */
    | 'settled'
    /** Last agent turn failed (the conversation can still accept a follow-up message). */
    | 'failed';

export type QaapAgentMessageRole = 'user' | 'agent';

/** Structured blocks parsed from QAIQ {@code stream-json} output (thinking, tools, text). */
export type QaapAgentMessageSegment =
    | { readonly type: 'text'; readonly content: string }
    | { readonly type: 'thinking'; readonly content: string }
    | {
        readonly type: 'tool';
        readonly toolUseId: string;
        readonly name: string;
        readonly args: string;
        readonly finished: boolean;
        readonly result?: string;
        readonly parentToolUseId?: string;
    };

export interface QaapAgentMessage {
    readonly pluginIds?: readonly string[];
    /** Composer attachments kept in the attachment store (never in the project); refs come from the store, not the client. */
    readonly attachments?: readonly QaapAgentAttachmentRef[];
    readonly id: string;
    readonly role: QaapAgentMessageRole;
    readonly content: string;
    /** Correlates this persisted user row with the client-only optimistic row it confirms. */
    readonly clientMessageId?: string;
    /**
     * On a side chat's first user message: the background the agent reads in front of the text. Kept apart from
     * {@link content} so no transcript shows it; the agent prompt includes it (`buildPromptExtracted`).
     */
    readonly contextPreamble?: string;
    /** Structured execution trace for AG-UI style providers. */
    readonly traceEvents?: import('@theia/qaap-shared-core/lib/common/qaap-transcript-trace-model').QaapTranscriptTraceEventDTO[];
    /** Present for agent turns driven by QAIQ stream-json. */
    readonly segments?: QaapAgentMessageSegment[];
    /** Epoch milliseconds. */
    readonly createdAt: number;
    /** When set on a user message, points at the agent-task spawned for that turn. */
    readonly taskId?: string;
    /**
     * Where this message's turn ran, once the conversation moved between the desktop and the cloud
     * (`doc/qaap-cloud-handoff.md`). Absent: the side holding the conversation (always for conversations that never moved).
     */
    readonly executionLocation?: 'local' | 'cloud';
    /**
     * On a user message: the verdict its turn settled with, persisted so task pull requests read it
     * after the task runner pruned or lost the task (restart).
     */
    readonly turnVerdict?: QaapAgentTurnVerdict;
    /**
     * Set on the user message that triggered a turn: which agent (`'qaiq'`, `'claude'`, `'codex'`, …)
     * actually drove it. Unlike {@link QaapAgentConversation.agentId} — which is per-conversation and
     * gets overwritten by every subsequent turn — this is per-message, so historical turns can still
     * be attributed correctly after the conversation's active agent has since changed.
     */
    readonly turnAgentId?: string;
    /**
     * Set alongside {@link turnAgentId}: the model (provider + vendor + modelId) that drove this
     * turn, including after a mid-turn fallback-model retry picked a different one than the
     * conversation's current default.
     */
    readonly turnAgentModel?: QaapCreateAgentTaskQaiqModel;
    /**
     * Set on a user message whose turn was re-run on a fallback model because the model the turn
     * was sent with was reported unavailable: the model that was asked for. {@link turnAgentModel}
     * is then the fallback that actually ran. Drives the transcript notice and the composer adopting
     * the fallback model for this conversation.
     */
    readonly fallbackFromModel?: QaapCreateAgentTaskQaiqModel;
    /** Why {@link fallbackFromModel} was replaced. */
    readonly fallbackReason?: QaapAgentModelFallbackReason;
    /** Original user turn that owns this backend-generated auto-continuation chain. */
    readonly autoContinueRootMessageId?: string;
    /**
     * Human-authored root turn whose visual result this backend-generated repair belongs to.
     * Persisted separately from {@link autoContinueRootMessageId} so the visual loop keeps its own
     * strict attempt budget while still sharing the global re-spawn ceiling with every other loop.
     */
    readonly visualRepairRootMessageId?: string;
    /** 1-based visual repair attempt. Backend-generated user messages only. */
    readonly visualRepairAttempt?: number;
    /** Agent evidence message whose failed render caused this repair turn. */
    readonly visualRepairSourceAgentMessageId?: string;
    /**
     * Set on an agent evidence message whose failed render is offered as a repair proposal. The
     * repair turn starts only when the user accepts it (see startVisualRepairProposal); absent when
     * the repair was started automatically (QAAP_VISUAL_REPAIR_AUTO).
     */
    readonly visualRepairProposedAt?: number;
    /**
     * How many times this turn has been auto-resumed after a backend restart (OOM/redeploy). Held
     * on the root user message and persisted so the ceiling survives further restarts: a turn whose
     * own work is what saturated memory cannot loop restart→resume→OOM forever. See
     * {@code maybeAutoResumeInterruptedTurn}.
     */
    readonly restartResumeCount?: number;
    /**
     * Set on an agent message: the user message whose run produced it. An agent message is
     * created lazily on its run's first output and appended at the end of the array, so with
     * several runs sharing one session the array order alone (`[userA, userB, agentA, agentB]`)
     * no longer identifies the driving turn — walking back to the nearest user message pairs
     * `agentA` with `userB`. Anything that must address a specific run (the per-run stop, the
     * provenance badge) reads this instead; see {@code resolveRunUserMessageId}.
     */
    readonly runUserMessageId?: string;
    /** When the user message's task ended unsuccessfully — short reason for the UI. */
    readonly error?: string;
    /**
     * Set on an agent message while ITS run is still streaming. With several agents sharing one
     * session the conversation status cannot say which turns are live, so the per-run stop (and
     * anything else that must address one run) keys off this instead.
     */
    readonly runActive?: boolean;
    /** Immutable end time for this agent turn, independent of later conversation updates. */
    readonly runFinishedAt?: number;
    /**
     * When this user message was produced by batching multiple queued messages into a single
     * agent turn (delivery mode `'queue'` + optimization B), this holds the IDs of the original
     * pending messages that were merged. Enables the UI to show "3 messages combined" and
     * preserves traceability.
     */
    readonly batchedFromMessageIds?: ReadonlyArray<string>;
    /**
     * Client-generated correlation IDs of the pending messages merged into this batched user turn.
     * Lets both the backend idempotency guard and browser queue reconciliation retire every member
     * of the batch, not only the first message's {@link clientMessageId}.
     */
    readonly batchedFromClientMessageIds?: ReadonlyArray<string>;
    /** Set on user messages posted by the goal loop: the 1-based loop iteration this turn is. */
    readonly goalLoopIteration?: number;
    /**
     * Set on a user message posted by the pull request watch (not typed by the user): `attempt` is the
     * counted autofix attempt (absent for a turn woken by a review or comment, which is not counted).
     */
    readonly pullRequestWake?: { readonly mode: 'watch' | 'autofix'; readonly attempt?: number };
    /**
     * A message the agent read while its turn already ran (the id is of the message that started the turn). It stands
     * before the reply of that turn, which answers both.
     */
    readonly joinedTurnOfMessageId?: string;
    /** Set on a user message a person sent from the composer (not generated by Qaap: wakes, delegation, plans…). */
    readonly sentByPerson?: boolean;
    /** Set on a follow-up that the agent leading a subagent sent it: its turn is the subagent's, like its first one. */
    readonly delegatedFollowUp?: boolean;
    /**
     * Set on a user message re-posted by Retry: which attempt of the same request this turn is
     * (2 for the first retry, 3 for the second, …). Omitted on the original attempt.
     */
    readonly retryAttempt?: number;
    /** Set on a user message whose turn started without its pre-turn snapshot: "Discard changes" cannot be offered for it. */
    readonly undoCopyMissing?: boolean;
}

/** What a turn was asked: its message and what the user added while it ran, for a turn that is started again. */
export function withJoinedQaapInstructions(messages: readonly QaapAgentMessage[], message: QaapAgentMessage): string {
    return [message, ...messages.filter(candidate => candidate.joinedTurnOfMessageId === message.id)].map(({ content }) => content).join('\n\n');
}

/**
 * The human message a turn goes back to: through the turn that a message joined while it ran, and through the turns Qaap
 * itself continued.
 */
export function resolveQaapTurnRootId(messages: readonly QaapAgentMessage[], messageId: string): string {
    const message = messages.find(candidate => candidate.id === messageId);
    const start = message?.joinedTurnOfMessageId ? messages.find(candidate => candidate.id === message.joinedTurnOfMessageId) ?? message : message;
    return start?.autoContinueRootMessageId ?? start?.id ?? messageId;
}

/**
 * Live, non-terminal phase of the in-flight turn that the agent output alone cannot reveal —
 * the wait for a free slot before the agent starts, and the runner's automatic post-turn verification (repo checks +
 * bounded fix turns).
 * Cleared as soon as the turn settles.
 */
export interface QaapAgentConversationTurnPhase {
    /** `'waiting'`: the agent has not started, the turn waits for a free slot. */
    readonly kind: 'verifying' | 'waiting';
    /** `'running'`: repo checks execute; `'fixing'`: an automatic fix turn repairs a red check; `'queued'`: waiting. */
    readonly status: 'running' | 'fixing' | 'queued';
    /** Fix attempt number (0 during the first verification pass). */
    readonly attempt: number;
    readonly maxAttempts: number;
    readonly startedAt: number;
    /** What a waiting turn waits for: another task of this user (their plan's limit), of this project, or the server. */
    readonly waitingFor?: 'plan' | 'project' | 'server';
    /** With `waitingFor: 'plan'`: how many agents the plan runs at once. */
    readonly limit?: number;
    /** With `waitingFor: 'plan'`: a larger plan would run more. */
    readonly upgradable?: boolean;
}

export interface QaapContextCompaction {
    readonly status: 'running' | 'complete';
    readonly summary?: string;
    readonly startedAt: number;
    readonly completedAt?: number;
    readonly compactedMessageCount: number;
    readonly sourceMessageCount: number;
}

/** A working-tree snapshot anchored to a conversation turn (Timeline / rollback). */
export interface QaapConversationCheckpoint {
    readonly id: string;
    /** The user message id whose turn produced this snapshot. */
    readonly messageId: string;
    readonly label: string;
    /** Git commit object that captures the full working tree at capture time. */
    readonly commit: string;
    /** Ref keeping {@link commit} alive against GC (`refs/qaap/checkpoints/...`). */
    readonly ref: string;
    readonly capturedAt: number;
    readonly added?: number;
    readonly fileSummary?: import('@theia/qaap-shared-core/lib/common/qaap-turn-diff-stats').QaapTurnFileSummary;
    readonly removed?: number;
    /**
     * Set on the undo snapshot taken before a restore/rewind: the checkpoint commit that restore
     * wrote back. Rewind previews use it as the "last state Qaap produced" baseline.
     */
    readonly restoredFrom?: string;
    /**
     * `'pre-turn'`: snapshot taken right before the turn of {@link messageId} spawned its agent, so a
     * cancelled turn's partial edits can be discarded. Omitted on the regular post-turn snapshots.
     */
    readonly kind?: 'pre-turn';
}

/** How a turn settled: the task's outcome and the verification / review verdicts. */
export interface QaapAgentTurnVerdict {
    readonly taskState: QaapAgentTaskState;
    readonly verification?: QaapAgentTaskVerification;
    readonly review?: QaapAgentTaskReview;
    /** What the agent said it needs from the user when the turn ended blocked. */
    readonly blockedNeed?: string;
    /** The turn ran with a read-only workspace (exploration). */
    readonly readOnly?: boolean;
    /** The task's deterministic closing report, kept here so it outlives the pruned task. */
    readonly closingReport?: QaapAgentClosingReport;
    /** What the turn consumed, when the harness reported it (see `qaap-turn-usage.ts`). Absent on older turns. */
    readonly usage?: QaapTurnUsage;
    readonly settledAt: number;
}

/** The chat that opened a thread, or wrote in it last (`qaap-agent-threads-service.ts`). */
export interface QaapConversationOpener {
    readonly conversationId: string;
    /** The work it asked for has not been reported back yet. */
    readonly awaitingReport?: boolean;
}

/**
 * Set on a child created by `qaaq_delegate` (see `qaap-agent-delegation-protocol.ts`). Absent on every
 * other conversation, so existing records stay valid.
 */
export interface QaapConversationDelegation {
    /** The parent turn (its user message id) that created the child; scopes the per-turn child cap. */
    readonly parentTurnId?: string;
    readonly isolation: QaapDelegationIsolation;
    /** Depth of the delegation tree; children are always depth 1. */
    readonly depth: number;
    /**
     * Set on a helper whose parent task was started by a person when the helper was created or last followed up: the
     * parent task id. Its turns then get `request_secret`. Cleared (absent) when the parent was not attended.
     */
    readonly secretAttendedViaParentTaskId?: string;
    /** Commit of the parent's HEAD when the child was created; the base of its diff stat. */
    readonly baseSha?: string;
    /**
     * The human turn the creating turn belongs to (itself, or the root of a backend follow-up). The per-turn
     * child cap and the follow-up cap count per root, so follow-up turns cannot multiply them.
     */
    readonly rootTurnId?: string;
    /** First message of a child waiting for a concurrency slot. Durable: the queue survives a restart. */
    readonly pendingPrompt?: string;
    /**
     * Attachment refs of the parent's latest user message, snapshotted when the child was queued (not re-read at
     * drain time, when the parent may have posted a newer message). Dropped with `pendingPrompt` at drain or cancel.
     */
    readonly pendingAttachments?: readonly QaapAgentAttachmentRef[];
    /** Why the child could never start (its first message failed, or it was lost before starting). */
    readonly startFailure?: string;
    /** The parent (or a cancel of the parent's turn) stopped this child. */
    readonly cancelRequested?: boolean;
    /** When the parent received this child's report (wait or follow-up turn). Durable: delivered exactly once. */
    readonly deliveredAt?: number;
    /** When `qaaq_child_apply` brought this child's change into the parent. */
    readonly appliedAt?: number;
    /**
     * When an `apply` left this child's change half-applied with conflict markers in the parent: applying again
     * would duplicate the hunks that did apply, so further applies are refused (`already-applied`).
     */
    readonly applyConflictAt?: number;
    /** When the child's worktree was cleaned up (removed, or committed to its branch and removed). */
    readonly worktreeCollectedAt?: number;
    /** The child commit that `qaaq_child_apply` applied or merged into the parent (pinned so git keeps it after the branch is gone). */
    readonly appliedHeadSha?: string;
    /** When `qaaq_child_apply` (mode `discard`) removed this child's worktree and branch: it can no longer be applied or continued. */
    readonly discardedAt?: number;
    /** SHA-256 hex of the original `request.prompt` the parent sent; identifies a re-sent task after a backend restart. */
    readonly promptDigest?: string;
}

/**
 * The part of {@link QaapConversationDelegation} that list views and the live feed carry: everything but the
 * queued first message (a prompt of up to tens of KB per child), which `queued` stands in for.
 */
export type QaapConversationDelegationSummary = Omit<QaapConversationDelegation, 'pendingPrompt' | 'pendingAttachments'> & { readonly queued?: true };

/** Durable delegation bookkeeping of a PARENT conversation (absent until it delegates). */
export interface QaapConversationDelegationParent {
    /** Backend follow-up turns posted per root human turn, bounded by `QAAP_AGENT_DELEGATION_MAX_FOLLOW_UPS`. */
    readonly followUps: Readonly<Record<string, number>>;
    /** Root turn the user cancelled: its children's reports never wake the parent. */
    readonly suppressedRootTurnId?: string;
}

/** A persistent multi-turn thread with an agent, tied to a working directory. */
export interface QaapAgentConversation {
    readonly id: string;
    /** Absolute working directory the agent is invoked in. */
    readonly cwd: string;
    /** Agent id (e.g. `'claude'`, `'codex'`, `'shell'`). */
    readonly agentId: string;
    /** Explicit model for this thread (user picker), not the global Settings alias. */
    readonly agentModel?: QaapCreateAgentTaskQaiqModel;
    /** @deprecated Use {@link agentModel}. */
    readonly qaiqModel?: QaapCreateAgentTaskQaiqModel;
    /** Best-effort title, derived from the first user message. */
    readonly title: string;
    readonly status: QaapAgentConversationStatus;
    readonly createdAt: number;
    /** Last real user or agent activity. Backend restart recovery never moves it (see `interruptedAt`). */
    readonly updatedAt: number;
    /**
     * When a backend restart interrupted this turn. Recovery records it here instead of touching
     * `updatedAt`, so restarts do not reorder the sidebar. Optional: absent when never interrupted.
     */
    readonly interruptedAt?: number;
    readonly messages: QaapAgentMessage[];
    /** User-flagged "high priority" — surfaces at the top of project lists. */
    readonly priority?: boolean;
    /** User-flagged "paused" — sinks to the bottom; active turn is cancelled when paused. */
    readonly paused?: boolean;
    /** User-flagged "archived" — hidden from the main task list, accessible via filter. */
    readonly archived?: boolean;
    /**
     * When `false`, agent turns require manual CLI approval (will hang unattended).
     * Omitted/`true` enables YOLO / auto-approve for background runs.
     */
    readonly autoApprove?: boolean;
    /** Resolved cross-project context (frontend PromptService), prepended to each agent turn's prompt. */
    readonly contextPreamble?: string;
    /** Last composer interaction mode (`agent`, `plan`, `ask`) — drives QAIQ CLI flags. */
    readonly interactionModeId?: string;
    /** Reasoning effort last chosen in the composer; kept on the conversation for later turns. */
    readonly effort?: QaapAgentEffortLevel;
    /** Last composer approval preset — drives QAIQ permission mode when auto-approve is on. */
    readonly approvalPolicyId?: string;
    /** Optional scopes under {@code approve-for-me} (shell / network). Edits are always included. */
    readonly toolApprovalRules?: QaapAgentToolApprovalRules;
    /** Set on conversations created via {@link fork} — points at the parent's id. */
    readonly forkedFromId?: string;
    /** Base repository root an isolated worktree conversation was derived from (its own cwd is a worktree). */
    readonly parallelBaseCwd?: string;
    /** Branch of the dedicated git worktree this conversation runs in (composer "New Worktree"). */
    readonly worktreeBranch?: string;
    /**
     * Per-source-project worktree number (1-based), allocated once by the server when the
     * conversation is created in a worktree of {@link parallelBaseCwd}. The UI labels the worktree
     * `<projectName>_<n>`; the on-disk hash directory stays the internal key.
     */
    readonly worktreeOrdinal?: number;
    /** Working-tree snapshots captured per turn — the Timeline / rollback feature. */
    readonly checkpoints?: QaapConversationCheckpoint[];
    /**
     * Task baseline moved forward by a task commit made from the composer: the first baseline with the committed
     * paths at their committed content. Overrides the first pre-turn checkpoint so the changes panel and the next
     * commit stop counting already committed work (which made the next commit of the same file a 409).
     */
    readonly taskBaselineCommit?: string;
    /**
     * Ground-truth git diff stats computed via `git diff --numstat` at turn completion.
     * These take priority over the text-parsed estimates in {@link buildConversationListMetrics}.
     */
    readonly gitDiffAdded?: number;
    readonly gitDiffRemoved?: number;
    /** When set, this thread is tied to a GitHub pull request (Work Hub inbox). */
    readonly linkedPullRequest?: QaapLinkedPullRequest;
    /** Pull request the backend opened for this task with its evidence (`QaapTaskPullRequestService`). */
    readonly taskPullRequest?: QaapTaskPullRequest;
    /** `false`: the user turned "Create PR when done" off for this thread. Omitted means on. */
    readonly taskPullRequestEnabled?: boolean;
    /** `false`: the user turned "Fix CI and reviews automatically" off (doc/qaap-pr-autofix.md). Omitted means on. */
    readonly taskPullRequestAutofix?: boolean;
    /** Pull request watched by `QaapPullRequestWatchService` so checks/reviews wake the agent. */
    readonly pullRequestWatch?: QaapPullRequestWatch;
    /** Last background jobs started with `qaaq-bg` (`QaapAgentBackgroundJobService`), newest last. */
    readonly backgroundJobs?: readonly QaapAgentBackgroundJob[];
    /** Editable plan of this task and its fan-out to subtasks (`doc/qaap-task-plan-fanout.md`). */
    readonly taskPlan?: QaapTaskPlan;
    /** Set on a subtask's child conversation: the conversation whose plan created it. */
    readonly parentConversationId?: string;
    /** Set on a side chat: a quick conversation opened beside another one (`doc/qaap-side-chat.md`). */
    readonly origin?: QaapAgentConversationOrigin;
    /** Set on a side chat: the conversation it was opened from. Not the plan-fan-out link (`parentConversationId`). */
    readonly sideChatParentId?: string;
    /** Set on a subtask's child conversation: its subtask id in the parent's {@link taskPlan}. */
    readonly taskPlanSubtaskId?: string;
    /** Set when the task was started from outside the app (a GitHub issue): doc/qaap-external-task-inputs.md. */
    readonly externalTask?: QaapExternalTaskOrigin;
    /** Set on a thread another chat opened or wrote in (`qaaq_thread_start` / `qaaq_thread_send`): that chat, and whether it still has to hear how this ended. */
    readonly openedBy?: QaapConversationOpener;
    /** The chat whose agent opened this conversation (`qaaq_thread_start`): it is listed under it. Never changes, unlike `openedBy`. */
    readonly openedFromId?: string;
    /** Set on a child started by `qaaq_delegate`: its parent turn, isolation and base commit. */
    readonly delegation?: QaapConversationDelegation;
    /** Set on a parent once it delegated: follow-up accounting (see `qaap-agent-delegation-service.ts`). */
    readonly delegationParent?: QaapConversationDelegationParent;
    /** Latest context snapshot when the agent CLI reports stream-json usage. */
    readonly contextUsage?: QaapAgentContextUsage;
    /** Denominator for the context meter (defaults to {@link DEFAULT_QAAP_CONTEXT_WINDOW}). */
    readonly contextWindowSize?: number;
    /** When true, {@link contextUsage} is absent and the UI may show a transcript-based estimate. */
    readonly contextUsageEstimated?: boolean;
    /** Internal long-context summary used for future turns and rendered as a transcript system marker. */
    readonly contextCompaction?: QaapContextCompaction;
    /** Login of the user who owns this conversation — used for multi-tenant isolation. */
    readonly ownerLogin?: string;
    /**
     * User messages enqueued while an agent was running (delivery mode `'queue'`). Drained
     * when the running agent finishes its turn. Multiple pending messages may be batched into
     * a single agent turn to save tokens. See {@link QaapPendingUserMessage}.
     */
    readonly pendingUserMessages?: ReadonlyArray<QaapPendingUserMessage>;
    /** Set when the user stops a turn while messages are queued; automatic drain is suspended until the user sends or discards them. */
    readonly pendingUserMessagesPaused?: boolean;
    /** "Until done" goal loop driving this conversation (kept after it ends for the UI). */
    readonly goalLoop?: QaapAgentGoalLoopState;
    /** Live phase of the in-flight turn (automatic verification). Only meaningful while streaming. */
    readonly turnPhase?: QaapAgentConversationTurnPhase;
    /** Provider retry Pi reports while it waits out a saturated or rate-limited model. Only while streaming. */
    readonly providerRetry?: QaapProviderRetryStatus;
    /**
     * Pre-turn checkpoint of the most recent CANCELLED turn, published once that turn's agent
     * process has exited, so the UI can offer "Discard changes". Cleared by the next turn.
     */
    readonly discardCheckpointId?: string;
    /**
     * Desktop ↔ cloud handoff lease (`doc/qaap-cloud-handoff.md`): where the conversation lives and its epoch. Absent for
     * conversations that never moved. Only the side named by `state` accepts new turns.
     */
    readonly handoff?: QaapConversationHandoffState;
    /**
     * Set on a task the phone started on this computer: the computer's marker that its remote control and live publishing
     * apply to this conversation. Never set in the cloud.
     */
    readonly remoteControl?: {
        readonly requestId: string;
        readonly since: number;
        readonly lastMessageAt?: number;
        readonly lastPushedAt?: number;
    };
    /**
     * Next prompt the harness predicted after a turn (Claude Code `--prompt-suggestions`), tied to that turn's task.
     * Kept as received; summaries offer it only while that turn is still the latest (`currentQaapPromptSuggestion`).
     */
    readonly promptSuggestion?: QaapPromptSuggestion;
    /** A turn ended by a usage limit that runs again when the limit resets (see `QaapAgentLimitResumeService`). */
    readonly limitResume?: QaapLimitResume;
}

/** Summary row used by list endpoints — omits messages to keep payloads small. */
export interface QaapAgentConversationSummary {
    readonly id: string;
    readonly cwd: string;
    /**
     * Transient, never persisted: true while a private secret request waits for this conversation, its own or a
     * delegated helper's (the helper's card then shows here too). Absent otherwise. Set by the server's conversation
     * store from the secret service's memory, so a restart leaves nothing pending.
     */
    readonly secretRequestPending?: boolean;
    /** Desktop ↔ cloud handoff lease, see {@link QaapAgentConversation.handoff}. */
    readonly handoff?: Pick<QaapConversationHandoffState, 'state' | 'epoch' | 'lastSyncAt' | 'auto' | 'mirrorAt' | 'pendingDevice' | 'deviceFailure' | 'movedToDevice' | 'movedHereAt' | 'arriving' | 'live'>;
    /** The computer's remote-control marker, see {@link QaapAgentConversation.remoteControl}. */
    readonly remoteControl?: QaapAgentConversation['remoteControl'];
    readonly agentId: string;
    readonly title: string;
    readonly status: QaapAgentConversationStatus;
    readonly createdAt: number;
    readonly updatedAt: number;
    readonly messageCount: number;
    /** Excerpt of the most recent message — handy for list-view previews. */
    readonly lastMessagePreview?: string;
    /** Excerpt of the most recent message's persisted failure reason, when it failed. */
    readonly lastMessageError?: string;
    /** The latest turn ended because someone pressed Stop / Cancel run — not a finish, not a failure. */
    readonly lastTurnCancelled?: boolean;
    /** The latest turn ended with a question or a need only the user can answer. */
    readonly lastTurnBlocked?: boolean;
    /** Role of the most recent message, so the UI can render "you said…" vs. "agent replied…". */
    readonly lastMessageRole?: QaapAgentMessageRole;
    /**
     * When the agent last wrote (see `resolveQaapConversationAgentActivityAt`); the unread dot
     * compares this, not `updatedAt`, with the user's read mark. Absent when the user spoke last.
     */
    readonly lastAgentActivityAt?: number;
    readonly priority?: boolean;
    readonly paused?: boolean;
    /** User-flagged "archived" — hidden from the main task list. */
    readonly archived?: boolean;
    /** Present and `false` when the user disabled YOLO for this thread. */
    readonly autoApprove?: boolean;
    /** Last explicit model picked in the composer for this thread. */
    readonly agentModel?: QaapCreateAgentTaskQaiqModel;
    /** @deprecated Use {@link agentModel}. */
    readonly qaiqModel?: QaapCreateAgentTaskQaiqModel;
    /** Agent sealed onto the most recently started user turn. Unlike {@link agentId}, this is turn-specific. */
    readonly lastTurnAgentId?: string;
    /** Every harness that ran a user turn in this conversation, first-run order. Unlike {@link agentId}, it never names a harness that did not run. */
    readonly turnAgentIds?: readonly string[];
    /** Model sealed onto the most recently started user turn. Unlike {@link agentModel}, this is execution provenance. */
    readonly lastTurnAgentModel?: QaapCreateAgentTaskQaiqModel;
    /** Last composer interaction mode (`agent`, `plan`, `ask`). */
    readonly interactionModeId?: string;
    /** Last composer approval preset id. */
    readonly approvalPolicyId?: string;
    readonly forkedFromId?: string;
    /** Base repository root an isolated worktree conversation was derived from. */
    readonly parallelBaseCwd?: string;
    /**
     * Clone the cwd is a linked git worktree of, when it is not a Qaap task worktree (no {@link parallelBaseCwd}), e.g.
     * one made by the IDE's "Git: Create Worktree". Display-only: the Work Hub lists the conversation under that
     * clone's card. Filled by the server from the worktree's `.git` file; never drives task PRs, merge-back or GC.
     */
    readonly linkedWorktreeSourceCwd?: string;
    /** Branch of the dedicated git worktree this conversation runs in (composer "New Worktree"). */
    readonly worktreeBranch?: string;
    /**
     * Per-source-project worktree number (1-based), allocated once by the server when the
     * conversation is created in a worktree of {@link parallelBaseCwd}. The UI labels the worktree
     * `<projectName>_<n>`; the on-disk hash directory stays the internal key.
     */
    readonly worktreeOrdinal?: number;
    /** In-flight tool/status label while {@link status} is `'streaming'`. */
    readonly activityLabel?: string;
    readonly linesAdded?: number;
    readonly linesRemoved?: number;
    /**
     * Git commit of the task baseline: the pre-turn snapshot of the conversation's first user message.
     * The changes panel diffs the current worktree against it. Omitted when no such snapshot exists.
     */
    readonly baselineCommit?: string;
    /** Epoch ms when the current turn started (last user message). */
    readonly turnStartedAt?: number;
    readonly turnProgressCurrent?: number;
    readonly turnProgressTotal?: number;
    /** Duration of the last completed agent turn. */
    readonly lastTurnDurationMs?: number;
    readonly linkedPullRequest?: QaapLinkedPullRequest;
    readonly taskPullRequest?: QaapTaskPullRequest;
    readonly taskPullRequestEnabled?: boolean;
    readonly taskPullRequestAutofix?: boolean;
    readonly pullRequestWatch?: QaapPullRequestWatchSummary;
    /** Background jobs still running for this conversation (omitted when none). */
    readonly backgroundJobs?: readonly QaapAgentBackgroundJob[];
    /** Editable plan of this task and its fan-out to subtasks (`doc/qaap-task-plan-fanout.md`). */
    readonly taskPlan?: QaapTaskPlan;
    /** Set on a subtask's child conversation: the conversation whose plan created it. */
    readonly parentConversationId?: string;
    /** Set on a child created by `qaaq_delegate`: how it was made and where its report and change stand. Never holds a credential. */
    readonly delegation?: QaapConversationDelegationSummary;
    /** Set on a side chat: a quick conversation opened beside another one (`doc/qaap-side-chat.md`). */
    readonly origin?: QaapAgentConversationOrigin;
    /** Set on a side chat: the conversation it was opened from. Not the plan-fan-out link (`parentConversationId`). */
    readonly sideChatParentId?: string;
    /** Set on a subtask's child conversation: its subtask id in the parent's {@link taskPlan}. */
    readonly taskPlanSubtaskId?: string;
    /** Set when the task was started from outside the app (a GitHub issue): doc/qaap-external-task-inputs.md. */
    readonly externalTask?: QaapExternalTaskOrigin;
    /** Set on a thread another chat opened or wrote in (`qaaq_thread_start` / `qaaq_thread_send`): that chat, and whether it still has to hear how this ended. */
    readonly openedBy?: QaapConversationOpener;
    /** The chat whose agent opened this conversation (`qaaq_thread_start`): it is listed under it. Never changes, unlike `openedBy`. */
    readonly openedFromId?: string;
    /** Set when the thread ran `git` or is tied to a PR — used by the Work Hub inbox filter. */
    readonly hasGitOperation?: boolean;
    readonly contextUsage?: QaapAgentContextUsage;
    readonly contextWindowSize?: number;
    readonly contextUsageEstimated?: boolean;
    /** Cached estimate for list rows when {@link contextUsageEstimated} is set. */
    readonly estimatedContextTokens?: number;
    readonly contextCompaction?: QaapContextCompaction;
    /**
     * Server-authoritative signal that the last settled turn still needs visual evidence.
     * Lets a frontend that never witnessed the streaming→idle transition (reload, backgrounded
     * mobile tab, dropped SSE) still run the capture. Cleared once evidence or a capture-failure
     * note carrying the marker lands on the last agent message.
     */
    readonly visualVerificationPending?: boolean;
    /** Number of user messages queued for the next agent turn (delivery mode `'queue'`). */
    readonly pendingUserMessageCount?: number;
    /** Goal loop phase, when the conversation has (or had) a goal loop. */
    readonly goalLoopPhase?: QaapAgentGoalLoopPhase;
    readonly goalLoopIteration?: number;
    readonly goalLoopMaxIterations?: number;
    readonly goalLoopStopReason?: string;
    /** Live phase of the in-flight turn (automatic verification); present only while streaming. */
    readonly turnPhase?: QaapAgentConversationTurnPhase;
    /** Provider retry Pi is waiting out; present only while streaming. */
    readonly providerRetry?: QaapProviderRetryStatus;
    /** See {@link QaapAgentConversation.discardCheckpointId}. */
    readonly discardCheckpointId?: string;
    /** The harness's predicted next prompt, present only while its turn is the latest and nothing runs. */
    readonly promptSuggestion?: QaapPromptSuggestion;
}

/** Conversations bucketed by project working directory. */
export interface QaapAgentConversationCwdGroup {
    readonly cwd: string;
    readonly projectName: string;
    readonly streamingCount: number;
    readonly conversations: QaapAgentConversationSummary[];
}

export interface QaapAgentConversationListResponse {
    readonly conversations: QaapAgentConversationSummary[];
}

export interface QaapAgentConversationAllResponse {
    readonly groups: QaapAgentConversationCwdGroup[];
    /** Live-feed cursor of the snapshot (see the event log): replay resumes after `seq` if `epoch` still matches. */
    readonly epoch?: string;
    readonly seq?: number;
}

export interface QaapCreateAgentConversationRequest {
    readonly pluginIds?: readonly string[];
    /** Ids of attachments uploaded to the attachment store; resolved and owner-checked server-side. */
    readonly attachments?: ReadonlyArray<{ readonly id: string }>;
    readonly cwd: string;
    readonly agent?: string;
    readonly title?: string;
    /** Optional first user message; when present, the agent turn fires right after creation. */
    readonly message?: string;
    /** Server-set only (the create endpoint): the first turn may ask the user questions mid-turn. */
    readonly interactiveQuestions?: boolean;
    /** Server-set only (the create endpoint): the first message's attachments, resolved and owner-checked against the store. */
    readonly messageAttachments?: readonly QaapAgentAttachmentRef[];
    readonly agentModel?: QaapCreateAgentTaskQaiqModel;
    /** @deprecated Use {@link agentModel}. */
    readonly qaiqModel?: QaapCreateAgentTaskQaiqModel;
    /** Base repository root when this conversation runs in an isolated worktree. */
    readonly parallelBaseCwd?: string;
    /** Defaults to `'auto'`. The server auto-isolated the thread when it was not `'worktree'` yet the result has a {@link worktreeBranch}. */
    readonly isolation?: QaapAgentConversationIsolation;
    /** A remote branch name, explicit local ref, or full commit ID for an isolated task. Defaults to the remote HEAD. */
    readonly baseRef?: string;
    /**
     * `true` lets a task share a working tree that already has uncommitted changes. Without it the
     * server answers 409 `dirty_workspace` for a shared-tree create in a dirty repository.
     */
    readonly acceptDirty?: boolean;
    /** New automatic chat only. Older clients cannot attest to the editor state. */
    readonly autoBranch?: 'clean' | 'editing' | 'isolated';
    /**
     * @deprecated Legacy alias of {@link isolation}, used only when it is absent:
     * `true` → `'worktree'`, `false` → `'none'`.
     */
    readonly worktree?: boolean;
    /** Set when this conversation was forked from another thread. Points at the parent id. */
    readonly forkedFromId?: string;
    /** Set by the server on worktree conversations — the branch backing the worktree. */
    readonly worktreeBranch?: string;
    /** When `false`, tool calls need manual CLI approval on the VPS. */
    readonly autoApprove?: boolean;
    /** Resolved cross-project context (frontend PromptService), stored on the conversation. */
    readonly contextPreamble?: string;
    readonly interactionModeId?: string;
    /** Reasoning effort last chosen in the composer; kept on the conversation for later turns. */
    readonly effort?: QaapAgentEffortLevel;
    readonly approvalPolicyId?: string;
    readonly toolApprovalRules?: QaapAgentToolApprovalRules;
    /** Optional submit diagnostics forwarded by the browser for end-to-end latency logs. */
    readonly latencyMarks?: Partial<Record<QaapTurnLatencyMark, number>>;
    /** `true` asks for an editable plan split into parallel subtasks; `false` never plans. Omitted: the server decides. */
    readonly fanOut?: boolean;
    /** Set by the plan fan-out service: create the conversation with its plan being drafted. */
    readonly taskPlan?: QaapTaskPlan;
    readonly parentConversationId?: string;
    /** Set on a side chat: a quick conversation opened beside another one (`doc/qaap-side-chat.md`). */
    readonly origin?: QaapAgentConversationOrigin;
    /** Set on a side chat: the conversation it was opened from. Not the plan-fan-out link (`parentConversationId`). */
    readonly sideChatParentId?: string;
    readonly taskPlanSubtaskId?: string;
    /**
     * Set with `origin: 'side-chat'`: the background for the first message, stored on that message only and kept out
     * of its text and title. Never on the conversation, so later turns of the side chat do not repeat it.
     */
    readonly messageContextPreamble?: string;
    /** `false` creates the conversation with "Create PR when done" off (subtasks of a plan). */
    readonly taskPullRequestEnabled?: boolean;
    /** Server-side only (the HTTP endpoint drops it): the external origin of the task. */
    readonly externalTask?: QaapExternalTaskOrigin;
    /** Set on a thread another chat opened or wrote in (`qaaq_thread_start` / `qaaq_thread_send`): that chat, and whether it still has to hear how this ended. */
    readonly openedBy?: QaapConversationOpener;
    /** The chat whose agent opened this conversation (`qaaq_thread_start`): it is listed under it. Never changes, unlike `openedBy`. */
    readonly openedFromId?: string;
    /** Server-side only (the HTTP endpoint drops it): set by the delegation service on its children. */
    readonly delegation?: QaapConversationDelegation;
}

export interface QaapPostAgentMessageRequest {
    readonly pluginIds?: readonly string[];
    /** Ids of attachments uploaded to the attachment store; resolved and owner-checked server-side. */
    readonly attachments?: ReadonlyArray<{ readonly id: string }>;
    readonly content: string;
    /** ID of the optimistic user row that this request confirms. */
    readonly clientMessageId?: string;
    /** Mirror of a follow-up queued on the client: never starts a turn on a stopped conversation. */
    readonly queueOnly?: boolean;
    /** When set, overrides the conversation's stored agent for this turn (and updates it). */
    readonly agent?: string;
    readonly agentModel?: QaapCreateAgentTaskQaiqModel;
    /** @deprecated Use {@link agentModel}. */
    readonly qaiqModel?: QaapCreateAgentTaskQaiqModel;
    /**
     * When set, applies the composer approval policy for this turn (`true` → YOLO / auto-approve CLI flags).
     */
    readonly autoApprove?: boolean;
    readonly interactionModeId?: string;
    /** Reasoning effort last chosen in the composer; kept on the conversation for later turns. */
    readonly effort?: QaapAgentEffortLevel;
    readonly approvalPolicyId?: string;
    readonly toolApprovalRules?: QaapAgentToolApprovalRules;
    /** Optional submit diagnostics forwarded by the browser for end-to-end latency logs. */
    readonly latencyMarks?: Partial<Record<QaapTurnLatencyMark, number>>;
    /**
     * How to deliver this message if the conversation already has an agent running.
     * Default: `'queue'` (enqueue and process when the agent finishes).
     * See {@link QaapMessageDeliveryMode}.
     */
    readonly deliveryMode?: QaapMessageDeliveryMode;
}

export interface QaapRenameAgentConversationRequest {
    readonly title: string;
}

/** PATCH body — any subset of these mutable flags can be updated in one call. */
export interface QaapUpdateAgentConversationRequest {
    readonly title?: string;
    readonly priority?: boolean;
    readonly paused?: boolean;
    /** `true` archives the conversation (hides it from the main list). */
    readonly archived?: boolean;
    /** `true` clears an explicit opt-out; `false` requires manual tool approval on future turns. */
    readonly autoApprove?: boolean;
    /** "Create PR when done" for this thread; `true` clears an earlier opt-out. */
    readonly taskPullRequestEnabled?: boolean;
    /** "Fix CI and reviews automatically" for this thread's pull request; `true` clears an earlier opt-out. */
    readonly taskPullRequestAutofix?: boolean;
    readonly linkedPullRequest?: QaapLinkedPullRequest | null;
    /** Composer agent picker — overrides the thread default for future turns. */
    readonly agent?: string;
    readonly agentModel?: QaapCreateAgentTaskQaiqModel;
    /** @deprecated Use {@link agentModel}. */
    readonly qaiqModel?: QaapCreateAgentTaskQaiqModel;
    readonly interactionModeId?: string;
    readonly approvalPolicyId?: string;
    readonly toolApprovalRules?: QaapAgentToolApprovalRules;
}

export interface QaapLinkConversationsByBranchRequest {
    readonly owner: string;
    readonly repo: string;
    readonly number: number;
    readonly branch: string;
    readonly title?: string;
}

/** POST body for `/agent-conversations/:id/ag-ui/events`. */
export interface QaapPostAgUiTranscriptEventRequest {
    readonly event: Readonly<Record<string, unknown>>;
}

/**
 * What to do with an isolated Parallel worktree (`forkedFromId` + `worktreeBranch`)
 * when the user chooses Keep / Merge / Discard.
 */
export type QaapWorktreeApplyAction = 'keep-branch' | 'merge' | 'none';

/** POST body for `/agent-conversations/:id/worktree/apply`. */
export interface QaapApplyConversationWorktreeRequest {
    readonly action: QaapWorktreeApplyAction;
}

/**
 * Why a merge-back was refused. Nothing changed in any case: base tree, target branch, the thread's
 * worktree and branch are left as they were, so the user can fix the cause and retry.
 * - `busy`: another thread is running in the base repository's working tree (HTTP 409).
 * - `conflict`: the branch does not merge cleanly into the target; see `conflicts`.
 * - `target-moved`: the target branch changed while the merge was being prepared.
 * - `local-changes`: uncommitted changes in the base tree would be overwritten.
 * - `detached`: the base repository is not on a branch.
 */
export type QaapWorktreeMergeRefusal = 'busy' | 'conflict' | 'target-moved' | 'local-changes' | 'detached';

export interface QaapApplyConversationWorktreeResponse {
    readonly ok: boolean;
    /** Branch kept or merged when {@link ok} is true. */
    readonly branch?: string;
    /** Populated when a `merge` action could not complete (nothing was changed). */
    readonly error?: string;
    readonly reason?: QaapWorktreeMergeRefusal;
    /** Conflicted paths when {@link reason} is `conflict`. */
    readonly conflicts?: readonly string[];
}

/** POST body for `/agent-conversations/:id/preview-bootstrap-failure`. */
export interface QaapPostPreviewBootstrapFailureRequest {
    readonly reason?: string;
}

/** Payload pushed over SSE when a conversation changes. */
export type QaapAgentConversationEvent =
    | { readonly type: 'created'; readonly conversation: QaapAgentConversationSummary }
    | { readonly type: 'updated'; readonly conversation: QaapAgentConversationSummary }
    | { readonly type: 'message'; readonly conversationId: string; readonly cwd: string; readonly message: QaapAgentMessage }
    | {
        readonly type: 'message_delta';
        readonly conversationId: string;
        readonly cwd: string;
        readonly messageId: string;
        readonly delta: QaapAgentMessageWireDelta;
    }
    | { readonly type: 'deleted'; readonly conversationId: string; readonly cwd: string }
    | { readonly type: 'pending-queued'; readonly conversationId: string; readonly cwd: string; readonly message: QaapPendingUserMessage }
    | {
        readonly type: 'pending-drained';
        readonly conversationId: string;
        readonly cwd: string;
        readonly drainedCount: number;
        readonly drainedMessageIds?: ReadonlyArray<string>;
        readonly drainedClientMessageIds?: ReadonlyArray<string>;
    }
    | { readonly type: 'goal_loop'; readonly conversationId: string; readonly cwd: string; readonly goalLoop?: QaapAgentGoalLoopState }
    /**
     * The live secret-request flag of a conversation changed (a request was parked or ended). Carries no summary: it is
     * not a conversation change, so listeners that switch on `updated` never see it.
     */
    | { readonly type: 'secret_pending'; readonly conversationId: string; readonly cwd: string; readonly secretRequestPending: boolean }
    /**
     * The live view of a task the phone started on the computer changed (`device-live` was accepted). Carries no summary and
     * no `updated` is fired with it: the messages that changed travel as `message` events.
     */
    | {
        readonly type: 'remote_live';
        readonly conversationId: string;
        readonly cwd: string;
        readonly live: QaapRemoteLiveView;
        readonly title: string;
        readonly updatedAt: number;
        readonly messageCount: number;
        readonly lastMessagePreview?: string;
        readonly lastMessageRole?: QaapAgentMessageRole;
        /** The last turn was stopped; absent when it was not. */
        readonly lastTurnCancelled?: boolean;
        readonly lastTurnBlocked?: boolean;
    };

/**
 * True when the latest turn (the last user message and everything after it) carries an error.
 * An error from an earlier turn that a later follow-up already answered cleanly must not keep
 * the conversation failed forever: rows, the failed badge and "Clear failed runs" would all
 * treat a working conversation as broken.
 */
export function latestConversationTurnHasError(messages: readonly Pick<QaapAgentMessage, 'role' | 'error'>[]): boolean {
    let start = 0;
    for (let index = messages.length - 1; index >= 0; index--) {
        if (messages[index].role === 'user') {
            start = index;
            break;
        }
    }
    return messages.slice(start).some(message => !!message.error);
}

/** Status exposed to list rows — keeps `failed` while the latest turn still carries an error. */
export function resolveEffectiveConversationStatus(conv: QaapAgentConversation): QaapAgentConversationStatus {
    if (conv.status === 'streaming') {
        return 'streaming';
    }
    if (conv.status === 'failed' || latestConversationTurnHasError(conv.messages)) {
        return 'failed';
    }
    return conv.status;
}

/**
 * Server-side twin of the autopilot trigger: the turn is settled (raw status — an error in the latest
 * turn keeps the *effective* status `failed` and must not veto evidence),
 * the last reply carries no evidence marker yet, and the agent invoked the capture (or the
 * turn mechanically edited renderable files). No natural-language guessing here.
 */
export function conversationNeedsVisualVerificationEvidence(conv: QaapAgentConversation): boolean {
    if (conv.status !== 'idle') {
        return false;
    }
    const lastAgent = [...conv.messages].reverse().find(message => message.role === 'agent');
    if (!lastAgent || lastAgent.error || agentMessageHasVisualVerificationMarker(lastAgent)) {
        return false;
    }
    return conversationLikelyNeedsVisualVerification(conv);
}

/**
 * Newest pre-turn checkpoint captured for `userMessageId`. Shared by the node-side turn settle and
 * the summary, so both pick the same baseline.
 */
export function findPreTurnCheckpoint(
    conv: Pick<QaapAgentConversation, 'checkpoints'>,
    userMessageId: string,
): QaapConversationCheckpoint | undefined {
    return [...(conv.checkpoints ?? [])].reverse()
        .find(checkpoint => checkpoint.kind === 'pre-turn' && checkpoint.messageId === userMessageId && !!checkpoint.commit);
}

/**
 * Task baseline commit: the first pre-turn snapshot of the conversation's first user message, if any.
 * A retry or a rewind of that message adds later pre-turn snapshots for it; the task still starts at the
 * first one, so the oldest wins. Checkpoints are kept in capture order.
 */
export function resolveBaselineCommit(conv: Pick<QaapAgentConversation, 'checkpoints' | 'messages' | 'taskBaselineCommit'>): string | undefined {
    if (conv.taskBaselineCommit) {
        return conv.taskBaselineCommit;
    }
    const firstUser = conv.messages.find(message => message.role === 'user');
    if (!firstUser) {
        return undefined;
    }
    return (conv.checkpoints ?? [])
        .find(checkpoint => checkpoint.kind === 'pre-turn' && checkpoint.messageId === firstUser.id && !!checkpoint.commit)
        ?.commit;
}

/** `turnAgentIds` for a summary: each harness that ran a user turn once, in first-run order; omitted when none ran. */
function turnAgentIdsField(messages: ReadonlyArray<{ readonly role: string; readonly turnAgentId?: string }>): { turnAgentIds?: string[] } {
    const ids: string[] = [];
    let previous: string | undefined;
    for (const message of messages) {
        // Almost every turn ran with the harness of the one before: nothing new to trim or look up.
        if (message.role !== 'user' || message.turnAgentId === previous) {
            continue;
        }
        previous = message.turnAgentId;
        const id = previous?.trim();
        if (id && !ids.includes(id)) {
            ids.push(id);
        }
    }
    return ids.length > 0 ? { turnAgentIds: ids } : {};
}

function summarizeDelegation(delegation: QaapConversationDelegation): QaapConversationDelegationSummary {
    const { pendingPrompt, pendingAttachments: _pendingAttachments, ...rest } = delegation;
    return pendingPrompt !== undefined ? { ...rest, queued: true } : rest;
}

interface MemoizedConversationSummary {
    readonly stamp: string;
    readonly summary: QaapAgentConversationSummary;
}

const conversationSummaryCache = new WeakMap<QaapAgentConversation, MemoizedConversationSummary>();

function buildConversationSummaryStamp(conv: QaapAgentConversation): string {
    const last = conv.messages[conv.messages.length - 1];
    return [
        conv.updatedAt,
        conv.status,
        conv.title,
        conv.cwd,
        conv.agentId,
        conv.origin ?? '',
        conv.messages.length,
        last?.id ?? '',
        last?.role ?? '',
        last?.content?.length ?? 0,
        last?.error?.length ?? 0,
        last?.traceEvents?.length ?? 0,
        last?.segments?.length ?? 0,
        last?.runActive ? 1 : 0,
        last?.runFinishedAt ?? 0,
        conv.priority ? 1 : 0,
        conv.paused ? 1 : 0,
        conv.archived ? 1 : 0,
        conv.autoApprove === false ? 0 : 1,
        conv.pendingUserMessages?.length ?? 0,
        conv.gitDiffAdded ?? '',
        conv.gitDiffRemoved ?? '',
        conv.checkpoints?.length ?? 0,
        conv.linkedPullRequest?.number ?? '',
        conv.linkedPullRequest?.state ?? '',
        conv.taskPullRequest?.number ?? '',
        conv.pullRequestWatch?.state ?? '',
        conv.pullRequestWatch?.stopReason ?? '',
        conv.backgroundJobs?.length ?? 0,
        conv.delegation?.isolation ?? '',
        conv.delegation?.pendingPrompt !== undefined ? 1 : 0,
        conv.handoff?.state ?? '',
        conv.handoff?.epoch ?? '',
        conv.handoff?.lastSyncAt ?? '',
        conv.handoff?.auto?.reason ?? '',
        conv.handoff?.pendingDevice?.requestId ?? '',
        conv.handoff?.deviceFailure?.at ?? '',
        conv.handoff?.movedToDevice?.at ?? '',
        conv.handoff?.live?.seq ?? '',
        conv.remoteControl?.requestId ?? '',
        conv.remoteControl?.since ?? '',
        conv.remoteControl?.lastMessageAt ?? '',
        conv.remoteControl?.lastPushedAt ?? '',
        conv.externalTask?.deliveryId ?? '',
        conv.openedBy?.conversationId ?? '',
        conv.openedFromId ?? '',
        conv.openedBy?.awaitingReport ? 1 : 0,
        conv.taskPlan?.updatedAt ?? '',
        conv.contextUsage?.inputTokens ?? '',
        conv.contextUsage?.outputTokens ?? '',
        conv.contextCompaction?.status ?? '',
        conv.contextCompaction?.completedAt ?? '',
        conv.goalLoop?.phase ?? '',
        conv.goalLoop?.iteration ?? '',
        conv.turnPhase?.status ?? '',
        conv.turnPhase?.attempt ?? '',
        conv.providerRetry?.attempt ?? '',
        conv.discardCheckpointId ?? '',
        conv.worktreeOrdinal ?? '',
        conv.agentModel?.modelId ?? conv.qaiqModel?.modelId ?? '',
        conv.interactionModeId ?? '',
        conv.approvalPolicyId ?? '',
    ].join('\u001f');
}

export function toConversationSummary(conv: QaapAgentConversation): QaapAgentConversationSummary {
    const stamp = buildConversationSummaryStamp(conv);
    const cached = conversationSummaryCache.get(conv);
    if (cached && cached.stamp === stamp) {
        return cached.summary;
    }
    const last = conv.messages[conv.messages.length - 1];
    let lastTurn: QaapAgentMessage | undefined;
    for (let i = conv.messages.length - 1; i >= 0; i--) {
        const message = conv.messages[i];
        if (message.role === 'user' && (message.turnAgentId || message.turnAgentModel)) {
            lastTurn = message;
            break;
        }
    }
    const resolvedStatus = resolveEffectiveConversationStatus(conv);
    // The last turn succeeded (its verdict or exit code, see qaap-agent-turn-outcome): a stored error on its
    // reply is stale. It is neither a "Failed:" row nor a failed conversation.
    const lastTurnSucceeded = !!last && last.role === 'agent' && !!last.error?.trim()
        && isSuccessfulAgentMessageInConversation(conv.messages, last);
    const status = resolvedStatus === 'failed' && lastTurnSucceeded ? 'idle' : resolvedStatus;
    const baselineCommit = resolveBaselineCommit(conv);
    const base: QaapAgentConversationSummary = {
        id: conv.id,
        cwd: conv.cwd,
        agentId: conv.agentId,
        title: conv.origin === 'side-chat'
            ? sideChatVisibleTitle(conv.title, conv.messages.find(message => message.role === 'user')?.content) || conv.title
            : conv.title,
        status,
        createdAt: conv.createdAt,
        updatedAt: conv.updatedAt,
        messageCount: conv.messages.length,
        lastMessagePreview: last ? excerpt(finalTextOf(last) ?? resolveMessagePreviewText(last)) : undefined,
        lastMessageRole: last?.role,
        ...agentActivityField(conv, status),
        ...(last?.error?.trim() && !lastTurnSucceeded ? { lastMessageError: excerptConversationMessageError(last.error) } : {}),
        ...(isLastTurnCancelled({ status, messages: conv.messages }) ? { lastTurnCancelled: true } : {}),
        ...(isLastTurnBlocked({ status, messages: conv.messages }) ? { lastTurnBlocked: true } : {}),
        priority: conv.priority || undefined,
        paused: conv.paused || undefined,
        archived: conv.archived || undefined,
        autoApprove: conv.autoApprove === false ? false : undefined,
        ...(conv.agentModel ?? conv.qaiqModel
            ? { agentModel: conv.agentModel ?? conv.qaiqModel }
            : {}),
        ...(lastTurn?.turnAgentId ? { lastTurnAgentId: lastTurn.turnAgentId } : {}),
        ...turnAgentIdsField(conv.messages),
        ...(lastTurn?.turnAgentModel ? { lastTurnAgentModel: lastTurn.turnAgentModel } : {}),
        ...(conv.interactionModeId ? { interactionModeId: conv.interactionModeId } : {}),
        ...(conv.approvalPolicyId ? { approvalPolicyId: conv.approvalPolicyId } : {}),
        forkedFromId: conv.forkedFromId,
        parallelBaseCwd: conv.parallelBaseCwd,
        worktreeBranch: conv.worktreeBranch,
        ...(conv.worktreeOrdinal ? { worktreeOrdinal: conv.worktreeOrdinal } : {}),
        linkedPullRequest: conv.linkedPullRequest,
        ...(conv.taskPullRequest ? { taskPullRequest: conv.taskPullRequest } : {}),
        ...(conv.taskPullRequestEnabled === false ? { taskPullRequestEnabled: false } : {}),
        ...(conv.taskPullRequestAutofix === false ? { taskPullRequestAutofix: false } : {}),
        ...(conv.pullRequestWatch ? { pullRequestWatch: summarizePullRequestWatch(conv.pullRequestWatch) } : {}),
        ...backgroundJobsSummaryField(conv.backgroundJobs, conv.messages),
        ...(conv.taskPlan ? { taskPlan: conv.taskPlan } : {}),
        ...(conv.parentConversationId ? { parentConversationId: conv.parentConversationId } : {}),
        ...(conv.delegation ? { delegation: summarizeDelegation(conv.delegation) } : {}),
        ...(conv.origin ? { origin: conv.origin } : {}),
        ...(conv.sideChatParentId ? { sideChatParentId: conv.sideChatParentId } : {}),
        ...(conv.taskPlanSubtaskId ? { taskPlanSubtaskId: conv.taskPlanSubtaskId } : {}),
        ...(conv.externalTask ? { externalTask: conv.externalTask } : {}),
        ...(conv.openedBy ? { openedBy: conv.openedBy } : {}),
        ...(conv.openedFromId ? { openedFromId: conv.openedFromId } : {}),
        ...(conv.handoff ? { handoff: { state: conv.handoff.state, epoch: conv.handoff.epoch, ...(conv.handoff.lastSyncAt ? { lastSyncAt: conv.handoff.lastSyncAt } : {}),
            ...(conv.handoff.auto ? { auto: conv.handoff.auto } : {}), ...(conv.handoff.mirrorAt ? { mirrorAt: conv.handoff.mirrorAt } : {}),
            ...(conv.handoff.pendingDevice ? { pendingDevice: conv.handoff.pendingDevice } : {}),
            ...(conv.handoff.deviceFailure ? { deviceFailure: conv.handoff.deviceFailure } : {}),
            ...(conv.handoff.movedToDevice ? { movedToDevice: conv.handoff.movedToDevice } : {}),
            ...(conv.handoff.movedHereAt ? { movedHereAt: conv.handoff.movedHereAt } : {}),
            ...(conv.handoff.arriving ? { arriving: conv.handoff.arriving } : {}),
            ...(conv.handoff.live ? { live: conv.handoff.live } : {}) } } : {}),
        ...(conv.remoteControl ? { remoteControl: conv.remoteControl } : {}),
        ...promptSuggestionSummaryField({ ...conv, status }),
        contextCompaction: conv.contextCompaction,
        pendingUserMessageCount: conv.pendingUserMessages?.length || undefined,
        ...(conv.goalLoop ? {
            goalLoopPhase: conv.goalLoop.phase,
            goalLoopIteration: conv.goalLoop.iteration,
            goalLoopMaxIterations: conv.goalLoop.budget.maxIterations,
            ...(conv.goalLoop.stopReason ? { goalLoopStopReason: conv.goalLoop.stopReason } : {}),
        } : {}),
    };
    // Every writer of the store replaces the message it changes: an earlier turn is not read again on each streamed event.
    const metrics = buildConversationListMetrics({ status, messages: conv.messages }, true);
    const hasGitOperation = metrics.hasGitOperation || conv.linkedPullRequest
        ? true
        : undefined;
    const summary: QaapAgentConversationSummary = {
        ...base,
        ...metrics,
        hasGitOperation,
        ...(conv.gitDiffAdded !== undefined ? { linesAdded: conv.gitDiffAdded } : {}),
        ...(conv.gitDiffRemoved !== undefined ? { linesRemoved: conv.gitDiffRemoved } : {}),
        ...(baselineCommit ? { baselineCommit } : {}),
        ...(conv.contextUsage ? { contextUsage: conv.contextUsage } : {}),
        ...(conv.contextWindowSize ? { contextWindowSize: conv.contextWindowSize } : {}),
        ...(conv.contextUsageEstimated ? { contextUsageEstimated: true } : {}),
        ...(conv.contextUsageEstimated
            ? {
                estimatedContextTokens: estimateConversationContextBreakdown(
                    conv.messages,
                    conv.contextPreamble,
                    conv.contextCompaction,
                ).totalTokens,
            }
            : {}),
        ...(conversationNeedsVisualVerificationEvidence(conv) ? { visualVerificationPending: true } : {}),
        ...(conv.turnPhase && status === 'streaming' ? { turnPhase: conv.turnPhase } : {}),
        ...(conv.providerRetry && status === 'streaming' ? { providerRetry: conv.providerRetry } : {}),
        ...(conv.discardCheckpointId ? { discardCheckpointId: conv.discardCheckpointId } : {}),
    };
    conversationSummaryCache.set(conv, { stamp, summary });
    return summary;
}

export { DEFAULT_QAAP_CONTEXT_WINDOW };
export type { QaapAgentContextUsage };

/** The answer that ends a turn, without what the agent said while it worked, which runs into it in the message's text. */
function finalTextOf(message: QaapAgentMessage): string | undefined {
    if (message.role !== 'agent') {
        return undefined;
    }
    // From the end: only the last two texts matter, and a long turn asks for this on every event.
    const events = message.traceEvents ?? [];
    let last: string | undefined;
    for (let index = events.length - 1; index >= 0; index--) {
        const event = events[index];
        const text = event.type === 'assistant_text' ? event.content?.trim() : undefined;
        if (text && last !== undefined) {
            return message.content.trimEnd().endsWith(last) ? last : undefined;
        }
        last ??= text || undefined;
    }
    return undefined;
}

/**
 * The summary preview of a text: its whitespace collapsed and trimmed, cut to 157 units and an ellipsis when it is over
 * 160 units. Only a prefix can decide that, so a long text is not collapsed whole on every streamed event.
 */
const EXCERPT_PREFIX_CHARS = 400;
function excerpt(text: string): string {
    const prefix = text.length > EXCERPT_PREFIX_CHARS ? text.slice(0, EXCERPT_PREFIX_CHARS) : text;
    const clean = prefix.replace(/\s+/g, ' ').trim();
    if (clean.length >= 162) {
        return `${copyUtf16String(clean, 157)}…`;
    }
    if (prefix.length === text.length) {
        return clean.length > 160 ? `${copyUtf16String(clean, 157)}…` : clean;
    }
    const whole = text.replace(/\s+/g, ' ').trim();
    return whole.length > 160 ? `${copyUtf16String(whole, 157)}…` : whole;
}

/**
 * Copies a short UTF-16 range into a fresh string without changing unpaired surrogates.
 * V8 substrings can retain the full message after conversation eviction while the summary stays live.
 */
function copyUtf16String(text: string, length: number): string {
    const codeUnits = new Array<number>(length);
    for (let index = 0; index < length; index++) {
        codeUnits[index] = text.charCodeAt(index);
    }
    return String.fromCharCode(...codeUnits);
}

function backgroundJobsSummaryField(
    jobs: readonly QaapAgentBackgroundJob[] | undefined,
    messages: readonly QaapAgentMessage[],
): { readonly backgroundJobs?: readonly QaapAgentBackgroundJob[] } {
    const shown = summarizeDisplayedBackgroundJobs(jobs, lastUserMessageAt(messages));
    return shown ? { backgroundJobs: shown } : {};
}
