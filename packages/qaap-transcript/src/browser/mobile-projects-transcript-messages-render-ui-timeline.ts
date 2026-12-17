import type { MobileProjectsTranscriptMessagesRenderUiContext } from './mobile-projects-transcript-messages-render-ui-context';
// Extracted from mobile-projects-transcript-messages-render-ui.ts

import { Disposable, DisposableCollection } from '@theia/core/lib/common/disposable';
import { isStreamingTranscriptTailUnchanged, resolveStreamingTranscriptPatchDecision, resolveStreamingTranscriptPatchKind, TRANSCRIPT_ACTIVITY_ROW_ATTR, TRANSCRIPT_MESSAGE_ID_ATTR } from '@theia/qaap-transcript-overlay/lib/common/qaap-transcript-incremental-update';
import {
    isTranscriptAgentTailStreaming,
    resolveTranscriptEffectiveStatus,
} from '@theia/qaap-shared-core/lib/common/qaap-transcript-turn-status';
import {
    appendBeforeTranscriptLiveStatus,
} from '../common/qaap-transcript-live-status';
import { syncTranscriptQueuedMessageRowsExtracted } from './mobile-projects-transcript-messages-render-ui-render';
import { recordTranscriptRenderMetric } from '@theia/qaap-transcript-overlay/lib/common/qaap-transcript-render-metrics';
import { attachTranscriptScrollToBottomButton } from '@theia/qaap-transcript-overlay/lib/browser/qaap-transcript-scroll-to-bottom';
import { attachTranscriptInfiniteScroll } from '@theia/qaap-transcript-overlay/lib/browser/qaap-transcript-infinite-scroll';
import {
    attachTranscriptScrollIntentObserver,
} from '@theia/qaap-transcript-overlay/lib/browser/qaap-transcript-scroll-intent';
import { attachTranscriptUserScrollPin } from '@theia/qaap-transcript-overlay/lib/browser/qaap-transcript-user-scroll-pin';
import { attachTranscriptInlineSearch } from './qaap-transcript-inline-search';
import {
    attachTranscriptReadPositionPersistence,
} from './qaap-transcript-read-position';
import { attachTranscriptActivityTimelineStickySummary } from '@theia/qaap-transcript-overlay/lib/browser/qaap-transcript-activity-timeline-sticky-summary';
import {
    attachTranscriptRowDeferObserver,
} from './qaap-transcript-row-defer';
import { type QaapAgentConversationDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { PATCH_NONE_REASON_METRIC } from './mobile-projects-transcript-messages-render-ui';
import { AGENT_REPLACE_REASON_METRIC } from './mobile-projects-transcript-messages-render-ui';

export function attachTranscriptScrollChromeExtracted(ctx: MobileProjectsTranscriptMessagesRenderUiContext, host: HTMLElement,
        messageHost: HTMLElement,
        conv: QaapAgentConversationDTO,): void {
        const scroll = ctx.resolveTranscriptScrollController(messageHost);
        if (scroll.conversationId !== undefined && scroll.conversationId !== conv.id) {
            // Switching threads always drops follow; restore path owns viewport placement.
            scroll.beginConversation(conv.id);
            scroll.completeRestore();
        } else if (scroll.conversationId === undefined) {
            scroll.bindConversationId(conv.id);
        }
        // Skip rebuilding scroll chrome on same-conversation re-renders (streaming ticks,
        // incremental patches, settle refetches). Re-creating the scroll-to-bottom button
        // on every render tick causes it to flash hidden→visible: the new button starts
        // hidden and needs a rAF + 100ms debounce to show again. The existing button's
        // internal MutationObserver/ResizeObserver already detect content changes and
        // update visibility without a full teardown.
        if (ctx.transcriptScrollChromeBoundConversationId === conv.id
            && ctx.host.transcriptUserScrollPinDispose !== Disposable.NULL) {
            return;
        }
        ctx.transcriptScrollChromeBoundConversationId = conv.id;
        ctx.host.transcriptUserScrollPinDispose.dispose();
        ctx.host.transcriptUserScrollPinDispose = new DisposableCollection(
            attachTranscriptUserScrollPin(messageHost),
            attachTranscriptScrollIntentObserver(messageHost),
            scroll.bind(messageHost),
            attachTranscriptInlineSearch(host, messageHost),
            attachTranscriptReadPositionPersistence(messageHost, conv.id),
            attachTranscriptActivityTimelineStickySummary(messageHost),
            attachTranscriptScrollToBottomButton(host),
            attachTranscriptInfiniteScroll(messageHost, {
                hasOlderMessages: () => Boolean(ctx.host.transcriptLastConv?.hasOlderMessages),
                isLoading: () => ctx.olderMessagesLoadingConvId === ctx.host.transcriptLastConv?.id,
                onLoadOlder: () => ctx.loadOlderTranscriptMessages(host),
                // The loader records a failed page (Retry) and resolves: automatic loads must stop on it.
                hasLoadError: () => {
                    const id = ctx.host.transcriptLastConv?.id;
                    return !!id && ctx.olderMessagesErrorByConvId.has(id);
                },
            }),
            attachTranscriptRowDeferObserver(messageHost, {
                renderMarkdown: (target, content, streaming) => {
                    if (streaming) {
                        ctx.contentUi.renderTranscriptStreamingMarkdown(target, content);
                    } else {
                        ctx.contentUi.renderTranscriptMarkdown(target, content);
                    }
                },
                renderToolBody: (target, segment, kind, streaming) => {
                    target.append(ctx.toolUi.createTranscriptToolResultBody(segment, kind, { streaming }));
                },
            }),
        );
        ctx.workHub.renderTeamSectionInTranscript(host, conv);
        ctx.workHub.renderInlineApproval(host, conv);
        ctx.host.transcriptHeaderUi.refreshTranscriptExecutionChrome();
        if (resolveTranscriptEffectiveStatus(conv) === 'streaming') {
            for (const row of messageHost.querySelectorAll<HTMLElement>('.theia-mobile-agent-transcript-msg.theia-mod-streaming')) {
                ctx.artifactsUi.ensureTranscriptStreamStallWatch(row);
            }
            const activityRow = messageHost.querySelector<HTMLElement>(`[${TRANSCRIPT_ACTIVITY_ROW_ATTR}]`);
            if (activityRow) {
                ctx.artifactsUi.ensureTranscriptStreamStallWatch(activityRow);
            }
        }
}

export function tryPatchStreamingTranscriptMessagesExtracted(ctx: MobileProjectsTranscriptMessagesRenderUiContext, host: HTMLElement, conv: QaapAgentConversationDTO): boolean {
        const messageHost = ctx.resolveTranscriptMessageHost(host);
        ctx.clearTranscriptEmptyQuickActions(messageHost, conv);
        const previousConversation = ctx.host.transcriptLastConv;
        const decision = resolveStreamingTranscriptPatchDecision(previousConversation, conv);
        const patchKind = decision.kind;
        const appendedUserMessageIndex = patchKind === 'append-agent' || patchKind === 'append-user'
            ? ctx.findAppendedUserMessageIndex(previousConversation, conv)
            : -1;
        if (patchKind === 'none') {
            if (isStreamingTranscriptTailUnchanged(ctx.host.transcriptLastConv, conv)) {
                recordTranscriptRenderMetric('render_skip_unchanged_tail');
                ctx.host.transcriptLastConv = conv;
                return true;
            }
            recordTranscriptRenderMetric('render_patch_none');
            recordTranscriptRenderMetric(PATCH_NONE_REASON_METRIC[decision.noneReason ?? 'tail-role-unknown']);
            return false;
        }
        if (ctx.host.transcriptUi.shouldVirtualize(conv)) {
            const list = ctx.host.transcriptUi.activeList;
            if (!list || ctx.host.transcriptUi.activeConversationId !== conv.id) {
                return false;
            }
            return ctx.tryPatchStreamingTranscriptVirtual(host, conv, patchKind);
        }
        const shouldFollowTail = ctx.shouldFollowTranscriptTail(messageHost);
        const anchor = shouldFollowTail ? undefined : ctx.captureTranscriptScrollAnchor(messageHost);

        if (patchKind === 'activity-only') {
            recordTranscriptRenderMetric('render_patch_activity');
            ctx.syncTranscriptActivityRow(messageHost, conv);
            syncTranscriptQueuedMessageRowsExtracted(ctx, messageHost, conv);
            ctx.host.transcriptLastConv = conv;
            ctx.host.transcriptLastRenderedConversationId = conv.id;
            ctx.host.transcriptLastRenderedMessageId = conv.messages.at(-1)?.id;
            ctx.artifactsUi.ensurePinnedTranscriptLiveStatus(conv);
            ctx.applyTranscriptScrollAfterMutation(messageHost, anchor);
            return true;
        }

        if (patchKind === 'queue-only') {
            recordTranscriptRenderMetric('render_patch_activity');
            syncTranscriptQueuedMessageRowsExtracted(ctx, messageHost, conv);
            ctx.host.transcriptLastConv = conv;
            ctx.host.transcriptLastRenderedConversationId = conv.id;
            ctx.host.transcriptLastRenderedMessageId = conv.messages.at(-1)?.id;
            ctx.artifactsUi.ensurePinnedTranscriptLiveStatus(conv);
            ctx.applyTranscriptScrollAfterMutation(messageHost, anchor);
            return true;
        }

        if (patchKind === 'append-user') {
            // A queued user message landed mid-stream: append the new row(s)
            // instead of rebuilding the whole list. Mirrors the full-render
            // output for a user tail — prior streaming rows settle, the
            // activity row moves below the new user turn.
            recordTranscriptRenderMetric('render_patch_append');
            const prevCount = ctx.host.transcriptLastConv?.messages.length ?? Math.max(0, conv.messages.length - 1);
            ctx.removeTranscriptActivityRow(messageHost);
            messageHost.querySelectorAll('.theia-mod-streaming').forEach(element => {
                if (element instanceof HTMLElement) {
                    ctx.contentUi.settleTranscriptStreamingContent(element);
                }
                element.classList.remove('theia-mod-streaming');
            });
            const fragment = document.createDocumentFragment();
            for (let index = prevCount; index < conv.messages.length; index++) {
                fragment.append(ctx.createTranscriptMessageRowAtIndex(conv, index));
            }
            appendBeforeTranscriptLiveStatus(messageHost, fragment);
            ctx.host.transcriptLastConv = conv;
            ctx.host.transcriptLastRenderedConversationId = conv.id;
            ctx.host.transcriptLastRenderedMessageId = conv.messages.at(-1)?.id;
            ctx.syncTranscriptActivityRow(messageHost, conv);
            syncTranscriptQueuedMessageRowsExtracted(ctx, messageHost, conv);
            ctx.scrollTranscriptToLastUserTurn(messageHost, { asPositionTurn: true });
            ctx.artifactsUi.ensurePinnedTranscriptLiveStatus(conv);
            return true;
        }

        const lastAgent = conv.messages[conv.messages.length - 1];
        if (!lastAgent || !lastAgent.id || lastAgent.role !== 'agent') {
            return false;
        }
        const prevLast = ctx.host.transcriptLastConv?.messages[ctx.host.transcriptLastConv.messages.length - 1];
        const segments = ctx.resolveTranscriptAgentSegments(conv, lastAgent);

        if (patchKind === 'last-agent') {
            const existing = messageHost.querySelector<HTMLElement>(
                `[${TRANSCRIPT_MESSAGE_ID_ATTR}="${CSS.escape(lastAgent.id)}"]`,
            );
            if (existing && ctx.tryPatchStreamingAgentTextContent(existing, prevLast, lastAgent, segments, conv)) {
                recordTranscriptRenderMetric('render_patch_last_agent');
                recordTranscriptRenderMetric('render_patch_last_agent_in_place');
                ctx.markTranscriptMessageRow(existing, lastAgent.id, isTranscriptAgentTailStreaming(conv));
                ctx.artifactsUi.ensureTranscriptLiveStatusForStreamingRow(existing, conv);
                ctx.removeTranscriptActivityRow(messageHost);
                syncTranscriptQueuedMessageRowsExtracted(ctx, messageHost, conv);
                ctx.host.transcriptLastConv = conv;
                ctx.host.transcriptLastRenderedConversationId = conv.id;
                ctx.host.transcriptLastRenderedMessageId = lastAgent.id;
                // An in-place patch only touches the last row, so it cannot move the top of an
                // anchor row that is still mounted (the reader's row is that row or one above it),
                // nor an absolute scroll position. Skipping the preserve-anchor saves two rAFs of
                // forced layout reads per SSE flush while the reader is detached; native scroll
                // anchoring covers shifts inside the row.
                const anchorLost = !!anchor?.element && !anchor.element.isConnected;
                ctx.applyTranscriptScrollAfterMutation(messageHost, anchorLost ? anchor : undefined);
                return true;
            }
        }

        ctx.removeTranscriptActivityRow(messageHost);
        messageHost.querySelectorAll('.theia-mod-streaming').forEach(element => {
            if (element instanceof HTMLElement) {
                ctx.contentUi.settleTranscriptStreamingContent(element);
            }
            element.classList.remove('theia-mod-streaming');
        });

        const row = segments?.length
            ? ctx.artifactsUi.createTranscriptAgentSegmentsRow(segments, lastAgent.error, conv, { streaming: true, message: lastAgent })
            : ctx.createTranscriptMessageRowAtIndex(conv, conv.messages.length - 1);
        ctx.markTranscriptMessageRow(row, lastAgent.id, isTranscriptAgentTailStreaming(conv));

        if (patchKind === 'last-agent') {
            recordTranscriptRenderMetric('render_patch_last_agent');
            const existing = messageHost.querySelector<HTMLElement>(
                `[${TRANSCRIPT_MESSAGE_ID_ATTR}="${CSS.escape(lastAgent.id)}"]`,
            );
            if (existing) {
                recordTranscriptRenderMetric('render_patch_last_agent_replace');
                recordTranscriptRenderMetric(AGENT_REPLACE_REASON_METRIC[ctx.lastAgentPatchRejectReason ?? 'predicates']);
                existing.replaceWith(row);
            } else {
                // The row for this message id was never mounted (e.g. the
                // placeholder tick was skipped) — this is an append, not a
                // replace; keep the two apart in telemetry.
                recordTranscriptRenderMetric('render_patch_last_agent_append_missing_row');
                appendBeforeTranscriptLiveStatus(messageHost, row);
            }
        } else {
            recordTranscriptRenderMetric('render_patch_append');
            if (!shouldFollowTail) {
                row.classList.add('theia-mod-new-message');
            }
            // A coalesced tick can deliver several rows at once — append every
            // intermediate row (user or agent) before the streaming tail.
            const prevCount = ctx.host.transcriptLastConv?.messages.length ?? Math.max(0, conv.messages.length - 1);
            if (conv.messages.length - prevCount > 1) {
                const fragment = document.createDocumentFragment();
                for (let index = prevCount; index < conv.messages.length - 1; index++) {
                    fragment.append(ctx.createTranscriptMessageRowAtIndex(conv, index));
                }
                appendBeforeTranscriptLiveStatus(messageHost, fragment);
            }
            appendBeforeTranscriptLiveStatus(messageHost, row);
        }

        ctx.host.transcriptLastConv = conv;
        ctx.host.transcriptLastRenderedConversationId = conv.id;
        ctx.host.transcriptLastRenderedMessageId = lastAgent.id;
        syncTranscriptQueuedMessageRowsExtracted(ctx, messageHost, conv);
        // Live-status is the scroller tail — re-pin after message append/replace.
        ctx.artifactsUi.ensurePinnedTranscriptLiveStatus(conv);
        if (appendedUserMessageIndex >= 0) {
            // SSE can coalesce the submitted user row and the agent placeholder
            // into one append-agent snapshot. Position by the appended slice,
            // not only by the role of the final message.
            ctx.scrollTranscriptToLastUserTurn(messageHost, { asPositionTurn: true });
        } else {
            ctx.applyTranscriptScrollAfterMutation(messageHost, anchor);
        }
        return true;
}

export function settleVisuallySettledAgentTranscriptExtracted(ctx: MobileProjectsTranscriptMessagesRenderUiContext, messageHost: HTMLElement, conv: QaapAgentConversationDTO): void {
        const lastAgent = [...conv.messages].reverse().find(message => message.role === 'agent');
        if (!lastAgent?.id) {
            return;
        }
        const row = messageHost.querySelector<HTMLElement>(
            `[${TRANSCRIPT_MESSAGE_ID_ATTR}="${CSS.escape(lastAgent.id)}"]`,
        );
        if (!row) {
            return;
        }
        // Settling swaps streaming chrome for the final trace (diff summary, completed tool
        // cards), which measurably grows the row — on a real turn this was ~+1.2k px. Anchor
        // the viewport across it exactly like the streaming patch paths do, so the reader's
        // position survives the expansion instead of the transcript jumping at every turn end.
        const shouldFollowTail = ctx.shouldFollowTranscriptTail(messageHost);
        const anchor = shouldFollowTail ? undefined : ctx.captureTranscriptScrollAnchor(messageHost);
        row.classList.remove('theia-mod-streaming');
        ctx.contentUi.settleTranscriptStreamingContent(row);
        delete row.dataset.qaapRowRenderKey;
        const segments = ctx.resolveTranscriptAgentSegments(conv, lastAgent);
        if (segments?.length) {
            ctx.artifactsUi.finalizeStreamingAgentTrace(row, segments, conv);
        }
        ctx.applyTranscriptScrollAfterMutation(messageHost, anchor);
}

export function tryPatchStreamingTranscriptVirtualExtracted(ctx: MobileProjectsTranscriptMessagesRenderUiContext, _host: HTMLElement,
        conv: QaapAgentConversationDTO,
        patchKind: ReturnType<typeof resolveStreamingTranscriptPatchKind>,): boolean {
        const list = ctx.host.transcriptUi.activeList;
        if (!list) {
            return false;
        }
        const messageHost = ctx.resolveTranscriptMessageHost(_host);
        const wasFollowingTail = ctx.shouldFollowTranscriptTail(messageHost);
        const appendedUserMessageIndex = patchKind === 'append-agent' || patchKind === 'append-user'
            ? ctx.findAppendedUserMessageIndex(ctx.host.transcriptLastConv, conv)
            : -1;

        if (patchKind === 'activity-only' || patchKind === 'queue-only') {
            recordTranscriptRenderMetric('render_patch_activity');
            recordTranscriptRenderMetric('render_patch_activity_in_place');
            ctx.host.transcriptLastConv = conv;
            list.setItemCount(conv.messages.length);
            list.setFooter(ctx.buildTranscriptVirtualFooter(conv, {
                existingActivityRow: ctx.findTranscriptStreamingActivityRow(messageHost),
            }));
            ctx.host.transcriptLastRenderedConversationId = conv.id;
            ctx.host.transcriptLastRenderedMessageId = conv.messages.at(-1)?.id;
            ctx.artifactsUi.ensurePinnedTranscriptLiveStatus(conv);
            if (wasFollowingTail) {
                ctx.scrollTranscriptFollowTail(messageHost);
            }
            return true;
        }

        if (patchKind === 'append-user') {
            recordTranscriptRenderMetric('render_patch_append');
            messageHost.querySelectorAll('.theia-mod-streaming').forEach(element => {
                element.classList.remove('theia-mod-streaming');
                if (element instanceof HTMLElement) {
                    ctx.contentUi.settleTranscriptStreamingContent(element);
                }
            });
            ctx.host.transcriptLastConv = conv;
            list.setItemCount(conv.messages.length);
            // New user turn owns a fresh activity row below the appended message.
            list.setFooter(ctx.buildTranscriptVirtualFooter(conv));
            ctx.host.transcriptLastRenderedConversationId = conv.id;
            ctx.host.transcriptLastRenderedMessageId = conv.messages.at(-1)?.id;
            ctx.positionTranscriptVirtualListAtUserTurn(messageHost, list, appendedUserMessageIndex);
            ctx.artifactsUi.ensurePinnedTranscriptLiveStatus(conv);
            return true;
        }

        const lastAgent = conv.messages[conv.messages.length - 1];
        if (!lastAgent || !lastAgent.id || lastAgent.role !== 'agent') {
            return false;
        }
        const prevLast = ctx.host.transcriptLastConv?.messages[ctx.host.transcriptLastConv.messages.length - 1];
        const existingVirtualRow = patchKind === 'last-agent'
            ? list.findRowByAttribute(TRANSCRIPT_MESSAGE_ID_ATTR, lastAgent.id)
            : undefined;
        const rowIsOffscreen = patchKind === 'last-agent' && !existingVirtualRow;

        const segments = rowIsOffscreen ? undefined : ctx.resolveTranscriptAgentSegments(conv, lastAgent);

        if (patchKind === 'last-agent') {
            if (existingVirtualRow && ctx.tryPatchStreamingAgentTextContent(existingVirtualRow, prevLast, lastAgent, segments, conv)) {
                recordTranscriptRenderMetric('render_patch_last_agent');
                recordTranscriptRenderMetric('render_patch_last_agent_in_place');
                ctx.markTranscriptMessageRow(existingVirtualRow, lastAgent.id, isTranscriptAgentTailStreaming(conv));
                ctx.artifactsUi.ensureTranscriptLiveStatusForStreamingRow(existingVirtualRow, conv);
                ctx.host.transcriptLastConv = conv;
                list.setItemCount(conv.messages.length);
                list.setFooter(ctx.buildTranscriptVirtualFooter(conv));
                ctx.host.transcriptLastRenderedConversationId = conv.id;
                ctx.host.transcriptLastRenderedMessageId = lastAgent.id;
                // Grow spacer before absolute streaming content paints over live-status.
                list.requestMeasureImmediate();
                if (wasFollowingTail) {
                    ctx.scrollTranscriptFollowTail(messageHost);
                }
                return true;
            }
        }

        if (patchKind === 'last-agent') {
            recordTranscriptRenderMetric('render_patch_last_agent');
            if (rowIsOffscreen) {
                recordTranscriptRenderMetric('render_patch_last_agent_append_missing_row');
            } else if (existingVirtualRow) {
                recordTranscriptRenderMetric('render_patch_last_agent_replace');
                recordTranscriptRenderMetric(AGENT_REPLACE_REASON_METRIC[ctx.lastAgentPatchRejectReason ?? 'predicates']);
            }
        } else {
            recordTranscriptRenderMetric('render_patch_append');
        }
        ctx.host.transcriptLastConv = conv;
        if (!rowIsOffscreen) {
            const row = segments?.length
                ? ctx.artifactsUi.createTranscriptAgentSegmentsRow(segments, lastAgent.error, conv, { streaming: true, message: lastAgent })
                : ctx.createTranscriptMessageRowAtIndex(conv, conv.messages.length - 1);
            ctx.markTranscriptMessageRow(row, lastAgent.id, isTranscriptAgentTailStreaming(conv));
            if (patchKind === 'last-agent') {
                list.replaceRowByAttribute(TRANSCRIPT_MESSAGE_ID_ATTR, lastAgent.id, row);
            }
        }
        list.setItemCount(conv.messages.length);
        list.setFooter(ctx.buildTranscriptVirtualFooter(conv));
        ctx.host.transcriptLastRenderedConversationId = conv.id;
        ctx.host.transcriptLastRenderedMessageId = lastAgent.id;
        ctx.artifactsUi.ensurePinnedTranscriptLiveStatus(conv);
        if (!rowIsOffscreen) {
            list.requestMeasureImmediate();
        }
        if (appendedUserMessageIndex >= 0) {
            ctx.positionTranscriptVirtualListAtUserTurn(messageHost, list, appendedUserMessageIndex);
        } else if (wasFollowingTail) {
            ctx.scrollTranscriptFollowTail(messageHost);
        }
        return true;
}

export function markTranscriptMessageRowExtracted(ctx: MobileProjectsTranscriptMessagesRenderUiContext, row: HTMLElement, messageId: string, streaming: boolean): void {
        const wasStreaming = row.classList.contains('theia-mod-streaming');
        row.setAttribute(TRANSCRIPT_MESSAGE_ID_ATTR, messageId);
        row.classList.toggle('theia-mod-streaming', streaming);
        if (wasStreaming && !streaming) {
            ctx.contentUi.settleTranscriptStreamingContent(row);
        }
        // The row was just patched/replaced by a streaming path — its full-build
        // render key no longer describes its DOM; drop it so the next full
        // render rebuilds this row instead of reusing it.
        delete row.dataset.qaapRowRenderKey;
}

