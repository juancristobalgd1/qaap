// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { QaapAgentConversationDTO, QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import type { ExecutionSurfaceTabId } from '@theia/qaap-shared-core/lib/common/qaap-execution-surface-tabs';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';

/*
 * Structural contracts the transcript renderers use to reach UIs that live above them (the composer and the Work
 * Hub). The transcript hosts are typed with these instead of the concrete classes so the transcript layer never
 * imports upward; the concrete classes satisfy them structurally.
 */

/** Changed-file row shown in the composer Changes pill and the transcript activity. */
export interface StickyComposerChangedFileView {
    readonly path: string;
    readonly kind: 'edited' | 'created';
    readonly added?: number;
    readonly removed?: number;
    /** True once the change has been staged ("Accepted"). */
    readonly staged?: boolean;
}

/** Execution-surface tab strip (transcript / preview / files / terminal / review); implemented by `MobileProjectsExecutionSurfaceTabsUi`. */
export interface TranscriptExecutionSurfaceTabsApi {
    activeExecutionTab(project?: MobileProjectEntry): ExecutionSurfaceTabId;
    executionSurfaceTabForProject(project: MobileProjectEntry): ExecutionSurfaceTabId;
    /** `true` while the conversation stays on screen (Chat selected, or views docked beside it). */
    isChatSurfaceVisible?(project: MobileProjectEntry): boolean;
    setExecutionSurfaceTab(project: MobileProjectEntry, tab: ExecutionSurfaceTabId): void;
    syncExecutionSurfaceChrome(project: MobileProjectEntry): void;
    selectTranscriptTab(tab: ExecutionSurfaceTabId, project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO): void;
    showOnlyExecutionSurfaceTab(tab: ExecutionSurfaceTabId): void;
    createTerminalAgentTuiSelect(): HTMLElement;
    mountTranscriptSurfaceTab(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO, tab: ExecutionSurfaceTabId): void;
}

/** Sticky composer operations the transcript triggers; implemented by `MobileProjectsTranscriptStickyComposerUi`. */
export interface TranscriptStickyComposerApi {
    peekComposerGitChangedFiles(conversationId: string): readonly StickyComposerChangedFileView[] | undefined;
    refreshComposerActivityStack(): void;
    refreshComposerQuickActions(): void;
    refreshTranscriptPreviewLaunchStatus?(): void;
    refreshTranscriptComposerActivityIfNeeded(conv: QaapAgentConversationDTO): void;
    /** Re-syncs the cloud handoff banner and the composer lock from the open conversation's lease. */
    syncTranscriptCloudHandoff?(): void;
    flushTranscriptFollowUpQueue(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO): Promise<void>;
    applyTranscriptComposerPrefsFromConversation(conv: QaapAgentConversationDTO, project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO): void;
    remountTranscriptStickyComposer(): void;
}

/** Preview state the turn-end result card shows: a verified live preview, a runnable app, a start in flight, or nothing. */
export type TranscriptTurnResultPreviewState = 'live' | 'runnable' | 'starting' | 'none';

/** What the turn-end result card needs from the composer for one conversation. */
export interface TranscriptTurnResultState {
    readonly previewState: TranscriptTurnResultPreviewState;
    /** True when the conversation changed files in a git repository that has something to commit. */
    readonly canCreatePr: boolean;
}

/**
 * Composer actions the turn-end result card reuses (the same handlers as the composer's Changes row);
 * implemented by `MobileProjectsTranscriptStickyComposerUi`. Every action targets the conversation the composer shows.
 */
export interface TranscriptTurnResultApi {
    resolveTurnResultState(conv: QaapAgentConversationDTO): TranscriptTurnResultState | undefined;
    runTurnResultPreview(conv: QaapAgentConversationDTO): void;
    openTurnResultPreview(conv: QaapAgentConversationDTO): void;
    createTurnResultPullRequest(conv: QaapAgentConversationDTO): void;
    focusTurnResultComposer(): void;
}

/** Project-row labels reused by the transcript and composer; implemented by `MobileProjectsProjectRowsUi`. */
export interface TranscriptProjectLabelsApi {
    localizeActivityLabel(label: string): string;
    resolveConversationAgentLabel(summary?: QaapAgentConversationSummaryDTO): string;
}

/** Result of creating a project chat session from the transcript submit path. */
export interface QaapProjectChatSessionCreated {
    readonly summary: QaapAgentConversationSummaryDTO;
    readonly outbound: string;
}
