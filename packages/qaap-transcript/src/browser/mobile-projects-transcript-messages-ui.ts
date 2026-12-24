// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as markdownit from '@theia/core/shared/markdown-it';
import { ClipboardService } from '@theia/core/lib/browser/clipboard-service';
import { MessageService } from '@theia/core/lib/common/message-service';
import { Disposable } from '@theia/core/lib/common/disposable';
import { QaapLiveTaskDiff } from '@theia/qaap-shared-core/lib/common/qaap-live-task-diff';
import { resolveTurnCheckpoint } from '@theia/qaap-shared-core/lib/common/qaap-turn-diff-stats';
import {
    type QaapAgentConversationDTO,
    type QaapAgentConversationSummaryDTO,
    type QaapAgentMessageDTO,
    type QaapAgentMessageSegmentDTO,
    type QaapMessageDeliveryMode,
    type QaapPendingUserMessageDTO,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { MobileProjectsTranscriptUi } from '@theia/qaap-transcript-overlay/lib/browser/mobile-projects-transcript-ui';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import type { StickyComposerContextEntry } from '@theia/qaap-shared-core/lib/common/qaap-composer-context-entry';
import type { MobileProjectsConversations } from '@theia/qaap-shared-core/lib/browser/mobile-projects-conversations';
import type { MobileProjectsService } from '@theia/qaap-shared-core/lib/browser/mobile-projects-service';
import { MobileProjectsTranscriptMessagesArtifactsUi, type TranscriptActivityTimelineOptions } from './mobile-projects-transcript-messages-artifacts-ui';
import { MobileProjectsTranscriptMessagesContentUi } from './mobile-projects-transcript-messages-content-ui';
import { MobileProjectsTranscriptMessagesRenderUi } from './mobile-projects-transcript-messages-render-ui';
import { MobileProjectsTranscriptMessagesResolversUi } from './mobile-projects-transcript-messages-resolvers-ui';
import { MobileProjectsTranscriptMessagesToolUi } from './mobile-projects-transcript-messages-tool-ui';
import { MobileProjectsTranscriptMessagesUserUi } from './mobile-projects-transcript-messages-user-ui';
import { resolveAgentMessageSegments } from '@theia/qaap-shared-core/lib/common/qaap-transcript-trace-model';
import { withoutSideChatPreamble } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-side-chat';
import { WORKING_DETAIL_TRANSCRIPT_CLASS } from './qaap-sticky-composer-working-detail-transcript';
import type { MobileProjectsTranscriptHeaderUi } from './mobile-projects-transcript-header-ui';
import type { MobileProjectsTranscriptLiveUi } from './mobile-projects-transcript-live-ui';
import { syncOpenTranscriptBackgroundJobsRow } from './qaap-transcript-background-jobs-row';
import type { TranscriptExecutionSurfaceTabsApi, TranscriptProjectLabelsApi, TranscriptStickyComposerApi, TranscriptTurnResultApi } from './qaap-transcript-host-contracts';
import type { WorkHubTranscriptBridge } from '@theia/qaap-transcript-overlay/lib/browser/work-hub-transcript-bridge';

/** Panel surface consumed by transcript message rendering (keeps deps narrow vs. the full panel). */
export interface MobileProjectsTranscriptMessagesHost {
    /** Work Hub preview request (Run app's launcher): starts the project's preview when a link finds it down. */
    requestTranscriptPreview?(
        project: MobileProjectEntry,
        summary: QaapAgentConversationSummaryDTO,
        options?: { readonly revealPreviewTab?: boolean; readonly allowAgentFallback?: boolean; },
    ): Promise<void>;
    transcriptUi: MobileProjectsTranscriptUi;
    transcriptUserScrollPinDispose: Disposable;
    transcriptLastConv: QaapAgentConversationDTO | undefined;
    transcriptLastRenderedConversationId: string | undefined;
    transcriptLastRenderedMessageId: string | undefined;
    transcriptLastFingerprint: string | undefined;
    transcriptLastStreamProgressAt: number | undefined;
    transcriptLastSemanticProgressKey: string | undefined;
    transcriptLastTransportEventAt: number | undefined;
    transcriptChatHost: HTMLElement | undefined;
    transcriptComposerDraft: string;
    /** Composer chips; an edit or rewind puts the message's attachments back here. */
    transcriptComposerContext: StickyComposerContextEntry[];
    transcriptComposerHost: HTMLElement | undefined;
    transcriptComposerProject: MobileProjectEntry | undefined;
    transcriptComposerSummary: QaapAgentConversationSummaryDTO | undefined;
    transcriptOpenProject: MobileProjectEntry | undefined;
    transcriptOpenSummary: QaapAgentConversationSummaryDTO | undefined;
    transcriptOpenSummaryId: string | undefined;
    transcriptPreviewRequestPending: boolean;
    transcriptPreviewRequestRunning: boolean;
    transcriptPreviewSuppressedByUser?: boolean;
    /** Harness picked in the composer for the next turn (with {@link transcriptComposerPrefsConvId}): drives "Handoff pending". */
    readonly transcriptComposerPinnedAgentId?: string;
    /** Conversation the composer selection above belongs to. */
    readonly transcriptComposerPrefsConvId?: string;
    /** Model picked in the composer for the next turn. */
    readonly transcriptComposerAgentModel?: import('@theia/qaap-shared-core/lib/common/qaap-agent-task-client').QaapCreateAgentTaskQaiqModel;
    transcriptMarkdownIt: ReturnType<typeof markdownit>;
    openTranscriptFile?: (filePath: string) => void | Promise<void>;
    openTranscriptReviewFile?: (filePath: string) => void | Promise<void>;
    messageService?: MessageService;
    previewClipboard?: ClipboardService;
    conversations?: MobileProjectsConversations;
    projectsService: MobileProjectsService;
    projects: MobileProjectEntry[];
    projectBootstrap?: import('@theia/qaap-shared-core/lib/browser/qaap-project-bootstrap-service').QaapProjectBootstrapService;
    resolveAttachmentPreview?: (
        item: import('@theia/ai-core').AIVariableResolutionRequest,
    ) => Promise<string | undefined>;

    projectRowsUi: TranscriptProjectLabelsApi;
    transcriptHeaderUi: MobileProjectsTranscriptHeaderUi;
    transcriptLiveUi: MobileProjectsTranscriptLiveUi;
    transcriptStickyComposerUi: TranscriptStickyComposerApi;
    executionSurfaceTabsUi: TranscriptExecutionSurfaceTabsApi;
    maybeSyncTranscriptVisuallySettledChrome(conv: QaapAgentConversationDTO): void;
    cancelOpenTranscriptStream?(): void;
    retryOpenTranscriptStream?(): void | Promise<void>;
    retryOpenFailedConversationTask?(): void | Promise<void>;
    /**
     * Retries whichever conversation is currently open, resolving it the same
     * way {@link cancelOpenTranscriptStream} does: the transcript sheet's open
     * project/summary when a sheet is open, falling back to the Agents Hub
     * inline shell's conversation otherwise. Used by the closing error card's
     * "Retry" action, which must work regardless of which surface renders the
     * conversation.
     */
    retryOpenTranscriptConversation?(): void | Promise<void>;
    /**
     * Opens the transcript terminal and starts the agent CLI login flow
     * (device-auth / OAuth), so Work Hub chat can mirror the TUI sign-in URL.
     */
    openAgentSignInTerminal?(agentId?: string): void | Promise<void>;
    openPreferencesSheet?(query?: string): Promise<void>;
    /** Opens the billing sheet (Upgrade / Top up call to action on plan-limit failures). */
    openBillingSheet?(): Promise<void>;
    /** Composer actions behind the turn-end result card (preview, Create PR, Continue). */
    turnResultApi?: TranscriptTurnResultApi;
    /** Opens the composer's agent and model picker ("Change model" on usage-limit and model-unavailable failures). */
    openTranscriptModelPicker?(): void;
    /** Picks a ready alternate harness for the 1-click "Continue with <harness>" quota/model fallback CTA. */
    resolveFallbackHarnessForOpenConversation?(failedAgentId?: string): import('@theia/qaap-shared-core/lib/common/qaap-harness-handoff-fallback').QaapFallbackHarnessChoice | undefined;
    /** Switches the composer to `agentId` and immediately retries the failed turn in the open conversation. */
    continueOpenFailedConversationWithHarness?(agentId: string): void | Promise<void>;
    /** Removes a project from the Work Hub list through the existing confirmed remove flow (missing-folder banner). */
    removeTranscriptProject?(project: MobileProjectEntry): void | Promise<void>;
}

/** Transcript message list rendering: rows, streaming patches, and rich segment UI. */
interface ComposerSegmentChanges {
    readonly files: ReturnType<MobileProjectsTranscriptMessagesResolversUi['resolveTranscriptChangedFiles']>;
    readonly stats: { readonly added: number; readonly removed: number } | undefined;
}

export class MobileProjectsTranscriptMessagesUi {
    protected readonly contentUi: MobileProjectsTranscriptMessagesContentUi;
    protected readonly resolversUi: MobileProjectsTranscriptMessagesResolversUi;
    protected readonly toolUi: MobileProjectsTranscriptMessagesToolUi;
    protected readonly artifactsUi: MobileProjectsTranscriptMessagesArtifactsUi;
    protected readonly userUi: MobileProjectsTranscriptMessagesUserUi;
    protected readonly renderUi: MobileProjectsTranscriptMessagesRenderUi;

    constructor(
        protected readonly host: MobileProjectsTranscriptMessagesHost,
        protected readonly workHub: WorkHubTranscriptBridge,
    ) {
        this.contentUi = new MobileProjectsTranscriptMessagesContentUi(host, workHub);
        this.resolversUi = new MobileProjectsTranscriptMessagesResolversUi(host, this.contentUi);
        this.toolUi = new MobileProjectsTranscriptMessagesToolUi(host, this.contentUi, this.resolversUi);
        this.artifactsUi = new MobileProjectsTranscriptMessagesArtifactsUi(
            host,
            this.contentUi,
            this.resolversUi,
            this.toolUi,
            conv => this.applyTranscriptConversationMutation(conv),
        );
        let renderUi!: MobileProjectsTranscriptMessagesRenderUi;
        this.userUi = new MobileProjectsTranscriptMessagesUserUi(host, this.contentUi, this.toolUi, (messageHost, conv) => {
            renderUi.renderTranscriptMessages(messageHost, conv);
        });
        renderUi = new MobileProjectsTranscriptMessagesRenderUi(host, workHub, this.contentUi, this.userUi, this.artifactsUi, this.toolUi);
        this.renderUi = renderUi;
    }

    /**
     * Releases per-UI timers (the shared stream-stall ticker). Called by the owning Work Hub
     * panel on dispose; rows rendered afterwards simply start a new ticker.
     */
    dispose(): void {
        this.artifactsUi.disposeTranscriptStreamStallWatch();
    }

    resolveTranscriptMessageHost(host: HTMLElement): HTMLElement {
        return this.renderUi.resolveTranscriptMessageHost(host);
    }

    normalizeTranscriptPreviewLink(href: string): string | undefined {
        return this.contentUi.normalizeTranscriptPreviewLink(href);
    }

    async openTranscriptPreviewUrlFromLink(
        href: string,
        options?: { readonly preverified?: boolean; readonly alreadyRevealed?: boolean },
    ): Promise<boolean> {
        return this.contentUi.openTranscriptPreviewUrlFromLink(href, options);
    }

    resolveTranscriptAgentSegments(
        conv: QaapAgentConversationDTO,
        msg: QaapAgentMessageDTO,
    ): QaapAgentMessageSegmentDTO[] | undefined {
        return this.renderUi.resolveTranscriptAgentSegments(conv, msg);
    }

    renderTranscriptMessages(host: HTMLElement, conv: QaapAgentConversationDTO): void {
        this.renderUi.renderTranscriptMessages(host, conv);
        // The background-jobs row is a sibling of the list: re-mount it after every render, since an idle
        // conversation sends no summary event that would bring it back (sibling DOM only, no list repaint).
        if (conv.id === (this.host.transcriptOpenSummary?.id ?? this.host.transcriptLastConv?.id)) {
            syncOpenTranscriptBackgroundJobsRow(this.host, host);
        }
    }

    createTranscriptToolApprovalActions(
        conversationId: string,
        segment: Extract<QaapAgentMessageSegmentDTO, { type: 'tool' }>,
    ): HTMLElement {
        return this.artifactsUi.createTranscriptToolApprovalActions(conversationId, segment);
    }

    settleVisuallySettledAgentTranscript(messageHost: HTMLElement, conv: QaapAgentConversationDTO): void {
        this.renderUi.settleVisuallySettledAgentTranscript(messageHost, conv);
    }

    /** Cancel a server-queued follow-up — removes it from the conversation's pending queue. */
    cancelQueuedMessage(conversationId: string, queuedMessageId: string): Promise<void> {
        return this.renderUi.cancelQueuedMessage(conversationId, queuedMessageId);
    }

    /** Routes the actions of queued transcript rows to the composer queue that owns them. */
    setQueuedMessageActionHandler(handler: NonNullable<MobileProjectsTranscriptMessagesRenderUi['queuedMessageActionHandler']> | undefined): void {
        this.renderUi.queuedMessageActionHandler = handler;
    }

    /** Dispatch a server-queued follow-up immediately with the given delivery mode. */
    dispatchQueuedMessage(
        conversationId: string,
        pending: QaapPendingUserMessageDTO,
        deliveryMode: QaapMessageDeliveryMode,
    ): Promise<void> {
        return this.renderUi.dispatchQueuedMessage(conversationId, pending, deliveryMode);
    }

    focusTranscriptComposerInput(): void {
        this.userUi.focusTranscriptComposerInput();
    }

    resolveTranscriptActivityItems(
        segments: QaapAgentMessageSegmentDTO[],
        includeThinkingSteps = true,
    ): import('../common/qaap-transcript-activity-navigation').TranscriptActivityNavigationItem[] {
        return this.resolversUi.resolveTranscriptActivityItems(segments, includeThinkingSteps);
    }

    resolveTranscriptStreamingActivity(
        conv: QaapAgentConversationDTO,
        options?: { readonly stalled?: boolean; readonly timedOut?: boolean },
    ): { kind: string; title: string; detail: string } {
        return this.artifactsUi.resolveTranscriptStreamingActivity(conv, options);
    }

    scrollTranscriptStreamingTraceIntoView(options?: { readonly expandTimeline?: boolean }): void {
        this.artifactsUi.scrollTranscriptStreamingTraceIntoView(options);
    }

    applyTranscriptConversationMutation(conv: QaapAgentConversationDTO): void {
        this.host.transcriptLastConv = conv;
        this.host.transcriptLastFingerprint = undefined;
        const messageHost = this.host.transcriptChatHost;
        if (messageHost) {
            this.renderTranscriptMessages(messageHost, conv);
        }
        this.host.transcriptStickyComposerUi.refreshComposerActivityStack();
    }

    createTranscriptActivityTimeline(
        segments: QaapAgentMessageSegmentDTO[],
        options?: TranscriptActivityTimelineOptions & { readonly includeThinkingSteps?: boolean },
    ): HTMLElement | undefined {
        return this.artifactsUi.createTranscriptActivityTimeline(segments, options);
    }

    cleanTranscriptDisplayText(content: string | undefined | null): string {
        return this.contentUi.cleanTranscriptDisplayText(content);
    }

    renderMarkdown(host: HTMLElement, markdown: string): void {
        this.contentUi.renderTranscriptMarkdownImmediate(host, markdown);
    }

    /**
     * Files and line counts read from every tool call of a settled conversation. The composer asks several times
     * while a conversation opens (stack, git refresh, fingerprint, banners) and each answer scans all tool output.
     */
    protected readonly settledSegmentChanges = new WeakMap<QaapAgentConversationDTO['messages'], ComposerSegmentChanges>();

    protected resolveComposerSegmentChanges(
        conv: QaapAgentConversationDTO | undefined,
        options?: { readonly allTurns?: boolean },
    ): ComposerSegmentChanges {
        // A settled conversation reads all its turns whatever `allTurns` says; a streaming one changes on every token.
        const cacheKey = conv && conv.status !== 'streaming' ? conv.messages : undefined;
        const cached = cacheKey && this.settledSegmentChanges.get(cacheKey);
        if (cached) {
            return cached;
        }
        const segments = this.resolveComposerConversationSegments(conv, options);
        const changes: ComposerSegmentChanges = {
            files: this.resolversUi.resolveTranscriptChangedFiles(segments),
            stats: this.resolversUi.resolveTranscriptDiffStats(segments),
        };
        if (cacheKey) {
            this.settledSegmentChanges.set(cacheKey, changes);
        }
        return changes;
    }

    resolveComposerActivityFiles(
        conv: QaapAgentConversationDTO | undefined,
        summary?: QaapAgentConversationSummaryDTO,
        options?: { readonly allTurns?: boolean },
    ): {
        readonly files: Array<{ readonly path: string; readonly kind: 'edited' | 'created'; readonly added?: number; readonly removed?: number }>;
        readonly stats?: { readonly added: number; readonly removed: number };
        /** What `stats` measures: this turn's own edits, or the whole task (`baselineCommit` names its baseline). */
        readonly statsScope?: 'turn' | 'task';
        readonly statsBaselineCommit?: string;
    } {
        const { files: segmentFiles, stats: segmentStats } = this.resolveComposerSegmentChanges(conv, options);
        const filesByPath = new Map<string, { readonly path: string; readonly kind: 'edited' | 'created'; readonly added?: number; readonly removed?: number }>();
        for (const file of segmentFiles) {
            filesByPath.set(file.path, file);
        }
        // Shell-based agents (e.g. Codex running Bash in a worktree) often create/modify files
        // without Emit/Edit tool segments: include backend post-turn checkpoint file summaries
        // so both the Files Changed card and the composer Changes/Commit pill see the edits.
        const relevantCheckpoints = (() => {
            if (!conv?.checkpoints?.length) {
                return [];
            }
            if (options?.allTurns) {
                return conv.checkpoints.filter(cp => cp.kind !== 'pre-turn');
            }
            if (conv.status === 'streaming' && conv.messages[conv.messages.length - 1]?.role === 'user') {
                // The new turn has no reply yet: the previous turn's edits are not "this turn".
                return [];
            }
            const lastAgentMessage = [...conv.messages].reverse().find(message => message.role === 'agent');
            const latest = lastAgentMessage ? resolveTurnCheckpoint(conv, lastAgentMessage.id) : undefined;
            return latest ? [latest] : [];
        })();
        let checkpointAdded = 0;
        let checkpointRemoved = 0;
        for (const checkpoint of relevantCheckpoints) {
            checkpointAdded += checkpoint.added ?? 0;
            checkpointRemoved += checkpoint.removed ?? 0;
            for (const file of checkpoint.fileSummary?.files ?? []) {
                if (!filesByPath.has(file.path)) {
                    filesByPath.set(file.path, {
                        path: file.path,
                        kind: file.status === 'A' ? 'created' : 'edited',
                        added: file.added,
                        removed: file.removed,
                    });
                }
            }
        }
        const files = [...filesByPath.values()];
        let stats = segmentStats;
        let statsScope: 'turn' | 'task' | undefined = stats ? 'turn' : undefined;
        if (!stats && (checkpointAdded > 0 || checkpointRemoved > 0)) {
            stats = { added: checkpointAdded, removed: checkpointRemoved };
            statsScope = options?.allTurns ? 'task' : 'turn';
        }
        // Without a turn's own stats, the task total: the live Changes total when one was read, else the settled one.
        const taskTotals = QaapLiveTaskDiff.resolve(summary);
        if (!stats && summary && (taskTotals.added > 0 || taskTotals.removed > 0)) {
            stats = { added: taskTotals.added, removed: taskTotals.removed };
            statsScope = 'task';
        }
        if (!stats && conv && ((conv.gitDiffAdded ?? 0) > 0 || (conv.gitDiffRemoved ?? 0) > 0)) {
            stats = { added: conv.gitDiffAdded ?? 0, removed: conv.gitDiffRemoved ?? 0 };
            statsScope = 'task';
        }
        return {
            files,
            stats,
            statsScope,
            statsBaselineCommit: statsScope === 'task' ? summary?.baselineCommit : undefined,
        };
    }

    /**
     * True when the agent ran any file-change tool (Write/Edit/Patch/…) in this conversation.
     * Some agent CLIs (e.g. opencode) report these tool calls with empty args, so no file path or
     * diff stats can be extracted — the call itself is still proof the agent modified files here.
     */
    hasComposerFileChangeToolCalls(conv: QaapAgentConversationDTO | undefined): boolean {
        return this.resolveComposerConversationSegments(conv, { allTurns: true }).some(segment =>
            segment.type === 'tool'
            // 'todowrite' / 'todo_write' track the agent's task list, not workspace files.
            && !segment.name.toLowerCase().includes('todo')
            && !!this.resolversUi.resolveTranscriptFileChangeKind(segment.name));
    }

    /**
     * Working DETAIL excerpt: same user/agent row DOM as the main transcript so expanding
     * a Working pill shows Qaap's transcript rendering (Cursor-style panel, Qaap content).
     */
    createWorkingDetailTranscriptExcerpt(options: {
        readonly document?: QaapAgentConversationDTO;
        readonly liveSegments?: readonly QaapAgentMessageSegmentDTO[];
        readonly taskLogSegments?: readonly QaapAgentMessageSegmentDTO[];
        readonly streaming?: boolean;
        readonly conversationId?: string;
        readonly agentId?: string;
        readonly title?: string;
    }): HTMLElement | undefined {
        const root = document.createElement('div');
        root.className = WORKING_DETAIL_TRANSCRIPT_CLASS;

        const conv = options.document;
        if (conv?.messages?.length) {
            for (let index = 0; index < conv.messages.length; index++) {
                const msg = conv.messages[index]!;
                const isTail = index === conv.messages.length - 1;
                if (msg.role === 'user') {
                    root.append(this.userUi.createTranscriptUserMessageRow(withoutSideChatPreamble(msg), conv, { readOnly: true }));
                    continue;
                }
                if (msg.role !== 'agent') {
                    continue;
                }
                let segments = this.resolveTranscriptAgentSegments(conv, msg) ?? [...resolveAgentMessageSegments(msg)];
                if (isTail && options.liveSegments && options.liveSegments.length > segments.length) {
                    segments = [...options.liveSegments];
                }
                const streaming = !!options.streaming
                    || (isTail && (conv.status === 'streaming' || conv.status === 'settled'));
                if (segments.length > 0) {
                    const row = this.artifactsUi.createTranscriptAgentSegmentsRow(segments, msg.error, conv, {
                        streaming,
                        message: msg,
                    });
                    if (msg.id) {
                        row.setAttribute('data-transcript-message-id', msg.id);
                    }
                    root.append(row);
                } else if (msg.error?.trim()) {
                    const row = this.artifactsUi.createTranscriptAgentSegmentsRow([], msg.error, conv, {
                        streaming: false,
                        message: msg,
                    });
                    root.append(row);
                }
            }
            return root.childElementCount > 0 ? root : undefined;
        }

        const fallbackSegments = (options.liveSegments && options.liveSegments.length > 0)
            ? options.liveSegments
            : (options.taskLogSegments ?? []);
        if (fallbackSegments.length === 0) {
            return undefined;
        }
        const now = Date.now();
        const synthetic: QaapAgentConversationDTO = {
            id: options.conversationId?.trim() || 'working-detail-excerpt',
            cwd: '',
            agentId: options.agentId?.trim() || 'agent',
            title: options.title?.trim() || '',
            status: options.streaming ? 'streaming' : 'idle',
            createdAt: now,
            updatedAt: now,
            messages: [{
                id: 'working-detail-agent',
                role: 'agent',
                content: '',
                createdAt: now,
                segments: [...fallbackSegments],
            }],
        };
        root.append(this.artifactsUi.createTranscriptAgentSegmentsRow(
            [...fallbackSegments],
            undefined,
            synthetic,
            { streaming: !!options.streaming, message: synthetic.messages[0] },
        ));
        return root;
    }

    /**
     * Agent segments for composer activity. While streaming, only the in-flight agent turn is
     * scanned so SSE refreshes stay O(turn) instead of O(conversation).
     */
    resolveComposerConversationSegments(
        conv: QaapAgentConversationDTO | undefined,
        options?: { readonly allTurns?: boolean },
    ): QaapAgentMessageSegmentDTO[] {
        if (!conv?.messages.length) {
            return [];
        }
        const turnOnly = !options?.allTurns && conv.status === 'streaming';
        if (turnOnly) {
            const last = conv.messages[conv.messages.length - 1];
            if (last?.role !== 'agent') {
                return [];
            }
            return [...resolveAgentMessageSegments(last)];
        }
        return conv.messages.flatMap(message => message.role === 'agent'
            ? [...resolveAgentMessageSegments(message)]
            : []);
    }
}
