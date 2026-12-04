// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';

/*
 * Structural contracts the composer uses to reach Work Hub UIs above it, so the composer layer never imports
 * upward; the concrete Work Hub classes satisfy them structurally.
 */

/** Transcript execution surfaces (preview discovery); implemented by `MobileProjectsTranscriptSurfacesUi`. */
export interface ComposerTranscriptSurfacesApi {
    discoverAndMountTranscriptPreviewIfReady(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO): Promise<void>;
    adoptReadyTranscriptPreview(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO, readyUrl: string): MobileProjectEntry;
    updateTranscriptPreviewLaunchStatus?(): void;
    /** Marks a URL as freshly verified for a conversation scope so the Preview tab mounts it synchronously. */
    stageTranscriptPreviewReadyUrl?(conversationScopeId: string, readyUrl: string): void;
    /** Stops a starting preview (the "Stop preview" chip); implemented by the Work Hub surfaces UI. */
    stopTranscriptPreview?(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO): void;
}

/** Hub project selection; implemented by `MobileProjectsProjectNavigationUi`. */
export interface ComposerProjectNavigationApi {
    resolveSelectedProject(projects?: MobileProjectEntry[]): MobileProjectEntry | undefined;
}
