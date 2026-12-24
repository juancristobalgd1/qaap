// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { AIVariableResolutionRequest } from '@theia/ai-core';
import type { QaapLinkedPullRequest } from '@theia/qaap-adapters/lib/common/qaap-github-api-types';

/** Structural copies of mobile-shell agent DTOs — keeps overlay independent of qaap-shared-core at compile time. */
export type QaapAgentApprovalKind = 'tool' | 'prompt';

export interface QaapAgentApprovalRequestDTO {
    readonly id: string;
    readonly conversationId: string;
    readonly taskId?: string;
    readonly cwd: string;
    readonly agentId: string;
    readonly conversationTitle: string;
    readonly kind: QaapAgentApprovalKind;
    readonly toolName?: string;
    readonly toolUseId?: string;
    readonly summary: string;
    readonly detail?: string;
    readonly createdAt: number;
}

export type QaapAgentApprovalPolicyId = 'request-approval' | 'approve-for-me' | 'full-access';

export interface QaapAgentToolApprovalRules {
    readonly shell?: boolean;
    readonly network?: boolean;
}

export interface StickyComposerContextEntry {
    readonly id: string;
    request: AIVariableResolutionRequest;
    localPreviewSrc?: string;
    pending?: boolean;
    displayName?: string;
}

export interface QaapAgentTaskAgentOption {
    readonly id: string;
    readonly label: string;
    readonly available: boolean;
}

export interface QaapQaiqModelOption {
    readonly provider: 'openai' | 'gemini' | 'ollama' | 'anthropic' | 'mistral';
    readonly vendor: string;
    readonly modelId: string;
    readonly label: string;
}

export interface QaapCreateAgentTaskQaiqModel {
    readonly provider: 'openai' | 'gemini' | 'ollama' | 'anthropic' | 'mistral';
    readonly vendor: string;
    readonly modelId: string;
}

export interface QaapAgentContextUsage {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly cacheCreationInputTokens?: number;
    readonly cacheReadInputTokens?: number;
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
    readonly workspacePath?: string;
    readonly sessionId?: string;
    readonly priority?: boolean;
    readonly paused?: boolean;
    readonly autoApprove?: boolean;
    readonly agentModel?: QaapCreateAgentTaskQaiqModel;
    /** @deprecated Use {@link agentModel}. */
    readonly qaiqModel?: QaapCreateAgentTaskQaiqModel;
    readonly interactionModeId?: string;
    readonly approvalPolicyId?: string;
    readonly forkedFromId?: string;
    readonly parallelBaseCwd?: string;
    readonly activityLabel?: string;
    readonly linesAdded?: number;
    readonly linesRemoved?: number;
    readonly turnStartedAt?: number;
    readonly turnProgressCurrent?: number;
    readonly turnProgressTotal?: number;
    readonly lastTurnDurationMs?: number;
    readonly linkedPullRequest?: QaapLinkedPullRequest;
    readonly hasGitOperation?: boolean;
    readonly contextUsage?: QaapAgentContextUsage;
    readonly contextWindowSize?: number;
    readonly contextUsageEstimated?: boolean;
    readonly estimatedContextTokens?: number;
    /**
     * True while a post-settle screenshot/video capture is still in flight.
     * Cleared once evidence is attached to the agent message.
     */
    readonly visualVerificationPending?: boolean;
    /** Transient, computed in memory: a request_secret card of this conversation or one of its helpers is waiting for the user. */
    readonly secretRequestPending?: boolean;
}

export type QaapAgentMessageSegmentDTO =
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

export type QaapTranscriptTraceEventDTO =
    | { readonly type: 'thought'; readonly id: string; readonly content: string; readonly status: 'running' | 'completed' }
    | { readonly type: 'tool_call'; readonly id: string; readonly name: string; readonly args: string; readonly status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled'; readonly result?: string; readonly parentId?: string }
    | { readonly type: 'assistant_text'; readonly id: string; readonly content: string; readonly status: 'streaming' | 'completed' }
    | { readonly type: 'error'; readonly id: string; readonly message: string }
    | { readonly type: 'run_cancelled'; readonly id: string; readonly message: string; readonly startedAt?: number }
    | { readonly type: 'checkpoint'; readonly id: string; readonly label: string; readonly commit: string; readonly capturedAt: number; readonly added?: number; readonly removed?: number };

export interface QaapAgentMessageDTO {
    readonly runActive?: boolean;
    readonly runFinishedAt?: number;
    readonly pluginIds?: readonly string[];
    readonly id: string;
    readonly role: 'user' | 'agent';
    readonly content: string;
    /** Correlates a persisted user row with the client-only optimistic row it confirms. */
    /** See the same field of the conversation client: a message that joined a running turn stands before its reply. */
    readonly joinedTurnOfMessageId?: string;
    readonly clientMessageId?: string;
    /** IDs of pending messages merged into this batched user turn. */
    readonly batchedFromMessageIds?: readonly string[];
    /** Client correlation IDs of pending messages merged into this batched user turn. */
    readonly batchedFromClientMessageIds?: readonly string[];
    readonly traceEvents?: QaapTranscriptTraceEventDTO[];
    readonly segments?: QaapAgentMessageSegmentDTO[];
    readonly createdAt: number;
    readonly taskId?: string;
    readonly error?: string;
    /** Agent that actually drove this turn — sealed on the user message that started it. */
    readonly turnAgentId?: string;
    /** Set alongside {@link turnAgentId}: the model that drove this turn. */
    readonly turnAgentModel?: QaapCreateAgentTaskQaiqModel;
    /** Client-only attachment previews for optimistic pending-user rows (never sent to VPS). */
    readonly optimisticImagePreviews?: readonly QaapTranscriptUserImagePreview[];
}

export interface QaapTranscriptUserImagePreview {
    readonly src: string;
    readonly fileName: string;
    readonly wsRelativePath?: string;
}

export interface QaapConversationCheckpointFileDTO {
    readonly path: string;
    readonly status: string;
    readonly added: number;
    readonly removed: number;
}

export interface QaapConversationCheckpointFileSummaryDTO {
    readonly total: number;
    readonly files: readonly QaapConversationCheckpointFileDTO[];
}

export interface QaapConversationCheckpointDTO {
    readonly id: string;
    readonly messageId: string;
    readonly label: string;
    readonly commit: string;
    readonly ref: string;
    readonly capturedAt: number;
    readonly kind?: 'pre-turn';
    readonly added?: number;
    readonly removed?: number;
    readonly fileSummary?: QaapConversationCheckpointFileSummaryDTO;
}

export interface QaapPendingUserMessageDTO {
    readonly id: string;
    readonly content: string;
    readonly createdAt: number;
    readonly turnAgentId?: string;
    readonly turnAgentModel?: QaapCreateAgentTaskQaiqModel;
    readonly clientMessageId?: string;
    readonly pluginIds?: readonly string[];
}

export interface QaapAgentConversationDTO {
    readonly limitResume?: { readonly at: number; readonly messageId: string; readonly attempt: number; readonly byPerson?: boolean; readonly firedAt?: number };
    readonly id: string;
    readonly cwd: string;
    readonly agentId: string;
    readonly title: string;
    readonly status: 'idle' | 'streaming' | 'settled' | 'failed';
    readonly createdAt: number;
    readonly updatedAt: number;
    readonly messages: QaapAgentMessageDTO[];
    /** Total persisted message count on the server when only a recent tail window is loaded. */
    readonly totalMessageCount?: number;
    /** True when earlier messages exist before `messages[0]` and can be loaded on upward scroll. */
    readonly hasOlderMessages?: boolean;
    /** 0-based index of `messages[0]` in the full server-side conversation history. */
    readonly oldestLoadedIndex?: number;
    readonly priority?: boolean;
    readonly paused?: boolean;
    readonly autoApprove?: boolean;
    readonly agentModel?: QaapCreateAgentTaskQaiqModel;
    readonly qaiqModel?: QaapCreateAgentTaskQaiqModel;
    readonly interactionModeId?: string;
    readonly approvalPolicyId?: string;
    readonly toolApprovalRules?: QaapAgentToolApprovalRules;
    readonly forkedFromId?: string;
    readonly parallelBaseCwd?: string;
    readonly checkpoints?: QaapConversationCheckpointDTO[];
    readonly linkedPullRequest?: QaapLinkedPullRequest;
    readonly contextPreamble?: string;
    readonly contextUsage?: QaapAgentContextUsage;
    readonly contextWindowSize?: number;
    readonly contextUsageEstimated?: boolean;
    readonly pendingUserMessages?: QaapPendingUserMessageDTO[];
    readonly pendingUserMessagesPaused?: boolean;
    /** Transient, merged from the summary (see QaapAgentConversationSummaryDTO.secretRequestPending). */
    readonly secretRequestPending?: boolean;
}

export interface QaapGitHistoryCommit {
    hash: string;
    shortHash: string;
    subject: string;
    authorName: string;
    authorEmail?: string;
    authoredAt: string;
    refs: string[];
}
