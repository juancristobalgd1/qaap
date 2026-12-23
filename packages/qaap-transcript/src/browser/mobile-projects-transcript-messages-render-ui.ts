// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { isQaapAttachmentNotFoundError, qaapAttachmentNotFoundMessage } from '@theia/qaap-shared-core/lib/common/qaap-agent-attachment-errors';
import { nls } from '@theia/core/lib/common/nls';
import { resolveStreamingTranscriptPatchKind, TRANSCRIPT_ACTIVITY_ROW_ATTR, type QaapTranscriptStreamingPatchNoneReason } from '@theia/qaap-transcript-overlay/lib/common/qaap-transcript-incremental-update';
import { type QaapTranscriptRenderMetricKind } from '@theia/qaap-transcript-overlay/lib/common/qaap-transcript-render-metrics';

/** Telemetry: attribute every patch-miss to the guard that rejected it. */
export const PATCH_NONE_REASON_METRIC: Record<QaapTranscriptStreamingPatchNoneReason, QaapTranscriptRenderMetricKind> = {
    'not-streaming': 'render_patch_none_not_streaming',
    'conversation-switched': 'render_patch_none_conversation_switched',
    'prior-diverged': 'render_patch_none_prior_diverged',
    'tail-empty': 'render_patch_none_tail_empty',
    'tail-unchanged': 'render_patch_none_tail_unchanged',
    'count-shrunk': 'render_patch_none_count_shrunk',
    'tail-role-unknown': 'render_patch_none_tail_role',
};

type TranscriptAgentPatchRejectReason = 'no_prev' | 'predicates' | 'applier' | 'thinking';

export const AGENT_REPLACE_REASON_METRIC: Record<TranscriptAgentPatchRejectReason, QaapTranscriptRenderMetricKind> = {
    no_prev: 'render_patch_last_agent_replace_no_prev',
    predicates: 'render_patch_last_agent_replace_predicates',
    applier: 'render_patch_last_agent_replace_applier',
    thinking: 'render_patch_last_agent_replace_thinking',
};
import {
    ensureTranscriptScrollController,
    type TranscriptScrollController,
} from '@theia/qaap-transcript-overlay/lib/browser/qaap-transcript-scroll-controller';
import {
    QAAP_OLDER_MESSAGES_PAGE_SIZE,
    type QaapAgentConversationDTO,
    type QaapAgentMessageDTO,
    type QaapAgentMessageSegmentDTO,
    type QaapPendingUserMessageDTO,
    cancelQueuedConversationMessage,
    conversationToSummary,
    dispatchQueuedConversationMessage,
    getConversationMessagesPage,
    mergeConversationWithOlderPage,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import {
    createTranscriptOlderMessagesLoaderElement,
    TRANSCRIPT_INFINITE_SCROLL_ROOT_CLASS,
} from '@theia/qaap-transcript-overlay/lib/browser/qaap-transcript-infinite-scroll';
import { buildConversationTranscriptFingerprint } from '@theia/qaap-transcript-overlay/lib/common/qaap-transcript-incremental-update';
import type { MobileProjectsTranscriptMessagesArtifactsUi } from './mobile-projects-transcript-messages-artifacts-ui';
import type { QaapQueuedMessageAction } from './mobile-projects-transcript-messages-render-ui-context';
import type { MobileProjectsTranscriptMessagesContentUi } from './mobile-projects-transcript-messages-content-ui';
import type { MobileProjectsTranscriptMessagesHost } from './mobile-projects-transcript-messages-ui';
import type { MobileProjectsTranscriptMessagesToolUi } from './mobile-projects-transcript-messages-tool-ui';
import type { MobileProjectsTranscriptMessagesUserUi } from './mobile-projects-transcript-messages-user-ui';
import type { WorkHubTranscriptBridge } from '@theia/qaap-transcript-overlay/lib/browser/work-hub-transcript-bridge';
import { buildTranscriptAgentFailureDialogOptionsExtracted, clearTranscriptEmptyQuickActionsExtracted, createTranscriptAgentFailureRowExtracted, createTranscriptMessageRowExtracted, ensureLiveStatusBeforeRemovingActivityRowExtracted, syncTranscriptActivityRowExtracted, tryPatchStreamingAgentTextContentExtracted } from './mobile-projects-transcript-messages-render-ui-activity';
import { applyTranscriptScrollAfterMutationExtracted, buildTranscriptVirtualFooterExtracted, createTranscriptContextCompactionRowExtracted, createTranscriptMessageRowAtIndexExtracted, findAppendedUserMessageIndexExtracted, findLastUserMessageIndexExtracted, normalizeConversationFailuresCachedExtracted, positionTranscriptVirtualListAtUserTurnExtracted, resolveTranscriptAgentSegmentsExtracted, resolveTranscriptMessageHostExtracted, restoreTranscriptOpeningPositionVirtualExtracted, restoreTranscriptScrollAnchorExtracted, scheduleTranscriptScrollAfterMutationExtracted, scrollTranscriptTurnStartIntoReadingPositionExtracted, scrollTranscriptVirtualListToIndexExtracted, setTranscriptAgentSegmentsCacheEntryExtracted, shouldFollowTranscriptTailExtracted, syncTranscriptAgentSegmentsCacheExtracted, transcriptAgentSegmentsCacheKeyExtracted, transcriptContextCompactionBoundaryIndexExtracted, transcriptRowRenderKeyExtracted, transcriptSegmentsSignatureExtracted, transcriptTextSignatureExtracted, withDerivedTranscriptSegmentsExtracted } from './mobile-projects-transcript-messages-render-ui-render';
import { createTranscriptEmptyWelcomeExtracted, prepareTranscriptReadingAnchorWindowExtracted, renderTranscriptMessagesExtracted, renderTranscriptMessagesVirtualExtracted, restoreTranscriptOpeningPositionExtracted, scrollTranscriptToLastUserTurnExtracted } from './mobile-projects-transcript-messages-render-ui-streaming';
import { resolveTranscriptComposerHarnessSelection, syncTranscriptPendingHarnessSwitchRow } from './qaap-transcript-harness-switch-row';
import { syncTranscriptAgentNoticeRow } from './qaap-transcript-agent-notice';
import { QaapTranscriptDetachedRowPool } from './qaap-transcript-detached-row-pool';
import { attachTranscriptScrollChromeExtracted, markTranscriptMessageRowExtracted, settleVisuallySettledAgentTranscriptExtracted, tryPatchStreamingTranscriptMessagesExtracted, tryPatchStreamingTranscriptVirtualExtracted } from './mobile-projects-transcript-messages-render-ui-timeline';

/** Options accepted by {@link MobileProjectsTranscriptMessagesToolUi.createTranscriptAgentFailureDialog}. */
export type TranscriptAgentFailureDialogOptions = NonNullable<Parameters<MobileProjectsTranscriptMessagesToolUi['createTranscriptAgentFailureDialog']>[2]>;

export class MobileProjectsTranscriptMessagesRenderUi {
    /** @internal Used by the extracted mobile-projects-transcript-messages-render-ui-* modules. */
    public readonly transcriptAgentSegmentsCache = new Map<string, readonly QaapAgentMessageSegmentDTO[]>();
    /** @internal Used by the extracted mobile-projects-transcript-messages-render-ui-* modules. */
    public transcriptAgentSegmentsCacheConversationId: string | undefined;
    /**
     * Tracks the most recent cache key inserted per message (`${conv.id}|${msg.id}`).
     * The cache key embeds a content signature that changes every streamed token, so
     * without this, a streaming tail message would insert a brand-new entry on every
     * tick — unbounded growth until the 1000-entry cap wipes the whole cache. Deleting
     * the message's previous entry before inserting the new one caps live growth at one
     * entry per message while still caching finished messages across re-renders.
     */
    /** @internal Used by the extracted mobile-projects-transcript-messages-render-ui-* modules. */
    public readonly transcriptAgentSegmentsCacheKeyByMessage = new Map<string, string>();
    /** Settled rows of the conversations switched away from, reused when switching back. */
    /** @internal Used by the extracted mobile-projects-transcript-messages-render-ui-* modules. */
    public readonly transcriptDetachedRowPool = new QaapTranscriptDetachedRowPool();
    /**
     * Conversation whose opening render showed an empty placeholder: its first render with
     * messages still restores the opening position (saved read position or last user turn).
     */
    /** @internal Used by the extracted mobile-projects-transcript-messages-render-ui-* modules. */
    public transcriptPendingOpeningRestoreConversationId: string | undefined;
    /**
     * Tracks which conversation the full scroll chrome (scroll-to-bottom button, scroll pin,
     * intent observer, inline search, read position, activity timeline, row defer observer) is
     * currently bound to. Re-creating this chrome on every render tick — especially the
     * scroll-to-bottom button, which starts hidden and needs a rAF + 100ms debounce to show
     * again — causes visible flicker during streaming. Only rebuild on conversation switch.
     */
    /** @internal Used by the extracted mobile-projects-transcript-messages-render-ui-* modules. */
    public transcriptScrollChromeBoundConversationId: string | undefined;
    /** Conversation currently fetching its next older message chunk (upward infinite scroll). */
    /** @internal Used by the extracted mobile-projects-transcript-messages-render-ui-* modules. */
    public olderMessagesLoadingConvId: string | undefined;
    /** Last older-page fetch error per conversation id, cleared on retry or success. */
    /** @internal Used by the extracted mobile-projects-transcript-messages-render-ui-* modules. */
    public readonly olderMessagesErrorByConvId = new Map<string, string>();

    constructor(
        /** @internal Used by the extracted mobile-projects-transcript-messages-render-ui-* modules. */
        public readonly host: MobileProjectsTranscriptMessagesHost,
        /** @internal Used by the extracted mobile-projects-transcript-messages-render-ui-* modules. */
        public readonly workHub: WorkHubTranscriptBridge,
        /** @internal Used by the extracted mobile-projects-transcript-messages-render-ui-* modules. */
        public readonly contentUi: MobileProjectsTranscriptMessagesContentUi,
        /** @internal Used by the extracted mobile-projects-transcript-messages-render-ui-* modules. */
        public readonly userUi: MobileProjectsTranscriptMessagesUserUi,
        /** @internal Used by the extracted mobile-projects-transcript-messages-render-ui-* modules. */
        public readonly artifactsUi: MobileProjectsTranscriptMessagesArtifactsUi,
        /** @internal Used by the extracted mobile-projects-transcript-messages-render-ui-* modules. */
        public readonly toolUi: MobileProjectsTranscriptMessagesToolUi,
    ) { }

    resolveTranscriptMessageHost(host: HTMLElement): HTMLElement {
        return resolveTranscriptMessageHostExtracted(this, host);
    }

    resolveTranscriptAgentSegments(conv: QaapAgentConversationDTO, msg: QaapAgentMessageDTO,): QaapAgentMessageSegmentDTO[] | undefined {
        return resolveTranscriptAgentSegmentsExtracted(this, conv, msg);
    }

    /** @internal Used by the extracted mobile-projects-transcript-messages-render-ui-* modules. */
    public syncTranscriptAgentSegmentsCache(conversationId: string): void {
        syncTranscriptAgentSegmentsCacheExtracted(this, conversationId);
    }

    /** @internal Used by the extracted mobile-projects-transcript-messages-render-ui-* modules. */
    public setTranscriptAgentSegmentsCacheEntry(conv: QaapAgentConversationDTO, msg: QaapAgentMessageDTO, cacheKey: string, segments: readonly QaapAgentMessageSegmentDTO[],): void {
        setTranscriptAgentSegmentsCacheEntryExtracted(this, conv, msg, cacheKey, segments);
    }

    /** @internal Used by the extracted mobile-projects-transcript-messages-render-ui-* modules. */
    public transcriptAgentSegmentsCacheKey(conv: QaapAgentConversationDTO, msg: QaapAgentMessageDTO): string {
        return transcriptAgentSegmentsCacheKeyExtracted(this, conv, msg);
    }

    /** @internal Used by the extracted mobile-projects-transcript-messages-render-ui-* modules. */
    public transcriptTextSignature(text: string | undefined): string {
        return transcriptTextSignatureExtracted(this, text);
    }

    /** @internal Used by the extracted mobile-projects-transcript-messages-render-ui-* modules. */
    public transcriptSegmentsSignature(segments: readonly QaapAgentMessageSegmentDTO[] | undefined): string {
        return transcriptSegmentsSignatureExtracted(this, segments);
    }

    /** @internal Used by the extracted mobile-projects-transcript-messages-render-ui-* modules. */
    public withDerivedTranscriptSegments(msg: QaapAgentMessageDTO): QaapAgentMessageDTO {
        return withDerivedTranscriptSegmentsExtracted(this, msg);
    }

    /**
     * Failure normalization is O(messages); memoized per snapshot so the full
     * rebuild loop (which calls {@link createTranscriptMessageRowAtIndex} once
     * per row) stays O(N) instead of O(N²). Snapshots are immutable per tick,
     * so keying by object identity is safe.
     */
    /** @internal Used by the extracted mobile-projects-transcript-messages-render-ui-* modules. */
    public readonly normalizedFailuresCache = new WeakMap<QaapAgentConversationDTO, QaapAgentConversationDTO>();

    /** @internal Used by the extracted mobile-projects-transcript-messages-render-ui-* modules. */
    public normalizeConversationFailuresCached(conv: QaapAgentConversationDTO): QaapAgentConversationDTO {
        return normalizeConversationFailuresCachedExtracted(this, conv);
    }

    /** @internal Used by the extracted mobile-projects-transcript-messages-render-ui-* modules. */
    public transcriptRowRenderKey(conv: QaapAgentConversationDTO, index: number): string | undefined {
        return transcriptRowRenderKeyExtracted(this, conv, index);
    }

    createTranscriptMessageRowAtIndex(conv: QaapAgentConversationDTO, index: number): HTMLElement {
        return createTranscriptMessageRowAtIndexExtracted(this, conv, index);
    }

    /** @internal Used by the extracted mobile-projects-transcript-messages-render-ui-* modules. */
    public transcriptContextCompactionBoundaryIndex(conv: QaapAgentConversationDTO): number | undefined {
        return transcriptContextCompactionBoundaryIndexExtracted(this, conv);
    }

    buildTranscriptVirtualFooter(conv: QaapAgentConversationDTO, options?: { readonly existingActivityRow?: HTMLElement | null },): HTMLElement[] {
        return buildTranscriptVirtualFooterExtracted(this, conv, options);
    }

    /**
     * Composer-side owner of the queue, set by the sticky composer. It decides how Send now / Edit /
     * Remove land on the local queue and the durable server queue.
     */
    public queuedMessageActionHandler: ((
        conversationId: string,
        pending: QaapPendingUserMessageDTO,
        action: QaapQueuedMessageAction,
    ) => void | Promise<void>) | undefined;

    /** Runs the action picked on a queued transcript row. */
    async queuedMessageAction(conversationId: string, pending: QaapPendingUserMessageDTO, action: QaapQueuedMessageAction): Promise<void> {
        await this.queuedMessageActionHandler?.(conversationId, pending, action);
    }

    /** Cancel a queued message — removes it optimistically from the transcript, then from the server queue. */
    async cancelQueuedMessage(conversationId: string, queuedMessageId: string): Promise<void> {
        const previousConv = this.host.transcriptLastConv?.id === conversationId
            ? this.host.transcriptLastConv
            : undefined;
        const chatHost = this.host.transcriptChatHost;
        if (previousConv) {
            const nextPending = (previousConv.pendingUserMessages ?? []).filter(item => item.id !== queuedMessageId);
            const optimistic: QaapAgentConversationDTO = {
                ...previousConv,
                pendingUserMessages: nextPending.length > 0 ? nextPending : undefined,
            };
            this.host.conversations?.recordSnapshot(conversationToSummary(optimistic));
            if (chatHost) {
                this.renderTranscriptMessages(chatHost, optimistic);
            }
            this.host.transcriptLastConv = optimistic;
        }
        try {
            const updated = await cancelQueuedConversationMessage(conversationId, queuedMessageId);
            this.host.conversations?.recordSnapshot(conversationToSummary(updated));
            if (chatHost) {
                this.renderTranscriptMessages(chatHost, updated);
            }
            this.host.transcriptLastConv = updated;
        } catch (error) {
            if (previousConv) {
                this.host.conversations?.recordSnapshot(conversationToSummary(previousConv));
                if (chatHost) {
                    this.renderTranscriptMessages(chatHost, previousConv);
                }
                this.host.transcriptLastConv = previousConv;
            }
            const detail = error instanceof Error ? error.message : String(error);
            this.host.messageService?.error(
                nls.localize('qaap/mobileProjects/cancelQueuedFailed', 'Could not cancel queued message: {0}', detail),
            );
        }
    }

    /** Dispatch a queued message immediately with the given delivery mode (optimistic UI with rollback). */
    async dispatchQueuedMessage(
        conversationId: string,
        pending: QaapPendingUserMessageDTO,
        deliveryMode: 'queue' | 'parallel' | 'interrupt',
    ): Promise<void> {
        const previousConv = this.host.transcriptLastConv?.id === conversationId
            ? this.host.transcriptLastConv
            : undefined;
        const chatHost = this.host.transcriptChatHost;
        if (previousConv) {
            const nextPending = (previousConv.pendingUserMessages ?? []).filter(item => item.id !== pending.id);
            // Always prefix the optimistic id with `pending-user-` so a live SSE `message` event
            // arriving before the HTTP response replaces this bubble in place instead of appending
            // a duplicate user bubble.
            const optimisticId = pending.clientMessageId?.startsWith('pending-user-')
                ? pending.clientMessageId
                : `pending-user-dispatch-${pending.id}`;
            const optimistic: QaapAgentConversationDTO = {
                ...previousConv,
                status: 'streaming',
                pendingUserMessages: nextPending.length > 0 ? nextPending : undefined,
                pendingUserMessagesPaused: undefined,
                messages: [
                    ...previousConv.messages,
                    {
                        id: optimisticId,
                        ...(pending.clientMessageId ? { clientMessageId: pending.clientMessageId } : {}),
                        role: 'user',
                        content: pending.content,
                        createdAt: Date.now(),
                    },
                ],
            };
            this.host.conversations?.recordSnapshot(conversationToSummary(optimistic));
            if (chatHost) {
                this.renderTranscriptMessages(chatHost, optimistic);
            }
            this.host.transcriptLastConv = optimistic;
        }
        try {
            const updated = await dispatchQueuedConversationMessage(conversationId, pending.id, deliveryMode);
            this.host.conversations?.recordSnapshot(conversationToSummary(updated));
            if (chatHost) {
                this.renderTranscriptMessages(chatHost, updated);
            }
            this.host.transcriptLastConv = updated;
        } catch (error) {
            if (previousConv) {
                this.host.conversations?.recordSnapshot(conversationToSummary(previousConv));
                if (chatHost) {
                    this.renderTranscriptMessages(chatHost, previousConv);
                }
                this.host.transcriptLastConv = previousConv;
            }
            const detail = error instanceof Error ? error.message : String(error);
            this.host.messageService?.error(isQaapAttachmentNotFoundError(error)
                ? qaapAttachmentNotFoundMessage()
                : nls.localize('qaap/mobileProjects/dispatchQueuedFailed', 'Could not send queued message: {0}', detail));
        }
    }

    /** Activity row currently mounted in the transcript host or virtual footer. */
    /** @internal Used by the extracted mobile-projects-transcript-messages-render-ui-* modules. */
    public findTranscriptStreamingActivityRow(messageHost: HTMLElement): HTMLElement | undefined {
        const rows = [...messageHost.querySelectorAll<HTMLElement>(`[${TRANSCRIPT_ACTIVITY_ROW_ATTR}]`)];
        const first = rows.shift();
        for (const duplicate of rows) {
            duplicate.remove();
        }
        return first;
    }

    /** @internal Used by the extracted mobile-projects-transcript-messages-render-ui-* modules. */
    public createTranscriptContextCompactionRow(conv: QaapAgentConversationDTO): HTMLElement | undefined {
        return createTranscriptContextCompactionRowExtracted(this, conv);
    }

    /** @internal Used by the extracted mobile-projects-transcript-messages-render-ui-* modules. */
    public resolveTranscriptScrollController(scroller: HTMLElement): TranscriptScrollController {
        return ensureTranscriptScrollController(scroller);
    }

    /** @internal Used by the extracted mobile-projects-transcript-messages-render-ui-* modules. */
    public shouldFollowTranscriptTail(scroller: HTMLElement): boolean {
        return shouldFollowTranscriptTailExtracted(this, scroller);
    }

    /** @internal Used by the extracted mobile-projects-transcript-messages-render-ui-* modules. */
    public captureTranscriptScrollAnchor(scroller: HTMLElement): ReturnType<TranscriptScrollController['captureAnchor']> {
        return this.resolveTranscriptScrollController(scroller).captureAnchor(scroller);
    }

    protected restoreTranscriptScrollAnchor(scroller: HTMLElement, anchor: ReturnType<MobileProjectsTranscriptMessagesRenderUi['captureTranscriptScrollAnchor']>,): void {
        restoreTranscriptScrollAnchorExtracted(this, scroller, anchor);
    }

    /** @internal Used by the extracted mobile-projects-transcript-messages-render-ui-* modules. */
    public applyTranscriptScrollAfterMutation(messageHost: HTMLElement, anchor?: ReturnType<MobileProjectsTranscriptMessagesRenderUi['captureTranscriptScrollAnchor']>,): void {
        applyTranscriptScrollAfterMutationExtracted(this, messageHost, anchor);
    }

    /** @internal Used by the extracted mobile-projects-transcript-messages-render-ui-* modules. */
    public scheduleTranscriptScrollAfterMutation(messageHost: HTMLElement, anchor?: ReturnType<MobileProjectsTranscriptMessagesRenderUi['captureTranscriptScrollAnchor']>,): void {
        scheduleTranscriptScrollAfterMutationExtracted(this, messageHost, anchor);
    }

    /** @internal Used by the extracted mobile-projects-transcript-messages-render-ui-* modules. */
    public scrollTranscriptTurnStartIntoReadingPosition(messageHost: HTMLElement, row: HTMLElement): void {
        scrollTranscriptTurnStartIntoReadingPositionExtracted(this, messageHost, row);
    }

    /** @internal Used by the extracted mobile-projects-transcript-messages-render-ui-* modules. */
    public scrollTranscriptFollowTail(scroller: HTMLElement): void {
        this.resolveTranscriptScrollController(scroller).onContentChanged(scroller);
    }

    /** @internal Used by the extracted mobile-projects-transcript-messages-render-ui-* modules. */
    public findLastUserMessageRow(messageHost: HTMLElement): HTMLElement | undefined {
        return [...messageHost.querySelectorAll<HTMLElement>('.theia-mobile-agent-transcript-msg.theia-mod-user')].at(-1);
    }

    /** @internal Used by the extracted mobile-projects-transcript-messages-render-ui-* modules. */
    public findLastUserMessageIndex(conv: QaapAgentConversationDTO): number {
        return findLastUserMessageIndexExtracted(this, conv);
    }

    /** @internal Used by the extracted mobile-projects-transcript-messages-render-ui-* modules. */
    public findAppendedUserMessageIndex(previous: QaapAgentConversationDTO | undefined, next: QaapAgentConversationDTO,): number {
        return findAppendedUserMessageIndexExtracted(this, previous, next);
    }

    /** @internal Used by the extracted mobile-projects-transcript-messages-render-ui-* modules. */
    public positionTranscriptVirtualListAtUserTurn(messageHost: HTMLElement, list: { scrollToIndex?: (index: number, contextPx?: number) => void }, userIndex: number,): void {
        positionTranscriptVirtualListAtUserTurnExtracted(this, messageHost, list, userIndex);
    }

    /** @internal Used by the extracted mobile-projects-transcript-messages-render-ui-* modules. */
    public hasExplicitTranscriptMessageHash(): boolean {
        return typeof window !== 'undefined' && window.location.hash.startsWith('#qaap-transcript-message-');
    }

    /** @internal Used by the extracted mobile-projects-transcript-messages-render-ui-* modules. */
    public scrollTranscriptVirtualListToIndex(list: { scrollToIndex?: (index: number, contextPx?: number) => void }, index: number, contextPx: number,): void {
        scrollTranscriptVirtualListToIndexExtracted(this, list, index, contextPx);
    }

    /** @internal Used by the extracted mobile-projects-transcript-messages-render-ui-* modules. */
    public restoreTranscriptOpeningPositionVirtual(list: { scrollToIndex?: (index: number, contextPx?: number) => void }, conv: QaapAgentConversationDTO, contextPx: number,): boolean {
        return restoreTranscriptOpeningPositionVirtualExtracted(this, list, conv, contextPx);
    }

    /** @internal Used by the extracted mobile-projects-transcript-messages-render-ui-* modules. */
    public createTranscriptEmptyWelcome(): HTMLElement {
        return createTranscriptEmptyWelcomeExtracted(this);
    }

    renderTranscriptMessagesVirtual(host: HTMLElement, conv: QaapAgentConversationDTO, options?: { readonly openingConversation?: boolean; readonly newTurnStarted?: boolean },): void {
        renderTranscriptMessagesVirtualExtracted(this, host, conv, options);
    }

    /** @internal Used by the extracted mobile-projects-transcript-messages-render-ui-* modules. */
    public restoreTranscriptOpeningPosition(messageHost: HTMLElement, conv: QaapAgentConversationDTO): boolean {
        return restoreTranscriptOpeningPositionExtracted(this, messageHost, conv);
    }

    /** @internal Used by the extracted mobile-projects-transcript-messages-render-ui-* modules. */
    public scrollTranscriptToLastUserTurn(messageHost: HTMLElement, options?: { readonly asPositionTurn?: boolean }): void {
        scrollTranscriptToLastUserTurnExtracted(this, messageHost, options);
    }

    /** @internal Used by the extracted mobile-projects-transcript-messages-render-ui-* modules. */
    public prepareTranscriptReadingAnchorWindow(messageHost: HTMLElement, userRow: HTMLElement): void {
        prepareTranscriptReadingAnchorWindowExtracted(this, messageHost, userRow);
    }

    renderTranscriptMessages(host: HTMLElement, conv: QaapAgentConversationDTO): void {
        renderTranscriptMessagesExtracted(this, host, conv);
        this.syncTranscriptPendingHarnessSwitch(host, conv);
    }

    /** Keeps the notice about the chosen agent and the "Handoff pending" marker at the transcript tail in step with the composer. */
    syncTranscriptPendingHarnessSwitch(host: HTMLElement, conv: QaapAgentConversationDTO): void {
        syncTranscriptAgentNoticeRow(host, conv.id, conv);
        syncTranscriptPendingHarnessSwitchRow(host, conv, resolveTranscriptComposerHarnessSelection(this.host, conv.id));
    }

    /** @internal Used by the extracted mobile-projects-transcript-messages-render-ui-* modules. */
    public attachTranscriptScrollChrome(host: HTMLElement, messageHost: HTMLElement, conv: QaapAgentConversationDTO,): void {
        attachTranscriptScrollChromeExtracted(this, host, messageHost, conv);
    }

    tryPatchStreamingTranscriptMessages(host: HTMLElement, conv: QaapAgentConversationDTO): boolean {
        const patched = tryPatchStreamingTranscriptMessagesExtracted(this, host, conv);
        if (patched) {
            this.syncTranscriptPendingHarnessSwitch(host, conv);
        }
        return patched;
    }

    settleVisuallySettledAgentTranscript(messageHost: HTMLElement, conv: QaapAgentConversationDTO): void {
        settleVisuallySettledAgentTranscriptExtracted(this, messageHost, conv);
    }

    tryPatchStreamingTranscriptVirtual(_host: HTMLElement, conv: QaapAgentConversationDTO, patchKind: ReturnType<typeof resolveStreamingTranscriptPatchKind>,): boolean {
        return tryPatchStreamingTranscriptVirtualExtracted(this, _host, conv, patchKind);
    }

    markTranscriptMessageRow(row: HTMLElement, messageId: string, streaming: boolean): void {
        markTranscriptMessageRowExtracted(this, row, messageId, streaming);
    }

    /** Why the last in-place patch attempt failed — read by the replace-site telemetry. */
    /** @internal Used by the extracted mobile-projects-transcript-messages-render-ui-* modules. */
    public lastAgentPatchRejectReason: TranscriptAgentPatchRejectReason | undefined;

    tryPatchStreamingAgentTextContent(existingRow: HTMLElement, prevMsg: QaapAgentMessageDTO | undefined, nextMsg: QaapAgentMessageDTO, resolvedSegments: QaapAgentMessageSegmentDTO[] | undefined, conv?: QaapAgentConversationDTO,): boolean {
        return tryPatchStreamingAgentTextContentExtracted(this, existingRow, prevMsg, nextMsg, resolvedSegments, conv);
    }

    removeTranscriptActivityRow(messageHost: HTMLElement): void {
        messageHost.querySelectorAll(`[${TRANSCRIPT_ACTIVITY_ROW_ATTR}]`).forEach(row => row.remove());
    }

    /** @internal Used by the extracted mobile-projects-transcript-messages-render-ui-* modules. */
    public clearTranscriptEmptyQuickActions(messageHost: HTMLElement, conv: QaapAgentConversationDTO): void {
        clearTranscriptEmptyQuickActionsExtracted(this, messageHost, conv);
    }

    syncTranscriptActivityRow(messageHost: HTMLElement, conv: QaapAgentConversationDTO): void {
        syncTranscriptActivityRowExtracted(this, messageHost, conv);
    }

    /** @internal Used by the extracted mobile-projects-transcript-messages-render-ui-* modules. */
    public ensureLiveStatusBeforeRemovingActivityRow(messageHost: HTMLElement, conv: QaapAgentConversationDTO,): void {
        ensureLiveStatusBeforeRemovingActivityRowExtracted(this, messageHost, conv);
    }

    createTranscriptAgentFailureRow(msg: QaapAgentMessageDTO, conv?: QaapAgentConversationDTO, options?: { readonly deferHeavyContent?: boolean },): HTMLElement {
        return createTranscriptAgentFailureRowExtracted(this, msg, conv, options);
    }

    /** @internal Used by the extracted mobile-projects-transcript-messages-render-ui-* modules. */
    public buildTranscriptAgentFailureDialogOptions(input: {
        readonly failedToolName?: string;
        readonly canRetry: boolean;
        readonly agentId?: string;
        readonly error?: string;
        readonly technicalContent?: string;
        readonly agentMessage?: TranscriptAgentFailureDialogOptions['agentMessage'];
    }): TranscriptAgentFailureDialogOptions {
        return buildTranscriptAgentFailureDialogOptionsExtracted(this, input);
    }

    /** Builds the top-of-transcript upward infinite-scroll loader element(s) when older history exists. */
    public buildTranscriptOlderMessagesHeader(host: HTMLElement, conv: QaapAgentConversationDTO): HTMLElement[] {
        if (!conv.hasOlderMessages) {
            return [];
        }
        const remainingCount = conv.oldestLoadedIndex ?? Math.max(0, (conv.totalMessageCount ?? conv.messages.length) - conv.messages.length);
        const loader = createTranscriptOlderMessagesLoaderElement({
            hasOlderMessages: true,
            loading: this.olderMessagesLoadingConvId === conv.id,
            remainingCount: remainingCount > 0 ? remainingCount : undefined,
            error: this.olderMessagesErrorByConvId.get(conv.id),
        }, () => {
            void this.loadOlderTranscriptMessages(host);
        });
        return [loader];
    }

    /**
     * Loads the next older chunk of messages when the reader scrolls toward the top of a
     * paginated thread, prepending them seamlessly with pixel-locked scroll preservation.
     */
    public async loadOlderTranscriptMessages(host: HTMLElement): Promise<void> {
        const current = this.host.transcriptLastConv;
        if (!current || !current.hasOlderMessages || this.olderMessagesLoadingConvId === current.id) {
            return;
        }
        const conversationId = current.id;
        const beforeMessageId = current.messages[0]?.id;
        const beforeIndex = current.oldestLoadedIndex;
        this.olderMessagesLoadingConvId = conversationId;
        this.olderMessagesErrorByConvId.delete(conversationId);
        this.syncOlderLoaderElement(host, current);
        try {
            const page = await getConversationMessagesPage(conversationId, {
                beforeMessageId,
                beforeIndex,
                limit: QAAP_OLDER_MESSAGES_PAGE_SIZE,
                compact: true,
                trimText: true,
            });
            // Ignore stale response if the user switched to another thread mid-flight.
            const latest = this.host.transcriptLastConv;
            if (!latest || latest.id !== conversationId) {
                return;
            }
            const { conversation: merged, prependedCount } = mergeConversationWithOlderPage(latest, page);
            this.olderMessagesLoadingConvId = undefined;
            const messageHost = this.resolveTranscriptMessageHost(host);
            const scroll = this.resolveTranscriptScrollController(messageHost);
            const virtualList = this.host.transcriptUi.activeList;
            const virtualActive = Boolean(virtualList && this.host.transcriptUi.activeConversationId === conversationId);

            // Clear settled cheap/render keys so the prepended chunk is never skipped.
            delete messageHost.dataset.qaapSettledCheapKey;
            delete messageHost.dataset.qaapSettledRenderKey;

            const fingerprint = buildConversationTranscriptFingerprint(merged);
            this.host.transcriptLastConv = merged;
            this.host.transcriptLastFingerprint = fingerprint;
            this.host.conversations?.threadStore.setDocument(merged);

            if (prependedCount === 0) {
                this.syncOlderLoaderElement(host, merged);
                return;
            }

            if (virtualActive && virtualList) {
                virtualList.setHeader(this.buildTranscriptOlderMessagesHeader(host, merged));
                virtualList.prependItems(prependedCount);
                return;
            }

            const willVirtualize = this.host.transcriptUi.shouldVirtualize(merged);
            if (willVirtualize) {
                const anchor = this.captureTranscriptScrollAnchor(messageHost);
                const anchorIndex = anchor.messageId
                    ? merged.messages.findIndex(message => message.id === anchor.messageId)
                    : prependedCount;
                this.renderTranscriptMessagesVirtual(host, merged);
                const mountedList = this.host.transcriptUi.activeList;
                if (mountedList) {
                    scroll.beginRestore();
                    scroll.markProgrammaticScroll(200);
                    mountedList.scrollToIndex(Math.max(0, anchorIndex), 0);
                    scroll.completeRestore();
                }
                return;
            }

            // Non-virtualized DOM prepend: capture scrollHeight before render, then restore exact delta.
            const prevScrollHeight = messageHost.scrollHeight;
            const prevScrollTop = messageHost.scrollTop;
            this.renderTranscriptMessages(host, merged);
            const addedHeight = messageHost.scrollHeight - prevScrollHeight;
            if (addedHeight > 0) {
                scroll.markProgrammaticScroll();
                messageHost.scrollTop = prevScrollTop + addedHeight;
            }
        } catch (error) {
            this.olderMessagesErrorByConvId.set(
                conversationId,
                error instanceof Error ? error.message : String(error),
            );
        } finally {
            if (this.olderMessagesLoadingConvId === conversationId) {
                this.olderMessagesLoadingConvId = undefined;
            }
            const latest = this.host.transcriptLastConv;
            if (latest && latest.id === conversationId) {
                this.syncOlderLoaderElement(host, latest);
            }
        }
    }

    protected syncOlderLoaderElement(host: HTMLElement, conv: QaapAgentConversationDTO): void {
        const virtualList = this.host.transcriptUi.activeList;
        if (virtualList && this.host.transcriptUi.activeConversationId === conv.id) {
            virtualList.setHeader(this.buildTranscriptOlderMessagesHeader(host, conv));
            return;
        }
        const messageHost = this.resolveTranscriptMessageHost(host);
        const existing = messageHost.querySelector(`:scope > .${TRANSCRIPT_INFINITE_SCROLL_ROOT_CLASS}`);
        const nextHeaders = this.buildTranscriptOlderMessagesHeader(host, conv);
        if (nextHeaders.length === 0) {
            existing?.remove();
            return;
        }
        if (existing) {
            existing.replaceWith(nextHeaders[0]);
        } else {
            messageHost.prepend(nextHeaders[0]);
        }
    }

    createTranscriptMessageRow(role: 'user' | 'agent', content: string, _error?: string, options?: { readonly deferHeavyContent?: boolean; readonly streaming?: boolean; readonly conv?: QaapAgentConversationDTO; readonly message?: QaapAgentMessageDTO; },): HTMLElement {
        return createTranscriptMessageRowExtracted(this, role, content, _error, options);
    }
}
