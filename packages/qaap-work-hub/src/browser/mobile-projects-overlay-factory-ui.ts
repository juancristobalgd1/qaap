// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import { MessageService } from '@theia/core/lib/common/message-service';
import {
    approveAgentRequest,
    markAgentApprovalOptimisticallyResolved,
    rejectAgentRequest,
    unmarkAgentApprovalOptimisticallyResolved,
    type QaapAgentApprovalRequestDTO,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-approval-client';
import type { QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import type { WorkHubTeamMember } from '@theia/qaap-shared-core/lib/common/qaap-work-hub-team';
import type { MobileProjectsActiveTasks, MobileProjectTaskView } from '@theia/qaap-shared-core/lib/browser/mobile-projects-active-tasks';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import { MobileProjectsParallelUi } from './mobile-projects-parallel-ui';
import { QaapComposerPullRequestPill, type QaapComposerPullRequest } from '@theia/qaap-composer/lib/browser/qaap-composer-pull-request-pill';
import type { QaapPullRequestStatus } from '@theia/qaap-shared-core/lib/common/qaap-pull-request-pill';
import { retryPullRequestAutofix, setPullRequestMergeWhenReady, stopPullRequestWatch } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { MobileSnackbar } from '@theia/qaap-mobile-shell/lib/browser/mobile-snackbar';
import { startGithubOAuth } from '@theia/qaap-adapters/lib/browser/qaap-github-auth-client';
import { QaapChatWorkList } from './qaap-chat-work-list';
import { MobileProjectsTeamHubUi } from './mobile-projects-team-hub-ui';

export interface MobileProjectsOverlayBundle {
    parallel: MobileProjectsParallelUi;
    chatWork: QaapChatWorkList;
    pullRequest: QaapComposerPullRequestPill;
    teamHub: MobileProjectsTeamHubUi;
}

/** Panel surface for lazy overlay UI bundles (parallel, team). */
export interface MobileProjectsOverlayFactoryHost {
    readonly transcriptMessagesUi?: { renderMarkdown(host: HTMLElement, markdown: string): void };
    overlayUi: MobileProjectsOverlayBundle | undefined;
    visible: boolean;
    projects: MobileProjectEntry[];
    activeTasks: MobileProjectsActiveTasks | undefined;
    cachedAgentApprovals?: QaapAgentApprovalRequestDTO[];
    transcriptComposerProject: MobileProjectEntry | undefined;
    transcriptLastConv: import('@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client').QaapAgentConversationDTO | undefined;
    transcriptChatHost: HTMLElement | undefined;
    /** The elements that hold a composer: the hub's and the open chat's. */
    chatComposerHosts(): readonly (HTMLElement | undefined)[];
    /** The pull request of the open chat, or the offer to open one. */
    openChatPullRequest(): QaapComposerPullRequest | undefined;
    showPullRequest(status: QaapPullRequestStatus): void;
    messageService: MessageService | undefined;

    applyActiveTasksRefresh(): Promise<void>;
    refreshTasksHubApprovals?(forceRender?: boolean): void;
    updateTasksAttentionChrome?(): void;
    openWorkHubSessionsSidebar(): void;
    createTaskItem(
        project: MobileProjectEntry,
        task: MobileProjectTaskView,
        activeInfo: ReturnType<MobileProjectsActiveTasks['getForCwd']>,
        summary?: QaapAgentConversationSummaryDTO,
        parentIds?: ReadonlySet<string>,
        options?: { skipMenu?: boolean },
    ): HTMLElement;
    conversationIndexUi: import('@theia/qaap-shared-core/lib/browser/mobile-projects-conversation-index-ui').MobileProjectsConversationIndexUi;
    projectNavigationUi: import('./mobile-projects-project-navigation-ui').MobileProjectsProjectNavigationUi;
    showTaskLog(project: MobileProjectEntry, taskId: string): Promise<void>;
    onTeamMemberClick(member: WorkHubTeamMember): void;
    selectHubLandingView(view: import('@theia/qaap-shared-core/lib/browser/mobile-projects-types').MobileProjectsHubView): void;
    toggleConversationAutoApproveById(conversationId: string): Promise<void>;
    renderList(): void;
    conversations?: Pick<import('@theia/qaap-shared-core/lib/browser/mobile-projects-conversations').MobileProjectsConversations, 'recordSnapshot' | 'listAllSummaries'>;
    transcriptSheetUi?: Pick<import('./mobile-projects-transcript-sheet-ui').MobileProjectsTranscriptSheetUi, 'closeTranscriptSheet'>;
    projectRowsUi: import('./mobile-projects-project-rows-ui').MobileProjectsProjectRowsUi;
}

/** Lazily constructs parallel/team overlay UI bundles wired to the panel host. */
export class MobileProjectsOverlayFactoryUi {

    constructor(protected readonly host: MobileProjectsOverlayFactoryHost) { }

    ensureOverlayUi(): MobileProjectsOverlayBundle {
        if (this.host.overlayUi) {
            return this.host.overlayUi;
        }
        const parallel = new MobileProjectsParallelUi({
            getAgents: () => this.host.activeTasks?.getAgents() ?? [],
            onRunsChanged: () => {
                if (this.host.visible) {
                    void this.host.applyActiveTasksRefresh();
                }
            },
            onWorktreeConversationClosed: summary => {
                // The server archives the conversation (history kept under the source repository). Mark it archived
                // rather than removeSnapshot: a deletion tombstone would hide it even after an Unarchive.
                this.host.conversations?.recordSnapshot({ ...summary, archived: true });
                if (this.host.transcriptLastConv?.id === summary.id) {
                    this.host.transcriptSheetUi?.closeTranscriptSheet();
                }
                this.host.renderList();
            },
            onOpenSessionsSidebar: () => this.host.openWorkHubSessionsSidebar(),
            buildVariantTaskRow: (project, summary, activeInfo, parentIds, options) => {
                const task = this.host.conversationIndexUi.summaryToTaskView(summary);
                return this.host.projectRowsUi.createTaskItem(project, task, activeInfo, summary, parentIds, {
                    compact: options?.compact,
                    onActivate: options?.onActivate,
                });
            },
        });
        const chatWork = new QaapChatWorkList({
            composers: () => this.host.chatComposerHosts(),
            openChat: () => this.host.transcriptLastConv,
            summaries: () => this.host.conversations?.listAllSummaries() ?? [],
            approvals: () => this.host.cachedAgentApprovals ?? [],
            taskState: summary => this.host.conversationIndexUi.summaryToTaskView(summary).state,
            projectName: summary => this.host.projects?.find(project =>
                this.host.conversationIndexUi.conversationsForProject(project).some(candidate => candidate.id === summary.id))?.name,
            renderMarkdown: (target, markdown) => this.host.transcriptMessagesUi?.renderMarkdown(target, markdown),
            childTasks: parentId => this.host.activeTasks?.getChildTasksForParent(parentId) ?? [],
            openTask: taskId => {
                const project = this.host.transcriptComposerProject ?? this.host.projectNavigationUi.resolveSelectedProject();
                if (project) {
                    void this.host.showTaskLog(project, taskId);
                }
            },
        });
        const teamHub = new MobileProjectsTeamHubUi({
            resolveAgentLabel: agentId => {
                const fromList = this.host.activeTasks?.getAgents().find(a => a.id === agentId)?.label;
                if (fromList) {
                    return fromList.startsWith('@') ? fromList : `@${fromList}`;
                }
                return agentId.startsWith('@') ? agentId : `@${agentId}`;
            },
            onMemberClick: member => this.host.onTeamMemberClick(member),
            onOpenWorkflows: () => this.host.selectHubLandingView('workflows'),
            onEnableAutoApprove: member => {
                if (!member.conversationId) {
                    return;
                }
                void this.host.toggleConversationAutoApproveById(member.conversationId);
            },
            onApproveRequest: (approvalId, _member) => {
                this.submitOptimisticTeamApproval(approvalId, 'approve');
            },
            onRejectRequest: (approvalId, _member) => {
                this.submitOptimisticTeamApproval(approvalId, 'reject');
            },
        });
        this.host.overlayUi = {
            parallel,
            chatWork,
            pullRequest: new QaapComposerPullRequestPill({
                composers: () => this.host.chatComposerHosts(),
                current: () => this.host.openChatPullRequest(),
                open: status => this.host.showPullRequest(status),
                stop: chatId => this.reportFailure(stopPullRequestWatch(chatId), detail => nls.localize('qaap/pullRequestPill/stopFailed', 'Could not stop watching the pull request: {0}', detail)),
                retry: chatId => this.reportFailure(retryPullRequestAutofix(chatId), detail => nls.localize('qaap/pullRequestPill/retryFailed', 'Could not try again: {0}', detail)),
                setMergeWhenReady: (chatId, enabled) => this.reportFailure(setPullRequestMergeWhenReady(chatId, enabled), detail => nls.localize('qaap/pullRequestPill/mergeFailed', 'Could not change “Merge when ready”: {0}', detail)),
                signIn: () => startGithubOAuth(),
            }),
            teamHub,
        };
        return this.host.overlayUi;
    }

    protected reportFailure(request: Promise<unknown>, describe: (detail: string) => string): void {
        request.catch(error => MobileSnackbar.show(describe(error instanceof Error ? error.message : String(error)), { kind: 'warning' }));
    }

    /** Dismiss a Team Hub approval card immediately on click and roll back cleanly on failure. */
    protected submitOptimisticTeamApproval(approvalId: string, action: 'approve' | 'reject'): void {
        markAgentApprovalOptimisticallyResolved(approvalId);
        const removed = this.host.cachedAgentApprovals?.find(item => item.id === approvalId);
        if (this.host.cachedAgentApprovals) {
            this.host.cachedAgentApprovals = this.host.cachedAgentApprovals.filter(item => item.id !== approvalId);
        }
        this.host.updateTasksAttentionChrome?.();
        this.host.renderList();

        const rollback = (errorMessage: string): void => {
            unmarkAgentApprovalOptimisticallyResolved(approvalId);
            if (removed && this.host.cachedAgentApprovals
                && !this.host.cachedAgentApprovals.some(item => item.id === removed.id)) {
                this.host.cachedAgentApprovals = [...this.host.cachedAgentApprovals, removed];
            }
            this.host.updateTasksAttentionChrome?.();
            this.host.renderList();
            this.host.messageService?.error(errorMessage);
        };

        const request = action === 'approve' ? approveAgentRequest(approvalId) : rejectAgentRequest(approvalId);
        void request.then(result => {
            if (result.ok || result.expired) {
                this.host.refreshTasksHubApprovals?.(true);
                return;
            }
            rollback(result.error ?? (action === 'approve'
                ? nls.localize('qaap/mobileProjects/teamApprovalApproveFailed', 'Could not approve this action.')
                : nls.localize('qaap/mobileProjects/teamApprovalRejectFailed', 'Could not reject this action.')));
        }).catch(error => {
            rollback(error instanceof Error ? error.message : String(error));
        });
    }

    appendTranscriptHeaderActions(header: HTMLElement, title: HTMLElement): HTMLButtonElement {
        return this.ensureOverlayUi().parallel.appendTranscriptHeaderActions(header, title);
    }

    closeParallelSheet(): void {
        this.ensureOverlayUi().parallel.closeSheet();
    }
}
