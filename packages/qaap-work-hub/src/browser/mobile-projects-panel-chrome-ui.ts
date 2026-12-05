// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { createWorkHubAddActionsIcon } from '@theia/qaap-adapters/lib/browser/qaap-lucide-icons';
import { nls } from '@theia/core/lib/common/nls';
import { Disposable } from '@theia/core/lib/common/disposable';
import {
    createMobileSheetGrabber,
    installMobilePullToRefresh,
    installMobileSheetDragDismiss,
} from '@theia/qaap-mobile-shell/lib/browser/mobile-sheet-gestures';
import { matchesMobileOneColumnLayout } from '@theia/core/lib/browser/shell/mobile-layout-state';
import { MobileSnackbar } from '@theia/qaap-mobile-shell/lib/browser/mobile-snackbar';
import { QAAP_DESKTOP_SESSIONS_SIDEBAR_MEDIA_QUERY } from './mobile-work-hub-sessions-sidebar';
import { createQaapViewModeSwitch } from './qaap-workbench-account-menu';
import { QAAP_NEW_TASK_ICON_CLASS } from './qaap-new-task-icon';
import type { QaapSegmentedFieldController } from '@theia/qaap-shared-core/lib/browser/qaap-mobile-form-ui';
import type { MobileViewToggleId } from '@theia/qaap-shared-core/lib/common/qaap-mobile-work-surface-preference';
/** Panel surface for DOM shell construction and sheet gestures. */
export interface MobileProjectsPanelChromeHost {
    homeMode: boolean;
    root: HTMLElement;
    titleBlock: HTMLElement;
    titleRow: HTMLElement;
    headerBackBtn: HTMLButtonElement;
    sessionsMenuBtn: HTMLButtonElement;
    headerProjectCluster: HTMLElement;
    /** Desktop Work Hub: open-conversation tabs and their "+" (new chat), left of the header. */
    headerConversationTabsHost: HTMLElement;
    /** Desktop Work Hub: the IDE / Work Hub switch at the header's start while the sessions sidebar is closed. */
    headerLeadingSwitchHost: HTMLElement;
    headerProjectBtn: HTMLButtonElement;
    headerProjectLabelEl: HTMLSpanElement;
    headerConversationsBtn: HTMLButtonElement;
    headerNewChatBtn: HTMLButtonElement;
    headerOverflowMenuBtn: HTMLButtonElement;
    titleEl: HTMLHeadingElement;
    titleAttentionEl: HTMLSpanElement;
    headerExecutionCluster: HTMLElement;
    headerPreviewRunHost: HTMLElement;
    headerFilesMoreHost: HTMLElement;
    headerViewModeSwitchHost: HTMLElement;
    headerIdeAgentsSwitchHost: HTMLElement;
    headerExecutionTabsHost: HTMLElement;
    pullRequestHeaderEl: HTMLElement;
    subtitleEl: HTMLElement;
    accountBtn: HTMLButtonElement;
    accountAvatar: HTMLElement;
    headerIdeViewPickerHost: HTMLElement;
    headerSurfacePickerHost: HTMLElement;
    searchToggleBtn: HTMLButtonElement;
    filtersHost: HTMLElement;
    scroll: HTMLElement;
    diffProjectTabsHost: HTMLElement;
    diffWidgetHost: HTMLElement;
    stickyComposerHost: HTMLElement;
    newFabBtn: HTMLButtonElement;
    stickyComposerFabLiftObserver: ResizeObserver | undefined;
    dragDismissDispose: Disposable;
    pullToRefreshDispose: Disposable;
    onAccountClick: () => void;

    handleHeaderBackClick(): void;
    openWorkHubSessionsSidebar(): void;
    onHeaderProjectClick(anchor: HTMLButtonElement): void;
    onHeaderConversationsClick(anchor: HTMLButtonElement): void;
    onHeaderNewChatClick(): Promise<void>;
    onHeaderOverflowMenuClick(event: MouseEvent): void;
    workHubSearchUi: import('./mobile-projects-work-hub-search-ui').MobileProjectsWorkHubSearchUi;
    onNewClick(): Promise<void>;
    onTitleTap(): void;
    composerHeaderUi: import('@theia/qaap-composer/lib/browser/mobile-projects-composer-header-ui').MobileProjectsComposerHeaderUi;
    onHeaderViewModeChange(id: MobileViewToggleId): void;
    onHeaderViewModeReselect?(id: MobileViewToggleId): void;
    updateAccountAvatar(): void;
    hide(): void;
    refreshInboxPullRequests(projects?: import('@theia/qaap-shared-core/lib/browser/mobile-projects-types').MobileProjectEntry[], force?: boolean): Promise<void>;
    refreshProjects(): Promise<void>;
    delegate: { onDismiss(): void };
    hubView: import('@theia/qaap-shared-core/lib/browser/mobile-projects-types').MobileProjectsHubView;
}

/**
 * Work Hub header project cluster:
 * compact empty/new chat: `[folder][project name][chevron]` (one button → repo sheet);
 * open conversation: `[folder][project chevron] [title][task chevron]`.
 */
export function mountHeaderProjectButtonContents(
    cluster: HTMLElement,
    switcher: HTMLButtonElement,
    conversations: HTMLButtonElement,
    labelEl: HTMLSpanElement,
): {
    readonly folder: HTMLSpanElement;
    readonly projectChevron: HTMLSpanElement;
    readonly conversationsChevron: HTMLSpanElement;
} {
    const folder = document.createElement('span');
    folder.className = 'theia-mobile-projects-header-project-folder codicon codicon-folder';
    folder.setAttribute('aria-hidden', 'true');
    const projectChevron = document.createElement('span');
    projectChevron.className = 'theia-mobile-projects-header-project-icon theia-mobile-projects-header-project-switcher-icon codicon codicon-chevron-down';
    projectChevron.setAttribute('aria-hidden', 'true');
    switcher.append(folder, projectChevron);

    labelEl.className = 'theia-mobile-projects-header-project-label';
    const conversationsChevron = document.createElement('span');
    conversationsChevron.className = 'theia-mobile-projects-header-project-icon theia-mobile-projects-header-conversations-icon codicon codicon-chevron-down';
    conversationsChevron.setAttribute('aria-hidden', 'true');
    conversations.append(labelEl, conversationsChevron);

    cluster.append(switcher, conversations);
    return { folder, projectChevron, conversationsChevron };
}

/**
 * Compact empty/new chat puts the project name on the switcher so a single chevron
 * opens the add-repositories sheet. An open conversation restores the dual-button layout.
 */
export function layoutHeaderProjectClusterContents(
    switcher: HTMLButtonElement,
    conversations: HTMLButtonElement,
    labelEl: HTMLSpanElement,
    compact: boolean,
): void {
    const folder = switcher.querySelector('.theia-mobile-projects-header-project-folder');
    const projectChevron = switcher.querySelector('.theia-mobile-projects-header-project-switcher-icon');
    const conversationsChevron = conversations.querySelector('.theia-mobile-projects-header-conversations-icon');
    if (compact) {
        if (folder instanceof HTMLElement && projectChevron instanceof HTMLElement) {
            switcher.append(folder, labelEl, projectChevron);
        } else {
            switcher.append(labelEl);
        }
        return;
    }
    if (folder instanceof HTMLElement && projectChevron instanceof HTMLElement) {
        switcher.append(folder, projectChevron);
    }
    if (conversationsChevron instanceof HTMLElement) {
        conversations.append(labelEl, conversationsChevron);
    } else {
        conversations.append(labelEl);
    }
}

/**
 * The header task title shares a button with the task chevron, but only the chevron (or keyboard
 * activation of the button, whose target is the button itself) opens Task options: a click on the
 * title text must never open the menu that contains "Delete task".
 */
export function isHeaderConversationsMenuTrigger(target: EventTarget | null, button: HTMLElement, labelEl: HTMLElement): boolean {
    return !(target instanceof Node && target !== button && labelEl.contains(target));
}

export class MobileProjectsPanelChromeUi {
    protected headerIdeAgentsSwitch: QaapSegmentedFieldController<MobileViewToggleId> | undefined;
    protected headerLeadingSwitch: QaapSegmentedFieldController<MobileViewToggleId> | undefined;
    protected headerIdeAgentsSwitchMediaDispose: Disposable = Disposable.NULL;

    constructor(protected readonly host: MobileProjectsPanelChromeHost) { }

    constructPanelShell(): HTMLElement {
        const grabber = createMobileSheetGrabber();

        const header = document.createElement('header');
        header.className = 'theia-mobile-projects-header';

        const headerMainRow = document.createElement('div');
        headerMainRow.className = 'theia-mobile-projects-header-main';

        this.host.titleBlock = document.createElement('div');
        this.host.titleBlock.className = 'theia-mobile-projects-title-block';
        this.host.titleRow = document.createElement('div');
        this.host.titleRow.className = 'theia-mobile-projects-title-row';
        this.host.headerBackBtn = document.createElement('button');
        this.host.headerBackBtn.type = 'button';
        this.host.headerBackBtn.className = 'theia-mobile-projects-header-back';
        this.host.headerBackBtn.hidden = true;
        this.host.headerBackBtn.setAttribute('aria-hidden', 'true');
        this.host.headerBackBtn.title = nls.localize('qaap/mobileProjects/backToProjects', 'Back to projects');
        this.host.headerBackBtn.setAttribute('aria-label', this.host.headerBackBtn.title);
        this.host.headerBackBtn.innerHTML = '<span class="codicon codicon-chevron-left" aria-hidden="true"></span>';
        this.host.headerBackBtn.addEventListener('click', ev => {
            ev.stopPropagation();
            this.host.handleHeaderBackClick();
        });
        this.host.sessionsMenuBtn = document.createElement('button');
        this.host.sessionsMenuBtn.type = 'button';
        this.host.sessionsMenuBtn.className = 'theia-mobile-projects-sessions-menu theia-mobile-projects-header-back';
        this.host.sessionsMenuBtn.hidden = true;
        this.host.sessionsMenuBtn.setAttribute('aria-hidden', 'true');
        this.host.sessionsMenuBtn.title = nls.localize('qaap/sessionsSidebar/open', 'Open session history');
        this.host.sessionsMenuBtn.setAttribute('aria-label', this.host.sessionsMenuBtn.title);
        this.host.sessionsMenuBtn.innerHTML = '<svg class="theia-mobile-projects-sessions-menu-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.15" stroke-linecap="round" stroke-linejoin="round" focusable="false" aria-hidden="true"><rect x="1.5" y="1.5" width="13" height="13" rx="2"></rect><path d="M6 2v12"></path></svg>';
        this.host.sessionsMenuBtn.addEventListener('click', ev => {
            ev.preventDefault();
            ev.stopPropagation();
            this.host.openWorkHubSessionsSidebar();
        });
        this.host.headerProjectCluster = document.createElement('div');
        this.host.headerProjectCluster.className = 'theia-mobile-projects-header-project';
        this.host.headerProjectCluster.hidden = true;
        this.host.headerProjectCluster.setAttribute('aria-hidden', 'true');
        this.host.headerProjectBtn = document.createElement('button');
        this.host.headerProjectBtn.type = 'button';
        this.host.headerProjectBtn.className = 'theia-mobile-projects-header-project-switcher';
        this.host.headerProjectBtn.setAttribute('aria-haspopup', 'dialog');
        this.host.headerProjectBtn.title = nls.localize('qaap/mobileProjects/headerProject', 'Switch project');
        this.host.headerProjectBtn.setAttribute('aria-label', this.host.headerProjectBtn.title);
        this.host.headerConversationsBtn = document.createElement('button');
        this.host.headerConversationsBtn.type = 'button';
        this.host.headerConversationsBtn.className = 'theia-mobile-projects-header-conversations';
        this.host.headerConversationsBtn.setAttribute('aria-haspopup', 'menu');
        this.host.headerConversationsBtn.setAttribute('aria-expanded', 'false');
        this.host.headerConversationsBtn.title = nls.localize('qaap/mobileProjects/taskMenu', 'Task options');
        this.host.headerConversationsBtn.setAttribute('aria-label', this.host.headerConversationsBtn.title);
        this.host.headerProjectLabelEl = document.createElement('span');
        mountHeaderProjectButtonContents(
            this.host.headerProjectCluster,
            this.host.headerProjectBtn,
            this.host.headerConversationsBtn,
            this.host.headerProjectLabelEl,
        );
        this.host.headerProjectBtn.addEventListener('click', ev => {
            ev.preventDefault();
            ev.stopPropagation();
            this.host.onHeaderProjectClick(this.host.headerProjectBtn);
        });
        this.host.headerConversationsBtn.addEventListener('click', ev => {
            ev.preventDefault();
            ev.stopPropagation();
            if (!isHeaderConversationsMenuTrigger(ev.target, this.host.headerConversationsBtn, this.host.headerProjectLabelEl)) {
                return;
            }
            this.host.onHeaderConversationsClick(this.host.headerConversationsBtn);
        });
        this.host.headerConversationsBtn.addEventListener('contextmenu', ev => {
            ev.preventDefault();
            ev.stopPropagation();
            this.host.onHeaderConversationsClick(this.host.headerConversationsBtn);
        });
        this.host.titleEl = document.createElement('h1');
        this.host.titleEl.className = 'theia-mobile-projects-title';
        this.host.titleEl.textContent = nls.localize('qaap/mobileProjects/title', 'Work Hub');
        this.host.titleAttentionEl = document.createElement('span');
        this.host.titleAttentionEl.className = 'theia-mobile-projects-title-attention';
        this.host.titleAttentionEl.hidden = true;
        this.host.titleAttentionEl.setAttribute('aria-hidden', 'true');
        this.host.headerExecutionCluster = document.createElement('div');
        this.host.headerExecutionCluster.className = 'theia-mobile-projects-header-execution-cluster';
        this.host.headerPreviewRunHost = document.createElement('div');
        this.host.headerPreviewRunHost.className = 'theia-mobile-projects-header-preview-run';
        this.host.headerPreviewRunHost.hidden = true;
        this.host.headerFilesMoreHost = document.createElement('div');
        this.host.headerFilesMoreHost.className = 'theia-mobile-projects-header-files-more';
        this.host.headerFilesMoreHost.hidden = true;
        this.host.headerViewModeSwitchHost = document.createElement('div');
        this.host.headerViewModeSwitchHost.className = 'theia-mobile-projects-header-view-mode-switch';
        this.host.headerViewModeSwitchHost.hidden = true;
        this.host.headerIdeAgentsSwitchHost = document.createElement('div');
        this.host.headerIdeAgentsSwitchHost.className = 'theia-mobile-projects-header-ide-agents-switch';
        this.headerIdeAgentsSwitch = createQaapViewModeSwitch({
            activeId: this.host.composerHeaderUi.resolveActiveViewToggleId(),
            onSelect: id => this.host.onHeaderViewModeChange(id),
            onReselect: id => this.host.onHeaderViewModeReselect?.(id),
        });
        const headerIdeAgentsSwitchInner = document.createElement('span');
        headerIdeAgentsSwitchInner.className = 'theia-workbench-view-mode-switch';
        headerIdeAgentsSwitchInner.append(this.headerIdeAgentsSwitch.root);
        this.host.headerIdeAgentsSwitchHost.append(headerIdeAgentsSwitchInner);
        // The same switch, for the tabbed desktop header: it lives in the sessions sidebar head, and here
        // (at the start, after the open-sidebar button) only while the sidebar is closed. CSS picks which one shows.
        this.host.headerLeadingSwitchHost = document.createElement('div');
        this.host.headerLeadingSwitchHost.className = 'qaap-work-hub-header-leading-switch';
        this.headerLeadingSwitch = createQaapViewModeSwitch({
            activeId: this.host.composerHeaderUi.resolveActiveViewToggleId(),
            onSelect: id => this.host.onHeaderViewModeChange(id),
            onReselect: id => this.host.onHeaderViewModeReselect?.(id),
        });
        const headerLeadingSwitchInner = document.createElement('span');
        headerLeadingSwitchInner.className = 'theia-workbench-view-mode-switch';
        headerLeadingSwitchInner.append(this.headerLeadingSwitch.root);
        this.host.headerLeadingSwitchHost.append(headerLeadingSwitchInner);
        this.host.headerConversationTabsHost = document.createElement('div');
        this.host.headerConversationTabsHost.className = 'qaap-work-hub-header-conversation-tabs';
        this.host.headerExecutionTabsHost = document.createElement('div');
        this.host.headerExecutionTabsHost.className = 'theia-mobile-projects-header-execution-tabs';
        this.host.headerExecutionTabsHost.hidden = true;
        this.host.pullRequestHeaderEl = document.createElement('div');
        this.host.pullRequestHeaderEl.className = 'theia-mobile-work-hub-pull-request-header';
        this.host.pullRequestHeaderEl.hidden = true;
        this.host.pullRequestHeaderEl.setAttribute('aria-hidden', 'true');
        this.host.subtitleEl = document.createElement('div');
        this.host.subtitleEl.className = this.host.homeMode ? 'theia-mobile-projects-subtitle' : 'theia-mobile-projects-meta';
        this.host.titleRow.append(
            this.host.sessionsMenuBtn,
            this.host.headerLeadingSwitchHost,
            this.host.headerConversationTabsHost,
            this.host.headerProjectCluster,
            this.host.headerBackBtn,
            this.host.titleEl,
            this.host.titleAttentionEl,
        );
        this.host.titleBlock.append(this.host.titleRow, this.host.subtitleEl);

        const actions = document.createElement('div');
        actions.className = 'theia-mobile-projects-header-actions';

        this.host.accountBtn = document.createElement('button');
        this.host.accountBtn.type = 'button';
        this.host.accountBtn.className = 'theia-workbench-nav-btn theia-workbench-account-btn';
        this.host.accountBtn.title = nls.localize('qaap/accountMenu/title', 'Account');
        this.host.accountBtn.setAttribute('aria-haspopup', 'menu');
        this.host.accountAvatar = document.createElement('span');
        this.host.accountAvatar.className = 'theia-workbench-account-avatar';
        this.host.accountAvatar.setAttribute('aria-hidden', 'true');
        this.host.accountBtn.appendChild(this.host.accountAvatar);
        this.host.accountBtn.addEventListener('click', this.host.onAccountClick);
        this.host.headerIdeViewPickerHost = document.createElement('div');
        this.host.headerIdeViewPickerHost.className = 'theia-mobile-projects-header-ide-view-picker';
        this.host.headerIdeViewPickerHost.hidden = true;
        this.host.headerSurfacePickerHost = document.createElement('div');
        this.host.headerSurfacePickerHost.className = 'theia-mobile-projects-header-surface-picker';
        this.host.headerSurfacePickerHost.hidden = true;

        this.host.headerNewChatBtn = document.createElement('button');
        this.host.headerNewChatBtn.type = 'button';
        this.host.headerNewChatBtn.className = 'theia-workbench-nav-btn theia-mobile-projects-new-chat-btn';
        this.host.headerNewChatBtn.hidden = true;
        this.host.headerNewChatBtn.setAttribute('aria-hidden', 'true');
        this.host.headerNewChatBtn.title = nls.localize('qaap/sessionsSidebar/newTask', 'New task');
        this.host.headerNewChatBtn.setAttribute('aria-label', this.host.headerNewChatBtn.title);
        this.host.headerNewChatBtn.innerHTML = `<span class="${QAAP_NEW_TASK_ICON_CLASS}" aria-hidden="true"></span>`;
        this.host.headerNewChatBtn.addEventListener('click', event => {
            event.preventDefault();
            event.stopPropagation();
            void this.host.onHeaderNewChatClick();
        });
        this.host.headerOverflowMenuBtn = document.createElement('button');
        this.host.headerOverflowMenuBtn.type = 'button';
        this.host.headerOverflowMenuBtn.className = 'theia-workbench-nav-btn qaap-work-hub-toolbar-menu-button';
        this.host.headerOverflowMenuBtn.hidden = true;
        this.host.headerOverflowMenuBtn.setAttribute('aria-hidden', 'true');
        this.host.headerOverflowMenuBtn.title = nls.localize('qaap/workHubToolbar/newTaskAndMore', 'New task and more');
        this.host.headerOverflowMenuBtn.setAttribute('aria-label', this.host.headerOverflowMenuBtn.title);
        this.host.headerOverflowMenuBtn.setAttribute('aria-haspopup', 'menu');
        this.host.headerOverflowMenuBtn.setAttribute('aria-expanded', 'false');
        this.host.headerOverflowMenuBtn.append(createWorkHubAddActionsIcon());
        this.host.headerOverflowMenuBtn.addEventListener('click', event => this.host.onHeaderOverflowMenuClick(event));

        this.host.searchToggleBtn = document.createElement('button');
        this.host.searchToggleBtn.type = 'button';
        this.host.searchToggleBtn.className = 'theia-workbench-nav-btn theia-mobile-projects-search-toggle';
        this.host.searchToggleBtn.title = nls.localize('qaap/mobileProjects/searchToggle', 'Search');
        this.host.searchToggleBtn.setAttribute('aria-label', this.host.searchToggleBtn.title);
        this.host.searchToggleBtn.innerHTML = '<span class="codicon codicon-search" aria-hidden="true"></span>';
        this.host.searchToggleBtn.addEventListener('click', event => {
            event.preventDefault();
            event.stopPropagation();
            this.host.workHubSearchUi.openWorkHubSearchQuickPick();
        });

        // The "+" menu sits before the surface picker (Chat ▾), matching the IDE chat header.
        this.host.headerExecutionCluster.append(
            this.host.headerOverflowMenuBtn,
            this.host.headerExecutionTabsHost,
            this.host.headerPreviewRunHost,
            this.host.headerViewModeSwitchHost,
            this.host.headerFilesMoreHost,
        );
        actions.append(
            this.host.headerIdeViewPickerHost,
            this.host.headerSurfacePickerHost,
            this.host.searchToggleBtn,
            this.host.accountBtn,
        );
        headerMainRow.append(
            this.host.titleBlock,
            this.host.headerIdeAgentsSwitchHost,
            this.host.headerExecutionCluster,
            actions,
        );
        header.append(headerMainRow, this.host.pullRequestHeaderEl);
        this.syncHeaderIdeAgentsSwitch();

        this.host.filtersHost = document.createElement('div');
        this.host.filtersHost.className = 'theia-mobile-projects-filters-host';
        this.host.filtersHost.hidden = true;

        this.host.scroll = document.createElement('div');
        this.host.scroll.className = 'theia-mobile-projects-scroll';

        this.host.diffProjectTabsHost = document.createElement('div');
        this.host.diffProjectTabsHost.className = 'theia-mobile-projects-diff-tabs';
        this.host.diffProjectTabsHost.hidden = true;
        this.host.diffWidgetHost = document.createElement('div');
        this.host.diffWidgetHost.className = 'theia-mobile-projects-diff-widget-host';
        this.host.diffWidgetHost.hidden = true;

        this.host.stickyComposerHost = document.createElement('div');
        this.host.stickyComposerHost.className = 'theia-mobile-projects-sticky-composer';
        this.host.stickyComposerHost.hidden = true;

        this.host.newFabBtn = document.createElement('button');
        this.host.newFabBtn.type = 'button';
        this.host.newFabBtn.className = 'theia-mobile-projects-fab';
        this.host.newFabBtn.title = nls.localize('qaap/mobileProjects/new', 'New');
        this.host.newFabBtn.setAttribute('aria-label', nls.localize('qaap/mobileProjects/new', 'New'));
        this.host.newFabBtn.innerHTML = `<span class="${QAAP_NEW_TASK_ICON_CLASS}" aria-hidden="true"></span>`;
        this.host.newFabBtn.hidden = true;
        this.host.newFabBtn.addEventListener('click', () => { void this.host.onNewClick(); });

        this.host.root.append(
            grabber,
            header,
            this.host.filtersHost,
            this.host.scroll,
            this.host.stickyComposerHost,
            this.host.newFabBtn,
        );
        return grabber;
    }

    wirePanelInteractions(grabber: HTMLElement, onAuthSessionChanged: () => void): void {
        if (typeof ResizeObserver !== 'undefined') {
            this.host.stickyComposerFabLiftObserver = new ResizeObserver(() => {
                if (!this.host.stickyComposerHost.hidden) {
                    this.host.composerHeaderUi.updateStickyComposerFabLift();
                }
            });
            this.host.stickyComposerFabLiftObserver.observe(this.host.stickyComposerHost);
        }

        this.host.titleBlock.addEventListener('click', () => this.host.onTitleTap());
        window.addEventListener('qaap-auth-session-changed', onAuthSessionChanged);
        this.host.updateAccountAvatar();
        this.installHeaderIdeAgentsSwitchMediaListener();

        if (!this.host.homeMode) {
            this.host.dragDismissDispose = installMobileSheetDragDismiss({
                target: this.host.root,
                grip: grabber,
                onDismiss: () => {
                    this.host.hide();
                    this.host.delegate.onDismiss();
                },
            });
        }

        this.host.pullToRefreshDispose = installMobilePullToRefresh({
            scroller: this.host.scroll,
            host: this.host.root,
            onRefresh: async () => {
                if (this.host.hubView === 'review') {
                    await this.host.refreshInboxPullRequests(undefined, true);
                }
                await this.host.refreshProjects();
                MobileSnackbar.show(
                    nls.localize('qaap/mobileProjects/refreshed', 'Work Hub refreshed'),
                    { kind: 'success', duration: 1400 },
                );
            },
        });
    }

    syncHeaderIdeAgentsSwitch(): void {
        const visible = !matchesMobileOneColumnLayout()
            && !document.body.classList.contains('theia-mobile-mod-desktop-ide');
        this.host.headerIdeAgentsSwitchHost.hidden = !visible;
        this.host.headerIdeAgentsSwitchHost.style.display = visible ? '' : 'none';
        this.host.headerIdeAgentsSwitchHost.setAttribute('aria-hidden', visible ? 'false' : 'true');
        this.host.headerLeadingSwitchHost.hidden = !visible;
        if (visible) {
            const active = this.host.composerHeaderUi.resolveActiveViewToggleId();
            this.headerIdeAgentsSwitch?.setValue(active);
            this.headerLeadingSwitch?.setValue(active);
        }
    }

    dispose(): void {
        this.headerIdeAgentsSwitchMediaDispose.dispose();
        this.headerIdeAgentsSwitchMediaDispose = Disposable.NULL;
    }

    protected installHeaderIdeAgentsSwitchMediaListener(): void {
        this.headerIdeAgentsSwitchMediaDispose.dispose();
        this.headerIdeAgentsSwitchMediaDispose = Disposable.NULL;
        if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
            return;
        }
        const mq = window.matchMedia(QAAP_DESKTOP_SESSIONS_SIDEBAR_MEDIA_QUERY);
        const onChange = (): void => this.syncHeaderIdeAgentsSwitch();
        mq.addEventListener('change', onChange);
        this.headerIdeAgentsSwitchMediaDispose = Disposable.create(() => mq.removeEventListener('change', onChange));
    }
}
