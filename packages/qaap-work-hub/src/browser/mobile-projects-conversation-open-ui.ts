// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { requestTaskComposerFocusOnOpen } from '@theia/qaap-composer/lib/browser/qaap-task-open-composer-focus';
import { isQaapMainChat } from '@theia/qaap-shared-core/lib/common/qaap-main-chat';
import type { QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import type { MobileProjectsConversations } from '@theia/qaap-shared-core/lib/browser/mobile-projects-conversations';
import type { MobileProjectsExecutionSurfaceTabsUi } from './mobile-projects-execution-surface-tabs-ui';
import type { MobileProjectsTranscriptSheetUi } from './mobile-projects-transcript-sheet-ui';
import type { MobileProjectEntry, MobileProjectsHubView } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import type { MobileProjectTaskView } from '@theia/qaap-shared-core/lib/browser/mobile-projects-active-tasks';
import type { MobileProjectsTranscriptLiveUi } from '@theia/qaap-transcript/lib/browser/mobile-projects-transcript-live-ui';
import type { QaapAgentConversationDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';

export interface MobileProjectsConversationOpenHost {
    conversations: MobileProjectsConversations | undefined;
    homeMode: boolean;
    hubView: MobileProjectsHubView;
    agentsHubSelectedProjectId: string | undefined;
    transcriptLastConv: QaapAgentConversationDTO | undefined;
    transcriptLastFingerprint: string | undefined;
    transcriptLastStreamProgressAt: number | undefined;
    transcriptLastSemanticProgressKey: string | undefined;
    transcriptLastSseDeltaAt: number | undefined;
    delegate: {
        onDismiss(): void;
        onOpenAgentOnTask?(project: MobileProjectEntry): void | Promise<void>;
        onEnterWorkHubConversation?(): void;
    };

    conversationsForProject(project: MobileProjectEntry): QaapAgentConversationSummaryDTO[];
    closeCardMenu(): void;
    executionSurfaceTabsUi: MobileProjectsExecutionSurfaceTabsUi;
    transcriptSheetUi: MobileProjectsTranscriptSheetUi;
    transcriptLiveUi: MobileProjectsTranscriptLiveUi;
    syncDesktopWorkHubLayout?(): void;
    hide(): void;
    conversationIndexUi: import('@theia/qaap-shared-core/lib/browser/mobile-projects-conversation-index-ui').MobileProjectsConversationIndexUi;
    cardMenuUi: import('./mobile-projects-card-menu-ui').MobileProjectsCardMenuUi;
    shouldUseAgentsHubLanding(): boolean;
    isProjectDetailView(): boolean;
    selectHubLandingView(view: MobileProjectsHubView, preferredDiffProjectId?: string, options?: { force?: boolean }): void;
    refreshWorkHubConversationChrome(): void;
}

export class MobileProjectsConversationOpenUi {
    constructor(protected readonly host: MobileProjectsConversationOpenHost) { }

    prefetchConversationDocument(conversationId: string): void {
        this.host.conversations?.prefetchDocument(conversationId);
    }

    async openTaskInAgent(project: MobileProjectEntry, task?: MobileProjectTaskView): Promise<void> {
        // Task ids now correspond to conversation ids — tap opens the transcript sheet in-place so
        // the user can read/continue the conversation without switching workspaces.
        if (task) {
            const summary = this.host.conversationIndexUi.conversationsForProject(project).find(c => c.id === task.id);
            if (summary) {
                await this.openConversationSummary(project, summary);
                return;
            }
        }
        const entry = task ? { ...project, task: task.title } : project;
        this.host.hide();
        this.host.delegate.onDismiss();
        await this.host.delegate.onOpenAgentOnTask?.(entry);
    }

    async openConversationSummary(
        project: MobileProjectEntry,
        summary: QaapAgentConversationSummaryDTO,
    ): Promise<void> {
        this.host.cardMenuUi.closeCardMenu();
        // An explicit open: the task composer mounted for it takes the focus (desktop only, see the helper).
        requestTaskComposerFocusOnOpen(summary.id);
        this.host.delegate.onEnterWorkHubConversation?.();
        if (this.host.homeMode && !this.host.isProjectDetailView()) {
            if (!isQaapMainChat(summary)) {
                // The main chat is in no project: the next new task stays in the one that was selected.
                this.host.agentsHubSelectedProjectId = project.id;
            }
            if (this.host.hubView !== 'tasks') {
                this.host.selectHubLandingView('tasks', undefined, { force: true });
            }
        }
        this.host.executionSurfaceTabsUi.setExecutionSurfaceTab(project, 'messages');
        this.host.conversations?.prefetchDocument(summary.id);
        await this.host.transcriptSheetUi.openTranscriptSheet(project, summary);
        this.host.refreshWorkHubConversationChrome();
        this.host.syncDesktopWorkHubLayout?.();
    }

}
