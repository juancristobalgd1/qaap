// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { sideChatVisibleTitle } from './qaap-agent-conversation-side-chat';
import { QaapUserFacingErrors } from '@theia/qaap-adapters/lib/common/qaap-user-facing-error';
import type { QaapLinkedPullRequest } from '@theia/qaap-adapters/lib/common/qaap-github-api-types';
import type { QaapConversationHandoffState } from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-transfer-protocol';
import { applyQaapRemoteLiveStatus } from '@theia/qaap-adapters/lib/common/qaap-remote-control-protocol';
import type { QaapRemoteControlMarkerView } from './qaap-remote-control-ui-model';
import type { QaapTaskPullRequest, QaapTaskPullRequestCommitsResponse } from './qaap-task-pull-request';
import {
    summarizePullRequestWatch,
    type QaapPullRequestWatch,
    type QaapPullRequestWatchSummary,
    type QaapStartPullRequestWatchBody,
} from './qaap-pull-request-watch';
import { lastUserMessageAt, summarizeDisplayedBackgroundJobs, type QaapAgentBackgroundJob } from './qaap-agent-background-job';
import type { QaapAgentEffortLevel } from './qaap-agent-effort';
import type { QaapTaskPlan, QaapTaskPlanEditRequest } from './qaap-task-plan';
import { fetchQaapGetWithTransientRetry } from '@theia/qaap-adapters/lib/common/qaap-transient-get';
import { takeQaapBootPrefetch } from './qaap-boot-prefetch';
import { resolveQaapRetryBackoffDelayMs } from '@theia/qaap-adapters/lib/common/qaap-retry-backoff';
import type { QaapCreateAgentTaskQaiqModel } from './qaap-agent-task-client';
import { buildConversationListMetrics, type QaapSidebarGitActionKind } from './qaap-agent-conversation-list-metrics';
import {
    estimateConversationTokensFromMessages,
    type QaapAgentContextUsage,
} from './qaap-agent-context-usage';
import { resolveMessagePreviewText } from './qaap-agent-message-content';
import { isSuccessfulAgentMessageInConversation } from './qaap-agent-turn-outcome';
import type { QaapAgentToolApprovalRules } from './qaap-agent-tool-approval-rules';
import type { QaapAgentAttachmentRef } from './qaap-agent-attachment-contract';
import type { QaapAgentWireCompressionEncoding } from './qaap-agent-wire-encoding';
import { Disposable } from '@theia/core/lib/common/disposable';
import { resolveTranscriptEffectiveStatus } from './qaap-transcript-turn-status';
import type { QaapTranscriptTraceEventDTO } from './qaap-transcript-trace-model';
import { keepLoadedFullText, type QaapTrimmedTextRef } from './qaap-agent-message-text-trim';
import type { QaapTranscriptUserImagePreview } from './qaap-transcript-user-image-preview';
import type { QaapTurnLatencyMark } from './qaap-agent-stream-metrics';
import type { QaapProviderRetryStatus } from './qaap-pi-json-stream';
import { normalizeQaapVisualPreviewUrl, type QaapPreviewVisualValidationResult } from './qaap-visual-verification';
import { dedupeInFlight } from './qaap-in-flight-dedupe';
import type { ComposerGitActionDisplayMetadata } from './qaap-composer-git-action-display';
import type { QaapRewindPreviewDTO, QaapRewindRestoreOptions } from './qaap-conversation-rewind-preview';
import { resolveQaapConversationAgentActivityAt, type QaapConversationActivityMessage } from './qaap-conversation-read-marks';
import { resolveTaskBaselineCommit } from './qaap-turn-diff-stats';
import type { QaapLimitResume } from './qaap-limit-resume';
import { promptSuggestionSummaryField, type QaapPromptSuggestion } from './qaap-prompt-suggestion';

/**
 * HTTP helpers for the persistent VPS agent-conversation API.
 * Keep {@link QAAP_AGENT_CONVERSATION_API_PATH} in sync with `@theia/qaap-cloud-workspace`.
 */
export { withNewConversationMessage } from '@theia/qaap-transcript-overlay/lib/common/qaap-transcript-sse-delta';
export const QAAP_AGENT_CONVERSATION_API_PATH = '/qaap/api/agent-conversations';

// ─── Delivery modes ──────────────────────────────────────────────────────────

/**
 * How a user message is delivered when the conversation already has an agent running.
 * Mirrors `QaapMessageDeliveryMode` from `@theia/qaap-cloud-workspace`.
 *
 * - `'queue'` (default): enqueue and process when the agent finishes.
 * - `'parallel'`: spawn a new conversation in an isolated git worktree.
 * - `'interrupt'`: cancel the running agent and process immediately.
 */
export type QaapMessageDeliveryMode = 'queue' | 'parallel' | 'interrupt';

/** Default delivery mode when the client does not specify one. */
export const QAAP_DEFAULT_DELIVERY_MODE: QaapMessageDeliveryMode = 'queue';
/** Keep in sync with `@theia/qaap-cloud-workspace` {@link QAAP_AGENT_CONVERSATION_WS_PATH}. */
export const QAAP_AGENT_CONVERSATION_WS_PATH = `${QAAP_AGENT_CONVERSATION_API_PATH}/ws`;

let conversationLiveCancel: ((id: string) => Promise<void>) | undefined;

/** Registers a WebSocket-first cancel handler from {@link MobileProjectsConversations}. */
export function registerConversationLiveCancel(handler: (id: string) => Promise<void>): Disposable {
    conversationLiveCancel = handler;
    return Disposable.create(() => {
        if (conversationLiveCancel === handler) {
            conversationLiveCancel = undefined;
        }
    });
}

export interface QaapAgentConversationSummaryDTO {
    readonly id: string;
    readonly source?: 'qaap-agent' | 'theia-chat';
    readonly cwd: string;
    readonly agentId: string;
    readonly title: string;
    readonly status: 'idle' | 'streaming' | 'settled' | 'failed';
    readonly createdAt: number;
    readonly updatedAt: number;
    readonly messageCount: number;
    readonly lastMessagePreview?: string;
    readonly lastMessageRole?: 'user' | 'agent';
    /**
     * When the agent last wrote (see `resolveQaapConversationAgentActivityAt`); the unread dot
     * compares this, not `updatedAt`, with the user's read mark. Absent when the user spoke last.
     */
    readonly lastAgentActivityAt?: number;
    /** Excerpt of the most recent message's persisted failure reason, when it failed. */
    readonly lastMessageError?: string;
    /** The latest turn ended because someone pressed Stop / Cancel run — not a finish, not a failure. */
    readonly lastTurnCancelled?: boolean;
    /** The latest turn ended with a question or a need only the user can answer. */
    readonly lastTurnBlocked?: boolean;
    readonly workspacePath?: string;
    readonly sessionId?: string;
    /** User-flagged "high priority" — sorts at the top of the project list. */
    readonly priority?: boolean;
    /** User-flagged "paused" — sinks to the bottom and renders dimmed. */
    readonly paused?: boolean;
    /** User-flagged "archived" — hidden from the main task list. */
    readonly archived?: boolean;
    /** When `false`, tool calls need manual CLI approval on the VPS. */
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
    /** Id of the parent conversation when this one was created via fork. */
    readonly forkedFromId?: string;
    /** Base repository root when this conversation runs in an isolated worktree. */
    readonly parallelBaseCwd?: string;
    /**
     * Clone the cwd is a linked git worktree of when it is not a Qaap task worktree (no {@link parallelBaseCwd}), e.g.
     * one the IDE's "Git: Create Worktree" made. Display-only: the conversation is listed under that clone's card.
     * Never use it where `parallelBaseCwd` drives behaviour (task PRs, merge-back, worktree GC).
     */
    readonly linkedWorktreeSourceCwd?: string;
    /** Branch of the dedicated git worktree this conversation runs in (composer "New Worktree"). */
    readonly worktreeBranch?: string;
    /** Per-source-project worktree number; the sidebar labels the worktree `<projectName>_<n>`. */
    readonly worktreeOrdinal?: number;
    readonly activityLabel?: string;
    readonly linesAdded?: number;
    readonly linesRemoved?: number;
    /** Task baseline commit (pre-turn snapshot of the first user message); the changes panel diffs against it. */
    readonly baselineCommit?: string;
    readonly turnStartedAt?: number;
    readonly turnProgressCurrent?: number;
    readonly turnProgressTotal?: number;
    readonly lastTurnDurationMs?: number;
    readonly linkedPullRequest?: QaapLinkedPullRequest;
    /** Pull request the backend opened for this task (see `QaapTaskPullRequestService`). */
    readonly taskPullRequest?: QaapTaskPullRequest;
    /** `false` when the user turned "Create PR when done" off for this thread (default on). */
    readonly taskPullRequestEnabled?: boolean;
    /** `false` when the user turned "Fix CI and reviews automatically" off for this thread (default on). */
    readonly taskPullRequestAutofix?: boolean;
    /** Active or recently stopped pull request watch on this conversation. */
    readonly pullRequestWatch?: QaapPullRequestWatchSummary;
    /**
     * Transient, computed in memory: a `request_secret` card of this conversation or of one of its helpers is waiting
     * for the user. Never persisted, so it is absent after a backend restart and in every summary without one.
     */
    readonly secretRequestPending?: boolean;
    /** Background jobs (`qaaq-bg`) still running for this conversation; omitted when none. */
    readonly backgroundJobs?: readonly QaapAgentBackgroundJob[];
    /** Editable plan and its fan-out to subtasks (`doc/qaap-task-plan-fanout.md`). */
    readonly taskPlan?: QaapTaskPlan;
    /** Subtask child conversation: the conversation whose plan created it. */
    readonly parentConversationId?: string;
    /** The chat whose agent opened this conversation as a thread: it is listed under it. */
    readonly openedFromId?: string;
    /** The chat that hears how this conversation's work ends: the last one whose agent opened it or wrote in it. */
    readonly openedBy?: { readonly conversationId: string; readonly awaitingReport?: boolean };
    /** Set on a side chat: a quick conversation opened beside another one (`doc/qaap-side-chat.md`). */
    readonly origin?: 'side-chat';
    /** Set on a side chat: the conversation it was opened from. Not the plan-fan-out link (`parentConversationId`). */
    readonly sideChatParentId?: string;
    readonly taskPlanSubtaskId?: string;
    /** Set when the thread ran `git` or is tied to a PR — used by the Work Hub inbox filter. */
    readonly hasGitOperation?: boolean;
    /**
     * Coarse last git workflow / CLI kind for sidebar glyphs
     * (branch / commit / push / changes — PR lifecycle uses {@link linkedPullRequest}).
     */
    readonly lastGitActionKind?: QaapSidebarGitActionKind;
    readonly contextUsage?: QaapAgentContextUsage;
    readonly contextWindowSize?: number;
    readonly contextUsageEstimated?: boolean;
    readonly estimatedContextTokens?: number;
    readonly contextCompaction?: QaapContextCompactionDTO;
    /** Server-authoritative: the last settled turn still needs visual evidence (see autopilot). */
    readonly visualVerificationPending?: boolean;
    /** Number of user messages queued for the next agent turn (delivery mode 'queue'). */
    readonly pendingUserMessageCount?: number;
    /** Goal loop ("Until done") phase, when the conversation has (or had) one. */
    readonly goalLoopPhase?: QaapAgentGoalLoopPhaseDTO;
    readonly goalLoopIteration?: number;
    readonly goalLoopMaxIterations?: number;
    readonly goalLoopStopReason?: string;
    /** Live phase of the in-flight turn (automatic verification); present only while streaming. */
    readonly turnPhase?: QaapAgentConversationTurnPhaseDTO;
    /** Provider retry Pi is waiting out in the in-flight turn; present only while streaming. */
    readonly providerRetry?: QaapProviderRetryStatus;
    /** Pre-turn checkpoint of the last cancelled turn, published once its agent process exited. */
    readonly discardCheckpointId?: string;
    /** Desktop ↔ cloud handoff lease (`doc/qaap-cloud-handoff.md`); absent for conversations that never moved. */
    readonly handoff?: Pick<QaapConversationHandoffState, 'state' | 'epoch' | 'lastSyncAt' | 'auto' | 'mirrorAt' | 'pendingDevice' | 'deviceFailure' | 'movedToDevice' | 'movedHereAt' | 'arriving' | 'live'>;
    /** Computer side only: the remote control marker of a task the phone started here (`doc/qaap-move-to-device-handoff.md`). */
    readonly remoteControl?: QaapRemoteControlMarkerView;
    /** The harness's predicted next prompt; present only while its turn is the latest and nothing runs. */
    readonly promptSuggestion?: QaapPromptSuggestion;
}

/**
 * Live phase of the in-flight turn the agent output cannot reveal: the wait for a free slot, or the
 * runner's automatic post-turn verification. Mirrors the backend `QaapAgentConversationTurnPhase`.
 */
export interface QaapAgentConversationTurnPhaseDTO {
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

export type QaapAgentMessageSegmentDTO =
    | { readonly type: 'text'; readonly content: string }
    | { readonly type: 'thinking'; readonly content: string }
    | {
        readonly type: 'tool';
        readonly toolUseId: string;
        readonly name: string;
        readonly args: string;
        readonly argsEncoding?: QaapAgentWireCompressionEncoding;
        readonly finished: boolean;
        readonly result?: string;
        readonly resultEncoding?: QaapAgentWireCompressionEncoding;
        /** Optional VPS timestamps for per-step duration in the execution timeline. */
        readonly startedAt?: number;
        readonly finishedAt?: number;
        /** Parent Agent/Task toolUseId when this step ran inside a subagent (stream-json). */
        readonly parentToolUseId?: string;
        /** Set when `result` is only the start and end of the output; read the rest with {@link getConversationTraceEvent}. */
        readonly trimmed?: QaapTrimmedTextRef;
    };

/**
 * Why a user turn was re-run on a fallback model: the selected model was reported unavailable
 * (`model-unavailable`), or the turn ended without a usable answer (`turn-failed`).
 */
export type QaapAgentModelFallbackReason = 'model-unavailable' | 'turn-failed';

export interface QaapAgentMessageDTO {
    readonly id: string;
    /** Plugins (`name@marketplace`) the user attached to this message; the server keeps the sanitised list on the stored row. */
    readonly pluginIds?: readonly string[];
    /** Composer attachments kept outside the project (see `qaap-agent-attachment-contract.ts`); the message text carries no paths for them. */
    readonly attachments?: readonly QaapAgentAttachmentRef[];
    readonly role: 'user' | 'agent';
    readonly content: string;
    /** Backend-generated visual repair turn: the agent evidence message it re-runs. Never shown as a user bubble. */
    readonly visualRepairSourceAgentMessageId?: string;
    /** Agent evidence message carrying a pending "Fix with agent" repair proposal. */
    readonly visualRepairProposedAt?: number;
    /**
     * A message the agent read while its turn already ran (the id is of the message that started the turn). It stands
     * before the reply of that turn, which answers both.
     */
    readonly joinedTurnOfMessageId?: string;
    /** Correlates a persisted user row with the client-only optimistic row it confirms. */
    readonly clientMessageId?: string;
    /** IDs of pending messages merged into this batched user turn. */
    readonly batchedFromMessageIds?: readonly string[];
    /** Client correlation IDs of pending messages merged into this batched user turn. */
    readonly batchedFromClientMessageIds?: readonly string[];
    /** Structured Codex/Cursor-style execution trace. Preferred over parsing content. */
    readonly traceEvents?: QaapTranscriptTraceEventDTO[];
    /** Legacy transport shape retained for existing VPS agents. Prefer traceEvents for new providers. */
    readonly segments?: QaapAgentMessageSegmentDTO[];
    readonly createdAt: number;
    readonly taskId?: string;
    /**
     * Set on the user message that triggered a turn: which agent actually drove it. See the
     * backend {@code QaapAgentMessage.turnAgentId} doc — per-message, unlike the per-conversation
     * (last-write-wins) {@link QaapAgentConversationDTO.agentId}.
     */
    readonly turnAgentId?: string;
    /** Set alongside {@link turnAgentId}: the model that drove this turn. */
    readonly turnAgentModel?: QaapCreateAgentTaskQaiqModel;
    /** Set on a user message re-run on a fallback model: the model that was unavailable. See the backend doc. */
    readonly fallbackFromModel?: QaapCreateAgentTaskQaiqModel;
    /** Why {@link fallbackFromModel} was replaced. */
    readonly fallbackReason?: QaapAgentModelFallbackReason;
    readonly error?: string;
    /**
     * Set on an agent message: the user message whose run produced it. See the backend
     * {@code QaapAgentMessage.runUserMessageId} doc — array order cannot pair the two once
     * several runs share a session. Read via {@link resolveRunUserMessageId}.
     */
    readonly runUserMessageId?: string;
    /** True while THIS agent message's run is still streaming (in-session multitasking). */
    readonly runActive?: boolean;
    readonly runFinishedAt?: number;
    /** Client-only attachment previews for optimistic pending-user rows (never sent to VPS). */
    readonly optimisticImagePreviews?: readonly QaapTranscriptUserImagePreview[];
    /** Set on user messages posted by the goal loop: the 1-based loop iteration. */
    readonly goalLoopIteration?: number;
    /** Set on a user message re-posted by Retry: 2 for the first retry, 3 for the second, … */
    readonly retryAttempt?: number;
    /** Set on a user message whose turn started without a copy to undo its changes. */
    readonly undoCopyMissing?: boolean;
    /** Where this message's turn ran once the conversation moved between the desktop and Qaaq cloud (absent: here). */
    readonly executionLocation?: 'local' | 'cloud';
}

export interface QaapContextCompactionDTO {
    readonly status: 'running' | 'complete';
    readonly summary?: string;
    readonly startedAt: number;
    readonly completedAt?: number;
    readonly compactedMessageCount: number;
    readonly sourceMessageCount: number;
}

/** A per-turn working-tree snapshot (Timeline / rollback). Mirrors the backend checkpoint. */
export interface QaapConversationCheckpointDTO {
    readonly id: string;
    readonly messageId: string;
    readonly label: string;
    readonly commit: string;
    readonly ref: string;
    readonly capturedAt: number;
    readonly added?: number;
    readonly fileSummary?: import('./qaap-turn-diff-stats').QaapTurnFileSummary;
    readonly removed?: number;
    /** On a restore/rewind undo snapshot: the checkpoint commit the restore wrote back. */
    readonly restoredFrom?: string;
    /** `'pre-turn'`: snapshot taken right before the turn's agent spawned (discard after cancel). */
    readonly kind?: 'pre-turn';
}

/**
 * Full conversation document as returned by the GET/POST detail endpoints. It carries the live
 * message list but not the summary's denormalized preview/messageCount — call
 * {@link conversationToSummary} to get a {@link QaapAgentConversationSummaryDTO}.
 */
export interface QaapAgentConversationDTO {
    /** Transient create response when the remote could not be refreshed. */
    readonly branchOffline?: boolean;
    /** Transient create response only when the shared checkout switched branches. */
    readonly startedFrom?: string;
    readonly id: string;
    /** With `limit` (or `replyTail`): summary computed over every message; absent on older backends. */
    readonly summary?: QaapAgentConversationSummaryDTO;
    /** Live-feed cursor of the GET that produced this document (`GET /:id`); absent on older backends. */
    readonly epoch?: string;
    readonly seq?: number;
    readonly cwd: string;
    readonly agentId: string;
    readonly title: string;
    readonly status: 'idle' | 'streaming' | 'settled' | 'failed';
    readonly createdAt: number;
    readonly updatedAt: number;
    readonly messages: QaapAgentMessageDTO[];
    /** With `limit`: whether any user message of the whole conversation asked for a dev preview; absent on older backends. */
    readonly devPreviewRequested?: boolean;
    /** Total persisted message count on the server when only a recent tail window is loaded. */
    readonly totalMessageCount?: number;
    /** True when earlier messages exist before `messages[0]` and can be loaded on upward scroll. */
    readonly hasOlderMessages?: boolean;
    /** 0-based index of `messages[0]` in the full server-side conversation history. */
    readonly oldestLoadedIndex?: number;
    readonly priority?: boolean;
    readonly paused?: boolean;
    readonly archived?: boolean;
    readonly autoApprove?: boolean;
    readonly agentModel?: QaapCreateAgentTaskQaiqModel;
    /** @deprecated Use {@link agentModel}. */
    readonly qaiqModel?: QaapCreateAgentTaskQaiqModel;
    readonly interactionModeId?: string;
    readonly approvalPolicyId?: string;
    readonly toolApprovalRules?: QaapAgentToolApprovalRules;
    readonly forkedFromId?: string;
    readonly parallelBaseCwd?: string;
    readonly worktreeBranch?: string;
    readonly worktreeOrdinal?: number;
    readonly checkpoints?: QaapConversationCheckpointDTO[];
    /**
     * Task baseline moved forward by a task commit made from the composer: the first baseline with the committed
     * paths at their committed content. Overrides the first pre-turn checkpoint so the changes panel and the next
     * commit stop counting already committed work (which made the next commit of the same file a 409).
     */
    readonly taskBaselineCommit?: string;
    /** Settled task totals from the backend (the Changes-panel number at the last turn settle). */
    readonly gitDiffAdded?: number;
    readonly gitDiffRemoved?: number;
    readonly linkedPullRequest?: QaapLinkedPullRequest;
    readonly taskPullRequest?: QaapTaskPullRequest;
    readonly taskPullRequestEnabled?: boolean;
    readonly taskPullRequestAutofix?: boolean;
    readonly pullRequestWatch?: QaapPullRequestWatch;
    /** Last background jobs started with `qaaq-bg`, newest last. */
    readonly backgroundJobs?: readonly QaapAgentBackgroundJob[];
    /** Editable plan and its fan-out to subtasks (`doc/qaap-task-plan-fanout.md`). */
    readonly taskPlan?: QaapTaskPlan;
    /** Subtask child conversation: the conversation whose plan created it. */
    readonly parentConversationId?: string;
    /** The chat whose agent opened this conversation as a thread: it is listed under it. */
    readonly openedFromId?: string;
    /** The chat that hears how this conversation's work ends: the last one whose agent opened it or wrote in it. */
    readonly openedBy?: { readonly conversationId: string; readonly awaitingReport?: boolean };
    /** Set on a side chat: a quick conversation opened beside another one (`doc/qaap-side-chat.md`). */
    readonly origin?: 'side-chat';
    /** Set on a side chat: the conversation it was opened from. Not the plan-fan-out link (`parentConversationId`). */
    readonly sideChatParentId?: string;
    readonly taskPlanSubtaskId?: string;
    readonly contextPreamble?: string;
    readonly contextUsage?: QaapAgentContextUsage;
    readonly contextWindowSize?: number;
    readonly contextUsageEstimated?: boolean;
    readonly contextCompaction?: QaapContextCompactionDTO;
    /** User messages queued for the next agent turn (delivery mode 'queue'). */
    readonly pendingUserMessages?: QaapPendingUserMessageDTO[];
    /** Set when the user stops a turn while messages are queued; automatic drain is suspended until the user sends or discards them. */
    readonly pendingUserMessagesPaused?: boolean;
    /** "Until done" goal loop driving this conversation (kept after it ends). */
    readonly goalLoop?: QaapAgentGoalLoopStateDTO;
    /** Live phase of the in-flight turn (automatic verification). Only meaningful while streaming. */
    readonly turnPhase?: QaapAgentConversationTurnPhaseDTO;
    /** Provider retry Pi is waiting out in the in-flight turn. Only meaningful while streaming. */
    readonly providerRetry?: QaapProviderRetryStatus;
    /** Pre-turn checkpoint of the last cancelled turn, published once its agent process exited. */
    readonly discardCheckpointId?: string;
    /** Desktop ↔ cloud handoff lease (`doc/qaap-cloud-handoff.md`); absent for conversations that never moved. */
    readonly handoff?: QaapConversationHandoffState;
    /** Computer side only: the remote control marker of a task the phone started here. */
    readonly remoteControl?: QaapRemoteControlMarkerView;
    /** The failed turn runs again when the usage limit resets. */
    readonly limitResume?: QaapLimitResume;
    /** As received from the harness (see `QaapAgentConversation.promptSuggestion`); summaries filter it. */
    readonly promptSuggestion?: QaapPromptSuggestion;
    /** Transient, merged from the summary (see {@link QaapAgentConversationSummaryDTO.secretRequestPending}). */
    readonly secretRequestPending?: boolean;
}

// ─── Goal loop ("Until done") ────────────────────────────────────────────────
// Mirrors `@theia/qaap-cloud-workspace` `common/qaap-agent-goal-loop.ts` (shared-core cannot
// import cloud-workspace). Keep both in sync.

export type QaapAgentGoalLoopPhaseDTO = 'executing' | 'verifying' | 'evaluating' | 'completed' | 'blocked' | 'cancelled';

export interface QaapAgentGoalLoopBudgetDTO {
    readonly maxIterations: number;
    readonly maxDurationMs: number;
    readonly maxEvaluatorCalls: number;
    readonly maxAgentRuntimeMs: number;
}

export interface QaapAgentGoalLoopVerifyResultDTO {
    readonly status: 'passed' | 'failed' | 'skipped';
    readonly command?: string;
    readonly summary?: string;
    readonly checkedAt: number;
}

export interface QaapAgentGoalLoopEvaluationDTO {
    readonly done: boolean;
    readonly confidence: 'high' | 'medium' | 'low';
    readonly reasoning: string;
    readonly gaps: string[];
    readonly source: 'evaluator' | 'fallback';
    readonly evaluatedAt: number;
}

export interface QaapAgentGoalLoopStateDTO {
    readonly phase: QaapAgentGoalLoopPhaseDTO;
    readonly goal: string;
    readonly startedAt: number;
    readonly updatedAt: number;
    readonly iteration: number;
    readonly anchorUserMessageId: string;
    readonly currentTurnUserMessageId?: string;
    readonly budget: QaapAgentGoalLoopBudgetDTO;
    readonly usage: { readonly evaluatorCalls: number; readonly agentRuntimeMs: number };
    readonly lastVerify?: QaapAgentGoalLoopVerifyResultDTO;
    readonly lastEvaluation?: QaapAgentGoalLoopEvaluationDTO;
    readonly stopReason?: string;
    readonly finishedAt?: number;
}

export interface QaapStartGoalLoopBody {
    readonly pluginIds?: readonly string[];
    /** Ids of the composer attachments of the first loop prompt; never paths. */
    readonly attachments?: ReadonlyArray<{ readonly id: string }>;
    readonly goal: string;
    readonly budget?: Partial<QaapAgentGoalLoopBudgetDTO>;
    /** First prompt of the loop; the backend posts it (defaults to {@link goal}). */
    readonly initialPrompt?: string;
}

export interface QaapGoalLoopResponseDTO {
    readonly conversationId: string;
    readonly goalLoop?: QaapAgentGoalLoopStateDTO;
}

/** Whether a goal loop is still running (not completed / blocked / cancelled). */
export function isGoalLoopPhaseActive(phase: QaapAgentGoalLoopPhaseDTO | undefined): boolean {
    return phase === 'executing' || phase === 'verifying' || phase === 'evaluating';
}

/** A user message waiting in the queue (delivery mode 'queue'), not yet in the transcript. */
export interface QaapPendingUserMessageDTO {
    readonly pluginIds?: readonly string[];
    readonly attachments?: readonly QaapAgentAttachmentRef[];
    readonly id: string;
    readonly content: string;
    readonly createdAt: number;
    readonly turnAgentId?: string;
    readonly turnAgentModel?: QaapCreateAgentTaskQaiqModel;
    readonly clientMessageId?: string;
}

/**
 * True when the latest turn (the last user message and everything after it) carries an error.
 * Mirrors the server summary so a follow-up that succeeded clears an earlier turn's failure.
 */
export function latestConversationTurnHasError(messages: readonly Pick<QaapAgentMessageDTO, 'role' | 'error'>[]): boolean {
    let start = 0;
    for (let index = messages.length - 1; index >= 0; index--) {
        if (messages[index].role === 'user') {
            start = index;
            break;
        }
    }
    return messages.slice(start).some(message => !!message.error);
}

function resolveEffectiveConversationStatus(conv: QaapAgentConversationDTO): QaapAgentConversationSummaryDTO['status'] {
    const effective = resolveTranscriptEffectiveStatus(conv);
    if (effective === 'failed' || latestConversationTurnHasError(conv.messages)) {
        return 'failed';
    }
    if (effective === 'settled') {
        return 'settled';
    }
    return effective;
}

/**
 * Text prefix some agent CLIs use to self-report giving up mid-turn (e.g. after repeated tool
 * failures) while still exiting cleanly. The backend task state is `completed` in that case, so
 * `conv.status` never flips to `failed` and no message carries `.error` — the only trace of the
 * failure is this wording in the agent's own final message. Distinct from cancellation: a cancelled
 * turn's last text is whatever partial content had streamed before the stop (the "Turn cancelled."
 * marker is carried on a separate `run_cancelled` trace event, never written into message content),
 * so it never matches this pattern.
 */
const SELF_REPORTED_AGENT_STOP_FAILURE_PATTERN = /^stopped\s*[:.]/i;

/** True when an agent's last message reads like a self-reported stop/failure (see above). */
export function looksLikeSelfReportedAgentStopFailure(text: string | undefined): boolean {
    return !!text && SELF_REPORTED_AGENT_STOP_FAILURE_PATTERN.test(text.trim());
}

/**
 * Single source of truth for "this is a failed run" — shared by the failed-tasks badge/menu count
 * ({@link countFailedTasks} equivalents), the "Clear failed runs" delete filter, and the per-row
 * warning glyph, so they can never diverge.
 *
 * Combines the structured `status` signal with a text-based approximation for turns the agent
 * self-reported as stopped/failed while still exiting cleanly. The approximation is necessary
 * because {@link QaapAgentConversationSummaryDTO} does not carry a dedicated error/failure field —
 * only the full conversation's per-message `error` field does, and recomputing that would require an
 * extra backend call per row.
 *
 * Deliberately excludes clean user-cancellations: a cancelled turn's `lastMessagePreview` is
 * whatever the agent had streamed so far, not a self-reported-stop phrase, and the `run_cancelled`
 * marker itself is only available as a trace event on the full conversation — not on the summary —
 * so it cannot be checked here.
 */
export function isFailedRunSummary(
    summary: Pick<QaapAgentConversationSummaryDTO, 'status' | 'lastMessageRole' | 'lastMessagePreview'>,
): boolean {
    if (summary.status === 'failed') {
        return true;
    }
    return summary.lastMessageRole === 'agent' && looksLikeSelfReportedAgentStopFailure(summary.lastMessagePreview);
}

/**
 * Merge a fresh conversation summary into a cached row without allowing a completed server turn
 * to remain visually streaming. Server terminal states are authoritative when their timestamps
 * tie with the final stream delta, which is common when both writes land in the same millisecond.
 */
export function preferQaapConversationSummary(
    current: QaapAgentConversationSummaryDTO,
    next: QaapAgentConversationSummaryDTO,
): QaapAgentConversationSummaryDTO {
    const currentStreaming = current.status === 'streaming';
    const nextTerminal = next.status === 'idle' || next.status === 'settled' || next.status === 'failed';
    if (currentStreaming && nextTerminal) {
        return next.updatedAt >= current.updatedAt ? next : current;
    }
    if ((current.status === 'idle' || current.status === 'settled')
        && next.status === 'streaming'
        && current.updatedAt >= next.updatedAt
        && next.messageCount <= current.messageCount) {
        return current;
    }
    if (current.status === 'failed' && next.status === 'streaming') {
        const startsNewTurn = next.updatedAt > current.updatedAt
            && next.messageCount > current.messageCount;
        return startsNewTurn ? next : current;
    }
    if (current.status !== 'streaming' && next.status === 'streaming') {
        return { ...next, id: current.id };
    }
    if (current.id.startsWith('theia-chat-service:')) {
        return {
            ...current,
            title: current.title || next.title,
            messageCount: Math.max(current.messageCount, next.messageCount),
            updatedAt: Math.max(current.updatedAt, next.updatedAt),
            lastMessagePreview: current.lastMessagePreview ?? next.lastMessagePreview,
        };
    }
    // Normal summary updates may legitimately share a timestamp (for example a title and status
    // update in one response), so retain their fresh fields. A same-tick non-failed event must not
    // erase an already-observed failure, however.
    if (current.status === 'failed' && next.status !== 'failed' && next.updatedAt <= current.updatedAt) {
        return current;
    }
    return next.updatedAt >= current.updatedAt ? next : current;
}

/**
 * Optimistic `streaming` copy of a summary for a send or retry the client made before the server answered.
 * `updatedAt` is one millisecond past the summary it starts from: with the same timestamp and message count,
 * {@link preferQaapConversationSummary} keeps the older idle row and drops the optimistic stream.
 * The client never writes its own clock into `updatedAt`, so server times stay authoritative.
 */
export function optimisticStreamingSummary(summary: QaapAgentConversationSummaryDTO): QaapAgentConversationSummaryDTO {
    return { ...summary, status: 'streaming', updatedAt: summary.updatedAt + 1 };
}

/** Move legacy user-turn errors onto the following agent row for transcript rendering. */
export function normalizeAgentConversationFailures(conv: QaapAgentConversationDTO): QaapAgentConversationDTO {
    if (!conv.messages.some(message => message.role === 'user' && message.error?.trim())) {
        return conv;
    }
    const messages = conv.messages.map(message => ({ ...message }));
    for (let index = 0; index < messages.length; index++) {
        const message = messages[index];
        if (message.role !== 'user' || !message.error?.trim()) {
            continue;
        }
        const failureReason = message.error;
        messages[index] = { ...message, error: undefined };
        const next = messages[index + 1];
        if (next?.role === 'agent') {
            if (!next.error?.trim()) {
                messages[index + 1] = { ...next, error: failureReason };
            }
            continue;
        }
        messages.splice(index + 1, 0, {
            id: `${message.id}:turn-failure`,
            role: 'agent',
            content: '',
            error: failureReason,
            createdAt: message.createdAt + 1,
        });
    }
    return { ...conv, messages };
}

/**
 * Whether the conversation's latest turn was cancelled by the user. Restart interruptions and
 * watchdog stops also record `run_cancelled`, but they end as `failed`, so status tells them apart.
 */
export function isLastTurnCancelled(conv: {
    readonly status: string;
    readonly messages: readonly { readonly role: string; readonly traceEvents?: readonly { readonly type: string }[] }[];
}): boolean {
    if (conv.status === 'failed' || conv.status === 'streaming') {
        return false;
    }
    const last = conv.messages[conv.messages.length - 1];
    return last?.role === 'agent' && !!last.traceEvents?.some(event => event.type === 'run_cancelled');
}

/** Whether the latest turn ended by asking the user for something: its verdict is on its user message. */
export function isLastTurnBlocked(conv: {
    readonly status: string;
    readonly messages: readonly { readonly role: string; readonly turnVerdict?: { readonly taskState: string } }[];
}): boolean {
    if (conv.status === 'failed' || conv.status === 'streaming') {
        return false;
    }
    return [...conv.messages].reverse().find(message => message.role === 'user')?.turnVerdict?.taskState === 'blocked';
}

/** Bounded, whitespace-collapsed copy of a message's failure reason for summary rows. */
export function excerptConversationMessageError(error: string): string {
    const clean = error.replace(/\s+/g, ' ').trim();
    return clean.length > 400 ? `${clean.slice(0, 399)}…` : clean;
}

/** `lastAgentActivityAt` for a summary (given the effective status), omitted when the user spoke last. */
export function agentActivityField(
    conv: Pick<QaapAgentConversationDTO, 'updatedAt'> & { readonly messages: ReadonlyArray<QaapConversationActivityMessage> },
    status: string,
): { lastAgentActivityAt?: number } {
    const lastAgentActivityAt = resolveQaapConversationAgentActivityAt({ status, updatedAt: conv.updatedAt, messages: conv.messages });
    return lastAgentActivityAt === undefined ? {} : { lastAgentActivityAt };
}

/** `turnAgentIds` for a summary: each harness that ran a user turn once, in first-run order; omitted when none ran. */
export function turnAgentIdsField(messages: ReadonlyArray<{ readonly role: string; readonly turnAgentId?: string }>): { turnAgentIds?: string[] } {
    const ids: string[] = [];
    for (const message of messages) {
        const id = message.role === 'user' ? message.turnAgentId?.trim() : undefined;
        if (id && !ids.includes(id)) {
            ids.push(id);
        }
    }
    return ids.length > 0 ? { turnAgentIds: ids } : {};
}

export function conversationToSummary(conv: QaapAgentConversationDTO): QaapAgentConversationSummaryDTO {
    const last = conv.messages[conv.messages.length - 1];
    const lastTurn = [...conv.messages].reverse().find(message => message.role === 'user' && (message.turnAgentId || message.turnAgentModel));
    // A settled turn that succeeded keeps no failure: its stored error is stale (see qaap-agent-turn-outcome).
    const lastTurnSucceeded = !!last && last.role === 'agent' && !!last.error?.trim()
        && isSuccessfulAgentMessageInConversation(conv.messages, last);
    const resolvedStatus = resolveEffectiveConversationStatus(conv);
    const status = resolvedStatus === 'failed' && lastTurnSucceeded ? 'idle' : resolvedStatus;
    const clean = last
        ? resolveMessagePreviewText(last).replace(/\s+/g, ' ').trim()
        : undefined;
    const preview = clean === undefined
        ? undefined
        : clean.length > 160 ? `${clean.slice(0, 157)}…` : clean;
    const metrics = buildConversationListMetrics({ status, messages: conv.messages });
    const baselineCommit = resolveTaskBaselineCommit(conv);
    const hasGitOperation = metrics.hasGitOperation || conv.linkedPullRequest
        ? true
        : undefined;
    return {
        id: conv.id,
        cwd: conv.cwd,
        agentId: conv.agentId,
        title: conv.origin === 'side-chat'
            ? sideChatVisibleTitle(conv.title, conv.messages.find(message => message.role === 'user')?.content) || conv.title
            : conv.title,
        status,
        createdAt: conv.createdAt,
        updatedAt: conv.updatedAt,
        messageCount: conv.totalMessageCount ?? conv.messages.length,
        lastMessagePreview: preview,
        lastMessageRole: last?.role,
        ...agentActivityField(conv, status),
        ...(last?.error?.trim() && !lastTurnSucceeded ? { lastMessageError: excerptConversationMessageError(last.error) } : {}),
        ...(isLastTurnCancelled({ status, messages: conv.messages }) ? { lastTurnCancelled: true } : {}),
        ...(isLastTurnBlocked({ status, messages: conv.messages }) ? { lastTurnBlocked: true } : {}),
        priority: conv.priority,
        paused: conv.paused,
        archived: conv.archived,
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
        ...(conv.openedFromId ? { openedFromId: conv.openedFromId } : {}),
        ...(conv.openedBy ? { openedBy: conv.openedBy } : {}),
        ...(conv.origin ? { origin: conv.origin } : {}),
        ...(conv.sideChatParentId ? { sideChatParentId: conv.sideChatParentId } : {}),
        ...(conv.taskPlanSubtaskId ? { taskPlanSubtaskId: conv.taskPlanSubtaskId } : {}),
        ...metrics,
        // The backend's settled task totals are authoritative: text-parsed numbers only fill in when there are none.
        ...(conv.gitDiffAdded !== undefined ? { linesAdded: conv.gitDiffAdded } : {}),
        ...(conv.gitDiffRemoved !== undefined ? { linesRemoved: conv.gitDiffRemoved } : {}),
        ...(baselineCommit ? { baselineCommit } : {}),
        hasGitOperation,
        ...(conv.contextUsage ? { contextUsage: conv.contextUsage } : {}),
        ...(conv.contextWindowSize ? { contextWindowSize: conv.contextWindowSize } : {}),
        ...(conv.contextUsageEstimated ? { contextUsageEstimated: true } : {}),
        ...(conv.contextUsageEstimated
            ? { estimatedContextTokens: estimateConversationTokensFromMessages(conv.messages, conv.contextPreamble) }
            : {}),
        ...(conv.contextCompaction ? { contextCompaction: conv.contextCompaction } : {}),
        ...(conv.goalLoop ? {
            goalLoopPhase: conv.goalLoop.phase,
            goalLoopIteration: conv.goalLoop.iteration,
            goalLoopMaxIterations: conv.goalLoop.budget.maxIterations,
            ...(conv.goalLoop.stopReason ? { goalLoopStopReason: conv.goalLoop.stopReason } : {}),
        } : {}),
        ...(conv.turnPhase && status === 'streaming' ? { turnPhase: conv.turnPhase } : {}),
        ...(conv.providerRetry && status === 'streaming' ? { providerRetry: conv.providerRetry } : {}),
        ...(conv.discardCheckpointId ? { discardCheckpointId: conv.discardCheckpointId } : {}),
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
    };
}

export interface QaapAgentConversationGroupDTO {
    readonly cwd: string;
    readonly projectName: string;
    readonly streamingCount: number;
    readonly conversations: QaapAgentConversationSummaryDTO[];
}

/**
 * Where a new conversation runs: `'worktree'` always gets a new isolated git worktree (branch off HEAD);
 * `'none'` always shares the repository's working tree; `'auto'` gets a worktree only when another
 * thread is active (queued or running turn) on the same repository, decided by the server at creation.
 * A non-git project shares its tree under `'auto'`.
 */
export type QaapAgentConversationIsolation = 'auto' | 'worktree' | 'none';

export interface QaapCreateConversationBody {
    readonly pluginIds?: readonly string[];
    /** Ids of the composer attachments the first message carries (uploaded beforehand); never paths. */
    readonly attachments?: ReadonlyArray<{ readonly id: string }>;
    readonly cwd: string;
    /** `'side-chat'` marks a quick conversation opened beside another one (`doc/qaap-side-chat.md`). */
    readonly origin?: 'side-chat';
    /** Set with `origin: 'side-chat'`: the conversation the side chat was opened from. */
    readonly sideChatParentId?: string;
    /**
     * Client-generated idempotency key for this submit. The server returns the already-created
     * conversation if a request with the same key already succeeded, so a retry after a slow/timed-out
     * create does not spawn a duplicate conversation + task. Reused across retries of the same submit.
     */
    readonly clientRequestId?: string;
    readonly agent?: string;
    readonly title?: string;
    readonly message?: string;
    readonly agentModel?: QaapCreateAgentTaskQaiqModel;
    /** @deprecated Use {@link agentModel}. */
    readonly qaiqModel?: QaapCreateAgentTaskQaiqModel;
    /** When `false`, tool calls need manual CLI approval on the VPS. */
    readonly autoApprove?: boolean;
    /** Resolved cross-project context, stored on the conversation and prepended to each agent turn. */
    readonly contextPreamble?: string;
    readonly interactionModeId?: string;
    /** Reasoning effort for the first turn; the server drops it when the harness/model does not take it. */
    readonly effort?: QaapAgentEffortLevel;
    readonly approvalPolicyId?: string;
    readonly toolApprovalRules?: import('./qaap-agent-tool-approval-rules').QaapAgentToolApprovalRules;
    readonly latencyMarks?: Partial<Record<QaapTurnLatencyMark, number>>;
    /** Registry ids of the user MCP servers the composer attached before the conversation existed (ids only; see `QAAP_USER_MCP_SERVER_IDS_FIELD`). Later changes go through `PUT /qaap/api/user-mcp/conversations/:id`. */
    readonly userMcpServerIds?: readonly string[];
    /** Defaults to `'auto'` on the server. */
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
    /** `true` asks for an editable plan split into parallel subtasks; `false` never plans. Omitted: the server decides. */
    readonly fanOut?: boolean;
}

export interface QaapConversationGroupsSnapshot {
    readonly groups: QaapAgentConversationGroupDTO[];
    readonly epoch?: string;
    readonly seq?: number;
    readonly fromBootPrefetch: boolean;
}

export async function listAllConversationGroupsSnapshot(
    options?: { readonly onRetry?: () => void },
): Promise<QaapConversationGroupsSnapshot> {
    const allEndpoint = `${QAAP_AGENT_CONVERSATION_API_PATH}/all`;
    const prefetched = await takeQaapBootPrefetch(allEndpoint, 20_000);
    const response = prefetched
        ?? await fetchQaapGetWithTransientRetry(allEndpoint, { credentials: 'include' }, {
            onRetry: options?.onRetry,
        });
    if (!response.ok) {
        throw await QaapUserFacingErrors.fromResponse(response);
    }
    const body = await response.json() as {
        groups?: QaapAgentConversationGroupDTO[];
        epoch?: unknown;
        seq?: unknown;
    };
    return {
        groups: body.groups ?? [],
        ...(typeof body.epoch === 'string' && body.epoch.length > 0 ? { epoch: body.epoch } : {}),
        ...(typeof body.seq === 'number' && Number.isInteger(body.seq) && body.seq >= 0 ? { seq: body.seq } : {}),
        fromBootPrefetch: prefetched !== undefined,
    };
}

export async function listAllConversationGroups(options?: { readonly onRetry?: () => void }): Promise<QaapAgentConversationGroupDTO[]> {
    const snapshot = await listAllConversationGroupsSnapshot(options);
    return snapshot.groups;
}

/** Default number of recent messages loaded when first opening a thread (older chunks load on upward scroll). */
export const QAAP_INITIAL_CONVERSATION_MESSAGE_LIMIT = 30;
/** Default number of older messages fetched per upward infinite-scroll page. */
export const QAAP_OLDER_MESSAGES_PAGE_SIZE = 30;

export interface QaapGetConversationOptions {
    /** Load only the most recent `limit` messages (enables fast open + upward infinite scroll). */
    readonly limit?: number;
    /** Omit duplicated legacy `segments` when structured `traceEvents` are present (~2x smaller payload). */
    readonly compact?: boolean;
    /** Get long tool results and thoughts of settled turns cut to a preview (see `qaap-agent-message-text-trim.ts`). */
    readonly trimText?: boolean;
}

export interface QaapConversationMessagesPageDTO {
    readonly conversationId: string;
    readonly messages: QaapAgentMessageDTO[];
    readonly totalMessageCount: number;
    readonly oldestLoadedIndex: number;
    readonly hasOlderMessages: boolean;
    readonly nextBeforeMessageId?: string;
}

export interface QaapGetConversationMessagesPageOptions {
    readonly beforeMessageId?: string;
    readonly beforeIndex?: number;
    readonly limit?: number;
    readonly compact?: boolean;
    readonly trimText?: boolean;
}

/** Pending `GET /conversation/:id` requests by cache key: concurrent callers share one request. */
const conversationGetInFlight = new Map<string, Promise<QaapAgentConversationDTO>>();
/** Pending `GET /conversation/:id/messages` page requests by key. */
const conversationPageInFlight = new Map<string, Promise<QaapConversationMessagesPageDTO>>();
/** Bounded client-side conditional ETag cache so unchanged threads answer 304 (0 bytes, 0ms parse). */
const CONVERSATION_ETAG_CACHE_MAX = 32;
const conversationEtagCache = new Map<string, { readonly etag: string; readonly dto: QaapAgentConversationDTO }>();

function rememberConversationEtag(cacheKey: string, etag: string, dto: QaapAgentConversationDTO): void {
    conversationEtagCache.delete(cacheKey);
    conversationEtagCache.set(cacheKey, { etag, dto });
    while (conversationEtagCache.size > CONVERSATION_ETAG_CACHE_MAX) {
        const oldest = conversationEtagCache.keys().next().value;
        if (oldest === undefined) {
            break;
        }
        conversationEtagCache.delete(oldest);
    }
}

function conversationFetchKey(id: string, options?: QaapGetConversationOptions): string {
    return `${id}|${options?.limit ?? 'all'}|${options?.compact ? 1 : 0}${options?.trimText ? 't' : ''}`;
}

export function getConversation(id: string, options?: QaapGetConversationOptions): Promise<QaapAgentConversationDTO> {
    const key = conversationFetchKey(id, options);
    return dedupeInFlight(conversationGetInFlight, key, () => requestConversation(id, key, options));
}

function conversationUrl(id: string, options?: QaapGetConversationOptions): string {
    const params = new URLSearchParams();
    if (typeof options?.limit === 'number' && options.limit > 0) {
        params.set('limit', String(Math.floor(options.limit)));
    }
    if (options?.compact) {
        params.set('compact', '1');
    }
    if (options?.trimText) {
        params.set('trim', '1');
    }
    const query = params.toString();
    return `${QAAP_AGENT_CONVERSATION_API_PATH}/${encodeURIComponent(id)}${query ? `?${query}` : ''}`;
}

async function requestConversation(
    id: string,
    cacheKey: string,
    options?: QaapGetConversationOptions,
): Promise<QaapAgentConversationDTO> {
    const url = conversationUrl(id, options);
    const cached = conversationEtagCache.get(cacheKey);
    const headers: Record<string, string> | undefined = cached ? { 'If-None-Match': cached.etag } : undefined;
    const response = await fetch(url, headers ? { credentials: 'include', headers } : { credentials: 'include' });
    if (response.status === 304 && cached) {
        const epochHeader = response.headers?.get?.('X-Qaap-Live-Epoch') ?? undefined;
        const seqHeader = response.headers?.get?.('X-Qaap-Live-Seq') ?? undefined;
        const parsedSeq = seqHeader !== undefined ? Number.parseInt(seqHeader, 10) : Number.NaN;
        if (epochHeader && Number.isFinite(parsedSeq)) {
            const refreshed = { ...cached.dto, epoch: epochHeader, seq: parsedSeq };
            rememberConversationEtag(cacheKey, cached.etag, refreshed);
            return applyQaapRemoteLiveStatus(refreshed);
        }
        return applyQaapRemoteLiveStatus(cached.dto);
    }
    if (!response.ok) {
        throw await QaapUserFacingErrors.fromResponse(response);
    }
    const dto = await response.json() as QaapAgentConversationDTO;
    const etag = response.headers?.get?.('ETag');
    if (etag) {
        rememberConversationEtag(cacheKey, etag, dto);
    }
    // A task running on a linked computer shows as streaming while its live state says so (see applyQaapRemoteLiveStatus).
    return applyQaapRemoteLiveStatus(dto);
}

/** Fetches the next older chunk of messages strictly before `beforeMessageId` / `beforeIndex`. */
export function getConversationMessagesPage(
    id: string,
    options: QaapGetConversationMessagesPageOptions = {},
): Promise<QaapConversationMessagesPageDTO> {
    const limit = options.limit ?? QAAP_OLDER_MESSAGES_PAGE_SIZE;
    const compact = options.compact !== false;
    const key = `${id}|${options.beforeMessageId ?? ''}|${options.beforeIndex ?? ''}|${limit}|${compact ? 1 : 0}${options.trimText ? 't' : ''}`;
    return dedupeInFlight(conversationPageInFlight, key, async () => {
        const params = new URLSearchParams();
        params.set('limit', String(Math.max(1, Math.floor(limit))));
        params.set('compact', compact ? '1' : '0');
        if (options.trimText) {
            params.set('trim', '1');
        }
        if (options.beforeMessageId) {
            params.set('before', options.beforeMessageId);
        }
        if (typeof options.beforeIndex === 'number' && options.beforeIndex >= 0) {
            params.set('beforeIndex', String(Math.floor(options.beforeIndex)));
        }
        const response = await fetch(
            `${QAAP_AGENT_CONVERSATION_API_PATH}/${encodeURIComponent(id)}/messages?${params.toString()}`,
            { credentials: 'include' },
        );
        if (!response.ok) {
            throw await QaapUserFacingErrors.fromResponse(response);
        }
        return response.json() as Promise<QaapConversationMessagesPageDTO>;
    });
}

/** The whole trace event behind a {@link QaapTrimmedTextRef}. */
export async function getConversationTraceEvent(ref: Omit<QaapTrimmedTextRef, 'length'>): Promise<QaapTranscriptTraceEventDTO> {
    const path = [ref.conversationId, 'messages', ref.messageId, 'events', ref.eventId].map(encodeURIComponent).join('/');
    const response = await fetch(`${QAAP_AGENT_CONVERSATION_API_PATH}/${path}`, { credentials: 'include' });
    if (!response.ok) {
        throw await QaapUserFacingErrors.fromResponse(response);
    }
    return response.json() as Promise<QaapTranscriptTraceEventDTO>;
}

/**
 * Merges a freshly fetched paginated tail (`GET /:id?limit=N`) with an already-loaded document
 * that has older scrolled-up history, so refreshing/reconnecting never discards older messages
 * the user already scrolled up to read.
 */
export function mergeConversationTailWithLoadedOlder(
    existing: QaapAgentConversationDTO | undefined,
    fetchedTail: QaapAgentConversationDTO,
): QaapAgentConversationDTO {
    if (!existing || existing.id !== fetchedTail.id) {
        return fetchedTail;
    }
    const freshTail = keepLoadedFullText(existing, fetchedTail);
    const existingOldest = existing.oldestLoadedIndex ?? 0;
    const freshOldest = freshTail.oldestLoadedIndex ?? 0;
    const existingTotal = existing.totalMessageCount ?? existing.messages.length;
    const freshTotal = freshTail.totalMessageCount ?? freshTail.messages.length;
    // If history shrank (e.g., rewind/delete) or fresh already covers at least as far back, use fresh.
    if (freshTotal < existingTotal || freshOldest <= existingOldest || existing.messages.length === 0) {
        return freshTail;
    }
    const freshIds = new Set(freshTail.messages.map(message => message.id));
    const olderPrefix: QaapAgentMessageDTO[] = [];
    let foundOverlap = false;
    for (const message of existing.messages) {
        if (freshIds.has(message.id)) {
            foundOverlap = true;
            break;
        }
        olderPrefix.push(message);
    }
    // Only combine when the cached window overlaps the fresh tail; otherwise merging would
    // splice across an unrecoverable gap and shift oldestLoadedIndex past unloaded history.
    if (!foundOverlap || olderPrefix.length === 0) {
        return freshTail;
    }
    const mergedMessages = [...olderPrefix, ...freshTail.messages];
    const nextOldest = Math.max(0, freshTotal - mergedMessages.length);
    return {
        ...freshTail,
        messages: mergedMessages,
        totalMessageCount: Math.max(freshTotal, mergedMessages.length),
        oldestLoadedIndex: nextOldest,
        hasOlderMessages: nextOldest > 0,
    };
}

/**
 * Prepends an older message page onto the current conversation document while keeping any newer
 * tail messages (including live-streamed turns) intact and deduplicating by message id.
 */
export function mergeConversationWithOlderPage(
    current: QaapAgentConversationDTO,
    page: QaapConversationMessagesPageDTO,
): { readonly conversation: QaapAgentConversationDTO; readonly prependedCount: number } {
    if (page.messages.length === 0) {
        const unchanged = current.hasOlderMessages === page.hasOlderMessages
            && current.oldestLoadedIndex === page.oldestLoadedIndex;
        return {
            conversation: unchanged ? current : {
                ...current,
                hasOlderMessages: page.hasOlderMessages,
                oldestLoadedIndex: page.oldestLoadedIndex,
                totalMessageCount: Math.max(page.totalMessageCount, current.totalMessageCount ?? current.messages.length),
            },
            prependedCount: 0,
        };
    }
    const existingIds = new Set(current.messages.map(message => message.id));
    const uniqueOlder = page.messages.filter(message => !existingIds.has(message.id));
    const mergedMessages = uniqueOlder.length > 0
        ? [...uniqueOlder, ...current.messages]
        : current.messages;
    const nextOldest = Math.min(
        page.oldestLoadedIndex,
        current.oldestLoadedIndex ?? page.oldestLoadedIndex,
    );
    const totalMessageCount = Math.max(
        page.totalMessageCount,
        current.totalMessageCount ?? 0,
        mergedMessages.length + nextOldest,
    );
    return {
        conversation: {
            ...current,
            messages: mergedMessages,
            totalMessageCount,
            oldestLoadedIndex: nextOldest,
            hasOlderMessages: page.hasOlderMessages && nextOldest > 0,
        },
        prependedCount: uniqueOlder.length,
    };
}

/**
 * Restore a checkpoint. Pass {@link QaapRewindRestoreOptions} (from the rewind preview) to restore
 * only safe files or all files; omit for the legacy whole-tree restore.
 */
export async function restoreConversationCheckpoint(
    id: string,
    checkpointId: string,
    options?: QaapRewindRestoreOptions,
): Promise<QaapAgentConversationDTO> {
    const response = await fetch(
        `${QAAP_AGENT_CONVERSATION_API_PATH}/${encodeURIComponent(id)}/checkpoints/${encodeURIComponent(checkpointId)}/restore`,
        rewindRestoreRequestInit(options),
    );
    if (!response.ok) {
        throw await QaapUserFacingErrors.fromResponse(response);
    }
    return response.json() as Promise<QaapAgentConversationDTO>;
}

export async function rewindConversationToMessage(
    id: string,
    messageId: string,
    options?: QaapRewindRestoreOptions,
): Promise<QaapAgentConversationDTO> {
    const response = await fetch(
        `${QAAP_AGENT_CONVERSATION_API_PATH}/${encodeURIComponent(id)}/messages/${encodeURIComponent(messageId)}/rewind`,
        rewindRestoreRequestInit(options),
    );
    if (!response.ok) {
        throw await QaapUserFacingErrors.fromResponse(response);
    }
    return response.json() as Promise<QaapAgentConversationDTO>;
}

function rewindRestoreRequestInit(options: QaapRewindRestoreOptions | undefined): RequestInit {
    if (!options) {
        return { method: 'POST', credentials: 'include' };
    }
    return {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(options),
    };
}

/**
 * Dry run of a restore: which files it would touch and whether each is safe to revert.
 * Target either a checkpoint (`checkpointId`) or the rewind of a user message (`messageId`).
 */
export async function fetchConversationRewindPreview(
    id: string,
    target: { readonly checkpointId?: string; readonly messageId?: string },
): Promise<QaapRewindPreviewDTO> {
    const query = new URLSearchParams();
    if (target.checkpointId) {
        query.set('checkpoint', target.checkpointId);
    }
    if (target.messageId) {
        query.set('messageId', target.messageId);
    }
    const response = await fetch(
        `${QAAP_AGENT_CONVERSATION_API_PATH}/${encodeURIComponent(id)}/rewind/preview?${query.toString()}`,
        { credentials: 'include' },
    );
    if (!response.ok) {
        throw await QaapUserFacingErrors.fromResponse(response);
    }
    return response.json() as Promise<QaapRewindPreviewDTO>;
}

/**
 * Fresh idempotency key for one submit. Reuse the same key when retrying that submit so the server returns the
 * conversation it already created instead of starting a second agent on the same working tree.
 */
export function createConversationRequestId(): string {
    const crypto = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
    if (typeof crypto?.randomUUID === 'function') {
        return crypto.randomUUID();
    }
    return `qaap-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Bounded retry budget for idempotent conversation creates (carrying `clientRequestId`) on transient gateway 502/503/504 or connection reset. */
const CREATE_CONVERSATION_TRANSIENT_MAX_RETRIES = 2;

export async function createConversation(
    body: QaapCreateConversationBody,
    signal?: AbortSignal,
    options?: {
        readonly maxTransientRetries?: number;
        readonly wait?: (delayMs: number) => Promise<void>;
        readonly random?: () => number;
    },
): Promise<QaapAgentConversationDTO> {
    const idempotent = typeof body.clientRequestId === 'string' && body.clientRequestId.trim().length > 0;
    const maxRetries = idempotent ? Math.max(0, options?.maxTransientRetries ?? CREATE_CONVERSATION_TRANSIENT_MAX_RETRIES) : 0;
    const wait = options?.wait ?? (delayMs => waitForCreateRetryDelay(delayMs, signal));
    const serializedBody = JSON.stringify(body);
    for (let attempt = 0; ; attempt++) {
        let response: Response;
        try {
            response = await fetch(QAAP_AGENT_CONVERSATION_API_PATH, {
                method: 'POST',
                credentials: 'include',
                headers: { 'Content-Type': 'application/json' },
                body: serializedBody,
                signal,
            });
        } catch (error) {
            if (signal?.aborted || isCreateAbortError(error) || attempt >= maxRetries) {
                throw error;
            }
            await wait(resolveQaapRetryBackoffDelayMs(attempt, { baseDelayMs: 300, maxDelayMs: 2_000, random: options?.random }));
            continue;
        }
        const transientGateway = response.status === 502 || response.status === 503 || response.status === 504;
        if (transientGateway && attempt < maxRetries) {
            await response.body?.cancel?.().catch(() => undefined);
            await wait(resolveQaapRetryBackoffDelayMs(attempt, { baseDelayMs: 300, maxDelayMs: 2_000, random: options?.random }));
            continue;
        }
        if (!response.ok) {
            throw await buildCreateConversationError(response);
        }
        return response.json() as Promise<QaapAgentConversationDTO>;
    }
}

function isCreateAbortError(error: unknown): boolean {
    return typeof error === 'object' && error !== undefined && error !== null
        && (error as { readonly name?: unknown }).name === 'AbortError';
}

function waitForCreateRetryDelay(delayMs: number, signal: AbortSignal | undefined): Promise<void> {
    if (!signal) {
        return new Promise(resolve => setTimeout(resolve, delayMs));
    }
    if (signal.aborted) {
        return Promise.reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
    }
    return new Promise((resolve, reject) => {
        const finish = (): void => {
            signal.removeEventListener('abort', abort);
            resolve();
        };
        const timer = setTimeout(finish, delayMs);
        const abort = (): void => {
            clearTimeout(timer);
            signal.removeEventListener('abort', abort);
            reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
        };
        signal.addEventListener('abort', abort, { once: true });
    });
}

export interface QaapPostConversationMessageOptions {
    readonly pluginIds?: readonly string[];
    /** Ids of the composer attachments this message carries; sent in the body only when non-empty. */
    readonly attachments?: ReadonlyArray<{ readonly id: string }>;
    readonly agent?: string;
    readonly agentModel?: QaapCreateAgentTaskQaiqModel;
    readonly autoApprove?: boolean;
    /** ID of the optimistic user row that this request confirms. */
    readonly clientMessageId?: string;
    /** Mirror of a follow-up queued on the client: never starts a turn on a stopped conversation. */
    readonly queueOnly?: boolean;
    readonly interactionModeId?: string;
    /** Reasoning effort for this turn; the server drops it when the harness/model does not take it. */
    readonly effort?: QaapAgentEffortLevel;
    readonly approvalPolicyId?: string;
    readonly toolApprovalRules?: import('./qaap-agent-tool-approval-rules').QaapAgentToolApprovalRules;
    readonly latencyMarks?: Partial<Record<QaapTurnLatencyMark, number>>;
    /**
     * How to deliver this message if the conversation already has an agent running.
     * Default: `'queue'` (enqueue and process when the agent finishes).
     * See {@link QaapMessageDeliveryMode}.
     */
    readonly deliveryMode?: QaapMessageDeliveryMode;
    /**
     * Ask for the reply as the same newest-messages window the open transcript loads, plus the summary of the
     * whole conversation, instead of the whole document. An older backend ignores it and answers in full.
     */
    readonly replyTail?: boolean;
}

/** Reply of a message POST: with {@link QaapPostConversationMessageOptions.replyTail}, a tail and its summary. */
export type QaapPostedConversationDTO = QaapAgentConversationDTO & {
    /** Computed by the backend over every message; a tail alone cannot rebuild it. */
    readonly summary?: QaapAgentConversationSummaryDTO;
};

export async function postConversationMessage(
    id: string,
    content: string,
    options: QaapPostConversationMessageOptions = {},
): Promise<QaapPostedConversationDTO> {
    const agent = options.agent;
    const agentModel = options.agentModel;
    const autoApprove = options.autoApprove;
    const query = options.replyTail ? `?limit=${QAAP_INITIAL_CONVERSATION_MESSAGE_LIMIT}&compact=1&trim=1` : '';
    const response = await fetch(`${QAAP_AGENT_CONVERSATION_API_PATH}/${encodeURIComponent(id)}/messages${query}`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            content,
            agent,
            agentModel,
            qaiqModel: agentModel,
            clientMessageId: options.clientMessageId,
            pluginIds: options.pluginIds,
            ...(options.attachments?.length ? { attachments: options.attachments.map(({ id }) => ({ id })) } : {}),
            ...(options.queueOnly ? { queueOnly: true } : {}),
            interactionModeId: options.interactionModeId,
            ...(options.effort ? { effort: options.effort } : {}),
            approvalPolicyId: options.approvalPolicyId,
            toolApprovalRules: options.toolApprovalRules,
            latencyMarks: options.latencyMarks,
            deliveryMode: options.deliveryMode ?? QAAP_DEFAULT_DELIVERY_MODE,
            ...(autoApprove === false ? { autoApprove: false } : autoApprove === true ? { autoApprove: true } : {}),
        }),
    });
    if (!response.ok) {
        throw await buildPostMessageError(response);
    }
    return response.json() as Promise<QaapPostedConversationDTO>;
}

/**
 * Cancel (remove) a queued user message from the conversation's pending queue.
 * The message is discarded and will not be processed.
 */
export async function cancelQueuedConversationMessage(
    id: string,
    queuedMessageId: string,
): Promise<QaapAgentConversationDTO> {
    const response = await fetch(
        `${QAAP_AGENT_CONVERSATION_API_PATH}/${encodeURIComponent(id)}/queued-messages/${encodeURIComponent(queuedMessageId)}`,
        { method: 'DELETE', credentials: 'include' },
    );
    if (!response.ok) {
        throw await QaapUserFacingErrors.fromResponse(response);
    }
    return response.json() as Promise<QaapAgentConversationDTO>;
}

/**
 * Dispatch a queued user message immediately instead of waiting for the agent to finish.
 * The message is removed from the queue and re-posted with the specified delivery mode.
 */
export async function dispatchQueuedConversationMessage(
    id: string,
    queuedMessageId: string,
    deliveryMode: QaapMessageDeliveryMode = 'parallel',
): Promise<QaapAgentConversationDTO> {
    const response = await fetch(
        `${QAAP_AGENT_CONVERSATION_API_PATH}/${encodeURIComponent(id)}/queued-messages/${encodeURIComponent(queuedMessageId)}/dispatch`,
        {
            method: 'POST',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ deliveryMode }),
        },
    );
    if (!response.ok) {
        throw await QaapUserFacingErrors.fromResponse(response);
    }
    return response.json() as Promise<QaapAgentConversationDTO>;
}

/**
 * Wire code answered with 429 when a conversation already runs the maximum number of concurrent
 * agents (see `QaapMaxConcurrentRunsError` in the cloud-workspace store). The composer treats it
 * as "queue this message", not as a failed send, so the two ends share this literal by contract.
 */
export const QAAP_MAX_CONCURRENT_RUNS_CODE = 'max-concurrent-runs';

/** Error carrying the HTTP status/code so callers can branch on the max-concurrent-runs answer. */
export class QaapConversationMessageError extends Error {
    constructor(message: string, readonly status: number, readonly code?: string, readonly details?: string) {
        super(message);
    }
}

/**
 * A create refused because the shared working tree has uncommitted changes (409 `dirty_workspace`).
 * `files` lists the first paths the server reported; `total` counts every changed path.
 */
export class QaapDirtyWorkspaceError extends QaapConversationMessageError {
    constructor(message: string, readonly files: readonly string[], readonly total: number, readonly branchChoice = false) {
        super(message, 409, 'dirty_workspace');
    }
}

/**
 * The user cancelled the dirty-workspace dialog: nothing was created. Callers keep the draft and must not
 * report it as a failure.
 */
export class QaapDirtyWorkspaceCancelledError extends Error {
    constructor() {
        super('Task creation was cancelled on the dirty-workspace dialog.');
        this.name = 'QaapDirtyWorkspaceCancelledError';
    }
}

/** True when a send failed only because the user cancelled the dirty-workspace dialog: silent, draft kept. */
export function isDirtyWorkspaceCancelled(error: unknown): boolean {
    return error instanceof QaapDirtyWorkspaceCancelledError;
}

/** The server's readable error (JSON `error` / `message` unwrapped), keeping status and code for the UI to branch on. */
async function buildPostMessageError(response: Response): Promise<Error> {
    const error = await QaapUserFacingErrors.fromResponse(response);
    return new QaapConversationMessageError(error.message, response.status, error.code, error.details);
}

/** Like {@link buildPostMessageError}, but keeps the changed-path list of a `dirty_workspace` 409. */
async function buildCreateConversationError(response: Response): Promise<Error> {
    if (response.status === 409) {
        const body = await response.clone().json().catch(() => undefined) as { code?: unknown; files?: unknown; total?: unknown; branchChoice?: unknown } | undefined;
        if (body?.code === 'dirty_workspace') {
            const files = Array.isArray(body.files) ? body.files.filter((file): file is string => typeof file === 'string') : [];
            const total = typeof body.total === 'number' ? body.total : files.length;
            return new QaapDirtyWorkspaceError('The workspace has uncommitted changes.', files, total, body.branchChoice === true);
        }
    }
    return buildPostMessageError(response);
}

/** True when the send failed only because the session already runs the maximum agents. */
export function isMaxConcurrentRunsError(error: unknown): boolean {
    return error instanceof QaapConversationMessageError
        && (error.code === QAAP_MAX_CONCURRENT_RUNS_CODE || error.status === 429);
}

export async function renameConversation(id: string, title: string): Promise<QaapAgentConversationDTO> {
    return updateConversation(id, { title });
}

export interface QaapUpdateConversationBody {
    readonly title?: string;
    readonly priority?: boolean;
    readonly paused?: boolean;
    readonly archived?: boolean;
    readonly autoApprove?: boolean;
    /** "Create PR when done" for this thread (default on). */
    readonly taskPullRequestEnabled?: boolean;
    /** "Fix CI and reviews automatically" for this thread's pull request (default on). */
    readonly taskPullRequestAutofix?: boolean;
    readonly linkedPullRequest?: QaapLinkedPullRequest | null;
    /** Composer agent picker — persisted on the conversation thread. */
    readonly agent?: string;
    readonly agentModel?: QaapCreateAgentTaskQaiqModel;
    readonly interactionModeId?: string;
    readonly approvalPolicyId?: string;
    readonly toolApprovalRules?: import('./qaap-agent-tool-approval-rules').QaapAgentToolApprovalRules;
}

/** True when YOLO / auto-approve is enabled for a VPS agent conversation. */
export function isConversationAutoApproveEnabled(summary: { readonly autoApprove?: boolean }): boolean {
    return summary.autoApprove !== false;
}

/** Changes conversation fields. `options` shapes the returned document like {@link getConversation}; without it the whole one comes back. */
export async function updateConversation(
    id: string,
    patch: QaapUpdateConversationBody,
    options?: QaapGetConversationOptions,
): Promise<QaapAgentConversationDTO> {
    const response = await fetch(conversationUrl(id, options), {
        method: 'PATCH',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
    });
    if (!response.ok) {
        throw await QaapUserFacingErrors.fromResponse(response);
    }
    return response.json() as Promise<QaapAgentConversationDTO>;
}

/** Whether the user committed work that the pull request the task opened by itself does not have; `false` when it cannot be read. */
export async function hasPendingTaskPullRequestCommits(id: string): Promise<boolean> {
    try {
        const response = await fetch(`${QAAP_AGENT_CONVERSATION_API_PATH}/${encodeURIComponent(id)}/task-pull-request/commits`, { credentials: 'include' });
        return response.ok && (await response.json() as QaapTaskPullRequestCommitsResponse).pending;
    } catch {
        return false;
    }
}

/** The composer passes the displayed repository for a task-only grant. The repository menu explicitly grants ongoing access. */
export async function respondTaskPullRequestConsent(id: string, allow: boolean, taskRepository?: string): Promise<QaapAgentConversationDTO> {
    const response = await fetch(`${QAAP_AGENT_CONVERSATION_API_PATH}/${encodeURIComponent(id)}/task-pull-request/consent`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(taskRepository === undefined ? { allow } : { allowTask: allow, taskRepository }),
    });
    if (!response.ok) {
        throw await QaapUserFacingErrors.fromResponse(response);
    }
    return response.json() as Promise<QaapAgentConversationDTO>;
}

/** Stops background job `jobId` (its whole process group) on conversation `conversationId`. */
export async function stopBackgroundJob(conversationId: string, jobId: string): Promise<QaapAgentConversationDTO> {
    const response = await fetch(
        `${QAAP_AGENT_CONVERSATION_API_PATH}/${encodeURIComponent(conversationId)}/background-jobs/${encodeURIComponent(jobId)}`,
        { method: 'DELETE', credentials: 'include' },
    );
    if (!response.ok) {
        throw await QaapUserFacingErrors.fromResponse(response);
    }
    return response.json() as Promise<QaapAgentConversationDTO>;
}

/** Starts watching a GitHub pull request on conversation `id` (defaults to the conversation's linked/task PR). */
export async function startPullRequestWatch(
    id: string,
    body: QaapStartPullRequestWatchBody = {},
): Promise<QaapAgentConversationDTO> {
    const response = await fetch(`${QAAP_AGENT_CONVERSATION_API_PATH}/${encodeURIComponent(id)}/pull-request-watch`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    });
    if (!response.ok) {
        throw await QaapUserFacingErrors.fromResponse(response);
    }
    return response.json() as Promise<QaapAgentConversationDTO>;
}

/** Stops watching the pull request on conversation `id`. */
/** "Retry autofix": resets the attempts of the task pull request's autofix loop and checks it again. */
export async function retryPullRequestAutofix(id: string): Promise<QaapAgentConversationDTO> {
    const response = await fetch(`${QAAP_AGENT_CONVERSATION_API_PATH}/${encodeURIComponent(id)}/pull-request-watch/autofix/retry`, {
        method: 'POST',
        credentials: 'include',
    });
    if (!response.ok) {
        throw await QaapUserFacingErrors.fromResponse(response);
    }
    return response.json() as Promise<QaapAgentConversationDTO>;
}

/** "Merge when ready": Qaap merges the task's pull request by itself once everything passes, or leaves that to the user. */
export async function setPullRequestMergeWhenReady(id: string, enabled: boolean): Promise<QaapAgentConversationDTO> {
    const response = await fetch(`${QAAP_AGENT_CONVERSATION_API_PATH}/${encodeURIComponent(id)}/pull-request-watch/merge-when-ready`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled }),
    });
    if (!response.ok) {
        throw await QaapUserFacingErrors.fromResponse(response);
    }
    return response.json() as Promise<QaapAgentConversationDTO>;
}

export async function stopPullRequestWatch(id: string): Promise<QaapAgentConversationDTO> {
    const response = await fetch(`${QAAP_AGENT_CONVERSATION_API_PATH}/${encodeURIComponent(id)}/pull-request-watch`, {
        method: 'DELETE',
        credentials: 'include',
    });
    if (!response.ok) {
        throw await QaapUserFacingErrors.fromResponse(response);
    }
    return response.json() as Promise<QaapAgentConversationDTO>;
}

async function readTaskPlanResponse(response: Response): Promise<QaapAgentConversationDTO> {
    if (!response.ok) {
        throw await QaapUserFacingErrors.fromResponse(response);
    }
    return response.json() as Promise<QaapAgentConversationDTO>;
}

async function postTaskPlanAction(id: string, action: 'run' | 'run-single' | 'cancel'): Promise<QaapAgentConversationDTO> {
    const response = await fetch(`${QAAP_AGENT_CONVERSATION_API_PATH}/${encodeURIComponent(id)}/task-plan/${action}`, {
        method: 'POST',
        credentials: 'include',
    });
    return readTaskPlanResponse(response);
}

/** Replaces the editable task plan (only while it awaits approval); editing subtasks turns auto-run off. */
export async function editConversationTaskPlan(id: string, body: QaapTaskPlanEditRequest): Promise<QaapAgentConversationDTO> {
    const response = await fetch(`${QAAP_AGENT_CONVERSATION_API_PATH}/${encodeURIComponent(id)}/task-plan`, {
        method: 'PATCH',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    });
    return readTaskPlanResponse(response);
}

/** Runs the approved plan: one child conversation per subtask. */
export async function runConversationTaskPlan(id: string): Promise<QaapAgentConversationDTO> {
    return postTaskPlanAction(id, 'run');
}

/** "Run as one task": drops the split and continues with a single build turn. */
export async function runConversationTaskPlanAsSingle(id: string): Promise<QaapAgentConversationDTO> {
    return postTaskPlanAction(id, 'run-single');
}

/** Cancels the plan and any live subtask conversations. */
export async function cancelConversationTaskPlan(id: string): Promise<QaapAgentConversationDTO> {
    return postTaskPlanAction(id, 'cancel');
}

/** "Create PR when done" is on unless the user turned it off for this thread. */
export function isConversationTaskPullRequestEnabled(summary: { readonly taskPullRequestEnabled?: boolean }): boolean {
    return summary.taskPullRequestEnabled !== false;
}

export async function forkConversation(id: string): Promise<QaapAgentConversationDTO> {
    const response = await fetch(`${QAAP_AGENT_CONVERSATION_API_PATH}/${encodeURIComponent(id)}/fork`, {
        method: 'POST',
        credentials: 'include',
    });
    if (!response.ok) {
        throw await QaapUserFacingErrors.fromResponse(response);
    }
    return response.json() as Promise<QaapAgentConversationDTO>;
}

/** Delay before the single retry of a Stop that failed on the network or with a 5xx. */
export const QAAP_CANCEL_RETRY_DELAY_MS = 1_500;

/** A cancel the server answered with a non-2xx status; `status` is undefined when the request never got one. */
export interface QaapConversationCancelError extends Error {
    readonly status?: number;
}

export async function cancelConversationHttp(id: string, signal?: AbortSignal): Promise<QaapAgentConversationDTO | undefined> {
    const response = await fetch(`${QAAP_AGENT_CONVERSATION_API_PATH}/${encodeURIComponent(id)}/cancel`, {
        method: 'POST',
        credentials: 'include',
        signal,
    });
    if (!response.ok) {
        const error: QaapConversationCancelError = Object.assign(await QaapUserFacingErrors.fromResponse(response), { status: response.status });
        throw error;
    }
    // The answer carries the stopped conversation (with its "Turn cancelled." trace); an empty body is tolerated.
    const text = await response.text();
    return text ? JSON.parse(text) as QaapAgentConversationDTO : undefined;
}

/**
 * Stops the running turn over HTTP, always (never the WebSocket op, which can be dropped with the
 * socket). One retry after {@link QAAP_CANCEL_RETRY_DELAY_MS}, only for a network failure or a 5xx;
 * a 4xx is the server's answer and is not retried. The server cancel is idempotent, so a retry that
 * races a successful first attempt is harmless.
 */
export async function cancelConversation(id: string, signal?: AbortSignal): Promise<QaapAgentConversationDTO | undefined> {
    console.warn(`[qaap-stop] client conv=${id} transport=http`);
    try {
        return await cancelConversationHttp(id, signal);
    } catch (error) {
        const status = (error as QaapConversationCancelError).status;
        if ((status !== undefined && status < 500) || signal?.aborted) {
            throw error;
        }
        await new Promise<void>(resolve => setTimeout(resolve, QAAP_CANCEL_RETRY_DELAY_MS));
        if (signal?.aborted) {
            throw error;
        }
        return cancelConversationHttp(id, signal);
    }
}

async function readGoalLoopResponse(response: Response): Promise<QaapGoalLoopResponseDTO> {
    if (!response.ok) {
        throw await QaapUserFacingErrors.fromResponse(response);
    }
    return response.json() as Promise<QaapGoalLoopResponseDTO>;
}

/** Starts an "Until done" goal loop; the backend posts {@link QaapStartGoalLoopBody.initialPrompt} as the first turn. */
export async function startGoalLoop(id: string, body: QaapStartGoalLoopBody): Promise<QaapGoalLoopResponseDTO> {
    const response = await fetch(`${QAAP_AGENT_CONVERSATION_API_PATH}/${encodeURIComponent(id)}/goal-loop/start`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    });
    return readGoalLoopResponse(response);
}

/** Stops the goal loop (the current agent turn, if any, keeps running — use {@link cancelConversation} to stop both). */
export async function cancelGoalLoop(id: string): Promise<QaapGoalLoopResponseDTO> {
    const response = await fetch(`${QAAP_AGENT_CONVERSATION_API_PATH}/${encodeURIComponent(id)}/goal-loop/cancel`, {
        method: 'POST',
        credentials: 'include',
    });
    return readGoalLoopResponse(response);
}

export async function fetchGoalLoopStatus(id: string): Promise<QaapGoalLoopResponseDTO> {
    const response = await fetch(`${QAAP_AGENT_CONVERSATION_API_PATH}/${encodeURIComponent(id)}/goal-loop`, {
        credentials: 'include',
    });
    return readGoalLoopResponse(response);
}

/**
 * Stops ONE run of a multitasking session (the turn started by `userMessageId`), leaving its
 * peers working. Always HTTP: the WebSocket cancel channel is session-wide by construction.
 */
/** "Fix with agent": starts the repair turn for an evidence message that carries an open proposal. */
export async function startConversationVisualRepair(id: string, sourceAgentMessageId: string): Promise<QaapAgentConversationDTO> {
    const response = await fetch(`${QAAP_AGENT_CONVERSATION_API_PATH}/${encodeURIComponent(id)}/visual-repair`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourceAgentMessageId }),
    });
    if (!response.ok) {
        throw await QaapUserFacingErrors.fromResponse(response);
    }
    return response.json() as Promise<QaapAgentConversationDTO>;
}

export async function cancelConversationRun(id: string, userMessageId: string): Promise<void> {
    const response = await fetch(`${QAAP_AGENT_CONVERSATION_API_PATH}/${encodeURIComponent(id)}/cancel`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userMessageId }),
    });
    if (!response.ok) {
        throw await QaapUserFacingErrors.fromResponse(response);
    }
}

/**
 * The user turn whose run produced `agentMessageId` — the id a per-run stop is addressed to,
 * and the message the provenance badge reads its agent/model off.
 *
 * Prefers the explicit {@link QaapAgentMessageDTO.runUserMessageId} link the backend seals onto
 * the agent message when the run starts. The positional walk-back is only a fallback for turns
 * recorded before that field existed: an agent message is appended when its run first produces
 * output, so two runs sharing a session leave `[userA, userB, agentA, agentB]` and the walk-back
 * pairs `agentA` with `userB` — the wrong turn.
 */
export function resolveRunUserMessageId(
    messages: readonly QaapAgentMessageDTO[],
    agentMessageId: string | undefined,
): string | undefined {
    if (!agentMessageId) {
        return undefined;
    }
    const index = messages.findIndex(message => message.id === agentMessageId);
    if (index < 0) {
        return undefined;
    }
    const sealed = messages[index].runUserMessageId;
    if (sealed && messages.some(message => message.id === sealed && message.role === 'user')) {
        return sealed;
    }
    for (let i = index - 1; i >= 0; i--) {
        const message = messages[i];
        if (message.role === 'user') {
            return message.id;
        }
    }
    return undefined;
}

/** Waits for the usage limit that ended the latest turn to reset, and continues then; or stops waiting. */
export async function setConversationLimitResume(id: string, enabled: boolean): Promise<QaapAgentConversationDTO> {
    const response = await fetch(`${QAAP_AGENT_CONVERSATION_API_PATH}/${encodeURIComponent(id)}/limit-resume`, {
        method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled }),
    });
    if (!response.ok) {
        throw new Error(((await response.json().catch(() => undefined)) as { error?: string } | undefined)?.error ?? `HTTP ${response.status}`);
    }
    return response.json() as Promise<QaapAgentConversationDTO>;
}

export interface QaapRetryConversationOptions {
    /**
     * Retry even while the turn still reads as streaming: the server cancels the live run(s) of the
     * last user message, waits for the agent process to exit, then re-posts that message.
     */
    readonly force?: boolean;
    /**
     * Optional alternate harness id to run the retried turn with (used by the 1-click quota/model
     * fallback CTA so the failed turn continues in the same conversation on another harness).
     */
    readonly agentId?: string;
    /** Optional model for the target harness when retrying with an explicit harness/model override. */
    readonly agentModel?: QaapCreateAgentTaskQaiqModel;
}

export async function retryConversation(id: string, options?: QaapRetryConversationOptions): Promise<QaapAgentConversationDTO> {
    const payload: Record<string, unknown> = {};
    if (options?.force) {
        payload.force = true;
    }
    const trimmedAgentId = options?.agentId?.trim();
    if (trimmedAgentId) {
        payload.agentId = trimmedAgentId;
    }
    if (options?.agentModel) {
        payload.agentModel = options.agentModel;
    }
    const hasBody = Object.keys(payload).length > 0;
    const response = await fetch(`${QAAP_AGENT_CONVERSATION_API_PATH}/${encodeURIComponent(id)}/retry`, {
        method: 'POST',
        credentials: 'include',
        ...(hasBody ? {
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
        } : {}),
    });
    if (!response.ok) {
        throw await QaapUserFacingErrors.fromResponse(response);
    }
    return response.json() as Promise<QaapAgentConversationDTO>;
}

/**
 * Permanently deletes a conversation. With `keepDirtyWorktree` the backend leaves the thread's own worktree and
 * branch in place when the worktree holds uncommitted changes (deleting a thread must not discard that work).
 */
export async function deleteConversation(id: string, options?: { readonly keepDirtyWorktree?: boolean }): Promise<void> {
    const query = options?.keepDirtyWorktree ? '?keepDirtyWorktree=1' : '';
    const response = await fetch(`${QAAP_AGENT_CONVERSATION_API_PATH}/${encodeURIComponent(id)}${query}`, {
        method: 'DELETE',
        credentials: 'include',
    });
    if (!response.ok && response.status !== 404) {
        throw await QaapUserFacingErrors.fromResponse(response);
    }
}

/** Keep / merge / discard an isolated Parallel worktree fork. */
export type QaapWorktreeApplyAction = 'keep-branch' | 'merge' | 'none';

/** Why a merge-back was refused; nothing was changed. Mirrors `QaapWorktreeMergeRefusal`. */
export type QaapWorktreeMergeRefusalDTO = 'busy' | 'conflict' | 'target-moved' | 'local-changes' | 'detached';

export interface QaapApplyConversationWorktreeResultDTO {
    readonly ok: boolean;
    readonly branch?: string;
    readonly error?: string;
    readonly reason?: QaapWorktreeMergeRefusalDTO;
    /** Conflicted paths when {@link reason} is `conflict`. */
    readonly conflicts?: readonly string[];
}

/**
 * Settle a failed apply / choose response: a merge-back refused with HTTP 409 (`reason: 'busy'`) is a result
 * the UI explains; anything else throws with the server's message.
 */
export async function worktreeMergeFailure(response: Response): Promise<QaapApplyConversationWorktreeResultDTO> {
    const text = await response.text();
    if (response.status === 409) {
        try {
            const body = JSON.parse(text) as QaapApplyConversationWorktreeResultDTO;
            if (body.reason) {
                return body;
            }
        } catch { /* not a refusal body */ }
    }
    throw QaapUserFacingErrors.fromBody(text, response.status, response.statusText);
}

export async function applyConversationWorktree(
    conversationId: string,
    action: QaapWorktreeApplyAction,
): Promise<QaapApplyConversationWorktreeResultDTO> {
    const response = await fetch(
        `${QAAP_AGENT_CONVERSATION_API_PATH}/${encodeURIComponent(conversationId)}/worktree/apply`,
        {
            method: 'POST',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action }),
        },
    );
    if (!response.ok) {
        return worktreeMergeFailure(response);
    }
    return response.json() as Promise<QaapApplyConversationWorktreeResultDTO>;
}

/** Push one AG-UI protocol event into a streaming conversation (traceEvents + wire deltas). */
export async function postAgUiTranscriptEvent(
    conversationId: string,
    event: Readonly<Record<string, unknown>>,
): Promise<void> {
    const response = await fetch(
        `${QAAP_AGENT_CONVERSATION_API_PATH}/${encodeURIComponent(conversationId)}/ag-ui/events`,
        {
            method: 'POST',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ event }),
        },
    );
    if (!response.ok) {
        throw await QaapUserFacingErrors.fromResponse(response);
    }
}

/** Mark a conversation failed when Qaap bootstrap could not start dev preview after the agent turn. */
export async function reportPreviewBootstrapFailure(
    conversationId: string,
    reason: string,
): Promise<QaapAgentConversationDTO | undefined> {
    const trimmed = reason.trim();
    if (!trimmed) {
        return undefined;
    }
    const response = await fetch(
        `${QAAP_AGENT_CONVERSATION_API_PATH}/${encodeURIComponent(conversationId)}/preview-bootstrap-failure`,
        {
            method: 'POST',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ reason: trimmed }),
        },
    );
    if (response.status === 404) {
        return undefined;
    }
    if (!response.ok) {
        throw await QaapUserFacingErrors.fromResponse(response);
    }
    return await response.json() as QaapAgentConversationDTO;
}

/** Uploads one walked-step screenshot; returns its evidence id for the flow finalize. */
export async function uploadVisualEvidenceImage(
    conversationId: string,
    png: Blob,
): Promise<string | undefined> {
    const response = await fetch(
        `${QAAP_AGENT_CONVERSATION_API_PATH}/${encodeURIComponent(conversationId)}/visual-evidence-images`,
        {
            method: 'POST',
            credentials: 'include',
            headers: { 'Content-Type': 'image/png' },
            body: png,
        },
    );
    if (!response.ok) {
        return undefined;
    }
    const body = await response.json() as { evidenceId?: string };
    return typeof body.evidenceId === 'string' ? body.evidenceId : undefined;
}

/** One captured step of the walked flow, referencing an uploaded evidence image. */
export interface QaapVisualFlowStepReport {
    readonly label: string;
    readonly evidenceId: string;
    readonly result: QaapPreviewVisualValidationResult;
}

/** Attaches the walked flow (all uploaded step images) to the settled agent reply. */
export async function finalizeVisualFlowVerification(
    conversationId: string,
    steps: readonly QaapVisualFlowStepReport[],
    targetAgentMessageId: string,
    previewUrl?: string,
): Promise<QaapAgentConversationDTO | undefined> {
    const normalizedPreviewUrl = normalizeQaapVisualPreviewUrl(previewUrl);
    const response = await fetch(
        `${QAAP_AGENT_CONVERSATION_API_PATH}/${encodeURIComponent(conversationId)}/visual-verifications`,
        {
            method: 'POST',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                steps,
                targetMessageId: targetAgentMessageId,
                ...(normalizedPreviewUrl ? { previewUrl: normalizedPreviewUrl } : {}),
            }),
        },
    );
    if (response.status === 404) {
        return undefined;
    }
    if (!response.ok) {
        throw await QaapUserFacingErrors.fromResponse(response);
    }
    return await response.json() as QaapAgentConversationDTO;
}

/** Settles the turn's evidence slot with a visible "screenshot unavailable" note. */
export async function reportPreviewVisualVerificationFailure(
    conversationId: string,
    reason: string,
    targetAgentMessageId: string,
    retryForCodeChanges: boolean = true,
): Promise<QaapAgentConversationDTO | undefined> {
    const response = await fetch(
        `${QAAP_AGENT_CONVERSATION_API_PATH}/${encodeURIComponent(conversationId)}/visual-verification-failures`,
        {
            method: 'POST',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ reason, targetMessageId: targetAgentMessageId, retryForCodeChanges }),
        },
    );
    if (response.status === 404) {
        return undefined;
    }
    if (!response.ok) {
        throw await QaapUserFacingErrors.fromResponse(response);
    }
    return await response.json() as QaapAgentConversationDTO;
}

/** Records a user-initiated git workflow in the transcript without starting a new agent turn. */
export async function recordConversationGitAction(
    conversationId: string,
    metadata: ComposerGitActionDisplayMetadata,
    options: {
        readonly messageId?: string;
        readonly replaceMessageId?: string;
        /** Task baseline returned by the commit this record reports; the conversation keeps it for the next commit. */
        readonly baselineCommit?: string;
    } = {},
): Promise<QaapAgentConversationDTO | undefined> {
    const response = await fetch(
        `${QAAP_AGENT_CONVERSATION_API_PATH}/${encodeURIComponent(conversationId)}/git-actions`,
        {
            method: 'POST',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...metadata, ...options }),
        },
    );
    if (response.status === 404) {
        return undefined;
    }
    if (!response.ok) {
        throw await QaapUserFacingErrors.fromResponse(response);
    }
    return await response.json() as QaapAgentConversationDTO;
}

function backgroundJobsSummaryField(
    jobs: readonly QaapAgentBackgroundJob[] | undefined,
    messages: readonly QaapAgentMessageDTO[],
): { readonly backgroundJobs?: readonly QaapAgentBackgroundJob[] } {
    const shown = summarizeDisplayedBackgroundJobs(jobs, lastUserMessageAt(messages));
    return shown ? { backgroundJobs: shown } : {};
}
