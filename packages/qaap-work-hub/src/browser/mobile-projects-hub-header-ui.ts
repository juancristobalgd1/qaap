// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import { FrontendApplicationConfigProvider } from '@theia/core/lib/browser/frontend-application-config-provider';
import { scrollElementTo } from '@theia/qaap-transcript-overlay/lib/common/qaap-prefers-reduced-motion';
import { dismissQaapAccountMenu } from './qaap-workbench-account-menu';
import { readQaapSignedIn } from '@theia/qaap-adapters/lib/browser/qaap-auth-session';
import { isAgentsHubIdleConversationSummary } from '@theia/qaap-shared-core/lib/common/qaap-agents-hub-landing';
import { canOfferQaapBringBack, canOfferQaapMoveToCloud } from '@theia/qaap-shared-core/lib/common/qaap-cloud-handoff-ui-model';
import type { QaapCloudHandoffService } from '@theia/qaap-shared-core/lib/browser/qaap-cloud-handoff-service';
import type { QaapAgentConversationDTO, QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { shouldShowTranscriptEmptyQuickActions } from '@theia/qaap-shared-core/lib/common/qaap-transcript-turn-status';
import type { MobileProjectEntry, MobileProjectsHubView } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import type { MobileProjectsExecutionSurfaceTabsUi } from './mobile-projects-execution-surface-tabs-ui';
import type { MobileProjectsTranscriptHeaderUi } from '@theia/qaap-transcript/lib/browser/mobile-projects-transcript-header-ui';
import type { MobileProjectsTranscriptSheetUi } from './mobile-projects-transcript-sheet-ui';
import { layoutHeaderProjectClusterContents } from './mobile-projects-panel-chrome-ui';
import type { MobileProjectsPullRequestDetailTab } from '@theia/qaap-diff-review/lib/browser/mobile-projects-pull-request-detail-ui';

/** The conversation the header handoff button acts on. */
export interface QaapCloudHandoffHeaderConversation {
    readonly summary: QaapAgentConversationSummaryDTO;
    readonly handoff: QaapAgentConversationSummaryDTO['handoff'];
}

export interface MobileProjectsHubHeaderHost {
    sessionsMenuBtn: HTMLButtonElement;
    /** Desktop Work Hub open-conversation tabs: `eligible` is the agents landing; CSS limits them to desktop. */
    syncConversationTabs?(eligible: boolean): void;
    headerProjectCluster: HTMLElement;
    headerProjectBtn: HTMLButtonElement;
    headerProjectLabelEl: HTMLSpanElement;
    headerConversationsBtn: HTMLButtonElement;
    headerNewChatBtn: HTMLButtonElement;
    headerOverflowMenuBtn: HTMLButtonElement;
    headerCloudHandoffBtn?: HTMLButtonElement;
    cloudHandoff?: QaapCloudHandoffService;
    /** The open transcript conversation (summary + freshest lease) for the header's 1-click handoff button. */
    resolveCloudHandoffHeaderConversation?(): QaapCloudHandoffHeaderConversation | undefined;
    headerBackBtn: HTMLButtonElement;
    titleBlock: HTMLElement;
    titleRow: HTMLElement;
    titleEl: HTMLHeadingElement;
    titleAttentionEl: HTMLSpanElement;
    accountBtn: HTMLButtonElement;
    homeMode: boolean;
    hubView: MobileProjectsHubView;
    agentsHubInlineActive: boolean;
    agentsHubShellActive: boolean;
    transcriptOpenProject: MobileProjectEntry | undefined;
    transcriptOpenSummary: QaapAgentConversationSummaryDTO | undefined;
    transcriptLastConv?: QaapAgentConversationDTO | undefined;
    projects: MobileProjectEntry[];
    pullRequestDetail?: import('@theia/qaap-adapters/lib/common/qaap-github-api-types').QaapGithubPullRequestSummary;
    pullRequestHeaderEl?: HTMLElement;

    isProjectDetailView(): boolean;
    isProjectDiffView(): boolean;
    shouldUseAgentsHubLanding(): boolean;
    resolveAgentsHubShellProject(): MobileProjectEntry | undefined;
    resolveHomePinnedProject(): MobileProjectEntry | undefined;
    cardMenuUi: {
        buildConversationMenu(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO): HTMLElement;
        toggleCardMenu(card: HTMLElement, menu: HTMLElement, menuBtn: HTMLButtonElement): void;
    };
    conversationIndexUi: {
        conversationsForProject(project: MobileProjectEntry): QaapAgentConversationSummaryDTO[];
    };
    composerHeaderUi: import('@theia/qaap-composer/lib/browser/mobile-projects-composer-header-ui').MobileProjectsComposerHeaderUi;
    hubQueryUi: import('@theia/qaap-shared-core/lib/browser/mobile-projects-hub-query-ui').MobileProjectsHubQueryUi;
    projectNavigationUi: import('./mobile-projects-project-navigation-ui').MobileProjectsProjectNavigationUi;
    transcriptHeaderUi: MobileProjectsTranscriptHeaderUi;
    transcriptSheetUi: MobileProjectsTranscriptSheetUi;
    executionSurfaceTabsUi: MobileProjectsExecutionSurfaceTabsUi;
    updateTasksAttentionChrome(): void;
    scroll: HTMLElement;
    lastTitleTap: number;

    closeAgentsHubSession(): void;
    closeProjectDiffView(): void;
    closeProjectDetail(): void;
    openWorkHubSessionsSidebar(): void;
    isPullRequestsSidebarVisible?(): boolean;
    isPullRequestsSidebarOpen?(): boolean;
    pullRequestDetailActiveTab?(): MobileProjectsPullRequestDetailTab;
    setPullRequestDetailTab?(tab: MobileProjectsPullRequestDetailTab): void;
    openPullRequestChat?(): void;
    togglePullRequestMerge?(): void;
    closePullRequestDetail?(): void;
    /** The open pull request's navigation row, owned and kept current by the detail surface. */
    pullRequestDetailTopbar?(): HTMLElement | undefined;
}

export class MobileProjectsHubHeaderUi {
    constructor(protected readonly host: MobileProjectsHubHeaderHost) { }

    renderHeader(): void {
        if (this.host.pullRequestDetail || this.host.isPullRequestsSidebarVisible?.() === true) {
            this.host.syncConversationTabs?.(false);
            this.renderPullRequestHeader();
            return;
        }
        if (this.host.pullRequestHeaderEl) {
            this.host.pullRequestHeaderEl.hidden = true;
            this.host.pullRequestHeaderEl.setAttribute('aria-hidden', 'true');
        }
        // Reset title visibility at the top; the inline-session branch may re-hide it below.
        this.host.titleEl.classList.remove('theia-mod-sr-only');
        const inProjectDetail = this.host.isProjectDetailView();
        const inProjectDiff = this.host.isProjectDiffView();
        const showSessionsMenu = this.host.homeMode
            && this.host.hubView === 'tasks'
            && this.host.shouldUseAgentsHubLanding()
            && !inProjectDetail
            && !inProjectDiff;
        this.host.sessionsMenuBtn.hidden = !showSessionsMenu;
        this.host.sessionsMenuBtn.setAttribute('aria-hidden', showSessionsMenu ? 'false' : 'true');
        this.host.syncConversationTabs?.(showSessionsMenu);
        this.syncHeaderProjectControl(showSessionsMenu);
        const showNewChatBtn = showSessionsMenu && this.resolveHeaderNewChatVisible();
        this.host.headerNewChatBtn.hidden = !showNewChatBtn;
        this.host.headerNewChatBtn.setAttribute('aria-hidden', showNewChatBtn ? 'false' : 'true');
        const showOverflowMenuBtn = showSessionsMenu && this.resolveHeaderOverflowMenuVisible();
        this.host.headerOverflowMenuBtn.hidden = !showOverflowMenuBtn;
        this.host.headerOverflowMenuBtn.setAttribute('aria-hidden', showOverflowMenuBtn ? 'false' : 'true');
        this.syncHeaderCloudHandoffButton(showSessionsMenu);
        const showHeaderBack = inProjectDetail
            || inProjectDiff
            || this.host.hubQueryUi.isSidebarSecondaryHubView()
            || (this.host.agentsHubInlineActive && !this.host.shouldUseAgentsHubLanding());
        this.host.headerBackBtn.hidden = !showHeaderBack;
        this.host.headerBackBtn.setAttribute('aria-hidden', showHeaderBack ? 'false' : 'true');
        this.host.titleBlock.classList.toggle('theia-mod-with-back', showHeaderBack);
        if (this.host.hubQueryUi.isSidebarSecondaryHubView()) {
            this.host.headerBackBtn.title = nls.localize('qaap/mobileProjects/backToAgents', 'Back to agents');
            this.host.headerBackBtn.setAttribute('aria-label', this.host.headerBackBtn.title);
        } else if (inProjectDiff) {
            this.host.headerBackBtn.title = nls.localize('qaap/diff/backToProject', 'Back to project');
            this.host.headerBackBtn.setAttribute('aria-label', this.host.headerBackBtn.title);
        } else {
            this.host.headerBackBtn.title = nls.localize('qaap/mobileProjects/backToProjects', 'Back to projects');
            this.host.headerBackBtn.setAttribute('aria-label', this.host.headerBackBtn.title);
        }

        if (this.host.hubView === 'diff') {
            this.host.titleEl.textContent = nls.localize('qaap/diff/reviewLabel', 'Working changes');
            return;
        }
        if (this.host.hubView === 'tasks') {
            const useAgentsHubLanding = this.host.shouldUseAgentsHubLanding();
            if (this.host.agentsHubInlineActive && this.host.transcriptOpenProject && this.host.transcriptOpenSummary) {
                const transcriptTitle = this.host.transcriptHeaderUi.resolveTranscriptHeaderTitle(
                    this.host.transcriptOpenProject,
                    this.host.transcriptOpenSummary,
                );
                // Keep textContent for screen readers (the element is sr-only, not aria-hidden).
                this.host.titleEl.textContent = transcriptTitle;
                this.host.titleEl.classList.add('theia-mod-sr-only');
            } else {
                this.host.titleEl.textContent = useAgentsHubLanding
                    ? nls.localize('qaap/mobileBottomBar/hubAgents', 'Agents')
                    : nls.localize('qaap/mobileProjects/tasksHubTitle', 'Tasks');
                if (useAgentsHubLanding) {
                    this.host.titleEl.classList.add('theia-mod-sr-only');
                }
            }
            this.host.updateTasksAttentionChrome();
            return;
        }
        if (this.host.hubView === 'review') {
            this.host.titleEl.textContent = nls.localize('qaap/mobileProjects/reviewHubTitle', 'Review');
            this.host.titleAttentionEl.hidden = true;
            this.host.titleAttentionEl.setAttribute('aria-hidden', 'true');
            return;
        }
        if (this.host.hubView === 'workflows') {
            this.host.titleEl.textContent = nls.localize('qaap/mobileProjects/workflowsTitle', 'Workflows');
            return;
        }
        this.host.titleAttentionEl.hidden = true;
        if (inProjectDetail) {
            this.host.titleEl.textContent = this.projectDetailHeaderTitle(this.host.projectNavigationUi.resolveSelectedProject());
            return;
        }
        if (this.host.homeMode && this.host.hubView === 'repos') {
            this.host.titleEl.textContent = nls.localize('qaap/mobileProjects/projectsTitle', 'Projects');
            return;
        }
        if (this.host.homeMode) {
            const appName = FrontendApplicationConfigProvider.get().applicationName?.trim();
            this.host.titleEl.textContent = appName || nls.localize('qaap/mobileProjects/title', 'Work Hub');
            return;
        }
        this.host.titleEl.textContent = nls.localize('qaap/mobileProjects/title', 'Work Hub');
        this.syncAgentsHubAccountChrome();
    }

    protected renderPullRequestHeader(): void {
        const header = this.host.pullRequestHeaderEl;
        if (!header) {
            return;
        }
        const pullRequest = this.host.pullRequestDetail;
        const sidebarVisible = this.host.isPullRequestsSidebarOpen?.()
            ?? this.host.isPullRequestsSidebarVisible?.() === true;
        header.hidden = false;
        header.setAttribute('aria-hidden', 'false');
        header.replaceChildren();

        const leading = document.createElement('div');
        leading.className = 'theia-mobile-work-hub-pull-request-header-leading';
        if (!sidebarVisible) {
            const openSidebar = document.createElement('button');
            openSidebar.type = 'button';
            openSidebar.className = 'theia-mobile-work-hub-pull-request-header-sidebar-toggle';
            openSidebar.title = nls.localize('qaap/pullRequests/openSidebar', 'Open pull requests sidebar');
            openSidebar.setAttribute('aria-label', openSidebar.title);
            openSidebar.innerHTML = '<span class="codicon codicon-layout-sidebar-left" aria-hidden="true"></span>';
            openSidebar.addEventListener('click', event => {
                event.stopPropagation();
                this.host.openWorkHubSessionsSidebar();
            });
            leading.append(openSidebar);
        }

        // An open pull request's own navigation row (back · owner/repo #N ↗ · merge) takes the surface title's
        // place: one header row instead of a "Pull requests" title above a second row.
        const topbar = pullRequest ? this.host.pullRequestDetailTopbar?.() : undefined;
        if (topbar) {
            leading.classList.add('theia-mod-pull-request-open');
            leading.append(topbar);
            header.append(leading);
            return;
        }

        const status = document.createElement('span');
        status.className = 'theia-mobile-work-hub-pull-request-header-status codicon codicon-git-pull-request';
        status.setAttribute('aria-hidden', 'true');
        if (pullRequest?.state === 'merged') {
            status.classList.add('theia-mod-merged');
            status.classList.replace('codicon-git-pull-request', 'codicon-git-merge');
        }
        leading.append(status);

        // No pull request open (or a host without its row): the hub header only names the surface.
        const title = document.createElement('strong');
        title.textContent = nls.localize('qaap/pullRequests/headerTitle', 'Pull requests');
        leading.append(title);
        header.append(leading);
    }

    protected syncHeaderCloudHandoffButton(showSessionsMenu: boolean): void {
        const btn = this.host.headerCloudHandoffBtn;
        if (!btn) {
            return;
        }
        const service = this.host.cloudHandoff;
        const open = this.host.resolveCloudHandoffHeaderConversation?.();
        const summary = open?.summary;
        const eligible = showSessionsMenu
            && this.host.agentsHubInlineActive
            && !!service?.isAvailable()
            && !!summary
            && !isAgentsHubIdleConversationSummary(summary)
            && summary.source !== 'theia-chat';
        if (!eligible || !service || !summary || !open) {
            btn.hidden = true;
            btn.setAttribute('aria-hidden', 'true');
            return;
        }
        const handoff = open.handoff;
        const state = service.stateOf({ id: summary.id, handoff });
        let iconClass: string;
        let label: string;
        let title: string;
        let disabled = false;
        if (state.inFlight) {
            iconClass = 'codicon-loading codicon-modifier-spin';
            label = state.phase === 'moving'
                ? nls.localize('qaap/handoff/header/moving', 'Moving…')
                : nls.localize('qaap/handoff/header/returning', 'Returning…');
            title = label;
            disabled = true;
        } else if (state.phase === 'local') {
            iconClass = 'codicon-cloud-upload';
            label = nls.localize('qaap/handoff/header/moveToCloud', 'Move to cloud');
            disabled = !canOfferQaapMoveToCloud(state, summary.status);
            title = disabled
                ? nls.localize('qaap/handoff/menu/moveWaitTitle', 'Wait for the current turn to finish, then move the conversation.')
                : nls.localize('qaap/handoff/header/moveToCloudTitle', 'Move this conversation to Qaaq cloud to continue on your phone.');
        } else if (state.phase === 'moving') {
            iconClass = 'codicon-cloud-upload';
            label = nls.localize('qaap/handoff/header/retryMove', 'Retry cloud');
            title = nls.localize('qaap/handoff/menu/retryMoveTitle', 'The move was interrupted. Try again: it continues where it stopped.');
        } else {
            iconClass = 'codicon-cloud-download';
            label = nls.localize('qaap/handoff/bringBack', 'Bring back');
            disabled = !canOfferQaapBringBack(state);
            title = nls.localize('qaap/handoff/menu/bringBackTitle', 'Bring this conversation and the cloud\'s work back to this computer.');
        }
        btn.hidden = false;
        btn.setAttribute('aria-hidden', 'false');
        btn.disabled = disabled;
        btn.title = title;
        btn.setAttribute('aria-label', title);
        btn.dataset.handoffPhase = state.phase;
        btn.classList.toggle('qaap-mod-in-cloud', state.phase === 'cloud');
        const nextKey = `${iconClass}|${label}`;
        if (btn.dataset.handoffBtnKey !== nextKey) {
            btn.dataset.handoffBtnKey = nextKey;
            const icon = document.createElement('span');
            icon.className = `codicon ${iconClass}`;
            icon.setAttribute('aria-hidden', 'true');
            const text = document.createElement('span');
            text.className = 'qaap-work-hub-header-cloud-handoff-label';
            text.textContent = label;
            btn.replaceChildren(icon, text);
        }
    }

    syncHeaderProjectControl(showSessionsMenu: boolean): void {
        const project = this.resolveHeaderProject();
        // Outside the Agents sessions surface the control only names the open task's project
        // (e.g. a transcript sheet over another hub), always in the compact folder + name form.
        const showForOpenTask = !showSessionsMenu && !!this.host.transcriptOpenProject;
        const compact = showForOpenTask || this.shouldUseCompactHeaderProjectControl();
        const conversationTitle = compact ? '' : this.resolveHeaderProjectConversationTitle();
        const projectName = project?.name?.trim() ?? '';
        // Never drop the project name: an open conversation reads "project · conversation title".
        const sectionTitle = conversationTitle && projectName
            ? nls.localize('qaap/mobileProjects/headerProjectConversation', '{0} · {1}', projectName, conversationTitle)
            : (conversationTitle || projectName);
        const showProject = (showSessionsMenu || showForOpenTask) && !!project && sectionTitle.length > 0;
        const showConversationSeparator = showProject && !compact && this.headerProjectShowsConversationTitle();
        this.host.headerProjectCluster.hidden = !showProject;
        this.host.headerProjectCluster.setAttribute('aria-hidden', showProject ? 'false' : 'true');
        this.host.headerProjectCluster.classList.toggle('theia-mod-conversation-title', showConversationSeparator);
        this.host.headerProjectCluster.classList.toggle('theia-mod-compact-project', showProject && compact);
        this.host.headerProjectLabelEl.textContent = sectionTitle;
        this.host.headerProjectLabelEl.title = sectionTitle;
        layoutHeaderProjectClusterContents(
            this.host.headerProjectBtn,
            this.host.headerConversationsBtn,
            this.host.headerProjectLabelEl,
            showProject && compact,
        );

        const workspaceContext = this.host.titleBlock.querySelector<HTMLElement>('.qaap-transcript-workspace-context')
            ?? document.createElement('div');
        if (!workspaceContext.parentElement) {
            workspaceContext.className = 'theia-mobile-projects-subtitle qaap-transcript-workspace-context';
            this.host.titleBlock.insertBefore(
                workspaceContext,
                this.host.titleBlock.querySelector('.theia-mobile-projects-subtitle, .theia-mobile-projects-meta'),
            );
        }
        const contextProject = this.host.agentsHubInlineActive ? this.host.transcriptOpenProject : undefined;
        const contextSummary = this.host.agentsHubInlineActive ? this.host.transcriptOpenSummary : undefined;
        if (contextProject && contextSummary && this.host.transcriptHeaderUi.renderTranscriptWorkspaceContext) {
            this.host.transcriptHeaderUi.renderTranscriptWorkspaceContext(workspaceContext, contextProject, contextSummary);
        } else {
            workspaceContext.hidden = true;
            workspaceContext.classList.remove('theia-mod-temporary');
            workspaceContext.replaceChildren();
            workspaceContext.removeAttribute('title');
            workspaceContext.removeAttribute('aria-label');
            delete workspaceContext.dataset.workspaceCwd;
            delete workspaceContext.dataset.projectName;
        }

        this.host.headerConversationsBtn.hidden = !showProject || compact;
        this.host.headerConversationsBtn.setAttribute('aria-hidden', (!showProject || compact) ? 'true' : 'false');
        if (!showProject || !project) {
            return;
        }
        const aria = nls.localize('qaap/composerWorkspace/projectAria', 'Project: {0}', project.name);
        this.host.headerProjectBtn.title = aria;
        this.host.headerProjectBtn.setAttribute('aria-label', aria);
        const conversationsAria = nls.localize('qaap/mobileProjects/taskMenu', 'Task options');
        this.host.headerConversationsBtn.title = conversationsAria;
        this.host.headerConversationsBtn.setAttribute('aria-label', conversationsAria);
        this.host.headerConversationsBtn.setAttribute('aria-haspopup', 'menu');
    }

    /**
     * Empty landing, idle placeholder, pending new chat, or a conversation with
     * no messages yet: folder + project name + one chevron to the repo sheet.
     */
    shouldUseCompactHeaderProjectControl(): boolean {
        if (!this.host.agentsHubInlineActive) {
            return true;
        }
        const summary = this.host.transcriptOpenSummary;
        if (!summary) {
            return true;
        }
        if (isAgentsHubIdleConversationSummary(summary)) {
            return true;
        }
        if (summary.id.startsWith('pending-new-chat-')) {
            return true;
        }
        const cached = this.host.transcriptLastConv?.id === summary.id
            ? this.host.transcriptLastConv
            : undefined;
        if (cached) {
            return shouldShowTranscriptEmptyQuickActions(cached, cached);
        }
        if (typeof summary.messageCount === 'number') {
            return summary.messageCount === 0 && summary.status !== 'streaming';
        }
        return !summary.title?.trim();
    }

    resolveHeaderConversationMenuTarget(): {
        project: MobileProjectEntry;
        summary: QaapAgentConversationSummaryDTO;
    } | undefined {
        if (this.host.agentsHubInlineActive && this.host.transcriptOpenProject && this.host.transcriptOpenSummary) {
            return {
                project: this.host.transcriptOpenProject,
                summary: this.host.transcriptOpenSummary,
            };
        }
        const project = this.resolveHeaderProject();
        if (!project) {
            return undefined;
        }
        const summary = this.host.conversationIndexUi.conversationsForProject(project)[0];
        if (!summary) {
            return undefined;
        }
        return { project, summary };
    }

    openHeaderConversationMenu(anchor: HTMLButtonElement): void {
        const target = this.resolveHeaderConversationMenuTarget();
        if (!target) {
            return;
        }
        const menu = this.host.cardMenuUi.buildConversationMenu(target.project, target.summary);
        this.host.cardMenuUi.toggleCardMenu(this.host.headerProjectCluster, menu, anchor);
    }

    resolveHeaderProject(): MobileProjectEntry | undefined {
        // Any open live task owns the header project. While in the idle shell (no live transcript),
        // the active shell project owns the header project ahead of any leftover transcriptOpenProject.
        const openSummary = this.host.transcriptOpenSummary;
        const hasLiveTranscript = this.host.agentsHubInlineActive
            && this.host.transcriptOpenProject
            && openSummary
            && !isAgentsHubIdleConversationSummary(openSummary);
        if (hasLiveTranscript) {
            return this.host.transcriptOpenProject;
        }
        if (this.host.agentsHubShellActive) {
            const shellProject = this.host.resolveAgentsHubShellProject();
            if (shellProject) {
                return shellProject;
            }
        }
        if (this.host.transcriptOpenProject) {
            return this.host.transcriptOpenProject;
        }
        return this.host.composerHeaderUi.resolveStickyComposerProject(this.host.projects)
            ?? this.host.resolveHomePinnedProject();
    }

    /**
     * Conversation title when an inline session is open; otherwise empty so the
     * header can fall back to the project name. Compact empty/new chats keep the
     * project name on the switcher so one chevron opens the repo sheet.
     */
    resolveHeaderProjectConversationTitle(): string {
        if (this.shouldUseCompactHeaderProjectControl()) {
            return '';
        }
        if (this.host.agentsHubInlineActive && this.host.transcriptOpenSummary) {
            return this.host.transcriptOpenSummary.title?.trim() ?? '';
        }
        return '';
    }

    /** Folder glyph stands for the project; `|` splits it from the open conversation title. */
    headerProjectShowsConversationTitle(): boolean {
        return !this.shouldUseCompactHeaderProjectControl()
            && !!(this.host.agentsHubInlineActive && this.host.transcriptOpenSummary?.title?.trim());
    }

    resolveHeaderNewChatVisible(): boolean {
        if (!this.host.shouldUseAgentsHubLanding()) {
            return false;
        }
        const project = this.resolveHeaderNewChatProject();
        if (!project) {
            return false;
        }
        return this.host.executionSurfaceTabsUi.isChatSurfaceVisible(project);
    }

    resolveHeaderOverflowMenuVisible(): boolean {
        const project = this.resolveHeaderProject();
        return this.host.shouldUseAgentsHubLanding()
            && !!project
            && this.host.executionSurfaceTabsUi.isChatSurfaceVisible(project);
    }

    protected resolveHeaderNewChatProject(): MobileProjectEntry | undefined {
        if (this.host.agentsHubInlineActive && this.host.transcriptOpenProject) {
            return this.host.transcriptOpenProject;
        }
        if (this.host.agentsHubShellActive) {
            return this.host.resolveAgentsHubShellProject();
        }
        // The empty Agents landing has no inline transcript yet, but it still has
        // a selected composer project. Keep New Chat available from the overflow
        // menu in that state as well.
        return this.resolveHeaderProject();
    }

    syncAgentsHubAccountChrome(): void {
        const signedIn = this.readQaapSignedIn();
        this.host.accountBtn.closest('.theia-mobile-projects')?.classList.toggle('theia-mod-signed-out', !signedIn);
        const hideAccount = signedIn && this.host.homeMode && (
            (this.host.hubView === 'tasks' && this.host.shouldUseAgentsHubLanding())
            || this.host.hubQueryUi.isSidebarSecondaryHubView()
        );
        this.host.accountBtn.hidden = hideAccount;
        this.host.accountBtn.style.display = hideAccount ? 'none' : '';
        this.host.accountBtn.setAttribute('aria-hidden', hideAccount ? 'true' : 'false');
        if (hideAccount) {
            dismissQaapAccountMenu();
        }
    }

    readQaapSignedIn(): boolean {
        return readQaapSignedIn();
    }

    projectDetailHeaderTitle(project: MobileProjectEntry | undefined): string {
        if (!project) {
            return nls.localize('qaap/mobileProjects/tasksTitle', 'Tasks');
        }
        return project.name;
    }

    onTitleTap(): void {
        const now = Date.now();
        if (now - this.host.lastTitleTap < 320) {
            scrollElementTo(this.host.scroll, 0, 'smooth');
            this.host.lastTitleTap = 0;
        } else {
            this.host.lastTitleTap = now;
        }
    }

    handleHeaderBackClick(): void {
        // In the inline agents-hub flow, Back used to tear down the whole transcript from any tool
        // surface. Instead, from a tool surface (Plan/Changes/Preview/Files/Terminal) return to
        // Messages first — matching the surface stack the user walked in — and only close the
        // session/transcript once already on Messages. navigateExecutionSurfaceBack is self-guarding
        // (false unless a non-Messages transcript tab is active), so Messages falls through to close.
        if (this.host.agentsHubInlineActive) {
            const inlineProject = this.host.projectNavigationUi.resolveSelectedProject();
            if (inlineProject && this.host.executionSurfaceTabsUi.navigateExecutionSurfaceBack(inlineProject)) {
                return;
            }
        }
        if (this.host.agentsHubInlineActive && this.host.shouldUseAgentsHubLanding()) {
            this.host.closeAgentsHubSession();
            return;
        }
        if (this.host.agentsHubInlineActive) {
            this.host.transcriptSheetUi.closeTranscriptSheet();
            return;
        }
        if (this.host.hubQueryUi.isSidebarSecondaryHubView()) {
            this.host.hubQueryUi.navigateBackFromSidebarSecondaryHub();
            return;
        }
        if (this.host.isProjectDiffView()) {
            this.host.closeProjectDiffView();
            return;
        }
        const project = this.host.projectNavigationUi.resolveSelectedProject();
        if (project && this.host.executionSurfaceTabsUi.navigateExecutionSurfaceBack(project)) {
            return;
        }
        this.host.closeProjectDetail();
    }

}
