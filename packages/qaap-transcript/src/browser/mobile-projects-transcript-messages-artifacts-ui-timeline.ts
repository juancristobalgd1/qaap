import type { MobileProjectsTranscriptMessagesArtifactsUiContext } from './mobile-projects-transcript-messages-artifacts-ui-context';
import { transcriptToolGroupItems } from './mobile-projects-transcript-messages-artifacts-ui-constants';
// Extracted from mobile-projects-transcript-messages-artifacts-ui.ts

import { nls } from '@theia/core/lib/common/nls';
import { type QaapAgentConversationDTO, type QaapAgentMessageDTO, type QaapAgentMessageSegmentDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { conversationUsesInteractiveApprovals } from '@theia/qaap-shared-core/lib/common/qaap-agent-interactive-approvals';
import { isTurnUserDecisionPending } from '@theia/qaap-shared-core/lib/common/qaap-turn-user-decision-wait';
import { isQaapClosingReportTraceEvent, isQaapNoticeTraceEvent } from '@theia/qaap-shared-core/lib/common/qaap-transcript-trace-model';
import { isTranscriptComposerVisualIdle, resolveTranscriptTurnStartMs } from '../common/qaap-transcript-stream-status';
import {
    resolveTranscriptStreamHealth,
    shouldAutoRetryTranscriptFirstOutput,
    type TranscriptStreamTimeoutCause,
} from '../common/qaap-transcript-stream-health';
import { resolveTranscriptStreamingAgentSegments } from '../common/qaap-transcript-semantic-progress';
import { isTranscriptSendPostPending } from './mobile-projects-transcript-send-post-pending';
import {
    resolveTranscriptEffectiveStatus,
} from '@theia/qaap-shared-core/lib/common/qaap-transcript-turn-status';
import type { TranscriptActivityNavigationOptions } from '../common/qaap-transcript-activity-navigation';
import { groupTranscriptActivityNavigationItems, resolveTranscriptLifecycleActivityItems } from '../common/qaap-transcript-activity-navigation';
import { conversationRequestsDevPreview } from '@theia/qaap-shared-core/lib/common/qaap-transcript-preview-offer';
import {
    resolveTranscriptBootstrapDiagnosticActivityItems,
    toTranscriptPreviewBootstrapSnapshot,
} from '../common/qaap-transcript-preview-bootstrap-failure';
import { isTranscriptActivityLiveState } from '../common/qaap-transcript-activity-step-state';
import { TRANSCRIPT_ACTIVITY_TIMELINE_ATTR, TRANSCRIPT_SEGMENT_INDEX_ATTR, TRANSCRIPT_TOOL_USE_ID_ATTR } from '@theia/qaap-transcript-overlay/lib/common/qaap-transcript-incremental-update';
import {
    annotateTranscriptActivityNestMetadata,
} from '../common/qaap-transcript-activity-nesting';
import { isTranscriptDocumentVisible } from '../common/qaap-transcript-document-visibility';
import { annotateTranscriptActivityCheckpointIds } from '../common/qaap-transcript-checkpoint-restore';
import {
    hasMobileExecutionEventTimeline,
    MOBILE_CLOSING_ERROR_CARD_CLASS,
} from './qaap-execution-event-timeline';
import {
    type TranscriptActivityTimelineItem,
} from './mobile-projects-transcript-timeline-utils';
import {
    resolveTranscriptStreamTimeoutDetail as resolveTranscriptStreamTimeoutDetailHelper,
    syncTranscriptStreamStallChrome as syncTranscriptStreamStallChromeHelper,
} from './mobile-projects-transcript-messages-artifacts-helpers';
import {
    syncTranscriptStreamTimeoutBanner as syncTranscriptStreamTimeoutBannerHelper,
    resolveTranscriptActivityRowContext as resolveTranscriptActivityRowContextHelper,
} from './mobile-projects-transcript-messages-artifacts-helpers';

export function patchStreamingAgentTextSegmentsExtracted(ctx: MobileProjectsTranscriptMessagesArtifactsUiContext, row: HTMLElement,
        prevSegments: readonly QaapAgentMessageSegmentDTO[],
        nextSegments: readonly QaapAgentMessageSegmentDTO[],
        conv?: QaapAgentConversationDTO,): boolean {
        // Codex-style execution event timeline: update closing narrative text
        // blocks (rendered outside the timeline as rich content) in-place, and
        // rebuild the timeline to reflect any narrative changes inside events.
        // Narrative inside events is plain text updated by the timeline rebuild;
        // closing narrative blocks are rich content that must be refreshed here
        // because the timeline rebuild does not touch them.
        if (hasMobileExecutionEventTimeline(row)) {
            const segmentsBody = row.querySelector<HTMLElement>('.theia-mobile-agent-transcript-segments');
            if (!segmentsBody) {
                return true;
            }
            const streaming = row.classList.contains('theia-mod-streaming');
            const lastToolIndex = nextSegments.reduce(
                (last, seg, idx) => seg.type === 'tool' ? idx : last,
                -1,
            );
            let timelineNarrativeChanged = false;
            for (let segmentIndex = 0; segmentIndex < nextSegments.length; segmentIndex++) {
                const previous = prevSegments[segmentIndex];
                const next = nextSegments[segmentIndex];
                if (next?.type !== 'text' || previous?.type !== 'text') {
                    continue;
                }
                if ((previous.content ?? '') === (next.content ?? '')) {
                    continue;
                }
                // Only closing narrative text blocks (after the last tool) are
                // rendered as separate rich content elements outside the timeline.
                // Narrative inside events is plain text within the timeline and
                // is updated by the timeline rebuild below.
                if (segmentIndex <= lastToolIndex) {
                    timelineNarrativeChanged = true;
                    continue;
                }
                if (ctx.isLobeWorkflowProcessText(next.content ?? '')) {
                    continue;
                }
                const host = segmentsBody.querySelector<HTMLElement>(
                    `[${TRANSCRIPT_SEGMENT_INDEX_ATTR}="${segmentIndex}"]`,
                );
                if (host) {
                    // A closing error card (see renderMobileExecutionEventTimeline)
                    // is not a markdown block — re-rendering it here would clobber
                    // its icon + message structure with the raw markdown renderer.
                    // Mirror the guard in refreshMobileClosingNarrativeBlocks.
                    if (!host.classList.contains(MOBILE_CLOSING_ERROR_CARD_CLASS)) {
                        ctx.toolUi.renderTranscriptRichContent(host, next.content ?? '', { streaming });
                    }
                } else if (ctx.isClosingNarrativeSegmentSkipped(next, nextSegments, lastToolIndex, segmentIndex, conv)) {
                    // The segment has no DOM host because the closing-narrative
                    // dedup / error-suppression logic (see
                    // resolveMobileClosingNarrativeAction) deliberately skipped
                    // it — a duplicate of an earlier closing block, or identical
                    // to `msg.error` which the styled failure dialog already
                    // shows. A full row rebuild would re-skip it and produce
                    // byte-identical DOM, so returning false here would churn a
                    // brand-new process accordion on every streaming tick for no
                    // visible change. Keep patching in place instead.
                    continue;
                } else {
                    // Genuinely missing closing-narrative host: the first tick saw this
                    // segment empty (a `content_block_start` with `text: ''` flushed before
                    // its first delta), which reads as process text, so the append path
                    // skipped it. Refreshing the timeline never mounts it, so the final
                    // answer stayed invisible until the turn settled. Mount it now with
                    // the same append helper (dedup and error-card aware), in place.
                    if (!hasMobileExecutionEventTimeline(row)) {
                        return false;
                    }
                    ctx.appendStreamingAgentTextSegment(row, nextSegments.slice(0, segmentIndex + 1), conv);
                }
            }
            // Coalesce execution-timeline refresh with the final activity patch
            // for this SSE tick. Closing final-answer text lives outside the
            // timeline, so pure final-answer growth should not touch it.
            if (timelineNarrativeChanged) {
                ctx.queueExecutionTimelineRefresh(row, nextSegments);
            } else {
                ctx.skipExecutionTimelineRefresh(row);
            }
            return true;
        }
        // Upgrade path: if tools are present but no Codex-style timeline yet,
        // the caller (patchStreamingAgentToolSegments) will upgrade. Return
        // true to avoid patching legacy text blocks that will be removed.
        if (nextSegments.some(s => s.type === 'tool')) {
            return true;
        }
        const activityTimelineShown = !!row.querySelector(`[${TRANSCRIPT_ACTIVITY_TIMELINE_ATTR}]`);
        for (let segmentIndex = 0; segmentIndex < nextSegments.length; segmentIndex++) {
            const previous = prevSegments[segmentIndex];
            const next = nextSegments[segmentIndex];
            if (next.type !== 'text' || previous.type !== 'text') {
                continue;
            }
            if ((previous.content ?? '') === (next.content ?? '')) {
                continue;
            }
            const host = row.querySelector<HTMLElement>(
                `[${TRANSCRIPT_SEGMENT_INDEX_ATTR}="${segmentIndex}"]`,
            );
            if (!host) {
                if (!ctx.shouldRenderLobeTextSegment(nextSegments, segmentIndex, activityTimelineShown)) {
                    continue;
                }
                return false;
            }
            const streaming = row.classList.contains('theia-mod-streaming');
            ctx.toolUi.renderTranscriptRichContent(host, next.content ?? '', { streaming });
        }
        return true;
}

export function patchStreamingAgentToolSegmentsExtracted(ctx: MobileProjectsTranscriptMessagesArtifactsUiContext, row: HTMLElement,
        prevSegments: readonly QaapAgentMessageSegmentDTO[],
        nextSegments: readonly QaapAgentMessageSegmentDTO[],
        conv?: QaapAgentConversationDTO,): boolean {
        // Codex-style execution event timeline: rebuild in place.
        const segmentsBody = row.querySelector<HTMLElement>('.theia-mobile-agent-transcript-segments');
        if (segmentsBody && hasMobileExecutionEventTimeline(row)) {
            if (ctx.didExecutionToolSegmentsChange(prevSegments, nextSegments)) {
                ctx.queueExecutionTimelineRefresh(row, nextSegments);
            }
            // Sync the process accordion label/state while streaming.
            ctx.syncRowProcessAccordion(row, nextSegments, conv, true);
            return true;
        }
        // Upgrade path: row has tools but no Codex-style timeline yet.
        if (segmentsBody && nextSegments.some(s => s.type === 'tool')) {
            ctx.upgradeToMobileExecutionEventTimeline(row, nextSegments, { streaming: true, conv });
            return true;
        }

        for (let segmentIndex = 0; segmentIndex < nextSegments.length; segmentIndex++) {
            const previous = prevSegments[segmentIndex];
            const next = nextSegments[segmentIndex];
            if (next.type !== 'tool' || previous.type !== 'tool') {
                continue;
            }
            if (previous.toolUseId !== next.toolUseId || previous.name !== next.name) {
                return false;
            }
            const previousResult = previous.result ?? '';
            const incomingResult = next.result ?? '';
            const previousArgs = previous.args ?? '';
            const incomingArgs = next.args ?? '';
            const unchanged = previous.finished === next.finished
                && previousResult === incomingResult
                && previousArgs === incomingArgs;
            if (unchanged) {
                continue;
            }
            const pill = row.querySelector<HTMLDetailsElement>(
                `[${TRANSCRIPT_TOOL_USE_ID_ATTR}="${CSS.escape(next.toolUseId)}"]`,
            );
            if (!pill) {
                return false;
            }
            ctx.patchTranscriptToolPill(pill, previous, next, conv);
            const group = pill.closest('.theia-mobile-agent-tool-group');
            if (group instanceof HTMLElement) {
                const items = transcriptToolGroupItems.get(group);
                if (items) {
                    const idx = items.findIndex(item => item.toolUseId === next.toolUseId);
                    if (idx >= 0) {
                        items[idx] = next;
                    }
                }
                ctx.refreshTranscriptToolGroupSummary(group);
            }
        }
        return true;
}

/** Minimum gap between silent stall resyncs, so a long quiet phase polls instead of hammering. */
const TRANSCRIPT_STALL_RESYNC_INTERVAL_MS = 30_000;
let lastTranscriptStallResyncAt = 0;

export function resolveTranscriptStreamHealthExtracted(ctx: MobileProjectsTranscriptMessagesArtifactsUiContext, conv?: QaapAgentConversationDTO) {
        const streaming = !!conv && resolveTranscriptEffectiveStatus(conv) === 'streaming';
        const segments = conv ? resolveTranscriptStreamingAgentSegments(conv) : [];
        const health = resolveTranscriptStreamHealth({
            streaming,
            lastProgressAtMs: ctx.host.transcriptLastStreamProgressAt,
            turnStartedAtMs: conv ? resolveTranscriptTurnStartMs(conv.messages) : undefined,
            lastTransportEventAtMs: ctx.host.transcriptLastTransportEventAt,
            segments,
            verifying: streaming && conv?.turnPhase?.kind === 'verifying',
            awaitingUserDecision: streaming && isTurnUserDecisionPending(),
            postPending: !!conv && isTranscriptSendPostPending(conv.id),
        });
        // Silent self-heal: a stalled stream is often a missed push while the backend kept going
        // (the timeout card's manual Retry "fixed" exactly that by refetching). Refetch quietly,
        // at most every 30s, before the user ever sees a timeout.
        const now = Date.now();
        const liveUi = ctx.host.transcriptLiveUi as Partial<typeof ctx.host.transcriptLiveUi> | undefined;
        if ((health.stalled || health.timedOut) && typeof liveUi?.refreshOpenTranscriptConversation === 'function'
            && now - lastTranscriptStallResyncAt >= TRANSCRIPT_STALL_RESYNC_INTERVAL_MS) {
            lastTranscriptStallResyncAt = now;
            liveUi.refreshOpenTranscriptConversation({ forcePoll: true }).catch(() => undefined);
        }
        return health;
}

export function resolveTranscriptStreamVisualIdleExtracted(ctx: MobileProjectsTranscriptMessagesArtifactsUiContext, segments: readonly QaapAgentMessageSegmentDTO[],
        streaming: boolean,): boolean {
        return isTranscriptComposerVisualIdle(
            segments,
            streaming,
            ctx.host.transcriptLastStreamProgressAt,
        );
}

export function resolveTranscriptStreamStallLabelExtracted(ctx: MobileProjectsTranscriptMessagesArtifactsUiContext): string {
        return nls.localize(
            'qaap/mobileProjects/transcriptStreamStalled',
            'Taking longer than expected',
        );
}

export function resolveTranscriptActivityItemsForDisplayExtracted(ctx: MobileProjectsTranscriptMessagesArtifactsUiContext, segments: readonly QaapAgentMessageSegmentDTO[],
        options?: {
            readonly stalled?: boolean;
            readonly timedOut?: boolean;
            readonly includeThinkingSteps?: boolean;
            readonly row?: HTMLElement;
            readonly conv?: QaapAgentConversationDTO;
            readonly streaming?: boolean;
        },): readonly TranscriptActivityTimelineItem[] {
        const rowContext = ctx.resolveTranscriptActivityRowContext(
            options?.row,
            segments,
            options?.conv,
            { stalled: options?.stalled, streaming: options?.streaming },
        );
        const segmentItems = ctx.resolversUi.resolveTranscriptActivityItems(
            [...segments],
            options?.includeThinkingSteps ?? true,
            {
                stalled: options?.stalled,
                streaming: rowContext.navigationOptions.streaming,
                pendingToolUseIds: rowContext.navigationOptions.pendingToolUseIds,
                messageCancelled: rowContext.navigationOptions.messageCancelled,
                resolveStepDurationMs: rowContext.resolveDurationMs,
                resolveStepTimestamp: rowContext.resolveTimestamp,
            },
        );
        const lifecycleItems = resolveTranscriptLifecycleActivityItems(rowContext.message?.traceEvents);
        const conv = options?.conv;
        const hasPreviewFailureTrace = rowContext.message?.traceEvents?.some(event => event.type === 'error' && !isQaapClosingReportTraceEvent(event) && !isQaapNoticeTraceEvent(event)) ?? false;
        const bootstrapDiagnosticItems = conv
            && !hasPreviewFailureTrace
            && (conversationRequestsDevPreview(conv) || conv.status === 'failed')
            && ctx.host.projectBootstrap
            ? resolveTranscriptBootstrapDiagnosticActivityItems(
                toTranscriptPreviewBootstrapSnapshot(ctx.host.projectBootstrap.getStateSnapshot()),
            )
            : [];
        const items = annotateTranscriptActivityNestMetadata(
            groupTranscriptActivityNavigationItems([...segmentItems, ...lifecycleItems, ...bootstrapDiagnosticItems]),
            segments,
        );
        const annotatedItems = annotateTranscriptActivityCheckpointIds(items, options?.conv);
        if (!options?.stalled || annotatedItems.length === 0) {
            return annotatedItems;
        }
        const activeIndex = annotatedItems.findIndex(item => isTranscriptActivityLiveState(item.state));
        if (activeIndex < 0) {
            return annotatedItems;
        }
        const stallLabel = ctx.resolveTranscriptStreamStallLabel();
        return annotatedItems.map((item, index) => index === activeIndex
            ? { ...item, state: 'warning', label: stallLabel }
            : item);
}

export function resolveTranscriptActivityRowContextExtracted(ctx: MobileProjectsTranscriptMessagesArtifactsUiContext, row: HTMLElement | undefined,
        segments: readonly QaapAgentMessageSegmentDTO[],
        conv?: QaapAgentConversationDTO,
        options?: { readonly stalled?: boolean; readonly streaming?: boolean },): {
        readonly navigationOptions: TranscriptActivityNavigationOptions;
        readonly message: QaapAgentMessageDTO | undefined;
        readonly resolveDurationMs: (
            segmentIndex: number,
            segment: QaapAgentMessageSegmentDTO,
        ) => number | undefined;
        readonly resolveTimestamp: (
            segmentIndex: number,
            segment: QaapAgentMessageSegmentDTO,
        ) => number | undefined;
    } {
        return resolveTranscriptActivityRowContextHelper(row, segments, conv, options, {
            activityTiming: ctx.activityTiming,
            resolvePendingTranscriptToolUseIds: (c, s) => ctx.resolvePendingTranscriptToolUseIds(c, s),
        });
}

export function resolvePendingTranscriptToolUseIdsExtracted(ctx: MobileProjectsTranscriptMessagesArtifactsUiContext, conv: QaapAgentConversationDTO | undefined,
        segments: readonly QaapAgentMessageSegmentDTO[],): ReadonlySet<string> | undefined {
        if (!conv || !conversationUsesInteractiveApprovals(conv)) {
            return undefined;
        }
        const pending = new Set<string>();
        for (const segment of segments) {
            if (segment.type === 'tool'
                && !segment.finished
                && ctx.host.transcriptLiveUi.hasPendingTranscriptToolApproval(conv.id, segment.toolUseId)) {
                pending.add(segment.toolUseId);
            }
        }
        return pending.size > 0 ? pending : undefined;
}

/** One stall-watch ticker per artifacts UI, shared by every streaming row it renders. */
interface TranscriptStreamStallWatch {
    readonly view: Window & typeof globalThis;
    readonly timer: number;
    /** Watched row → conversation it was rendered for (`undefined` when unknown). */
    readonly rows: Map<HTMLElement, string | undefined>;
}

const TRANSCRIPT_STREAM_STALL_TICK_MS = 1000;
const transcriptStreamStallWatches = new WeakMap<MobileProjectsTranscriptMessagesArtifactsUiContext, TranscriptStreamStallWatch>();
const transcriptFirstOutputAutoRetries = new WeakMap<MobileProjectsTranscriptMessagesArtifactsUiContext, string>();

export function ensureTranscriptStreamStallWatchExtracted(ctx: MobileProjectsTranscriptMessagesArtifactsUiContext, row: HTMLElement): void {
        // Bind to the row's own document view rather than the global `window`: the global jsdom
        // window is torn down between specs, so global timer lookups would throw post-teardown.
        const view = row.ownerDocument?.defaultView as (Window & typeof globalThis) | null | undefined;
        if (!view) {
            return;
        }
        let watch = transcriptStreamStallWatches.get(ctx);
        if (watch?.rows.has(row)) {
            return;
        }
        if (watch && watch.view !== view) {
            stopTranscriptStreamStallWatchExtracted(ctx);
            watch = undefined;
        }
        if (!watch) {
            const rows = new Map<HTMLElement, string | undefined>();
            const timer = view.setInterval(() => tickTranscriptStreamStallWatch(ctx), TRANSCRIPT_STREAM_STALL_TICK_MS);
            watch = { view, timer, rows };
            transcriptStreamStallWatches.set(ctx, watch);
        }
        watch.rows.set(row, ctx.host.transcriptLastConv?.id);
        row.dataset.transcriptStallWatch = '1';
}

/** Stops the UI's stall ticker and forgets every watched row (dispose / teardown). */
export function stopTranscriptStreamStallWatchExtracted(ctx: MobileProjectsTranscriptMessagesArtifactsUiContext): void {
        const watch = transcriptStreamStallWatches.get(ctx);
        if (!watch) {
            return;
        }
        transcriptStreamStallWatches.delete(ctx);
        watch.view.clearInterval(watch.timer);
        for (const row of watch.rows.keys()) {
            row.removeAttribute('data-transcript-stall-watch');
        }
        watch.rows.clear();
}

function tickTranscriptStreamStallWatch(ctx: MobileProjectsTranscriptMessagesArtifactsUiContext): void {
        const watch = transcriptStreamStallWatches.get(ctx);
        if (!watch) {
            return;
        }
        // DOM globals gone (jsdom torn down under a pending timer): nothing left to update.
        if (typeof HTMLElement === 'undefined') {
            stopTranscriptStreamStallWatchExtracted(ctx);
            return;
        }
        const conv = ctx.host.transcriptLastConv;
        for (const [row, conversationId] of watch.rows) {
            const detached = !row.isConnected;
            const otherConversation = conversationId !== undefined && conv?.id !== conversationId;
            const finished = !row.classList.contains('theia-mod-streaming');
            if (detached || otherConversation || finished) {
                watch.rows.delete(row);
                row.removeAttribute('data-transcript-stall-watch');
                if (finished && !detached) {
                    row.classList.remove('theia-mod-stream-stalled');
                }
            }
        }
        if (watch.rows.size === 0) {
            stopTranscriptStreamStallWatchExtracted(ctx);
            return;
        }
        if (!isTranscriptDocumentVisible() || !conv || conv.status !== 'streaming') {
            return;
        }
        void maybeAutoRetryTranscriptFirstOutput(ctx, conv);
        for (const row of watch.rows.keys()) {
            ctx.syncTranscriptStreamStallChrome(row, conv);
        }
}

async function maybeAutoRetryTranscriptFirstOutput(
    ctx: MobileProjectsTranscriptMessagesArtifactsUiContext,
    conv: QaapAgentConversationDTO,
): Promise<void> {
    const lastUserMessage = [...conv.messages].reverse().find(message => message.role === 'user');
    if (!lastUserMessage?.id || typeof ctx.host.retryOpenTranscriptStream !== 'function') {
        return;
    }
    const health = ctx.resolveTranscriptStreamHealth(conv);
    if (!shouldAutoRetryTranscriptFirstOutput({
        streaming: conv.status === 'streaming',
        awaitingFirstOutput: health.awaitingFirstOutput,
        idleMs: health.idleMs,
        timedOut: health.timedOut,
        retryAttempt: lastUserMessage.retryAttempt,
    })) {
        return;
    }
    const key = `${conv.id}:${lastUserMessage.id}`;
    if (transcriptFirstOutputAutoRetries.get(ctx) === key) {
        return;
    }
    // Record before invoking the callback: it may synchronously render and tick again while its
    // forced retry waits for the current agent process to exit.
    transcriptFirstOutputAutoRetries.set(ctx, key);
    const liveUi = ctx.host.transcriptLiveUi;
    try {
        // An apparently empty stream can be a missed SSE update. Poll before stopping/restarting
        // the run so work already produced by the backend is not discarded.
        await liveUi?.refreshOpenTranscriptConversation({ forcePoll: true });
    } catch {
        // A failed read must not permanently suppress the one bounded retry.
    }
    const latest = ctx.host.transcriptLastConv;
    const latestUserMessage = latest && [...latest.messages].reverse().find(message => message.role === 'user');
    if (!latest || latest.id !== conv.id || latest.status !== 'streaming' || latestUserMessage?.id !== lastUserMessage.id) {
        return;
    }
    const latestHealth = ctx.resolveTranscriptStreamHealth(latest);
    if (!shouldAutoRetryTranscriptFirstOutput({
        streaming: latest.status === 'streaming',
        awaitingFirstOutput: latestHealth.awaitingFirstOutput,
        idleMs: latestHealth.idleMs,
        timedOut: latestHealth.timedOut,
        retryAttempt: latestUserMessage.retryAttempt,
    })) {
        return;
    }
    await Promise.resolve(ctx.host.retryOpenTranscriptStream()).catch(() => undefined);
}

export function syncTranscriptStreamStallChromeExtracted(ctx: MobileProjectsTranscriptMessagesArtifactsUiContext, row: HTMLElement, conv: QaapAgentConversationDTO): void {
        syncTranscriptStreamStallChromeHelper(row, conv, {
            resolveTranscriptStreamHealth: c => ctx.resolveTranscriptStreamHealth(c),
            syncTranscriptStreamTimeoutBanner: (s, t, c, cv) => ctx.syncTranscriptStreamTimeoutBanner(s, t, c, cv),
            resolveTranscriptActivityItemsForDisplay: (s, o) => ctx.resolveTranscriptActivityItemsForDisplay(s, o),
            resolveTranscriptRowSegments: (c, r) => ctx.resolveTranscriptRowSegments(c, r),
            syncTranscriptActivityTimelineElement: (t, i, o) => ctx.syncTranscriptActivityTimelineElement(t, i, o),
            syncTranscriptStreamingActivityLine: (l, c, s, t) => ctx.syncTranscriptStreamingActivityLine(l, c, s, t),
        });
}

export function syncTranscriptStreamTimeoutBannerExtracted(ctx: MobileProjectsTranscriptMessagesArtifactsUiContext, segmentsBody: ParentNode,
        timedOut: boolean,
        cause?: TranscriptStreamTimeoutCause,
        conv?: QaapAgentConversationDTO,): void {
        syncTranscriptStreamTimeoutBannerHelper(segmentsBody, timedOut, cause, conv, {
            createTranscriptStreamTimeoutBanner: c => ctx.createTranscriptStreamTimeoutBanner(c),
            refreshTranscriptExecutionChrome: () => ctx.host.transcriptHeaderUi.refreshTranscriptExecutionChrome(),
            resolveTranscriptStreamTimeoutDetail: c => ctx.resolveTranscriptStreamTimeoutDetail(c),
        });
}

export function resolveTranscriptStreamTimeoutDetailExtracted(ctx: MobileProjectsTranscriptMessagesArtifactsUiContext, cause?: TranscriptStreamTimeoutCause,): string | undefined {
        return resolveTranscriptStreamTimeoutDetailHelper(cause);
}

