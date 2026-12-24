import type { MobileProjectsTranscriptMessagesArtifactsUiContext } from './mobile-projects-transcript-messages-artifacts-ui-context';
import { createMobileDiffHunkReviewHttpServices } from '@theia/qaap-diff-review/lib/browser/mobile-diff-summary-hunk-review';
import { resolveAgentMessageTiming } from '@theia/qaap-shared-core/lib/common/qaap-transcript-turn-status';
import { resolveTurnCheckpoint, type QaapTurnFileSummary } from '@theia/qaap-shared-core/lib/common/qaap-turn-diff-stats';
import { resolveTranscriptDiscardChangesHandler } from './mobile-projects-transcript-messages-artifacts-ui-render';
import { syncTranscriptDelegationTurnCardForSegments } from './qaap-transcript-delegation-ui';
import { isTranscriptUndoCopyMissing, resolveTranscriptTurnRetryAttempt } from '../common/qaap-transcript-turn-recovery';
// Extracted from mobile-projects-transcript-messages-artifacts-ui.ts

import { nls } from '@theia/core/lib/common/nls';
import { localizeAgentFailureShortReason } from '@theia/qaap-shared-core/lib/common/qaap-agent-failure-message';
import { findQaapClosingReport } from '@theia/qaap-shared-core/lib/common/qaap-transcript-trace-model';
import { createMobileTurnResultFooterElement } from './mobile-turn-result-footer';
import { parseMobileTurnClosingReport } from './mobile-turn-closing-report';
import { QAAP_AGENT_CONVERSATION_API_PATH, type QaapAgentConversationDTO, type QaapAgentConversationSummaryDTO, type QaapAgentMessageDTO, type QaapAgentMessageSegmentDTO, conversationToSummary } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { hasTranscriptActivityStats, resolveTranscriptActivityStats, resolveTranscriptThinkingContent } from '../common/qaap-agent-transcript-segments';
import { resolveLastUserPromptChars, shouldShowTranscriptThoughtBrief } from '../common/qaap-transcript-stream-status';
import type { TranscriptActivityNavigationItem } from '../common/qaap-transcript-activity-navigation';
import { TRANSCRIPT_ACTIVITY_TIMELINE_ATTR, TRANSCRIPT_SEGMENT_INDEX_ATTR, TRANSCRIPT_THOUGHT_BRIEF_ATTR } from '@theia/qaap-transcript-overlay/lib/common/qaap-transcript-incremental-update';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import { MobileSnackbar } from '@theia/qaap-mobile-shell/lib/browser/mobile-snackbar';
import {
    buildMobileExecutionEvents,
    createMobileDiffSummaryElement,
    createMobileLineDiffSummaryElement,
    findMobileProcessAccordion,
    hasMobileExecutionEventTimeline,
    MOBILE_CLOSING_ERROR_CARD_CLASS,
    refreshMobileExecutionEventTimeline,
    resolveMobileActivityVerb,
    syncMobileProcessAccordionState,
    syncTranscriptStandaloneTurnProvenance,
} from './qaap-execution-event-timeline';
import { ensureSlowTurnHint } from './qaap-slow-turn-hint';
import { isTranscriptDelegationWaiting } from '../common/qaap-transcript-delegation-core';
import {
    resolveTranscriptChatHostFromNode,
} from '../common/qaap-transcript-live-status';
import {
    buildTranscriptExecutionTimelineItems,
} from './mobile-projects-transcript-timeline-utils';
import {
    resolveLobeVisibleTextSegmentIndexes as resolveLobeVisibleTextSegmentIndexesHelper,
    enrichChangedFilesWithComposerGitStats as enrichChangedFilesWithComposerGitStatsHelper,
    type TranscriptChangedFileEntry,
} from './mobile-projects-transcript-messages-artifacts-helpers';
import {
    bindTranscriptActivityListActions as bindTranscriptActivityListActionsHelper,
    isAgentMessageFailed,
} from './mobile-projects-transcript-messages-artifacts-helpers';

export function syncRowProcessAccordionExtracted(ctx: MobileProjectsTranscriptMessagesArtifactsUiContext, row: HTMLElement,
        segments: readonly QaapAgentMessageSegmentDTO[],
        conv: QaapAgentConversationDTO | undefined,
        streaming: boolean,): void {
        const accordion = findMobileProcessAccordion(row);
        if (!accordion) {
            return;
        }
        // `row` represents one specific agent message, not necessarily the
        // conversation's last one -- resolve it via the row's message-id
        // attribute so a historical (already-settled) turn's accordion isn't
        // mislabeled as cancelled just because a later turn ended up
        // cancelled.
        const message = ctx.resolveTranscriptRowAgentMessage(row, conv);
        const { isWorking, elapsedMs, turnStartMs } = resolveAgentMessageTiming(conv, message);
        const activityVerb = isWorking ? resolveMobileActivityVerb(buildMobileExecutionEvents(segments).events) : undefined;
        const provenance = ctx.resolveTurnProvenance(conv, message);
        const segmentsBody = row.querySelector<HTMLElement>('.theia-mobile-agent-transcript-segments');
        if (segmentsBody) {
            syncTranscriptStandaloneTurnProvenance(segmentsBody, provenance.turnAgentId, provenance.turnAgentModel, provenance.fallback);
        }
        syncMobileProcessAccordionState(accordion, {
            isWorking,
            isError: isAgentMessageFailed(conv, message),
            isCancelled: ctx.isAgentMessageCancelled(message),
            elapsedMs,
            turnStartMs,
            failureReason: localizeAgentFailureShortReason(message?.error),
            activityVerb,
            onStopRun: ctx.resolveRunStopHandler(conv, message, isWorking),
            onDiscardChanges: resolveTranscriptDiscardChangesHandler(ctx, conv, message),
            retryAttempt: resolveTranscriptTurnRetryAttempt(conv, message?.id),
            undoCopyMissing: isTranscriptUndoCopyMissing(conv, message?.id),
            // Only the finalize path calls with streaming=false, and it does so
            // AFTER appending the closing narrative + diff summary — that is
            // the one moment auto-collapse is allowed. Streaming syncs must
            // never collapse, even if the working flag flickers between tools.
            settled: !isWorking,
        });
        // Re-ensure the slow-turn hint on every sync (runs on every streaming
        // tick): this is what lets the hint survive `accordion` being wholly
        // replaced by a full timeline rebuild mid-stream, and what removes it
        // promptly once the turn settles.
        ensureSlowTurnHint(accordion, {
            // The model is not slow while it waits for its subagents: the card below says how they go.
            isWorking: isWorking && !isTranscriptDelegationWaiting(segments),
            turnStartMs,
            onStopTurn: ctx.resolveRunStopHandler(conv, message, isWorking) ?? (() => ctx.host.cancelOpenTranscriptStream?.()),
        });
        // The helpers card of this message goes right after the accordion, so it appears as soon as a
        // delegation tool returns. Runs last, after the accordion work; a turn without delegation does no DOM work.
        if (segmentsBody) {
            syncTranscriptDelegationTurnCardForSegments(segmentsBody, segments, conv, ctx.host);
        }
}

export function upgradeToMobileExecutionEventTimelineExtracted(ctx: MobileProjectsTranscriptMessagesArtifactsUiContext, row: HTMLElement,
        segments: readonly QaapAgentMessageSegmentDTO[],
        options: { readonly streaming: boolean; readonly conv?: QaapAgentConversationDTO },): void {
        const segmentsBody = row.querySelector<HTMLElement>('.theia-mobile-agent-transcript-segments');
        if (!segmentsBody) {
            return;
        }
        // Remove legacy elements: thought brief, activity timeline, artifacts,
        // and all text blocks (process-prose text blocks will be re-rendered
        // as narrative inside the timeline; closing-narrative text blocks will
        // be re-rendered after the timeline). Keep the standalone turn-provenance
        // badge — it stays ABOVE the accordion after upgrade (same visual slot
        // as before tools arrived); renderMobileExecutionEventTimeline re-syncs it.
        segmentsBody.querySelectorAll(
            `[${TRANSCRIPT_THOUGHT_BRIEF_ATTR}], [${TRANSCRIPT_ACTIVITY_TIMELINE_ATTR}], ` +
            `.theia-mobile-agent-transcript-artifacts, [${TRANSCRIPT_SEGMENT_INDEX_ATTR}]`,
        ).forEach(el => el.remove());
        // Remove any leftover trace status / live footer (re-added by the helper if streaming)
        segmentsBody.querySelector('.theia-mobile-agent-trace-status')?.remove();
        ctx.removeTranscriptLiveStatusWithOrb(segmentsBody);
        // Render the Codex-style timeline + closing narrative + diff summary.
        // Neither `error` nor the specific message are part of `options` here
        // (callers only have `conv`) — resolve the message `row` represents
        // (via its message-id attribute) so the same duplicate-error
        // suppression AND cancellation state that a fresh render would use
        // apply on this upgrade path too, instead of whichever agent message
        // happens to be last in the conversation.
        const message = ctx.resolveTranscriptRowAgentMessage(row, options.conv);
        ctx.renderMobileExecutionEventTimeline(segmentsBody, segments, {
            ...options,
            error: message?.error,
            message,
        });
}

export function resolveLobeVisibleTextSegmentIndexesExtracted(ctx: MobileProjectsTranscriptMessagesArtifactsUiContext, segments: readonly QaapAgentMessageSegmentDTO[],
        activityTimelineShown: boolean,): ReadonlySet<number> {
        return resolveLobeVisibleTextSegmentIndexesHelper(segments, activityTimelineShown, content => ctx.isLobeWorkflowProcessText(content));
}

export function shouldRenderLobeTextSegmentExtracted(ctx: MobileProjectsTranscriptMessagesArtifactsUiContext, segments: readonly QaapAgentMessageSegmentDTO[],
        segmentIndex: number,
        activityTimelineShown: boolean,): boolean {
        return ctx.resolveLobeVisibleTextSegmentIndexes(segments, activityTimelineShown).has(segmentIndex);
}

export function refreshMobileClosingNarrativeBlocksExtracted(ctx: MobileProjectsTranscriptMessagesArtifactsUiContext, segmentsBody: HTMLElement,
        segments: readonly QaapAgentMessageSegmentDTO[],): void {
        const lastToolIndex = segments.reduce(
            (last, segment, index) => segment.type === 'tool' ? index : last,
            -1,
        );
        for (let segmentIndex = lastToolIndex + 1; segmentIndex < segments.length; segmentIndex++) {
            const segment = segments[segmentIndex];
            if (segment.type !== 'text') {
                continue;
            }
            const text = segment.content?.trim() ?? '';
            if (!text) {
                continue;
            }
            if (ctx.isLobeWorkflowProcessText(segment.content)) {
                continue;
            }
            const host = segmentsBody.querySelector<HTMLElement>(
                `[${TRANSCRIPT_SEGMENT_INDEX_ATTR}="${segmentIndex}"]`,
            );
            // Closing error cards (see renderMobileExecutionEventTimeline) are
            // not markdown blocks — refreshing one here would clobber its
            // icon + message structure with the raw markdown renderer.
            if (host && !host.classList.contains(MOBILE_CLOSING_ERROR_CARD_CLASS)) {
                ctx.toolUi.renderTranscriptRichContent(host, segment.content ?? '', { streaming: false });
            }
        }
}

export function enrichChangedFilesWithComposerGitStatsExtracted<T extends TranscriptChangedFileEntry>(
    ctx: MobileProjectsTranscriptMessagesArtifactsUiContext,
    files: ReadonlyArray<T>,
): T[] {
        const summaryId = ctx.host.transcriptComposerSummary?.id;
        const gitFiles = summaryId
            ? ctx.host.transcriptStickyComposerUi.peekComposerGitChangedFiles(summaryId)
            : undefined;
        return enrichChangedFilesWithComposerGitStatsHelper(files, gitFiles);
}

/**
 * Closes the Files Changed card with the turn-result footer (verdict, preview, next step) once the turn
 * succeeded. Blocked and failed turns keep their own rows, so they get no footer.
 */
function appendTurnResultFooter(
    ctx: MobileProjectsTranscriptMessagesArtifactsUiContext,
    card: HTMLElement,
    turn: { readonly conv?: QaapAgentConversationDTO; readonly message?: QaapAgentMessageDTO } | undefined,
): void {
    const conv = turn?.conv;
    if (!conv) {
        return;
    }
    const report = findQaapClosingReport(turn?.message ?? ctx.resolveLastAgentMessage(conv));
    const parsed = report ? parseMobileTurnClosingReport(report) : undefined;
    if (parsed?.tone === 'blocked' || parsed?.tone === 'failed') {
        return;
    }
    // Only the verdict: preview, review, commit and Create PR are the pills above the composer.
    const footer = createMobileTurnResultFooterElement(parsed
        ? { tone: parsed.tone, title: parsed.title, details: parsed.details, reviewRejected: parsed.reviewRejected }
        : undefined);
    if (footer) {
        card.append(footer);
    }
}

// Only old snapshots need this request. Share it across transcript refreshes and keep the cache bounded.
const historicalFiles = new Map<string, Promise<QaapTurnFileSummary | undefined>>();

function loadHistoricalFiles(card: HTMLElement, conversationId: string, checkpointId: string, apply: (files: QaapTurnFileSummary) => void): void {
    if (typeof IntersectionObserver === 'undefined') {
        return;
    }
    const observer = new IntersectionObserver(entries => {
        if (!entries.some(entry => entry.isIntersecting)) {
            return;
        }
        observer.disconnect();
        const url = `${QAAP_AGENT_CONVERSATION_API_PATH}/${encodeURIComponent(conversationId)}/checkpoints/${encodeURIComponent(checkpointId)}/files`;
        let request = historicalFiles.get(url);
        if (!request) {
            request = fetch(url, { credentials: 'include' })
                .then(async response => response.ok ? await response.json() as QaapTurnFileSummary : undefined)
                .catch(() => undefined);
            if (historicalFiles.size >= 64) {
                historicalFiles.delete(historicalFiles.keys().next().value!);
            }
            historicalFiles.set(url, request);
        }
        void request.then(summary => {
            if (card.isConnected && summary?.files?.length) {
                apply(summary);
            }
        });
    });
    observer.observe(card);
}

export function appendMobileDiffSummaryExtracted(ctx: MobileProjectsTranscriptMessagesArtifactsUiContext, segmentsBody: HTMLElement,
        segments: readonly QaapAgentMessageSegmentDTO[],
        turn?: { readonly conv?: QaapAgentConversationDTO; readonly message?: QaapAgentMessageDTO },): void {
        // Remove every existing diff summary or live footer so re-calling this is idempotent
        // (both the per-turn line summary and the file list use `.theia-mobile-diff-summary`).
        segmentsBody.querySelectorAll('.theia-mobile-diff-summary').forEach(node => node.remove());
        ctx.removeTranscriptLiveStatusWithOrb(segmentsBody);
        const mutableSegments = [...segments];
        // The turn's own totals, from the checkpoint the backend wrote when this turn settled.
        const checkpoint = turn?.conv && turn.message ? resolveTurnCheckpoint(turn.conv, turn.message.id) : undefined;
        const turnStats = checkpoint ? { added: checkpoint.added ?? 0, removed: checkpoint.removed ?? 0 } : undefined;
        const changedFiles = ctx.enrichChangedFilesWithComposerGitStats(
            ctx.resolversUi.resolveTranscriptChangedFiles(mutableSegments),
        );
        const openReview = (): void => {
            const project = ctx.host.transcriptComposerProject;
            const convSummary = ctx.host.transcriptComposerSummary;
            if (project && convSummary) {
                ctx.host.executionSurfaceTabsUi.selectTranscriptTab('review', project, convSummary);
            }
        };
        const renderFiles = (snapshot?: QaapTurnFileSummary): HTMLElement => {
            const files = snapshot ? snapshot.files.map(file => ({
                name: file.path.split('/').pop() ?? file.path,
                path: file.path,
                type: file.status === 'A' ? 'add' : file.status === 'D' ? 'delete' : 'modify',
                added: file.added,
                removed: file.removed,
            })) : changedFiles.map(file => ({
                name: file.path.split('/').pop() ?? file.path,
                path: file.path,
                reviewPath: file.fullPath,
                type: file.kind === 'created' ? 'add' : 'modify',
                added: file.added,
                removed: file.removed,
            }));
            const headerStats = turnStats && (turnStats.added > 0 || turnStats.removed > 0)
                && ((snapshot && snapshot.total > files.length)
                    || files.reduce((total, file) => total + (file.added ?? 0), 0) !== turnStats.added
                    || files.reduce((total, file) => total + (file.removed ?? 0), 0) !== turnStats.removed)
                ? turnStats : undefined;
            const diffSummary = createMobileDiffSummaryElement(
                snapshot?.total ?? files.length,
                files.filter(file => file.type === 'add').length,
                files.filter(file => file.type === 'modify').length,
                files.filter(file => file.type === 'delete').length,
                files,
                openReview,
                {
                    headerStats,
                    // Expand a file to Keep / Reject each hunk right here, against the conversation's repository.
                    hunkReview: turn?.conv?.cwd
                        ? { scope: turn.conv.cwd, services: createMobileDiffHunkReviewHttpServices(turn.conv.cwd) }
                        : undefined,
                    // A file row opens that file's change in Changes (the Review button opens the whole list).
                    onOpenFile: ctx.host.openTranscriptReviewFile
                        ? filePath => {
                            void Promise.resolve(ctx.host.openTranscriptReviewFile?.(filePath)).catch(error => {
                                console.warn('[qaap-mobile-shell] Failed to open transcript review file:', error);
                            });
                        }
                        : undefined,
                },
            );
            appendTurnResultFooter(ctx, diffSummary, turn);
            return diffSummary;
        };
        if (checkpoint?.fileSummary?.files.length || changedFiles.length > 0) {
            segmentsBody.append(renderFiles(checkpoint?.fileSummary?.files.length ? checkpoint.fileSummary : undefined));
        } else {
            // No per-file change set — fall back to aggregate line stats
            // (parsed from diff hunks embedded in tool output). Use the
            // line-level summary builder so we render "+N / -N" without
            // claiming a misleading file count.
            const diffStats = turnStats ?? ctx.resolversUi.resolveTranscriptDiffStats(mutableSegments);
            if (diffStats && (diffStats.added > 0 || diffStats.removed > 0)) {
                const diffSummary = createMobileLineDiffSummaryElement(diffStats.added, diffStats.removed, openReview);
                appendTurnResultFooter(ctx, diffSummary, turn);
                segmentsBody.append(diffSummary);
                if (turn?.conv && checkpoint && !checkpoint.fileSummary && turn.conv.checkpoints?.some(
                    cp => cp.messageId === checkpoint.messageId && cp.kind === 'pre-turn',
                )) {
                    loadHistoricalFiles(diffSummary, turn.conv.id, checkpoint.id, summary => diffSummary.replaceWith(renderFiles(summary)));
                }
            }
        }
}

export function finalizeStreamingAgentTraceExtracted(ctx: MobileProjectsTranscriptMessagesArtifactsUiContext, row: HTMLElement,
        segments: readonly QaapAgentMessageSegmentDTO[],
        conv: QaapAgentConversationDTO,): void {
        const segmentsBody = row.querySelector<HTMLElement>('.theia-mobile-agent-transcript-segments');
        if (!segmentsBody) {
            return;
        }
        // Codex-style execution event timeline: rebuild as a finalized (non-streaming) timeline.
        if (hasMobileExecutionEventTimeline(row)) {
            const hasTools = segments.some(s => s.type === 'tool');
            if (hasTools) {
                refreshMobileExecutionEventTimeline(segmentsBody, segments);
            }
            // Re-render closing narrative text blocks with final content as a
            // safety net — if the last streaming patch didn't apply (e.g. a
            // race between the final SSE frame and settle), the blocks could
            // have stale content. This ensures the final answer is complete.
            ctx.refreshMobileClosingNarrativeBlocks(segmentsBody, segments);
            // Mount Files Changed only once the backend has committed the final
            // response. Visual settle while status is still `streaming`/`settled`
            // must not show the card yet (agent still finalizing / VPS attached).
            if (ctx.shouldShowMobileDiffSummary(conv, false)) {
                ctx.appendMobileDiffSummary(segmentsBody, segments, { conv, message: ctx.resolveLastAgentMessage(conv) });
            } else {
                segmentsBody.querySelector('.theia-mobile-diff-summary')?.remove();
                ctx.removeTranscriptLiveStatusWithOrb(segmentsBody);
            }
            // Keep pinned status through finalize while the agent turn is still busy.
            if (ctx.shouldShowPinnedTranscriptLiveStatus(conv)) {
                ctx.ensurePinnedTranscriptLiveStatus(conv);
            } else {
                ctx.clearPinnedTranscriptStreamFooter(resolveTranscriptChatHostFromNode(segmentsBody));
            }
            // Sync the process accordion: collapse on success, stay open on error.
            ctx.syncRowProcessAccordion(row, segments, conv, false);
            row.classList.remove('theia-mod-stream-stalled');
            return;
        }
        // Upgrade path: if the row was never upgraded during streaming (e.g. it
        // was created during thinking and tools arrived but the streaming patch
        // didn't run), upgrade it now to the Codex-style timeline.
        if (segments.some(s => s.type === 'tool')) {
            ctx.upgradeToMobileExecutionEventTimeline(row, segments, { streaming: false, conv });
            row.classList.remove('theia-mod-stream-stalled');
            return;
        }
        const backendActive = ctx.isConversationWorking(conv, false);
        if (!shouldShowTranscriptThoughtBrief(segments, backendActive, {
            userPromptChars: resolveLastUserPromptChars(conv.messages),
            hasActivityStats: hasTranscriptActivityStats(resolveTranscriptActivityStats(segments)),
            thinkingContent: resolveTranscriptThinkingContent(segments),
        })) {
            segmentsBody.querySelector(`[${TRANSCRIPT_THOUGHT_BRIEF_ATTR}]`)?.remove();
        }
        const timeline = segmentsBody.querySelector<HTMLElement>(`[${TRANSCRIPT_ACTIVITY_TIMELINE_ATTR}]`);
        if (timeline) {
            timeline.removeAttribute('data-transcript-timeline-user-toggled');
            const items = buildTranscriptExecutionTimelineItems(ctx.resolveTranscriptActivityItemsForDisplay([...segments], { row, conv }));
            ctx.syncTranscriptActivityTimelineElement(timeline, items, {
                streaming: false,
                segments,
                expanded: false,
                conv,
                row,
            });
            segmentsBody.querySelectorAll('.theia-mobile-agent-tool-group, .theia-mobile-agent-tool-pill')
                .forEach(element => element.remove());
        }
        if (!timeline && !segmentsBody.querySelector('.theia-mobile-agent-tool-group, .theia-mobile-agent-tool-pill')) {
            const toolPills = ctx.createTranscriptToolPillsStrip([...segments], conv);
            if (toolPills) {
                let artifacts = segmentsBody.querySelector<HTMLElement>('.theia-mobile-agent-transcript-artifacts');
                if (!artifacts) {
                    artifacts = document.createElement('div');
                    artifacts.className = 'theia-mobile-agent-transcript-artifacts';
                    segmentsBody.append(artifacts);
                }
                artifacts.insertBefore(toolPills, artifacts.firstChild);
            }
        }
        row.classList.remove('theia-mod-stream-stalled');
}

export function handleTranscriptActivityNavigationExtracted(ctx: MobileProjectsTranscriptMessagesArtifactsUiContext, item: TranscriptActivityNavigationItem,
        ownerRow: HTMLElement,): void {
        if (item.navigate === 'file' && item.filePath) {
            ctx.toolUi.handleTranscriptFileOpen(item.filePath);
            return;
        }
        if (item.navigate === 'terminal') {
            const { project, summary } = ctx.resolveTranscriptActivityExecutionContext();
            if (project && summary) {
                ctx.host.executionSurfaceTabsUi.selectTranscriptTab('terminal', project, summary);
                return;
            }
            MobileSnackbar.show(
                nls.localize('qaap/mobileProjects/transcriptOpenTerminalUnavailable', 'Terminal is unavailable for this session'),
                { kind: 'warning', duration: 2200 },
            );
            return;
        }
        if (item.navigate === 'thought') {
            const segmentIndex = item.segmentIndex;
            const thinkingDetails = ownerRow.querySelector<HTMLDetailsElement>(
                segmentIndex !== undefined
                    ? `.theia-mobile-agent-activity-thinking[data-transcript-thinking-segment="${segmentIndex}"]`
                    : '.theia-mobile-agent-activity-thinking',
            );
            if (thinkingDetails) {
                thinkingDetails.open = true;
                thinkingDetails.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
                return;
            }
            const brief = ownerRow.querySelector('.theia-mobile-agent-thought-brief');
            if (brief instanceof HTMLDetailsElement) {
                brief.open = true;
                brief.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
            }
        }
}

export function resolveTranscriptActivityExecutionContextExtracted(ctx: MobileProjectsTranscriptMessagesArtifactsUiContext): {
        project: MobileProjectEntry | undefined;
        summary: QaapAgentConversationSummaryDTO | undefined;
    } {
        let summary = ctx.host.transcriptOpenSummary ?? ctx.host.transcriptComposerSummary;
        let project = ctx.host.transcriptOpenProject ?? ctx.host.transcriptComposerProject;
        if (!summary && ctx.host.transcriptLastConv) {
            summary = conversationToSummary(ctx.host.transcriptLastConv);
        }
        if (!summary && ctx.host.transcriptOpenSummaryId) {
            summary = ctx.host.conversations?.findSummaryById(ctx.host.transcriptOpenSummaryId);
        }
        if (!project && summary) {
            const summaryCwd = summary.cwd?.trim().toLowerCase();
            project = ctx.host.projects.find(entry => {
                const projectCwd = ctx.host.projectsService.getProjectCwd(entry)?.trim().toLowerCase();
                return !!summaryCwd && !!projectCwd && projectCwd === summaryCwd;
            });
        }
        if (!project) {
            project = ctx.host.projects.find(entry => entry.isCurrent) ?? ctx.host.projects[0];
        }
        return { project, summary };
}

export function attachTranscriptActivityItemActionExtracted(ctx: MobileProjectsTranscriptMessagesArtifactsUiContext, li: HTMLElement,
        item: TranscriptActivityNavigationItem,
        _ownerRow: HTMLElement,): void {
        li.removeAttribute('data-transcript-activity-action');
        li.removeAttribute('data-transcript-activity-file-path');
        li.removeAttribute('data-transcript-activity-segment-index');
        li.classList.remove('theia-mod-clickable');
        if (!item.navigate || item.thinkingContent || item.navigate === 'thought') {
            li.removeAttribute('role');
            li.removeAttribute('tabindex');
            li.removeAttribute('aria-label');
            return;
        }
        li.classList.add('theia-mod-clickable');
        li.dataset.transcriptActivityAction = item.navigate;
        if (item.filePath) {
            li.dataset.transcriptActivityFilePath = item.filePath;
        }
        if (item.segmentIndex !== undefined) {
            li.dataset.transcriptActivitySegmentIndex = String(item.segmentIndex);
        }
        if (!li.hasAttribute('tabindex')) {
            li.tabIndex = 0;
        }
        li.setAttribute('role', 'button');
        const hint = item.navigate === 'file'
            ? nls.localize('qaap/mobileProjects/transcriptOpenFileInFiles', 'Open in Files preview')
            : item.navigate === 'terminal'
                ? nls.localize('qaap/mobileProjects/transcriptOpenTerminal', 'Open terminal')
                : nls.localize('qaap/mobileProjects/transcriptOpenThought', 'Show reasoning');
        li.setAttribute('aria-label', `${item.label}. ${hint}`);
}

export function bindTranscriptActivityListActionsExtracted(ctx: MobileProjectsTranscriptMessagesArtifactsUiContext, list: HTMLElement, ownerRow: HTMLElement): void {
        bindTranscriptActivityListActionsHelper(list, ownerRow, {
            handleTranscriptActivityNavigation: (item, row) => ctx.handleTranscriptActivityNavigation(item, row),
            handleTranscriptFileOpen: filePath => ctx.toolUi.handleTranscriptFileOpen(filePath),
        });
}

