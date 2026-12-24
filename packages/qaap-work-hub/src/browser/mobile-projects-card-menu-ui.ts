// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import { Disposable } from '@theia/core/lib/common/disposable';
import { matchesMobileOneColumnLayout } from '@theia/core/lib/browser/shell/mobile-layout-state';
import { ChatService } from '@theia/ai-chat';
import { type QaapAgentConversationSummaryDTO, isConversationTaskPullRequestEnabled, isFailedRunSummary } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { taskPullRequestAwaitsConsent } from '@theia/qaap-shared-core/lib/common/qaap-task-pull-request';
import { QaapExternalTaskOptInClient } from '@theia/qaap-shared-core/lib/common/qaap-external-task-opt-in-client';
import { MobileSnackbar } from '@theia/qaap-mobile-shell/lib/browser/mobile-snackbar';
import type { MobileProjectsActiveTasks } from '@theia/qaap-shared-core/lib/browser/mobile-projects-active-tasks';
import type { MobileProjectsConversationFlags } from '@theia/qaap-shared-core/lib/browser/mobile-projects-conversation-flags';
import type { MobileProjectsConversations } from '@theia/qaap-shared-core/lib/browser/mobile-projects-conversations';
import type { MobileProjectsService } from '@theia/qaap-shared-core/lib/browser/mobile-projects-service';
import { isIsolatedWorktreeFork } from '@theia/qaap-shared-core/lib/common/qaap-isolated-fork-grouping';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import { resolveQaapFailedRunAction } from '../common/qaap-failed-run-action';
import type { MobileWorkHubSessionsSidebar } from './mobile-work-hub-sessions-sidebar';
import { buildCloudHandoffMenuItem } from './mobile-projects-cloud-handoff-menu';

export interface MobileProjectsCardMenuItemOptions {
    label: string;
    iconClass?: string;
    disabled?: boolean;
    danger?: boolean;
    title?: string;
    /** The title says what choosing it does, which a touch screen has to show too. */
    explain?: boolean;
    onSelect: () => void;
}

/** Panel surface for floating project/task card menus. */
export interface MobileProjectsCardMenuHost {
    root: HTMLElement;
    scroll: HTMLElement;
    sessionsSidebar: MobileWorkHubSessionsSidebar | undefined;
    chatService: ChatService | undefined;
    conversations: MobileProjectsConversations | undefined;
    conversationFlags: MobileProjectsConversationFlags | undefined;
    activeTasks?: MobileProjectsActiveTasks;
    projectsService: MobileProjectsService;
    delegate: {
        onResumePreview?(project: MobileProjectEntry): void | Promise<void>;
        onProjectOpenInIde?(project: MobileProjectEntry): void | Promise<void>;
    };

    conversationsForProject(project: MobileProjectEntry): QaapAgentConversationSummaryDTO[];
    resolveConversationFlags(summary: QaapAgentConversationSummaryDTO): { priority: boolean; paused: boolean };
    openConversationSummary(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO): Promise<void>;
    onRetryConversation(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO): Promise<void>;
    onContinueConversation(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO): Promise<void>;
    onArchiveConversation(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO): Promise<void>;
    onForkConversation(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO): Promise<void>;
    onRenameConversation(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO): Promise<void>;
    /** "Copy full conversation" for this thread (the same text as the header overflow menu copies for the open one). */
    onCopyConversation?(summary: QaapAgentConversationSummaryDTO): Promise<void>;
    onSetConversationPriority(summary: QaapAgentConversationSummaryDTO, priority: boolean): Promise<void>;
    onSetConversationPaused(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO, paused: boolean): Promise<void>;
    /** "Create PR when done" for this thread. */
    onSetConversationTaskPullRequest(summary: QaapAgentConversationSummaryDTO, enabled: boolean): Promise<void>;
    /** "Fix CI and reviews automatically" for this thread's pull request (doc/qaap-pr-autofix.md). */
    onSetConversationTaskPullRequestAutofix?(summary: QaapAgentConversationSummaryDTO, enabled: boolean): Promise<void>;
    /** Allow (one-time per repository) or "Not now" for a task pull request awaiting consent. */
    onRespondTaskPullRequestConsent(summary: QaapAgentConversationSummaryDTO, allow: boolean): Promise<void>;
    onCancelConversation(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO): void;
    onDeleteConversation(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO): Promise<void>;
    openAgentComposer(project: MobileProjectEntry): Promise<void>;
    openEmptyMobileChatSheet(project: MobileProjectEntry): Promise<void>;
    showTaskLog(project: MobileProjectEntry, taskId: string): Promise<void>;
    cancelActiveTask(taskId: string): Promise<void>;
    retryActiveTask(taskId: string): Promise<void>;
    onTogglePin(project: MobileProjectEntry): Promise<void>;
    onRenameProject(project: MobileProjectEntry): Promise<void>;
    onDuplicateProject(project: MobileProjectEntry): Promise<void>;
    onRemoveProject(project: MobileProjectEntry): Promise<void>;
    onClearProjectChats(project: MobileProjectEntry): Promise<void>;
    onClearFailedTasks(project: MobileProjectEntry): Promise<void>;
    closeCurrentWorkspace(): Promise<void>;
    /** Switches the workspace to this project (the project row no longer does this; its menu does). */
    selectSessionsSidebarProject(project: MobileProjectEntry): Promise<void>;
    ensureOverlayUi(): {
        parallel: {
            openVariantChooseSheet(summary: QaapAgentConversationSummaryDTO): void;
        };
    };
    conversationIndexUi: import('@theia/qaap-shared-core/lib/browser/mobile-projects-conversation-index-ui').MobileProjectsConversationIndexUi
    /** Desktop ↔ cloud handoff ("Move to cloud" / "Bring back"); unavailable off the desktop app. */
    cloudHandoff?: import('@theia/qaap-shared-core/lib/browser/qaap-cloud-handoff-service').QaapCloudHandoffService;
}

/** Floating card menus for project rows and conversation task rows. */
export class MobileProjectsCardMenuUi {
    protected openMenu: HTMLElement | undefined;
    protected openMenuAnchor: HTMLElement | undefined;
    protected openMenuCard: HTMLElement | undefined;
    protected openMenuRepositionDispose: Disposable = Disposable.NULL;

    /** Per-repository opt-in for tasks started from GitHub issues (doc/qaap-external-task-inputs.md). */
    protected readonly externalTaskOptIns = new QaapExternalTaskOptInClient();

    constructor(protected readonly host: MobileProjectsCardMenuHost) {
        void this.externalTaskOptIns.load();
    }

    /**
     * Continue / Retry from the conversation menu, with the row chip's guard: the menu can outlive the
     * summary it was built for, and a first recovery flips it to streaming, so re-read it before acting.
     */
    protected recoverFailedConversation(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO,
        action: 'continue' | 'retry'): void {
        const latest = this.host.conversationIndexUi.findSummaryById(summary.id) ?? summary;
        if (!isFailedRunSummary(latest) || latest.status === 'streaming') {
            return;
        }
        void (action === 'continue'
            ? this.host.onContinueConversation(project, latest)
            : this.host.onRetryConversation(project, latest));
    }

    handleDocumentPointerDown(ev: PointerEvent): void {
        if (!this.openMenu) {
            return;
        }
        const target = ev.target;
        if (target instanceof Node && this.openMenu.contains(target)) {
            return;
        }
        this.closeCardMenu();
    }

    handleScrollReposition = (): void => {
        if (this.openMenu && this.openMenuAnchor) {
            this.positionCardMenu(this.openMenu, this.openMenuAnchor);
        }
    };

    handleWindowResize = (): void => {
        this.handleScrollReposition();
    };

    buildProjectOptionsMenu(project: MobileProjectEntry): HTMLElement {
        const menu = document.createElement('div');
        menu.className = 'theia-mobile-projects-card-menu';
        menu.setAttribute('role', 'menu');
        menu.hidden = true;

        // Opening the project moved here from the sidebar folder row, which now expands and collapses.
        this.appendCardMenuItem(menu, {
            label: nls.localize('qaap/mobileProjects/openProject', 'Open project'),
            iconClass: 'codicon-folder-opened',
            onSelect: () => {
                this.closeCardMenu();
                this.host.sessionsSidebar?.hideForMobileOverlay();
                void this.host.selectSessionsSidebarProject(project);
            },
        });

        if (!matchesMobileOneColumnLayout()) {
            this.appendCardMenuItem(menu, {
                label: nls.localize('qaap/mobileProjects/openInIde', 'Open in IDE'),
                iconClass: 'codicon-go-to-file',
                onSelect: () => {
                    this.closeCardMenu();
                    this.host.sessionsSidebar?.hide();
                    void this.host.delegate?.onProjectOpenInIde?.(project);
                },
            });
        }

        this.appendCardMenuItem(menu, {
            label: project.pinned
                ? nls.localize('qaap/mobileProjects/unpin', 'Unpin')
                : nls.localize('qaap/mobileProjects/pin', 'Pin'),
            iconClass: project.pinned ? 'codicon-pinned' : 'codicon-pin',
            onSelect: () => { void this.host.onTogglePin(project); },
        });

        this.appendGithubIssueTasksItem(menu, project);
        this.appendProjectFolderTrustItem(menu, project);

        if (project.isCurrent) {
            this.appendCardMenuItem(menu, {
                label: nls.localize('qaap/mobileProjects/closeWorkspace', 'Close workspace'),
                iconClass: 'codicon-close',
                onSelect: () => { void this.host.closeCurrentWorkspace(); },
            });
        }

        const canRemove = this.host.projectsService.canRemove(project);
        this.appendCardMenuItem(menu, {
            label: nls.localize('qaap/mobileProjects/remove', 'Remove'),
            iconClass: 'codicon-trash',
            danger: true,
            disabled: !canRemove,
            title: !canRemove
                ? nls.localize('qaap/mobileProjects/removeCurrentDisabled', 'Cannot remove the active workspace')
                : project.github
                    ? nls.localize('qaap/mobileProjects/removeGithubProjectHint', 'The GitHub repository is not deleted.')
                    : undefined,
            onSelect: () => { void this.host.onRemoveProject(project); },
        });

        const conversations = this.host.conversationIndexUi.conversationsForProject(project);
        this.appendCardMenuItem(menu, {
            label: nls.localize('qaap/mobileProjects/clearAllTasks', 'Clear all tasks'),
            iconClass: 'codicon-clear-all',
            danger: true,
            disabled: conversations.length === 0,
            title: conversations.length === 0
                ? nls.localize('qaap/mobileProjects/clearAllTasksDisabled', 'No tasks to clear')
                : undefined,
            onSelect: () => { void this.host.onClearProjectChats(project); },
        });

        const failedCount = this.host.conversationIndexUi.countFailedTasks(project);
        if (failedCount > 0) {
            this.appendCardMenuItem(menu, {
                label: failedCount === 1
                    ? nls.localize('qaap/mobileProjects/clearFailedTasksOne', 'Clear failed run')
                    : nls.localize('qaap/mobileProjects/clearFailedTasksMany', 'Clear failed runs ({0})', String(failedCount)),
                iconClass: 'codicon-clear-all',
                danger: true,
                onSelect: () => { void this.host.onClearFailedTasks(project); },
            });
        }

        return menu;
    }

    buildConversationMenu(
        project: MobileProjectEntry,
        summary: QaapAgentConversationSummaryDTO,
    ): HTMLElement {
        const menu = document.createElement('div');
        menu.className = 'theia-mobile-projects-card-menu theia-mobile-projects-conversation-menu';
        menu.setAttribute('role', 'menu');
        menu.hidden = true;

        if (isFailedRunSummary(summary) && summary.source !== 'theia-chat') {
            // Same decision as the row chip: an interrupted turn keeps its work, so Continue comes first.
            if (resolveQaapFailedRunAction(summary) === 'continue') {
                this.appendCardMenuItem(menu, {
                    label: nls.localize('qaap/mobileProjects/continueTask', 'Continue task'),
                    iconClass: 'codicon-debug-continue',
                    onSelect: () => { this.recoverFailedConversation(project, summary, 'continue'); },
                });
            }
            this.appendCardMenuItem(menu, {
                label: nls.localize('qaap/mobileProjects/retryTask', 'Retry task'),
                iconClass: 'codicon-debug-restart',
                onSelect: () => { this.recoverFailedConversation(project, summary, 'retry'); },
            });
            const retrySep = document.createElement('div');
            retrySep.className = 'theia-mobile-projects-card-menu-separator';
            retrySep.setAttribute('role', 'separator');
            menu.append(retrySep);
        }

        const isTheiaChat = summary.source === 'theia-chat';
        const canFork = isTheiaChat
            ? !!summary.sessionId && !!this.host.chatService && !!this.host.conversations
            : true;
        this.appendCardMenuItem(menu, {
            label: nls.localize('qaap/mobileProjects/forkTask', 'Fork task'),
            iconClass: 'codicon-git-branch',
            disabled: !canFork,
            title: canFork
                ? nls.localize('qaap/mobileProjects/forkTaskTitle', 'Duplicate this task to try another strategy.')
                : nls.localize('qaap/mobileProjects/forkTaskUnavailable', 'Only saved workspace tasks can be forked here.'),
            onSelect: () => { void this.host.onForkConversation(project, summary); },
        });

        // Desktop ↔ cloud handoff (desktop app + QAAP_CLOUD_HANDOFF only).
        const handoffItem = buildCloudHandoffMenuItem(this.host.cloudHandoff, summary, () => this.closeCardMenu());
        if (handoffItem) {
            this.appendCardMenuItem(menu, handoffItem);
        }

        // A copy of a task is made to be taken or left, unless it works in the folder of another one.
        const sharesFolder = (): boolean => this.host.conversationIndexUi.conversationsForProject(project)
            .some(other => other.id !== summary.id && other.cwd === summary.cwd);
        if (isIsolatedWorktreeFork(summary) && !sharesFolder()) {
            this.appendCardMenuItem(menu, {
                label: nls.localize('qaap/mobileProjects/worktreeChanges', 'Use or discard its changes…'),
                iconClass: 'codicon-git-merge',
                disabled: summary.status === 'streaming',
                onSelect: () => this.host.ensureOverlayUi().parallel.openVariantChooseSheet(summary),
            });
        }

        const canRename = isTheiaChat ? !!summary.sessionId && !!this.host.chatService : true;
        this.appendCardMenuItem(menu, {
            label: nls.localize('qaap/mobileProjects/renameTask', 'Rename task'),
            iconClass: 'codicon-edit',
            disabled: !canRename,
            title: canRename
                ? nls.localize('qaap/mobileProjects/renameTaskTitle', 'Change this task name.')
                : nls.localize('qaap/mobileProjects/renameTaskUnavailable', 'This task cannot be renamed.'),
            onSelect: () => { void this.host.onRenameConversation(project, summary); },
        });

        const copyConversation = this.host.onCopyConversation?.bind(this.host);
        if (copyConversation) {
            this.appendCardMenuItem(menu, {
                label: nls.localize('qaap/workHubToolbar/copyConversation', 'Copy full conversation'),
                iconClass: 'codicon-copy',
                disabled: summary.source === 'theia-chat' && !summary.sessionId,
                onSelect: () => { void copyConversation(summary); },
            });
        }

        const flags = this.host.conversationIndexUi.resolveConversationFlags(summary);
        const canFlag = isTheiaChat ? !!this.host.conversationFlags : true;
        this.appendCardMenuItem(menu, {
            label: flags.priority
                ? nls.localize('qaap/mobileProjects/unpinConversation', 'Unpin')
                : nls.localize('qaap/mobileProjects/pinConversation', 'Pin'),
            iconClass: flags.priority ? 'codicon-pinned' : 'codicon-pin',
            disabled: !canFlag,
            title: flags.priority
                ? nls.localize('qaap/mobileProjects/removePriorityTitle', 'Stop pinning this task at the top.')
                : nls.localize('qaap/mobileProjects/markPriorityTitle', 'Pin this task at the top of the project list.'),
            onSelect: () => { void this.host.onSetConversationPriority(summary, !flags.priority); },
        });
        this.appendCardMenuItem(menu, {
            label: flags.paused
                ? nls.localize('qaap/mobileProjects/unsettleTask', 'Unsettle')
                : nls.localize('qaap/mobileProjects/settleTask', 'Settle'),
            iconClass: flags.paused ? 'codicon-arrow-up' : 'codicon-pass',
            disabled: !canFlag,
            title: flags.paused
                ? nls.localize('qaap/mobileProjects/unsettleTaskTitle', 'Move this session back to the active list.')
                : nls.localize('qaap/mobileProjects/settleTaskTitle', 'Move this session to Settled at the bottom of the project.'),
            onSelect: () => { void this.host.onSetConversationPaused(project, summary, !flags.paused); },
        });

        if (summary.status === 'streaming') {
            const separator = document.createElement('div');
            separator.className = 'theia-mobile-projects-card-menu-separator';
            separator.setAttribute('role', 'separator');
            menu.append(separator);

            this.appendCardMenuItem(menu, {
                label: nls.localize('qaap/mobileProjects/cancelTaskRun', 'Cancel run'),
                iconClass: 'codicon-debug-stop',
                danger: true,
                onSelect: () => {
                    console.warn(`[qaap-stop] click origin=card-menu summary=${summary.id}`);
                    void this.host.onCancelConversation(project, summary);
                },
            });
        }

        // Archive / Unarchive — available for all VPS agent tasks (not theia-chat sessions).
        if (!isTheiaChat) {
            this.appendCardMenuItem(menu, {
                label: summary.archived
                    ? nls.localize('qaap/mobileProjects/unarchiveTask', 'Unarchive task')
                    : nls.localize('qaap/mobileProjects/archiveTask', 'Archive task'),
                iconClass: summary.archived ? 'codicon-archive' : 'codicon-archive',
                onSelect: () => { void this.host.onArchiveConversation(project, summary); },
            });
        }

        const separator = document.createElement('div');
        separator.className = 'theia-mobile-projects-card-menu-separator';
        separator.setAttribute('role', 'separator');
        menu.append(separator);

        this.appendCardMenuItem(menu, {
            label: nls.localize('qaap/mobileProjects/deleteTask', 'Delete task'),
            iconClass: 'codicon-trash',
            danger: true,
            disabled: summary.source === 'theia-chat' && !summary.sessionId,
            onSelect: () => { void this.host.onDeleteConversation(project, summary); },
        });

        return menu;
    }

    toggleCardMenu(card: HTMLElement, menu: HTMLElement, menuBtn: HTMLButtonElement): void {
        if (this.openMenu && (this.openMenu === menu || this.openMenuAnchor === menuBtn)) {
            this.closeCardMenu();
            return;
        }
        this.closeCardMenu();
        this.openMenu = menu;
        this.openMenuAnchor = menuBtn;
        this.openMenuCard = card;
        menu.hidden = false;
        menu.classList.add('theia-mod-open', 'theia-mod-floating');
        this.getCardMenuPortal().appendChild(menu);
        menuBtn.setAttribute('aria-expanded', 'true');
        card.classList.add('theia-mod-menu-open');
        window.requestAnimationFrame(() => {
            if (this.openMenu === menu) {
                this.positionCardMenu(menu, menuBtn);
            }
        });
        const scrollEl = this.getCardMenuScrollElement();
        scrollEl.addEventListener('scroll', this.handleScrollReposition, { passive: true });
        window.addEventListener('resize', this.handleWindowResize);
        this.openMenuRepositionDispose.dispose();
        this.openMenuRepositionDispose = Disposable.create(() => {
            scrollEl.removeEventListener('scroll', this.handleScrollReposition);
            window.removeEventListener('resize', this.handleWindowResize);
        });
    }

    closeCardMenu(): void {
        if (!this.openMenu) {
            return;
        }
        const menu = this.openMenu;
        const card = this.openMenuCard ?? menu.closest('.theia-mobile-projects-card');
        const menuBtn = this.openMenuAnchor ?? card?.querySelector('.theia-mobile-projects-card-menu-btn');
        menu.hidden = true;
        menu.classList.remove('theia-mod-open', 'theia-mod-floating');
        this.clearCardMenuPosition(menu);
        if (card && card.contains(menu) === false) {
            card.appendChild(menu);
        }
        card?.classList.remove('theia-mod-menu-open');
        if (menuBtn instanceof HTMLButtonElement) {
            menuBtn.setAttribute('aria-expanded', 'false');
        }
        this.openMenuRepositionDispose.dispose();
        this.openMenuRepositionDispose = Disposable.NULL;
        this.openMenu = undefined;
        this.openMenuAnchor = undefined;
        this.openMenuCard = undefined;
    }

    protected getCardMenuPortal(): HTMLElement {
        return this.host.sessionsSidebar?.isVisible() ? document.body : this.host.root;
    }

    protected getCardMenuScrollElement(): HTMLElement {
        if (this.host.sessionsSidebar?.isVisible()) {
            return this.host.sessionsSidebar.getScrollElement();
        }
        return this.host.scroll;
    }

    protected positionCardMenu(menu: HTMLElement, anchor: HTMLElement): void {
        const margin = 8;
        const gap = 4;
        const anchorRect = anchor.getBoundingClientRect();
        const menuWidth = Math.max(menu.offsetWidth, 168);
        const menuHeight = menu.offsetHeight;
        let top = anchorRect.bottom + gap;
        const maxBottom = window.innerHeight - margin;
        if (top + menuHeight > maxBottom) {
            const aboveTop = anchorRect.top - gap - menuHeight;
            top = aboveTop >= margin ? aboveTop : Math.max(margin, maxBottom - menuHeight);
        }
        let left = anchorRect.right - menuWidth;
        left = Math.max(margin, Math.min(left, window.innerWidth - menuWidth - margin));
        menu.style.top = `${top}px`;
        menu.style.left = `${left}px`;
    }

    protected clearCardMenuPosition(menu: HTMLElement): void {
        menu.style.top = '';
        menu.style.left = '';
        menu.style.right = '';
        menu.style.bottom = '';
        menu.style.position = '';
        menu.style.zIndex = '';
    }

    appendCardMenuItem(menu: HTMLElement, options: MobileProjectsCardMenuItemOptions): void {
        const item = document.createElement('button');
        item.type = 'button';
        item.className = 'theia-mobile-projects-card-menu-item';
        if (options.danger) {
            item.classList.add('theia-mod-danger');
        }
        item.setAttribute('role', 'menuitem');
        if (options.iconClass) {
            const icon = document.createElement('span');
            icon.className = `codicon ${options.iconClass}`;
            icon.setAttribute('aria-hidden', 'true');
            const label = document.createElement('span');
            label.textContent = options.label;
            item.append(icon, label);
        } else {
            item.textContent = options.label;
        }
        item.disabled = !!options.disabled;
        if (options.title) {
            item.title = options.title;
            // A touch screen never shows a tooltip: what the label alone does not explain goes under it (see the stylesheet).
            const label = item.lastElementChild;
            if (label instanceof HTMLElement && (options.disabled || options.explain)) {
                label.dataset.hint = options.title;
            }
        }
        item.addEventListener('click', ev => {
            ev.stopPropagation();
            if (!item.disabled) {
                options.onSelect();
            }
        });
        menu.append(item);
    }

    /** "Start tasks from GitHub issues" for a GitHub project, while the server has the feature on. */
    protected appendGithubIssueTasksItem(menu: HTMLElement, project: MobileProjectEntry): void {
        const github = project.github;
        if (!github || !this.externalTaskOptIns.available) {
            return;
        }
        const enabled = this.externalTaskOptIns.isEnabled(github.owner, github.name);
        this.appendCardMenuItem(menu, {
            label: nls.localize('qaap/mobileProjects/githubIssueTasks', 'Start tasks from GitHub issues'),
            explain: true,
            iconClass: enabled ? 'codicon-check' : 'codicon-circle-large-outline',
            title: enabled
                ? nls.localize('qaap/mobileProjects/githubIssueTasksOnTitle',
                    'On: the label "qaap" or a comment starting with "@qaap" on an issue of {0} starts a task that ends in a pull request.', github.fullName)
                : nls.localize('qaap/mobileProjects/githubIssueTasksOffTitle',
                    'Off: issues of {0} never start tasks. Turning it on also allows Qaap to open pull requests there.', github.fullName),
            onSelect: () => { void this.toggleGithubIssueTasks(github.owner, github.name, !enabled); },
        });
    }

    /** "Trust folder" / "Stop trusting folder" for the project's folder, once the folder is known. */
    protected appendProjectFolderTrustItem(menu: HTMLElement, project: MobileProjectEntry): void {
        const cwd = this.host.projectsService.getProjectCwd(project);
        if (!cwd) {
            return;
        }
        const trusted = this.host.projectsService.folderTrust.isTrusted(cwd);
        this.appendCardMenuItem(menu, {
            label: trusted
                ? nls.localize('qaap/mobileProjects/stopTrustingFolder', 'Stop trusting folder')
                : nls.localize('qaap/mobileProjects/trustFolder', 'Trust folder'),
            iconClass: trusted ? 'codicon-workspace-untrusted' : 'codicon-workspace-trusted',
            explain: true,
            title: trusted
                ? nls.localize('qaap/mobileProjects/stopTrustingFolderTitle', 'Agents stop loading this repository\'s own agent settings, extensions and MCP servers.')
                : nls.localize('qaap/mobileProjects/trustFolderTitle', 'Agents may load this repository\'s own agent settings, extensions and MCP servers.'),
            onSelect: () => { void this.toggleProjectFolderTrust(cwd); },
        });
    }

    /** Flips the decision against a fresh server read, so a stale cache cannot invert the user's choice. */
    protected async toggleProjectFolderTrust(cwd: string): Promise<void> {
        this.closeCardMenu();
        const folderTrust = this.host.projectsService.folderTrust;
        try {
            const status = await folderTrust.client.load(cwd);
            if (!status) {
                throw new Error(nls.localize('qaap/mobileProjects/folderTrustReadFailed', 'the current setting could not be read'));
            }
            const trusted = await folderTrust.setTrusted(cwd, !status.trusted);
            MobileSnackbar.show(trusted
                ? nls.localize('qaap/mobileProjects/folderTrusted', 'This folder is trusted. Agents may load its own settings.')
                : nls.localize('qaap/mobileProjects/folderNotTrusted', 'This folder is not trusted. Agents ignore its own settings.'),
            { kind: 'success', duration: 2600 });
        } catch (error) {
            MobileSnackbar.show(nls.localize('qaap/mobileProjects/folderTrustFailed', 'Could not change folder trust: {0}',
                error instanceof Error ? error.message : String(error)), { kind: 'warning', duration: 4000 });
        }
    }

    protected async toggleGithubIssueTasks(owner: string, repo: string, enabled: boolean): Promise<void> {
        this.closeCardMenu();
        try {
            await this.externalTaskOptIns.setEnabled(owner, repo, enabled);
            MobileSnackbar.show(enabled
                ? nls.localize('qaap/mobileProjects/githubIssueTasksEnabled', 'GitHub issues of {0}/{1} can now start tasks', owner, repo)
                : nls.localize('qaap/mobileProjects/githubIssueTasksDisabled', 'GitHub issues of {0}/{1} no longer start tasks', owner, repo),
            { kind: 'success', duration: 2600 });
        } catch (error) {
            MobileSnackbar.show(nls.localize('qaap/mobileProjects/githubIssueTasksFailed', 'Could not change GitHub issue tasks: {0}',
                error instanceof Error ? error.message : String(error)), { kind: 'warning', duration: 4000 });
        }
    }

    /** "Create PR when done" toggle, plus Allow / Not now while the task PR waits for consent. */
    protected appendTaskPullRequestItems(menu: HTMLElement, summary: QaapAgentConversationSummaryDTO): void {
        const pr = summary.taskPullRequest;
        if (taskPullRequestAwaitsConsent(pr) && pr && isConversationTaskPullRequestEnabled(summary)) {
            const repository = `${pr.owner}/${pr.repo}`;
            this.appendCardMenuItem(menu, {
                label: nls.localize('qaap/mobileProjects/taskPrAllow', 'Allow PRs on {0}', repository),
                iconClass: 'codicon-git-pull-request',
                title: nls.localize('qaap/mobileProjects/taskPrAllowTitle',
                    'Let Qaap push task branches and open pull requests on {0} from now on.', repository),
                onSelect: () => { void this.host.onRespondTaskPullRequestConsent(summary, true); },
            });
            this.appendCardMenuItem(menu, {
                label: nls.localize('qaap/mobileProjects/taskPrNotNow', 'Not now'),
                iconClass: 'codicon-close',
                title: nls.localize('qaap/mobileProjects/taskPrNotNowTitle', 'Do not open a pull request for this task.'),
                onSelect: () => { void this.host.onRespondTaskPullRequestConsent(summary, false); },
            });
        }
        const enabled = isConversationTaskPullRequestEnabled(summary);
        this.appendCardMenuItem(menu, {
            label: nls.localize('qaap/mobileProjects/taskPrWhenDone', 'Create PR when done'),
            iconClass: enabled ? 'codicon-check' : 'codicon-circle-large-outline',
            title: enabled
                ? nls.localize('qaap/mobileProjects/taskPrWhenDoneOnTitle', 'On: when this task is done, Qaap opens a pull request with its evidence.')
                : nls.localize('qaap/mobileProjects/taskPrWhenDoneOffTitle', 'Off: Qaap does not open a pull request for this task.'),
            onSelect: () => { void this.host.onSetConversationTaskPullRequest(summary, !enabled); },
        });
        this.appendTaskPullRequestAutofixItem(menu, summary, enabled);
    }

    /**
     * "Fix CI and reviews automatically": shown once the task has a pull request that the server armed for
     * autofix (or the user turned it off), so it never appears where the feature is off.
     */
    protected appendTaskPullRequestAutofixItem(menu: HTMLElement, summary: QaapAgentConversationSummaryDTO, pullRequestEnabled: boolean): void {
        const onSet = this.host.onSetConversationTaskPullRequestAutofix;
        const offered = summary.pullRequestWatch?.mode === 'autofix' || summary.taskPullRequestAutofix === false;
        if (!onSet || !pullRequestEnabled || !summary.taskPullRequest?.number || !offered) {
            return;
        }
        const enabled = summary.taskPullRequestAutofix !== false;
        this.appendCardMenuItem(menu, {
            label: nls.localize('qaap/mobileProjects/taskPrAutofix', 'Fix CI and reviews automatically'),
            iconClass: enabled ? 'codicon-check' : 'codicon-circle-large-outline',
            title: enabled
                ? nls.localize('qaap/mobileProjects/taskPrAutofixOnTitle',
                    'On: when CI fails or a collaborator reviews the pull request, the agent fixes it (a few attempts, then it asks you).')
                : nls.localize('qaap/mobileProjects/taskPrAutofixOffTitle', 'Off: Qaap does not act on CI failures or reviews of this pull request.'),
            onSelect: () => { void onSet.call(this.host, summary, !enabled); },
        });
    }
}
