import type { QaapAgentEffortLevel } from '@theia/qaap-shared-core/lib/common/qaap-agent-effort';
// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import { AIVariableResolutionRequest, GenericCapabilitySelections } from '@theia/ai-core';
import type { AIChatInputWidget } from '@theia/ai-chat-ui/lib/browser/chat-input-widget';
import {
    conversationToSummary,
    getConversation,
    mergeConversationTailWithLoadedOlder,
    postConversationMessage,
    QAAP_INITIAL_CONVERSATION_MESSAGE_LIMIT,
    QaapDirtyWorkspaceCancelledError,
    startGoalLoop,
    type QaapAgentConversationDTO,
    type QaapAgentConversationSummaryDTO,
    type QaapMessageDeliveryMode,
    type QaapPendingUserMessageDTO,
    type QaapPostedConversationDTO,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { composerAttachmentBodyRefs } from '@theia/qaap-shared-core/lib/common/qaap-composer-context-entry';
import { mergePendingUserMessagesWithLocalQueue, resolveQueuedFollowUpBaseConversation } from '@theia/qaap-shared-core/lib/common/qaap-pending-user-messages-merge';
import {
    resolveAgentModelForSubmit,
    resolveExplicitAgentForSubmit,
    resolveStoredAgentModelForSubmit,
    type QaapCreateAgentTaskQaiqModel,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-task-client';
import { applyBackendInteractionModeToPrompt } from '@theia/qaap-shared-core/lib/common/qaap-sticky-composer-mode';
import {
    reconcileAgentApprovalPolicyId,
    type QaapAgentApprovalPolicyId,
} from '@theia/qaap-shared-core/lib/common/qaap-sticky-composer-approval-policy';
import {
    reconcileAgentToolApprovalRules,
    type QaapAgentToolApprovalRules,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-tool-approval-rules';
import { appendOptimisticPendingUserMessage } from '@theia/qaap-transcript-overlay/lib/common/qaap-transcript-sse-delta';
import type { QaapTranscriptUserImagePreview } from '@theia/qaap-shared-core/lib/common/qaap-transcript-user-image-preview';
import { isConversationTurnVisuallySettled } from '@theia/qaap-shared-core/lib/common/qaap-transcript-turn-status';
import { messageRequestsDevPreview } from '@theia/qaap-shared-core/lib/common/qaap-transcript-preview-offer';
import {
    estimateConversationTokensFromMessages,
    resolveConversationContextWindowSize,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-context-usage';
import { QaapTurnSettleNotifier } from '@theia/qaap-shared-core/lib/browser/qaap-turn-settle-notifier';
import { reportQaapClientError } from '@theia/qaap-shared-core/lib/common/qaap-client-error-report';
import type { MobileProjectsConversations } from '@theia/qaap-shared-core/lib/browser/mobile-projects-conversations';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import type { MobileProjectsTranscriptMessagesUi } from './mobile-projects-transcript-messages-ui';
import type { MobileProjectsTranscriptLiveUi } from './mobile-projects-transcript-live-ui';
import type { MobileProjectsTranscriptHeaderUi } from './mobile-projects-transcript-header-ui';
import { beginTranscriptSendPost, endTranscriptSendPost } from './mobile-projects-transcript-send-post-pending';

const OPTIMISTIC_CONTEXT_COMPACTION_THRESHOLD_RATIO = 0.35;
const OPTIMISTIC_CONTEXT_COMPACTION_ABSOLUTE_TOKENS = 25_000;

/** Panel surface for VPS/backend transcript message submit and optimistic render. */
export interface MobileProjectsTranscriptSubmitHost {
    transcriptOpenSummaryId: string | undefined;
    transcriptOpenSummary: QaapAgentConversationSummaryDTO | undefined;
    transcriptComposerSummary: QaapAgentConversationSummaryDTO | undefined;
    transcriptLastConv: QaapAgentConversationDTO | undefined;
    transcriptLastFingerprint: string | undefined;
    transcriptLastStreamProgressAt: number | undefined;
    transcriptComposerApprovalPolicyId: QaapAgentApprovalPolicyId | undefined;
    transcriptComposerToolApprovalRules: QaapAgentToolApprovalRules | undefined;
    transcriptComposerAgentModel: QaapCreateAgentTaskQaiqModel | undefined;
    conversations: MobileProjectsConversations | undefined;
    transcriptMessagesUi: MobileProjectsTranscriptMessagesUi;
    transcriptLiveUi: MobileProjectsTranscriptLiveUi;
    transcriptHeaderUi: MobileProjectsTranscriptHeaderUi;
    /** Optional: merge local composer queue into optimistic pending footer rows. */
    transcriptFollowUpQueue?: {
        peek(conversationId: string): readonly import('@theia/qaap-transcript-overlay/lib/common/qaap-transcript-follow-up-queue').TranscriptFollowUpEntry[];
    };

    isPendingNewChatSummary(summary: QaapAgentConversationSummaryDTO): boolean;
    createProjectChatSession(
        project: MobileProjectEntry,
        cwd: string,
        draft: string,
        options: {
            selectedAgentId?: string;
            modeId?: string;
            autoApprove?: boolean;
            approvalPolicyId?: string;
            variables?: AIVariableResolutionRequest[];
            pluginIds?: readonly string[];
            agentModel?: QaapCreateAgentTaskQaiqModel;
            latencyMarks?: import('@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client').QaapPostConversationMessageOptions['latencyMarks'];
            /** Create without a message, then start an "Until done" goal loop with the draft. */
            untilDone?: boolean;
            /** Reasoning effort the composer picked; the backend drops it when the harness or model does not take it. */
            effort?: QaapAgentEffortLevel;
        },
    ): Promise<import('./qaap-transcript-host-contracts').QaapProjectChatSessionCreated>;
    resolveActiveTranscriptChatHost(): HTMLElement | undefined;
    applyTaskStartedToProject(cwd: string, title: string, taskId: string): void;
    seedTranscriptOptimisticSubmit(
        summary: QaapAgentConversationSummaryDTO,
        outbound: string,
        agentId?: string,
        imagePreviews?: readonly QaapTranscriptUserImagePreview[],
        pluginIds?: readonly string[],
    ): void;
    expandComposerDraftForSubmit?: (draft: string) => Promise<string>;
    applyComposerAttachmentsToDraft?: (
        draft: string,
        variables?: AIVariableResolutionRequest[],
    ) => Promise<string>;
}

/** Backend conversation submit with optimistic transcript rows and rollback on failure. */
export class MobileProjectsTranscriptSubmitUi {
    protected readonly submitInFlightByConversationId = new Set<string>();
    /** Conversations whose send is still reading the tail: a later send waits for the same read, so POSTs keep their order. */
    protected readonly submitBaseFetches = new Set<string>();
    /** A user submitting a task is the natural consent moment for the notification permission prompt. */
    protected readonly turnSettleNotifier = new QaapTurnSettleNotifier();

    constructor(protected readonly host: MobileProjectsTranscriptSubmitHost) { }

    protected resolveTranscriptSubmitAgentModel(
        agent: string | undefined,
        summary: QaapAgentConversationSummaryDTO,
    ): QaapCreateAgentTaskQaiqModel | undefined {
        const requestedAgent = agent?.trim();
        const currentAgent = summary.agentId?.trim();
        const agentChanged = !!requestedAgent && !!currentAgent
            && requestedAgent.toLowerCase() !== currentAgent.toLowerCase();
        // A conversation's model belongs to its current agent. When the composer switches from
        // QAIQ to OpenClaude (or back), never reuse the previous conversation/in-memory model;
        // resolve only the new agent's own project-scoped selection.
        if (agentChanged) {
            return resolveStoredAgentModelForSubmit(requestedAgent, summary.cwd);
        }
        const composerActive = this.host.transcriptComposerSummary?.id === summary.id;
        const explicitModel = composerActive
            ? (this.host.transcriptComposerAgentModel ?? summary.agentModel ?? summary.qaiqModel)
            : (summary.agentModel ?? summary.qaiqModel);
        return resolveAgentModelForSubmit(agent, summary.cwd, explicitModel);
    }

    protected shouldRenderTranscriptSubmit(summary: QaapAgentConversationSummaryDTO): boolean {
        if (this.host.transcriptOpenSummaryId === summary.id) {
            return true;
        }
        return this.host.transcriptComposerSummary?.id === summary.id;
    }

    protected renderTranscriptSubmitMessages(
        chatHost: HTMLElement,
        conv: QaapAgentConversationDTO,
        summary: QaapAgentConversationSummaryDTO,
    ): void {
        if (!this.shouldRenderTranscriptSubmit(summary)) {
            return;
        }
        this.host.transcriptLastFingerprint = undefined;
        this.host.transcriptLiveUi.seedTranscriptSemanticProgressClock();
        this.host.transcriptMessagesUi.renderTranscriptMessages(chatHost, conv);
    }

    /**
     * Paint the outbound user bubble (and the streaming activity skeleton) synchronously from the
     * cached conversation, before any network round-trip, so perceived send latency is zero.
     */
    protected renderInstantSubmitOptimistic(
        summary: QaapAgentConversationSummaryDTO,
        pendingUserMessage: QaapAgentConversationDTO['messages'][number],
        imagePreviews?: readonly QaapTranscriptUserImagePreview[],
    ): number | undefined {
        const cached = this.host.transcriptLastConv;
        const chatHost = this.host.resolveActiveTranscriptChatHost();
        if (!chatHost) {
            return undefined;
        }
        const baseConv: QaapAgentConversationDTO = resolveQueuedFollowUpBaseConversation(cached, summary);
        const pending = imagePreviews?.length
            ? { ...pendingUserMessage, optimisticImagePreviews: imagePreviews }
            : pendingUserMessage;
        this.renderTranscriptSubmitMessages(chatHost, {
            ...baseConv,
            status: 'streaming',
            messages: appendOptimisticPendingUserMessage(baseConv.messages, pending),
            contextCompaction: this.shouldShowOptimisticContextCompaction(baseConv, pending)
                ? {
                    status: 'running',
                    startedAt: Date.now(),
                    compactedMessageCount: Math.max(0, baseConv.messages.length - 4),
                    sourceMessageCount: baseConv.messages.length + 1,
                }
                : baseConv.contextCompaction,
        }, summary);
        const renderedAt = Date.now();
        this.host.conversations?.recordSubmitLatencyMark(summary.id, 'optimistic_render_done', renderedAt);
        return renderedAt;
    }

    /**
     * Optimistic paint for deliveryMode `queue`: append a footer "Queued" row without treating
     * the follow-up as the live user turn (keeps the streaming activity under the active turn).
     */

    /**
     * The composer chip is the single source of truth for a follow-up's approval policy. The chip is synced
     * with the conversation when it changes (chip sheet and Auto-approve switch), so it already carries the
     * switch state. A conversation with no explicit chip value falls back to its switch.
     */
    protected resolveFollowUpApproval(summary: QaapAgentConversationSummaryDTO,
        options: { readonly autoApprove?: boolean; readonly approvalPolicyId?: string }): { autoApprove: boolean | undefined; approvalPolicyId: string } {
        const current = this.host.conversations?.findSummaryById(summary.id)?.autoApprove ?? summary.autoApprove;
        const explicit = options.approvalPolicyId ?? this.host.transcriptComposerApprovalPolicyId;
        const approvalPolicyId = explicit
            ?? (current === false ? 'request-approval' : reconcileAgentApprovalPolicyId(undefined, summary.cwd));
        return {
            autoApprove: approvalPolicyId === 'request-approval' ? false : options.autoApprove,
            approvalPolicyId,
        };
    }

    protected renderInstantQueuedPendingOptimistic(
        summary: QaapAgentConversationSummaryDTO,
        pending: QaapPendingUserMessageDTO,
    ): number | undefined {
        const cached = this.host.transcriptLastConv;
        const chatHost = this.host.resolveActiveTranscriptChatHost();
        if (!chatHost) {
            return undefined;
        }
        const baseConv: QaapAgentConversationDTO = resolveQueuedFollowUpBaseConversation(cached, summary);
        const pendingUserMessages = [
            ...(baseConv.pendingUserMessages ?? []).filter(item =>
                item.id !== pending.id
                && item.clientMessageId !== pending.clientMessageId
                && item.content !== pending.content),
            pending,
        ];
        this.renderTranscriptSubmitMessages(chatHost, {
            ...baseConv,
            pendingUserMessages,
        }, summary);
        const renderedAt = Date.now();
        this.host.conversations?.recordSubmitLatencyMark(summary.id, 'optimistic_render_done', renderedAt);
        return renderedAt;
    }

    async submitTranscriptViaBackendConversation(
        project: MobileProjectEntry,
        summary: QaapAgentConversationSummaryDTO,
        content: string,
        options: {
            selectedAgentId?: string;
            modeId?: string;
            autoApprove?: boolean;
            approvalPolicyId?: string;
            capabilityOverrides?: Record<string, boolean>;
            genericCapabilitySelections?: GenericCapabilitySelections;
            variables?: AIVariableResolutionRequest[];
            pluginIds?: readonly string[];
            widget?: AIChatInputWidget;
            agentModel?: QaapCreateAgentTaskQaiqModel;
            imagePreviews?: readonly QaapTranscriptUserImagePreview[];
            /** Keep a parallel peer run in the same conversation and transcript. */
            parallel?: boolean;
            /**
             * Delivery mode when an agent is already running. Maps to the backend
             * `QaapMessageDeliveryMode`: 'queue' (default), 'parallel', or 'interrupt'.
             * When `parallel` is true, this is set to 'parallel' for backward compatibility.
             */
            deliveryMode?: QaapMessageDeliveryMode;
            /** Stable id for the POST (a queued follow-up keeps the same id across retries). */
            clientMessageId?: string;
            /** Mirror of a follow-up queued on the client: never starts a turn on a stopped conversation. */
            queueOnly?: boolean;
            /** Start an "Until done" goal loop (draft = goal + first prompt) instead of one turn. */
            untilDone?: boolean;
            /** Reasoning effort the composer picked; the backend drops it when the harness or model does not take it. */
            effort?: QaapAgentEffortLevel;
        } = {},
    ): Promise<boolean> {
        // Reports whether the message was actually submitted. A concurrent send that lands while
        // another POST for this conversation is still open is skipped here — the caller must be
        // able to tell that apart from a completed send, or the message is silently lost (it was
        // already cleared from the composer draft by then). Parallel (peer-run) sends bypass this
        // gate because they are intentionally concurrent with the in-flight POST.
        const parallel = !!options.parallel || options.deliveryMode === 'parallel';
        const queueDelivery = options.deliveryMode === 'queue';
        // Queue mirrors must not block each other: several same-session follow-ups can be
        // posted while the agent is still working. Parallel peers also bypass the gate.
        const allowConcurrent = parallel || queueDelivery;
        if (!allowConcurrent && this.submitInFlightByConversationId.has(summary.id)) {
            return false;
        }
        const submitAt = Date.now();
        this.host.conversations?.recordSubmitLatencyMark(summary.id, 'ui_submit_clicked', submitAt);
        if (!allowConcurrent) {
            this.submitInFlightByConversationId.add(summary.id);
        }
        // Until the POST is answered, `streaming` is only our optimistic state: the stream-health
        // rule for a live stream must not treat it as the backend's turn (see stream-health).
        beginTranscriptSendPost(summary.id);
        try {
            await this.submitTranscriptViaBackendConversationInner(project, summary, content, options, submitAt);
            // Fire-and-forget, and only now: starting a task is the natural moment to offer a notification when it settles,
            // but the system prompt must never sit on top of a send. A browser that finds the tap too old to ask shows
            // nothing, and the next send asks again.
            void this.turnSettleNotifier.maybeRequestPermission();
            return true;
        } catch (error) {
            if (this.host.transcriptHeaderUi.isPendingNewChatSummary(summary)) {
                // Any failed or cancelled create on a pending-new-chat placeholder must drop the
                // optimistic "Starting the agent…" paint and clear its 90s watchdog; otherwise a
                // 502/400 lingers until "didn't respond in time" fires with a dead Retry button.
                this.rollbackPendingNewChatPaint(summary);
                if (!(error instanceof QaapDirtyWorkspaceCancelledError)) {
                    reportQaapClientError('transcript-new-chat-submit', error);
                }
            }
            throw error;
        } finally {
            endTranscriptSendPost(summary.id);
            if (!allowConcurrent) {
                this.submitInFlightByConversationId.delete(summary.id);
            }
        }
    }

    /** Repaints the transcript from the cached conversation, dropping the optimistic row of a failed or cancelled new task. */
    protected rollbackPendingNewChatPaint(summary: QaapAgentConversationSummaryDTO): void {
        this.host.transcriptLastFingerprint = undefined;
        const chatHost = this.host.resolveActiveTranscriptChatHost();
        if (chatHost) {
            this.renderTranscriptSubmitMessages(chatHost, resolveQueuedFollowUpBaseConversation(this.host.transcriptLastConv, summary), summary);
        }
        // Clear AFTER renderTranscriptSubmitMessages (which seeds the clock for streaming submits)
        // so the 90s first-output watchdog stays stopped on the rolled-back idle placeholder.
        this.host.transcriptLiveUi?.clearTranscriptSemanticProgressClock?.();
    }

    protected async submitTranscriptViaBackendConversationInner(
        project: MobileProjectEntry,
        summary: QaapAgentConversationSummaryDTO,
        content: string,
        options: {
            selectedAgentId?: string;
            modeId?: string;
            autoApprove?: boolean;
            approvalPolicyId?: string;
            capabilityOverrides?: Record<string, boolean>;
            genericCapabilitySelections?: GenericCapabilitySelections;
            variables?: AIVariableResolutionRequest[];
            pluginIds?: readonly string[];
            widget?: AIChatInputWidget;
            agentModel?: QaapCreateAgentTaskQaiqModel;
            imagePreviews?: readonly QaapTranscriptUserImagePreview[];
            /** See {@link submitTranscriptViaBackendConversation}. */
            parallel?: boolean;
            /** Delivery mode: 'queue', 'parallel', or 'interrupt'. */
            deliveryMode?: QaapMessageDeliveryMode;
            /** Stable id for the POST (see {@link QaapPendingUserMessageDTO.clientMessageId}); a generated id when absent. */
            clientMessageId?: string;
            /** Mirror of a follow-up queued on the client: never starts a turn on a stopped conversation. */
            queueOnly?: boolean;
            untilDone?: boolean;
            /** Reasoning effort the composer picked; the backend drops it when the harness or model does not take it. */
            effort?: QaapAgentEffortLevel;
        } = {},
        submitAt = Date.now(),
    ): Promise<void> {
        if (this.host.transcriptHeaderUi.isPendingNewChatSummary(summary)) {
            const pendingAgent = resolveExplicitAgentForSubmit(content, {
                pinnedChatAgentId: options.selectedAgentId ?? options.widget?.pinnedAgent?.id ?? summary.agentId,
            }) ?? options.selectedAgentId ?? summary.agentId;
            // Resolve attachments for the optimistic paint so context cards (e.g. preview
            // feedback) render immediately; the create call below resolves its own outbound.
            let optimisticContent = content;
            if (options.variables?.length && this.host.applyComposerAttachmentsToDraft) {
                try {
                    optimisticContent = await this.host.applyComposerAttachmentsToDraft(content, options.variables);
                } catch {
                    // Bare draft is still correct; the server render reconciles.
                }
            }
            const optimisticAt = this.renderInstantSubmitOptimistic(summary, {
                id: `pending-user-${Date.now()}`,
                role: 'user',
                content: optimisticContent,
                createdAt: Date.now(),
                ...(options.pluginIds?.length ? { pluginIds: options.pluginIds } : {}),
            }, options.imagePreviews);
            const postStartAt = Date.now();
            this.host.conversations?.recordSubmitLatencyMark(summary.id, 'post_message_start', postStartAt);
            const { summary: created, outbound } = await this.host.createProjectChatSession(project, summary.cwd, content, {
                selectedAgentId: options.selectedAgentId,
                modeId: options.modeId,
                autoApprove: options.autoApprove,
                approvalPolicyId: options.approvalPolicyId,
                variables: options.variables,
                pluginIds: options.pluginIds,
                agentModel: options.agentModel ?? this.resolveTranscriptSubmitAgentModel(pendingAgent, summary),
                latencyMarks: this.host.conversations?.getSubmitLatencyMarks(summary.id),
                ...(options.untilDone ? { untilDone: true } : {}),
                ...(options.effort ? { effort: options.effort } : {}),
            });
            this.host.conversations?.recordSubmitLatencyMark(created.id, 'ui_submit_clicked', submitAt);
            if (optimisticAt !== undefined) {
                this.host.conversations?.recordSubmitLatencyMark(created.id, 'optimistic_render_done', optimisticAt);
            }
            this.host.conversations?.recordSubmitLatencyMark(created.id, 'post_message_start', postStartAt);
            this.host.conversations?.recordSubmitLatencyMark(created.id, 'post_message_end');
            this.host.seedTranscriptOptimisticSubmit(created, outbound, pendingAgent, options.imagePreviews, options.pluginIds);
            this.host.transcriptOpenSummaryId = created.id;
            this.host.transcriptOpenSummary = created;
            this.host.transcriptComposerSummary = created;
            const activeChatHost = this.host.resolveActiveTranscriptChatHost();
            this.host.conversations?.recordSubmitLatencyMark(created.id, 'pre_post_get_start');
            const full = await getConversation(created.id);
            this.host.conversations?.recordSubmitLatencyMark(created.id, 'pre_post_get_end');
            if (activeChatHost) {
                this.host.transcriptLastFingerprint = undefined;
                this.host.transcriptMessagesUi.renderTranscriptMessages(activeChatHost, full);
                this.host.transcriptLiveUi.ensureTranscriptConversationRefresh();
            }
            this.host.applyTaskStartedToProject(created.cwd, content, created.id);
            if (messageRequestsDevPreview(content)) {
                this.host.transcriptLiveUi.onTranscriptUserMessageSubmitted(content, full);
            }
            return;
        }
        if (this.host.transcriptComposerSummary?.id === summary.id) {
            if (!this.host.transcriptOpenSummaryId) {
                this.host.transcriptOpenSummaryId = summary.id;
                this.host.transcriptOpenSummary = summary;
            }
        }
        const agent = resolveExplicitAgentForSubmit(content, {
            pinnedChatAgentId: options.selectedAgentId ?? options.widget?.pinnedAgent?.id ?? summary.agentId,
        }) ?? options.selectedAgentId ?? summary.agentId;
        const expandedContent = await this.host.expandComposerDraftForSubmit?.(content) ?? content;
        const withAttachments = await this.host.applyComposerAttachmentsToDraft?.(
            expandedContent,
            options.variables,
        ) ?? expandedContent;
        const outbound = applyBackendInteractionModeToPrompt(withAttachments, options.modeId);
        const pendingUserMessage = {
            id: options.clientMessageId ?? `pending-user-${Date.now()}`,
            role: 'user' as const,
            content: outbound,
            createdAt: Date.now(),
            ...(options.imagePreviews?.length ? { optimisticImagePreviews: options.imagePreviews } : {}),
            ...(options.pluginIds?.length ? { pluginIds: options.pluginIds } : {}),
        };
        // Read before the optimistic paint below replaces the transcript's document.
        const loaded = this.host.transcriptLastConv?.id === summary.id ? this.host.transcriptLastConv : undefined;
        // A Goal start refuses a busy conversation on the client, so it never trusts the loaded status.
        const current = options.untilDone ? undefined : this.resolveCurrentSubmitBase(summary);
        // Queue delivery: paint as transcript footer "Queued" rows (pendingUserMessages), not as
        // a live user bubble that would flash then vanish when the server parks the message.
        const queueDelivery = options.deliveryMode === 'queue';
        if (queueDelivery) {
            this.renderInstantQueuedPendingOptimistic(summary, {
                id: pendingUserMessage.id,
                content: outbound,
                createdAt: pendingUserMessage.createdAt,
                turnAgentId: agent,
                clientMessageId: pendingUserMessage.id,
            });
        } else {
            // Zero perceived latency: paint the user bubble + activity skeleton from the cached
            // conversation before the POST round-trip; the server render below reconciles.
            this.renderInstantSubmitOptimistic(summary, pendingUserMessage, options.imagePreviews);
        }
        this.host.conversations?.recordSubmitLatencyMark(summary.id, 'pre_post_get_start');
        const base = current ?? await this.fetchSubmitBase(summary.id, loaded);
        this.host.conversations?.recordSubmitLatencyMark(summary.id, 'pre_post_get_end');
        // A follow-up on a still-streaming conversation must not cancel the live turn.
        // Delivery defaults to `'queue'` (backend pendingUserMessages). Alt+Enter opts into
        // a peer run that stays in this conversation and transcript.
        if (base.status === 'streaming' && isConversationTurnVisuallySettled(base) && !options.parallel && !options.deliveryMode) {
            options.deliveryMode = 'queue';
        }
        if (!queueDelivery) {
            // Skip the second optimistic render if the pending is already in transcriptLastConv
            // from renderInstantSubmitOptimistic — avoids double-painting the pending bubble when
            // an SSE tick from the first agent updated transcriptLastConv between the two renders.
            const pendingAlreadyRendered = this.host.transcriptLastConv?.id === summary.id
                && this.host.transcriptLastConv.messages.some(m => m.id === pendingUserMessage.id);
            if (!pendingAlreadyRendered) {
                const optimistic: QaapAgentConversationDTO = {
                    ...base,
                    status: 'streaming',
                    messages: appendOptimisticPendingUserMessage(base.messages, pendingUserMessage),
                };
                const activeChatHost = this.host.resolveActiveTranscriptChatHost();
                if (activeChatHost) {
                    this.renderTranscriptSubmitMessages(activeChatHost, optimistic, summary);
                }
            }
        } else {
            // Re-merge over the base so we keep optimistic local rows + any server pending already present.
            const activeChatHost = this.host.resolveActiveTranscriptChatHost();
            if (activeChatHost) {
                const withThisPending = [
                    ...(base.pendingUserMessages ?? []).filter(item => item.id !== pendingUserMessage.id
                        && item.clientMessageId !== pendingUserMessage.id
                        && item.content !== outbound),
                    {
                        id: pendingUserMessage.id,
                        content: outbound,
                        createdAt: pendingUserMessage.createdAt,
                        turnAgentId: agent,
                        clientMessageId: pendingUserMessage.id,
                    },
                ];
                const localQueue = this.host.transcriptFollowUpQueue?.peek(summary.id) ?? [];
                const pendingUserMessages = mergePendingUserMessagesWithLocalQueue(withThisPending, localQueue, base.messages);
                this.renderTranscriptSubmitMessages(activeChatHost, { ...base, pendingUserMessages }, summary);
            }
        }
        try {
            const agentModel = options.agentModel ?? this.resolveTranscriptSubmitAgentModel(agent, summary);
            this.host.conversations?.recordSubmitLatencyMark(summary.id, 'post_message_start');
            const followUp = this.resolveFollowUpApproval(summary, options);
            const reply: QaapPostedConversationDTO = options.untilDone
                ? await this.startGoalLoopFromComposer(summary.id, base, content, outbound, options.pluginIds, composerAttachmentBodyRefs(options.variables))
                : await postConversationMessage(summary.id, outbound, {
                agent,
                agentModel,
                clientMessageId: pendingUserMessage.id,
                pluginIds: options.pluginIds,
                queueOnly: options.queueOnly,
                autoApprove: followUp.autoApprove,
                interactionModeId: options.modeId,
                approvalPolicyId: followUp.approvalPolicyId,
                toolApprovalRules: reconcileAgentToolApprovalRules(
                    followUp.approvalPolicyId as QaapAgentApprovalPolicyId,
                    summary.cwd,
                    this.host.transcriptComposerToolApprovalRules,
                ),
                latencyMarks: this.host.conversations?.getSubmitLatencyMarks(summary.id),
                // Queued follow-ups keep their variables, so the ids of a queued message reach the server queue too.
                attachments: composerAttachmentBodyRefs(options.variables),
                deliveryMode: options.deliveryMode ?? (options.parallel ? 'parallel' : undefined),
                replyTail: true,
            });
            this.host.conversations?.recordSubmitLatencyMark(summary.id, 'post_message_end');
            const updated = this.mergePostedReply(reply, base, pendingUserMessage.id);
            const nextSummary = reply.summary ?? conversationToSummary(updated);
            this.host.conversations?.recordSnapshot(nextSummary);
            if (updated.id !== summary.id) {
                // Isolated parallel: the backend spawned a new worktree conversation. Switch
                // the open transcript to that thread instead of painting it onto the parent.
                this.host.seedTranscriptOptimisticSubmit?.(nextSummary, outbound, options.selectedAgentId, options.imagePreviews, options.pluginIds);
                this.host.transcriptOpenSummaryId = updated.id;
                this.host.transcriptOpenSummary = nextSummary;
                this.host.transcriptComposerSummary = nextSummary;
                const spawnedHost = this.host.resolveActiveTranscriptChatHost();
                if (spawnedHost) {
                    this.host.transcriptLastFingerprint = undefined;
                    this.host.transcriptMessagesUi.renderTranscriptMessages(spawnedHost, updated);
                }
                this.host.applyTaskStartedToProject(nextSummary.cwd, content, updated.id);
                this.host.transcriptLiveUi.ensureTranscriptConversationRefresh();
                return;
            }
            const refreshedChatHost = this.host.resolveActiveTranscriptChatHost();
            if (refreshedChatHost) {
                const localQueue = queueDelivery ? (this.host.transcriptFollowUpQueue?.peek(summary.id) ?? []) : [];
                const toRender = queueDelivery && localQueue.length > 0
                    ? {
                        ...updated,
                        pendingUserMessages: mergePendingUserMessagesWithLocalQueue(
                            updated.pendingUserMessages,
                            localQueue,
                            updated.messages,
                        ),
                    }
                    : updated;
                this.renderTranscriptSubmitMessages(refreshedChatHost, toRender, summary);
            }
            this.host.applyTaskStartedToProject(summary.cwd, content, summary.id);
            if (messageRequestsDevPreview(content)) {
                this.host.transcriptLiveUi.onTranscriptUserMessageSubmitted(content, updated);
            }
            this.host.transcriptLiveUi.ensureTranscriptConversationRefresh();
        } catch (error) {
            const rollbackChatHost = this.host.resolveActiveTranscriptChatHost();
            if (rollbackChatHost) {
                this.renderTranscriptSubmitMessages(rollbackChatHost, base, summary);
            }
            throw error;
        }
    }

    /**
     * The open transcript's document, when the live feed keeps it current: a follow-up then posts without reading
     * anything first. It only drives what is painted; the backend alone decides between queueing and a new turn.
     * `undefined` (disconnected, not loaded, behind, or handed to a computer) means read the tail instead.
     */
    protected resolveCurrentSubmitBase(summary: QaapAgentConversationSummaryDTO): QaapAgentConversationDTO | undefined {
        const loaded = this.host.transcriptLastConv;
        const conversations = this.host.conversations;
        if (loaded?.id !== summary.id || !loaded.messages.length || this.submitBaseFetches.has(summary.id)
            || !conversations?.canResumeThreadIncrementally?.(summary.id)) {
            return undefined;
        }
        const current = conversations.findSummaryById(summary.id) ?? summary;
        if (current.handoff
            || (loaded.totalMessageCount ?? loaded.messages.length) < (current.messageCount ?? 0)
            || loaded.messages.some(message => message.id.endsWith(':summary-preview'))) {
            return undefined;
        }
        return loaded;
    }

    /** The newest messages from the backend, keeping the older history already loaded. Cheap when nothing changed (ETag). */
    protected async fetchSubmitBase(conversationId: string, loaded: QaapAgentConversationDTO | undefined): Promise<QaapAgentConversationDTO> {
        this.submitBaseFetches.add(conversationId);
        try {
            const tail = await getConversation(conversationId, { limit: QAAP_INITIAL_CONVERSATION_MESSAGE_LIMIT, compact: true, trimText: true });
            return mergeConversationTailWithLoadedOlder(loaded, tail);
        } finally {
            this.submitBaseFetches.delete(conversationId);
        }
    }

    /** The POST reply (a tail) over what the transcript holds now, without this send's optimistic row. */
    protected mergePostedReply(reply: QaapPostedConversationDTO, base: QaapAgentConversationDTO, optimisticId: string): QaapAgentConversationDTO {
        const { summary: _summary, ...document } = reply;
        const current = this.host.transcriptLastConv;
        const loaded = current?.id === reply.id
            ? { ...current, messages: current.messages.filter(message => message.id !== optimisticId) }
            : base;
        return mergeConversationTailWithLoadedOlder(loaded, document);
    }

    /**
     * "Until done" on an existing thread: the backend posts the first loop turn itself, so the
     * draft is the goal and the expanded outbound text the first prompt. Start-guard rejections
     * (manual approval, Plan mode, busy turn) come back as 4xx messages and surface as a toast.
     */
    protected async startGoalLoopFromComposer(
        conversationId: string,
        base: QaapAgentConversationDTO,
        draft: string,
        outbound: string,
        pluginIds?: readonly string[],
        attachments?: ReadonlyArray<{ readonly id: string }>,
    ): Promise<QaapAgentConversationDTO> {
        if (base.status === 'streaming') {
            throw new Error(nls.localize(
                'theia/qaap/goalLoop/startWhileStreaming',
                'Wait for the current turn to finish before starting a Goal.',
            ));
        }
        // The first loop turn carries the composer's attachments (ids; the backend resolves them for this owner).
        await startGoalLoop(conversationId, {
            goal: draft.trim() || outbound,
            initialPrompt: outbound,
            pluginIds,
            ...(attachments?.length ? { attachments } : {}),
        });
        return getConversation(conversationId);
    }

    protected shouldShowOptimisticContextCompaction(
        conv: QaapAgentConversationDTO,
        pendingUserMessage: QaapAgentConversationDTO['messages'][number],
    ): boolean {
        if (conv.contextCompaction?.status === 'complete') {
            return false;
        }
        const messages = appendOptimisticPendingUserMessage(conv.messages, pendingUserMessage);
        const estimated = estimateConversationTokensFromMessages(messages, conv.contextPreamble);
        const contextWindow = resolveConversationContextWindowSize(conv.contextWindowSize);
        const budget = Math.min(
            Math.floor(contextWindow * OPTIMISTIC_CONTEXT_COMPACTION_THRESHOLD_RATIO),
            OPTIMISTIC_CONTEXT_COMPACTION_ABSOLUTE_TOKENS,
        );
        return estimated > budget;
    }
}
