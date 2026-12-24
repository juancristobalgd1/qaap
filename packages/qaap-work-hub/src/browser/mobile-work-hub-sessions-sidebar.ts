// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import { Disposable, DisposableCollection } from '@theia/core/lib/common/disposable';
import { FrontendApplicationConfigProvider } from '@theia/core/lib/browser/frontend-application-config-provider';
import { matchesMobileNarrowViewport } from '@theia/core/lib/browser/shell/mobile-layout-state';
import { renderQaapAccountAvatarVisual } from './qaap-account-avatar-visual';
import { dismissQaapAccountMenu } from './qaap-workbench-account-menu';
import { installMobilePanelResizeDrag } from '@theia/qaap-mobile-shell/lib/browser/mobile-panel-resize-drag';
import { installMobileVerticalTouchScroll } from '@theia/qaap-mobile-shell/lib/browser/mobile-vertical-touch-scroll';
import { hashString } from '@theia/qaap-shared-core/lib/common/qaap-agent-task-client';
import { setQaapClientErrorBuild } from '@theia/qaap-shared-core/lib/common/qaap-client-error-report';
import { fetchQaapAuthConfig } from '@theia/qaap-adapters/lib/browser/qaap-github-auth-client';
import { MobileSnackbar } from '@theia/qaap-mobile-shell/lib/browser/mobile-snackbar';
import type { QaapTenantBackendUpdate } from '@theia/qaap-shared-core/lib/browser/qaap-tenant-update-client';
import { QaapTenantUpdateService, type QaapTenantUpdateOutcome } from './qaap-tenant-update-service';
import { buildQaapUpdateHoverCardModel } from './qaap-update-hover-card-model';
import { isQaapUpdateHoverCardSupported, QaapUpdateHoverCard } from './qaap-update-hover-card';
import { ensurePullRequestsSurfaceCss } from './ensure-pull-requests-surface-css';
import { TASK_TITLE_OVERFLOW_CLASS } from './mobile-projects-task-title-marquee';
import { QAAP_NEW_TASK_ICON_CLASS } from './qaap-new-task-icon';
import { createLucideCalendarClockIcon } from '@theia/qaap-adapters/lib/browser/qaap-lucide-icons';
import { UsageDialog } from './usage-dialog';
import type { QaapSidebarNoticeService } from '@theia/qaap-shared-core/lib/browser/qaap-sidebar-notice-service';
import { mainChatLabel, QaapMainChatNavEntry, type QaapMainChatNavHost } from './qaap-main-chat-nav-entry';
import { QaapSidebarNoticeButton } from './qaap-sidebar-notice-button';
import { isQaapPluginsMarketplaceEnabled } from '@theia/qaap-composer/lib/common/qaap-plugins-marketplace-entry';

export const QAAP_MOBILE_SESSIONS_SIDEBAR_BODY_CLASS = 'theia-mobile-mod-sessions-sidebar-open';

/** How often the open sidebar re-reads whether a newer build waits for the user's backend. */
const QAAP_BACKEND_UPDATE_POLL_MS = 5 * 60_000;

/**
 * DEV PREVIEW ONLY. `localStorage.setItem('qaap.devPreviewBackendUpdate', '1')` shows the footer update
 * button with a fake pending update (click only logs), so the button and its card can be checked where no
 * tenant update exists (desktop app, local preview). Remove the key to go back to the real status.
 */
export const QAAP_DEV_PREVIEW_BACKEND_UPDATE_KEY = 'qaap.devPreviewBackendUpdate';
const QAAP_DEV_PREVIEW_BACKEND_UPDATE: QaapTenantBackendUpdate = {
    backendBuild: 'abc1234',
    controlPlaneBuild: 'def5678',
    updatePending: true,
    runningTasks: 0,
};

/** localStorage key — first open shows a one-time dismiss hint. */
export const QAAP_SESSIONS_SIDEBAR_DISMISS_HINT_KEY = 'qaap.sessionsSidebar.dismissHintSeen';
export const QAAP_SESSIONS_SIDEBAR_DESKTOP_COLLAPSED_KEY = 'qaap.sessionsSidebar.desktopCollapsed';
export const QAAP_SESSIONS_SIDEBAR_DESKTOP_WIDTH_KEY = 'qaap.sessionsSidebar.desktopWidthPx';

/**
 * The persistent sidebar is a desktop affordance only when the viewport has enough room for the
 * sidebar and the conversation surface, and uses a precise pointer. Narrow windows and touch
 * devices use the sheet layout even when they are wider than 767px.
 * Keep this query in sync with the desktop media block in qaap-work-hub-sessions-sidebar.css.
 */
export const QAAP_DESKTOP_SESSIONS_SIDEBAR_MEDIA_QUERY = '(min-width: 768px) and (pointer: fine)';

const DISMISS_HINT_DURATION_MS = 4200;
/** Quiet time after the last touch/scroll before the pull request list may be rebuilt (covers momentum). */
const PULL_REQUEST_SCROLL_SETTLE_MS = 350;
/** Title marquee measurement, written only on the laid-out list (see refreshTaskTitleMarquee). */
const TASK_TITLE_OVERFLOW_CLASS_MARKUP = new RegExp(` ${TASK_TITLE_OVERFLOW_CLASS}(?=[ "])`, 'g');
const TASK_TITLE_OVERFLOW_STYLE_MARKUP = / style="(?:--qaap-task-title-overflow:[^;"]*;?\s*)?"/g;
/** Row fingerprints stamped on the live list after each paint (sidebar and inbox patchers). */
const ROW_FINGERPRINT_MARKUP = / data-qaap-[a-z-]+-fp="[^"]*"/g;
/** Sticky Projects heading tooltip, written by updateProjectsHeading on the live list only. */
const PROJECTS_HEADING_TITLE_MARKUP = /(class="theia-mobile-tasks-inbox-section-label") title="[^"]*"/g;
/**
 * Per-instance suffix `uniquifySvgIds` appends to every agent icon's gradient ids on each render.
 * `(?<![\w-])` keeps it off `data-*-id="…"` attributes (a conversation id ending in `-<digits>`).
 */
const SVG_INSTANCE_ID_SUFFIX_MARKUP = /((?<![\w-])id="[^"]*?|url\(#[^)]*?)-\d+(?=[")])/g;
const DESKTOP_SIDEBAR_MIN_WIDTH = 240;
const DESKTOP_SIDEBAR_MAX_WIDTH = 460;
const DESKTOP_SIDEBAR_DEFAULT_WIDTH = 328;

/** Holder of the Automations entry's calendar-clock SVG in the sidebar nav. */
const QAAP_AUTOMATIONS_NAV_ICON_CLASS = 'qaap-automations-nav-icon';

export interface MobileWorkHubSessionsSidebarDelegate {
    renderSessionList(host: HTMLElement): void;
    renderPullRequestList?(host: HTMLElement): void;
    onNewChat(): void;
    /** Without it the sidebar has no main chat row. */
    mainChat?: QaapMainChatNavHost;
    onClose(): void;
    /** The IDE / Work Hub switch shown in the head (desktop, sessions mode) where the app name used to be. */
    createViewModeSwitch?(): HTMLElement | undefined;
    storageScope?(): string | undefined;
    onAccountMenu?(anchor: HTMLButtonElement): void;
    onSettings?(): void | Promise<void>;
    onSearch?: () => void;
    onPullRequestSearch?: (anchor: HTMLButtonElement) => void;
    onPullRequestSearchClose?: () => void;
    onPullRequests?: () => void;
    onPullRequestsBack?: () => void;
    /** Opens Automations (scheduled tasks) in the center column. Without it the sidebar has no Automations entry. */
    onAutomations?: () => void;
    /** Opens the plugin marketplace page in the center column. Without it the sidebar has no Plugins entry. */
    onPlugins?: () => void;
    /** Opens GitHub Issues in the center column. */
    onIssues?: () => void;
    /** Closes GitHub Issues and returns to the app (footer Back button). */
    onIssuesBack?: () => void;
    onStartNewProject?: () => void;
    /** Without it the footer has no notices button. */
    sidebarNotices?: QaapSidebarNoticeService;
    isEmbedded?: () => boolean;
    /** Skip DOM rebuild when live ticks did not change visible sidebar rows. */
    shouldSkipSessionListRefresh?(): boolean;
    /** Throttle/defer live sidebar sync during SSE (e.g. user tap guard). */
    shouldDeferSessionListRefresh?(): boolean;
    /** In-place row patch when only live progress/title chrome changed. */
    tryPatchSessionList?(listHost: HTMLElement): boolean;
    rememberSessionListFingerprint?(listHost: HTMLElement): void;
    /** Bind pointer guard on the list host once (prevents click loss during refresh). */
    onSessionListHostReady?(listHost: HTMLElement): void;
}

export interface MobileWorkHubSettingsSidebarSection {
    readonly id: string;
    readonly label: string;
    /** A codicon name, or a factory for an inline SVG icon (Lucide / MCP mark). */
    readonly icon: string | (() => SVGSVGElement);
    /** Heading of the nav group this section opens; sections without one continue the previous group. */
    readonly group?: string;
}

export interface MobileWorkHubSettingsSidebarOptions {
    readonly sections: readonly MobileWorkHubSettingsSidebarSection[];
    readonly activeSectionId: () => string;
    readonly searchValue?: () => string;
    readonly searchReadOnly?: () => boolean;
    readonly onBack: () => void;
    readonly onClose: () => void;
    readonly onSectionSelected: (sectionId: string) => void;
    readonly onSearch: (query: string) => void;
}

/**
 * Full-screen sessions sidebar. List rows are rendered by the
 * delegate via {@link MobileProjectsPanel.createTaskItem} so behaviour matches Tasks inbox.
 */
export class MobileWorkHubSessionsSidebar {
    protected visible = false;
    protected sidebarMode: 'sessions' | 'pullRequests' | 'settings' = 'sessions';
    protected mainChat: QaapMainChatNavEntry | undefined;
    protected automationsNavButton: HTMLButtonElement | undefined;
    protected scrollTouchDispose: Disposable = Disposable.NULL;
    protected dismissHintTimer: number | undefined;
    protected readonly root: HTMLElement;
    protected readonly panel: HTMLElement;
    protected readonly closeBtn: HTMLButtonElement;
    protected readonly searchBtn: HTMLButtonElement;
    /** Settings mode: reveals the settings search field, which stays hidden until asked for. */
    protected readonly settingsSearchBtn: HTMLButtonElement;
    protected readonly settingsSearchField: HTMLElement;
    /** The visible query came from the user (not a section's own query), so closing clears it. */
    protected settingsSearchTyped = false;
    protected readonly pullRequestSearchBtn: HTMLButtonElement;
    protected readonly backBtn: HTMLButtonElement;
    /** Settings and Pull requests: "Back to app" in the footer, where the eye ends after picking an item. */
    protected readonly footBackBtn: HTMLButtonElement;
    protected readonly brand: HTMLElement;
    protected readonly nav: HTMLElement;
    protected readonly settingsHost: HTMLElement;
    protected readonly settingsSearchInput: HTMLInputElement;
    protected readonly settingsSectionLabel: HTMLElement;
    protected readonly settingsNav: HTMLElement;
    protected readonly accountBtn: HTMLButtonElement;
    protected readonly issuesBtn: HTMLButtonElement;
    protected readonly pullRequestsBtn: HTMLButtonElement;
    protected readonly usageBtn: HTMLButtonElement;
    /** Footer warning icon with the active notices (disk space, update ready, signed-out agents...). */
    protected readonly noticeButton: QaapSidebarNoticeButton | undefined;
    protected readonly settingsBtn: HTMLButtonElement;
    /** Built lazily on first open; the sidebar only owns the entry point. */
    protected readonly usageDialog = new UsageDialog();

    /** Opens the Usage dialog (the sidebar footer's chart icon). */
    openUsageDialog(): void {
        this.usageDialog.open();
    }
    protected readonly accountAvatar: HTMLSpanElement;
    protected readonly accountLabel: HTMLSpanElement;
    /** Short deployed git SHA from `/qaap/api/auth/config` (shown next to the account name). */
    protected deployedBuildSha: string | undefined;
    /** Set while the user's backend waits for a newer build (see {@link loadBackendUpdateStatus}). */
    protected backendUpdate: QaapTenantBackendUpdate | undefined;
    /** Applies the pending build for the "Update now" chip; the chip mirrors its phases. */
    protected readonly tenantUpdate = new QaapTenantUpdateService();
    /** "Update ready" footer icon button: a sibling of the account button, never inside it. */
    protected readonly updateChip: HTMLButtonElement;
    protected readonly updateChipIcon: HTMLSpanElement;
    protected readonly updateChipBadge: HTMLSpanElement;
    /** Hover / keyboard-focus card of {@link updateChip} (desktop only). */
    protected readonly updateHoverCard: QaapUpdateHoverCard;
    /** True from the moment the user's update is sent until the page reloads. */
    protected backendUpdating = false;
    /** Set once the periodic re-read of the update state is running (it lives as long as the sidebar). */
    protected backendUpdatePolling = false;
    protected readonly scrollHost: HTMLElement;
    protected readonly listHost: HTMLElement;
    protected settingsOptions: MobileWorkHubSettingsSidebarOptions | undefined;
    protected readonly resizeHandle: HTMLElement;
    /** rAF-throttled: `updateProjectsHeading` measures every group, so run it at most once per frame. */
    protected readonly onProjectsScroll = (): void => {
        if (this.projectsHeadingRaf) {
            return;
        }
        this.projectsHeadingRaf = window.requestAnimationFrame(() => {
            this.projectsHeadingRaf = 0;
            this.updateProjectsHeading();
            this.updateScrollFade();
        });
    };
    /**
     * Edge fades while more tasks/projects sit above or below the fold (`.theia-mod-more-above` /
     * `.theia-mod-more-below`). The top fade starts under the sticky "Projects" heading while it is
     * pinned, so the heading itself never fades.
     */
    protected updateScrollFade(): void {
        const host = this.scrollHost;
        host.classList.toggle('theia-mod-more-below', host.scrollHeight - host.scrollTop - host.clientHeight > 1);
        const moreAbove = host.scrollTop > 1;
        host.classList.toggle('theia-mod-more-above', moreAbove);
        let fadeStart = 0;
        if (moreAbove) {
            const heading = this.listHost.querySelector<HTMLElement>('.theia-mod-sessions-sidebar-projects-head');
            if (heading) {
                const hostTop = host.getBoundingClientRect().top;
                const headingRect = heading.getBoundingClientRect();
                if (headingRect.top - hostTop <= 1) {
                    fadeStart = Math.max(0, Math.round(headingRect.bottom - hostTop));
                }
            }
        }
        host.style.setProperty('--qaap-sidebar-fade-top-start', `${fadeStart}px`);
    }
    protected readonly onOutsideClick = (event: MouseEvent): void => {
        if (!this.visible || !this.root.classList.contains('theia-mod-embedded')) {
            return;
        }
        // The click that opened the sidebar is still bubbling to `document` when show() registers
        // this listener; it predates (or shares a coarsened timestamp with) the open, so it must
        // not count as an outside click.
        if (event.timeStamp <= this.shownAt) {
            return;
        }
        // Settings stays docked beside its content on wide layouts; only the overlay drawer
        // (narrow viewports, IDE chat sidebar) dismisses on an outside click.
        const settings = this.sidebarMode === 'settings';
        if (settings && shouldKeepSessionsSidebarOpenAfterNavigation()) {
            return;
        }
        // The composed path is fixed when the event is dispatched. A control pressed inside the
        // sidebar may re-render its list (filter tabs, chips), detaching the target before this
        // document listener runs, so `root.contains(target)` would wrongly report an outside click.
        const path = event.composedPath();
        if (!(event.target instanceof Node) || path.includes(this.root)) {
            return;
        }
        // In Settings mode the preferences page is the content behind the drawer, so a click on it
        // collapses the drawer (hide() routes to the sheet's onClose) — except the control that opened it.
        const keepOpenSelector = settings
            ? '.theia-qaap-account-menu, .theia-mobile-work-hub-settings-sidebar-toggle-open, .qaap-sidebar-notices'
            : [
                '.theia-qaap-account-menu',
                // The notices layer lives on document.body (outside this root) and handles its own dismissal.
                '.qaap-sidebar-notices',
                '.theia-mobile-work-hub-preferences',
                '.theia-mobile-projects-sessions-menu',
                '.theia-mobile-work-hub-pull-request-header-sidebar-toggle',
                '.theia-mobile-work-hub-sessions-sidebar-head-popover',
            ].join(', ');
        if (path.some(node => node instanceof Element && node.matches(keepOpenSelector))) {
            return;
        }
        this.hide();
    };
    protected projectsHeadingRaf = 0;
    /** `performance.now()` when the sidebar last opened; see `onOutsideClick`. */
    protected shownAt = 0;
    protected dismissHint: HTMLElement | undefined;
    protected resizeDispose: Disposable = Disposable.NULL;
    protected refreshListRaf = 0;
    protected refreshDeferTimer = 0;
    protected listTouchActive = false;
    protected listScrollActiveUntil = 0;
    protected readonly onListTouchStart = (): void => {
        this.listTouchActive = true;
    };
    protected readonly onListTouchEnd = (): void => {
        this.listTouchActive = false;
        this.listScrollActiveUntil = Date.now() + PULL_REQUEST_SCROLL_SETTLE_MS;
    };
    protected readonly onListScrollActivity = (): void => {
        this.listScrollActiveUntil = Date.now() + PULL_REQUEST_SCROLL_SETTLE_MS;
    };
    protected shellResizeRaf = 0;
    protected shellResizeObserver: ResizeObserver | undefined;
    protected shellResizeSettleTimer = 0;
    protected shellResizeFallbackTimer = 0;

    constructor(protected readonly delegate: MobileWorkHubSessionsSidebarDelegate) {
        this.root = document.createElement('aside');
        this.root.className = 'theia-mobile-work-hub-sessions-sidebar';
        this.root.setAttribute('role', 'dialog');
        this.root.setAttribute('aria-modal', 'true');
        this.root.setAttribute('aria-label', nls.localize('qaap/sessionsSidebar/label', 'Sessions and projects'));
        this.root.hidden = true;
        this.root.setAttribute('aria-hidden', 'true');

        const backdrop = document.createElement('div');
        backdrop.className = 'theia-mobile-work-hub-sessions-sidebar-backdrop';
        backdrop.setAttribute('aria-hidden', 'true');

        this.panel = document.createElement('div');
        this.panel.className = 'theia-mobile-work-hub-sessions-sidebar-panel';

        const head = document.createElement('header');
        head.className = 'theia-mobile-work-hub-sessions-sidebar-head';
        this.brand = document.createElement('div');
        this.brand.className = 'theia-mobile-work-hub-sessions-sidebar-brand';
        this.brand.textContent = FrontendApplicationConfigProvider.get().applicationName?.trim()
            || nls.localize('qaap/mobileProjects/title', 'Work Hub');
        this.backBtn = document.createElement('button');
        this.backBtn.type = 'button';
        this.backBtn.className = 'theia-mobile-work-hub-sessions-sidebar-back codicon codicon-chevron-left';
        this.backBtn.title = nls.localizeByDefault('Back');
        this.backBtn.setAttribute('aria-label', this.backBtn.title);
        this.backBtn.hidden = true;
        this.backBtn.addEventListener('click', () => {
            if (this.sidebarMode === 'settings') {
                this.settingsOptions?.onBack();
            } else {
                this.showSessions();
            }
        });
        this.closeBtn = document.createElement('button');
        this.closeBtn.type = 'button';
        this.closeBtn.className = 'theia-mobile-work-hub-sessions-sidebar-close codicon codicon-layout-sidebar-left-off';
        this.closeBtn.title = nls.localizeByDefault('Close');
        this.closeBtn.setAttribute('aria-label', this.closeBtn.title);
        this.closeBtn.addEventListener('click', ev => {
            if (this.closeBtn.classList.contains('theia-mod-close-guarded')) {
                ev.preventDefault();
                ev.stopPropagation();
                return;
            }
            this.hide();
        });
        this.searchBtn = document.createElement('button');
        this.searchBtn.type = 'button';
        this.searchBtn.className = 'theia-mobile-work-hub-sessions-sidebar-search codicon codicon-search';
        this.searchBtn.title = nls.localizeByDefault('Search');
        this.searchBtn.setAttribute('aria-label', this.searchBtn.title);
        this.searchBtn.addEventListener('click', event => {
            event.preventDefault();
            event.stopPropagation();
            this.delegate.onSearch?.();
        });
        this.pullRequestSearchBtn = document.createElement('button');
        this.pullRequestSearchBtn.type = 'button';
        this.pullRequestSearchBtn.className = 'theia-mobile-work-hub-sessions-sidebar-pull-request-search codicon codicon-search';
        this.pullRequestSearchBtn.title = nls.localize('qaap/pullRequests/searchToggle', 'Search pull requests');
        this.pullRequestSearchBtn.setAttribute('aria-label', this.pullRequestSearchBtn.title);
        this.pullRequestSearchBtn.setAttribute('aria-haspopup', 'dialog');
        this.pullRequestSearchBtn.setAttribute('aria-expanded', 'false');
        this.pullRequestSearchBtn.hidden = true;
        this.pullRequestSearchBtn.addEventListener('click', event => {
            event.preventDefault();
            event.stopPropagation();
            this.delegate.onPullRequestSearch?.(this.pullRequestSearchBtn);
        });
        this.settingsSearchBtn = document.createElement('button');
        this.settingsSearchBtn.type = 'button';
        this.settingsSearchBtn.className = 'theia-mobile-work-hub-sessions-sidebar-search theia-mobile-work-hub-sessions-sidebar-settings-search-toggle codicon codicon-search';
        this.settingsSearchBtn.title = nls.localizeByDefault('Search settings');
        this.settingsSearchBtn.setAttribute('aria-label', this.settingsSearchBtn.title);
        this.settingsSearchBtn.setAttribute('aria-expanded', 'false');
        this.settingsSearchBtn.hidden = true;
        this.settingsSearchBtn.addEventListener('click', event => {
            event.preventDefault();
            event.stopPropagation();
            this.toggleSettingsSearch();
        });
        const viewModeSwitch = this.delegate.createViewModeSwitch?.();
        if (viewModeSwitch) {
            const viewModeHost = document.createElement('div');
            viewModeHost.className = 'theia-mobile-work-hub-sessions-sidebar-view-mode';
            viewModeHost.append(viewModeSwitch);
            head.classList.add('qaap-mod-has-view-mode');
            head.append(this.backBtn, viewModeHost, this.brand, this.searchBtn, this.pullRequestSearchBtn, this.settingsSearchBtn, this.closeBtn);
        } else {
            head.append(this.backBtn, this.brand, this.searchBtn, this.pullRequestSearchBtn, this.settingsSearchBtn, this.closeBtn);
        }

        const footer = document.createElement('footer');
        footer.className = 'theia-mobile-work-hub-sessions-sidebar-foot';
        this.updateChip = document.createElement('button');
        this.updateChip.type = 'button';
        this.updateChip.className = 'theia-mobile-work-hub-sessions-sidebar-update';
        this.updateChip.hidden = true;
        this.updateChipIcon = document.createElement('span');
        this.updateChipIcon.className = 'theia-mobile-work-hub-sessions-sidebar-update-icon codicon codicon-sync';
        this.updateChipIcon.setAttribute('aria-hidden', 'true');
        this.updateChipBadge = document.createElement('span');
        this.updateChipBadge.className = 'theia-mobile-work-hub-sessions-sidebar-update-badge codicon codicon-check';
        this.updateChipBadge.setAttribute('aria-hidden', 'true');
        this.updateChip.append(this.updateChipIcon, this.updateChipBadge);
        this.updateChip.addEventListener('click', event => {
            event.stopPropagation();
            void this.runBackendUpdate();
        });
        this.updateHoverCard = new QaapUpdateHoverCard(this.updateChip, () =>
            this.backendUpdate ? buildQaapUpdateHoverCardModel(this.backendUpdate, this.backendUpdating) : undefined);
        this.accountBtn = document.createElement('button');
        this.accountBtn.type = 'button';
        this.accountBtn.className = 'theia-workbench-nav-btn theia-workbench-account-btn theia-mobile-work-hub-sessions-sidebar-account-btn';
        this.accountBtn.title = nls.localizeByDefault('Account');
        this.accountBtn.setAttribute('aria-haspopup', 'menu');
        this.accountAvatar = document.createElement('span');
        this.accountAvatar.className = 'theia-workbench-account-avatar';
        this.accountAvatar.setAttribute('aria-hidden', 'true');
        this.accountLabel = document.createElement('span');
        this.accountLabel.className = 'theia-mobile-work-hub-sessions-sidebar-account-label';
        this.accountBtn.append(this.accountAvatar, this.accountLabel);
        this.accountBtn.addEventListener('click', ev => {
            ev.stopPropagation();
            this.delegate.onAccountMenu?.(this.accountBtn);
        });
        this.issuesBtn = document.createElement('button');
        this.issuesBtn.type = 'button';
        this.issuesBtn.className = 'theia-mobile-work-hub-sessions-sidebar-issues-button codicon codicon-issues';
        this.issuesBtn.title = nls.localize('qaap/sessionsSidebar/issues', 'Issues');
        this.issuesBtn.setAttribute('aria-label', this.issuesBtn.title);
        this.issuesBtn.addEventListener('click', event => {
            event.stopPropagation();
            if (this.sidebarMode === 'pullRequests') {
                this.showSessions();
            }
            this.hideForMobileOverlay();
            this.delegate.onIssues?.();
        });
        this.pullRequestsBtn = document.createElement('button');
        this.pullRequestsBtn.type = 'button';
        this.pullRequestsBtn.className = 'theia-mobile-work-hub-sessions-sidebar-pull-requests-button codicon codicon-git-pull-request';
        this.pullRequestsBtn.title = nls.localize('qaap/sessionsSidebar/pullRequests', 'Pull requests');
        this.pullRequestsBtn.setAttribute('aria-label', this.pullRequestsBtn.title);
        this.pullRequestsBtn.addEventListener('click', event => {
            event.stopPropagation();
            this.showPullRequests();
        });
        this.usageBtn = document.createElement('button');
        this.usageBtn.type = 'button';
        this.usageBtn.className = 'theia-mobile-work-hub-sessions-sidebar-usage-button codicon codicon-graph';
        this.usageBtn.title = nls.localizeByDefault('Usage');
        this.usageBtn.setAttribute('aria-label', this.usageBtn.title);
        this.usageBtn.setAttribute('aria-haspopup', 'dialog');
        this.usageBtn.addEventListener('click', event => {
            event.stopPropagation();
            this.openUsageDialog();
        });
        this.settingsBtn = document.createElement('button');
        this.settingsBtn.type = 'button';
        this.settingsBtn.className = 'theia-mobile-work-hub-sessions-sidebar-settings-button codicon codicon-settings-gear';
        this.settingsBtn.title = nls.localizeByDefault('Settings');
        this.settingsBtn.setAttribute('aria-label', this.settingsBtn.title);
        this.settingsBtn.addEventListener('click', event => {
            event.stopPropagation();
            void this.delegate.onSettings?.();
        });
        this.footBackBtn = document.createElement('button');
        this.footBackBtn.type = 'button';
        this.footBackBtn.className = 'theia-mobile-work-hub-sessions-sidebar-foot-back';
        this.footBackBtn.hidden = true;
        const footBackIcon = document.createElement('span');
        footBackIcon.className = 'codicon codicon-arrow-left';
        footBackIcon.setAttribute('aria-hidden', 'true');
        const footBackLabel = document.createElement('span');
        footBackLabel.textContent = nls.localize('qaap/sessionsSidebar/backToApp', 'Back to app');
        this.footBackBtn.append(footBackIcon, footBackLabel);
        this.footBackBtn.addEventListener('click', () => {
            if (this.sidebarMode === 'settings') {
                this.settingsOptions?.onBack();
            } else if (this.sidebarMode === 'pullRequests') {
                this.showSessions();
            } else if (this.root.classList.contains('theia-mod-issues')) {
                this.delegate.onIssuesBack?.();
            } else {
                this.showSessions();
            }
        });
        this.noticeButton = this.delegate.sidebarNotices ? new QaapSidebarNoticeButton(this.delegate.sidebarNotices) : undefined;
        footer.append(this.footBackBtn, this.accountBtn, this.updateChip);
        if (this.noticeButton) {
            footer.append(this.noticeButton.button);
        }
        footer.append(this.issuesBtn, this.pullRequestsBtn, this.usageBtn, this.settingsBtn);
        this.updateAccountAvatar();
        this.loadDeployedBuildSha();

        this.nav = document.createElement('nav');
        this.nav.className = 'theia-mobile-work-hub-sessions-sidebar-nav';
        this.nav.setAttribute('aria-label', nls.localize('qaap/sessionsSidebar/navLabel', 'Sidebar shortcuts'));
        this.nav.append(
            ...this.createMainChatNavButton(),
            this.createNavButton(
                QAAP_NEW_TASK_ICON_CLASS,
                nls.localize('qaap/sessionsSidebar/newTask', 'New task'),
                () => {
                    this.hideForMobileOverlay();
                    this.delegate.onNewChat();
                },
            ),
            ...this.createAutomationsNavButton(),
            ...this.createPluginsNavButton(),
        );
        this.settingsHost = document.createElement('div');
        this.settingsHost.className = 'theia-mobile-work-hub-sessions-sidebar-settings';
        this.settingsHost.hidden = true;
        const settingsSearch = document.createElement('label');
        settingsSearch.className = 'theia-mobile-work-hub-settings-search';
        settingsSearch.hidden = true;
        this.settingsSearchField = settingsSearch;
        const settingsSearchIcon = document.createElement('span');
        settingsSearchIcon.className = 'codicon codicon-search';
        settingsSearchIcon.setAttribute('aria-hidden', 'true');
        this.settingsSearchInput = document.createElement('input');
        this.settingsSearchInput.type = 'search';
        this.settingsSearchInput.placeholder = nls.localizeByDefault('Search settings');
        this.settingsSearchInput.setAttribute('aria-label', nls.localizeByDefault('Search settings'));
        this.settingsSearchInput.addEventListener('input', () => {
            this.settingsSearchTyped = true;
            this.settingsOptions?.onSearch(this.settingsSearchInput.value);
            this.renderSettingsSidebar();
        });
        this.settingsSearchInput.addEventListener('keydown', event => {
            if (event.key === 'Escape') {
                event.stopPropagation();
                this.setSettingsSearchOpen(false);
            }
        });
        settingsSearch.append(settingsSearchIcon, this.settingsSearchInput);
        this.settingsSectionLabel = document.createElement('div');
        this.settingsSectionLabel.className = 'theia-mobile-work-hub-settings-section-label';
        this.settingsSectionLabel.textContent = nls.localizeByDefault('Settings');
        this.settingsNav = document.createElement('nav');
        this.settingsNav.className = 'theia-mobile-work-hub-settings-nav';
        this.settingsNav.setAttribute('aria-label', nls.localize('qaap/workHubSettings/navigationLabel', 'Work Hub settings sections'));
        this.settingsHost.append(settingsSearch, this.settingsSectionLabel, this.settingsNav);
        this.scrollHost = document.createElement('div');
        this.scrollHost.className = 'theia-mobile-work-hub-sessions-sidebar-scroll';
        this.scrollHost.addEventListener('scroll', this.onProjectsScroll, { passive: true });
        // Capture so scrolls of nested hosts (the pull request results list) count too.
        this.scrollHost.addEventListener('scroll', this.onListScrollActivity, { capture: true, passive: true });
        this.scrollHost.addEventListener('touchstart', this.onListTouchStart, { capture: true, passive: true });
        this.scrollHost.addEventListener('touchend', this.onListTouchEnd, { capture: true, passive: true });
        this.scrollHost.addEventListener('touchcancel', this.onListTouchEnd, { capture: true, passive: true });
        this.listHost = document.createElement('div');
        this.listHost.className = 'theia-mobile-work-hub-sessions-sidebar-list';
        this.scrollHost.append(this.listHost);
        // Re-evaluate the bottom fade when the list re-renders or the sidebar resizes.
        const fadeObserverCtor = this.scrollHost.ownerDocument.defaultView?.ResizeObserver;
        if (fadeObserverCtor) {
            const fadeObserver = new fadeObserverCtor(() => this.updateScrollFade());
            fadeObserver.observe(this.scrollHost);
            fadeObserver.observe(this.listHost);
        }
        this.delegate.onSessionListHostReady?.(this.listHost);

        this.panel.append(head, this.nav, this.settingsHost, this.scrollHost, footer);

        this.resizeHandle = document.createElement('div');
        this.resizeHandle.className = 'theia-mobile-work-hub-sessions-sidebar-resize-handle';
        this.resizeHandle.setAttribute('role', 'separator');
        this.resizeHandle.setAttribute('aria-orientation', 'vertical');
        this.resizeHandle.setAttribute('aria-label', nls.localize('qaap/sessionsSidebar/resize', 'Resize sidebar'));
        this.resizeHandle.tabIndex = 0;

        this.root.append(backdrop, this.panel, this.resizeHandle);

        this.onKeyDown = this.onKeyDown.bind(this);
        this.onResizeHandleKeyDown = this.onResizeHandleKeyDown.bind(this);
        this.installDesktopWidthPreference();
    }

    get node(): HTMLElement {
        return this.root;
    }

    getScrollElement(): HTMLElement {
        return this.scrollHost;
    }

    isVisible(): boolean {
        return this.visible;
    }

    isPullRequestsVisible(): boolean {
        return this.visible && this.sidebarMode === 'pullRequests';
    }

    isPullRequestsModeActive(): boolean {
        return this.sidebarMode === 'pullRequests';
    }

    showPullRequests(): void {
        this.showPullRequestsModeWithoutRefresh();
        this.refreshList({ force: true });
        this.delegate.onPullRequests?.();
    }

    showSessions(): void {
        this.showSessionsModeWithoutRefresh();
        this.delegate.onPullRequestsBack?.();
        this.refreshList({ force: true });
    }

    showSettings(options: MobileWorkHubSettingsSidebarOptions): void {
        this.settingsOptions = options;
        this.showSettingsModeWithoutRefresh();
        this.show();
    }

    /**
     * Keep the sidebar's mounting mode in sync when the viewport crosses the responsive breakpoint.
     * The panel can move from an in-panel mobile overlay to the desktop body grid while it stays
     * open, so this state cannot be set only once during show().
     */
    syncEmbeddedState(embedded: boolean): void {
        this.root.classList.toggle('theia-mod-embedded', embedded);
        if (!this.visible) {
            return;
        }
        document.body.classList.toggle(QAAP_MOBILE_SESSIONS_SIDEBAR_BODY_CLASS, !embedded);
    }

    show(): void {
        this.noticeButton?.refresh();
        if (this.visible) {
            this.shownAt = performance.now();
            this.root.hidden = false;
            this.root.setAttribute('aria-hidden', 'false');
            this.syncEmbeddedState(this.delegate.isEmbedded?.() === true);
            this.root.classList.add('theia-mod-visible');
            if (this.sidebarMode === 'settings') {
                this.renderSettingsSidebar();
            } else {
                this.refreshList();
            }
            return;
        }
        if (this.sidebarMode === 'pullRequests') {
            this.showPullRequestsModeWithoutRefresh();
        } else if (this.sidebarMode === 'settings') {
            this.showSettingsModeWithoutRefresh();
        } else {
            this.showSessionsModeWithoutRefresh();
        }
        this.visible = true;
        this.shownAt = performance.now();
        clearDesktopSessionsSidebarCollapsed(this.delegate.storageScope?.());
        this.root.hidden = false;
        this.root.setAttribute('aria-hidden', 'false');
        this.syncEmbeddedState(this.delegate.isEmbedded?.() === true);
        void this.root.offsetWidth;
        this.root.classList.add('theia-mod-visible');
        document.addEventListener('keydown', this.onKeyDown, true);
        document.addEventListener('click', this.onOutsideClick);
        this.guardSidebarCloseButton(this.closeBtn);
        this.installDesktopResize();
        this.updateAccountAvatar();
        if (this.sidebarMode !== 'settings') {
            this.refreshList();
        }
        this.maybeShowDismissHint();
        this.notifyShellResize();
    }

    updateAccountAvatar(): void {
        renderQaapAccountAvatarVisual(this.accountAvatar, { titleTarget: this.accountBtn });
        this.syncAccountLabel();
    }

    /**
     * Account label: the account name only. A known deployed build is exposed as the label tooltip.
     */
    protected syncAccountLabel(): void {
        const name = this.accountBtn.title.trim()
            || nls.localizeByDefault('Account');
        this.accountLabel.replaceChildren();
        const nameEl = document.createElement('span');
        nameEl.className = 'theia-mobile-work-hub-sessions-sidebar-account-name';
        nameEl.textContent = name;
        this.accountLabel.append(nameEl);
        // The deployed build stays out of the footer; it is kept in the account tooltip for support.
        const build = this.deployedBuildSha?.trim();
        this.accountLabel.title = build
            ? nls.localize('qaap/sessionsSidebar/deployedBuild', 'Deployed build {0}', build)
            : '';
    }

    /**
     * Shows the footer update button (sync glyph, check badge, accent ring) while a newer build waits for the
     * user's backend. Desktop pointers get the hover card ({@link updateHoverCard}); touch keeps the native
     * tooltip with the reason (applied now, or when the running tasks finish / on the next session) and builds.
     */
    protected renderUpdateChip(): void {
        const update = this.backendUpdate;
        this.updateChip.hidden = !update;
        if (!update || this.backendUpdating) {
            if (!update) {
                this.updateHoverCard.hide();
            }
            return;
        }
        this.updateChip.disabled = false;
        this.updateChip.setAttribute('aria-busy', 'false');
        this.updateChip.classList.remove('theia-mod-busy');
        this.updateChipIcon.classList.remove('theia-mod-spin');
        this.updateChipBadge.hidden = false;
        this.updateChip.setAttribute('aria-label', nls.localize('qaap/sessionsSidebar/backendUpdateAria', 'Update Qaap now'));
        this.syncUpdateChipTitle(this.backendUpdateTooltip(update));
        this.updateHoverCard.refresh();
    }

    /** Button while the update is sent: disabled, spinning and busy, until the page reloads. */
    protected renderUpdatingChip(): void {
        this.updateChip.hidden = false;
        this.updateChip.disabled = true;
        this.updateChip.setAttribute('aria-busy', 'true');
        this.updateChip.classList.add('theia-mod-busy');
        this.updateChipIcon.classList.add('theia-mod-spin');
        this.updateChipBadge.hidden = true;
        this.updateChip.setAttribute('aria-label', nls.localize('qaap/sessionsSidebar/backendUpdatingAria', 'Updating Qaap'));
        this.syncUpdateChipTitle(nls.localize('qaap/sessionsSidebar/backendUpdating', 'Updating…'));
        this.updateHoverCard.refresh();
    }

    /** Native tooltip only where the hover card is not shown (touch, narrow layouts). */
    protected syncUpdateChipTitle(title: string): void {
        if (isQaapUpdateHoverCardSupported()) {
            this.updateChip.removeAttribute('title');
        } else {
            this.updateChip.title = title;
        }
    }

    /** DEV PREVIEW ONLY: the fake update of {@link QAAP_DEV_PREVIEW_BACKEND_UPDATE_KEY}, when that key is set. */
    protected devPreviewBackendUpdate(): QaapTenantBackendUpdate | undefined {
        try {
            return globalThis.localStorage?.getItem(QAAP_DEV_PREVIEW_BACKEND_UPDATE_KEY) === '1' ? QAAP_DEV_PREVIEW_BACKEND_UPDATE : undefined;
        } catch {
            return undefined;
        }
    }

    protected backendUpdateTooltip(update: QaapTenantBackendUpdate): string {
        const message = update.reason === 'agent-turns-running'
            ? nls.localize('qaap/sessionsSidebar/backendUpdateWhenTurnsFinish',
                'Update ready — applies when your running tasks finish')
            : nls.localize('qaap/sessionsSidebar/backendUpdateNextStart',
                'Update ready — applies on your next session');
        const versions = nls.localize('qaap/sessionsSidebar/backendUpdateVersions',
            'Running build {0}; new build {1}',
            update.backendBuild ?? '?', update.controlPlaneBuild ?? '?');
        return `${message}. ${versions}.`;
    }

    /**
     * Loads the deployed-build SHA from `/qaap/api/auth/config` for the account tooltip, and starts re-reading
     * the backend update state (see {@link startBackendUpdateRefresh}). The SHA is omitted when the fetch fails.
     */
    protected loadDeployedBuildSha(): void {
        void fetchQaapAuthConfig().then(config => {
            const build = config.build?.trim();
            setQaapClientErrorBuild(build);
            this.deployedBuildSha = build || undefined;
            if (this.root.isConnected || this.accountLabel.isConnected) {
                this.syncAccountLabel();
            }
        }).catch(() => undefined);
        void this.loadBackendUpdateStatus();
        this.startBackendUpdateRefresh();
    }

    /** Re-reads the update state every few minutes and when the tab becomes visible again. */
    protected startBackendUpdateRefresh(): void {
        if (this.backendUpdatePolling) {
            return;
        }
        this.backendUpdatePolling = true;
        const view = document.defaultView ?? globalThis as unknown as Window;
        view.setInterval(() => void this.loadBackendUpdateStatus(), QAAP_BACKEND_UPDATE_POLL_MS);
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible') {
                void this.loadBackendUpdateStatus();
            }
        });
    }

    /**
     * Reads whether a newer build waits for the user's backend (the runtime status, the one source of that
     * state). Silent on failure: the sidebar works without the chip.
     */
    protected async loadBackendUpdateStatus(): Promise<void> {
        const preview = this.devPreviewBackendUpdate();
        if (preview) {
            this.backendUpdate = preview;
            this.renderUpdateChip();
            return;
        }
        try {
            const update = await this.tenantUpdate.readBackendUpdate();
            this.backendUpdate = update?.updatePending ? update : undefined;
        } catch {
            // Informational only: keep the last known state.
            return;
        }
        if (!this.backendUpdating) {
            this.renderUpdateChip();
        }
    }

    /**
     * "Update now": confirms when agent turns run (inside the service), applies the update and reloads the
     * page. A failure restores the chip and says so; a declined confirmation changes nothing.
     */
    protected async runBackendUpdate(): Promise<void> {
        if (this.backendUpdating || !this.backendUpdate) {
            return;
        }
        if (this.backendUpdate === QAAP_DEV_PREVIEW_BACKEND_UPDATE) {
            // DEV PREVIEW ONLY: never apply the fake update.
            console.info('[qaap] dev preview: "Update now" clicked; nothing is applied.');
            return;
        }
        const started = this.tenantUpdate.onDidStartApplying(() => {
            this.backendUpdating = true;
            this.renderUpdatingChip();
        });
        let outcome: QaapTenantUpdateOutcome;
        try {
            outcome = await this.tenantUpdate.updateNow(this.backendUpdate.runningTasks);
        } finally {
            started.dispose();
        }
        if (outcome === 'failed') {
            this.backendUpdating = false;
            this.renderUpdateChip();
            MobileSnackbar.show(nls.localize('qaap/sessionsSidebar/backendUpdateFailed',
                'Could not update Qaap. Check your connection and try again.'));
        } else if (outcome === 'nothing') {
            this.backendUpdating = false;
            await this.loadBackendUpdateStatus();
        }
    }

    /** Evita ghost-tap en la posición del botón de cerrar al abrir. */
    protected guardSidebarCloseButton(closeBtn: HTMLButtonElement): void {
        closeBtn.classList.add('theia-mod-close-guarded');
        window.setTimeout(() => {
            closeBtn.classList.remove('theia-mod-close-guarded');
        }, 420);
    }

    /** Install iOS touch scroll fallback once per scroll host — avoid reinstall on every SSE tick. */
    protected ensureScrollTouchFallback(): void {
        if (this.scrollHost.dataset.theiaMobileScrollY === 'true') {
            return;
        }
        this.scrollTouchDispose.dispose();
        delete this.scrollHost.dataset.theiaMobileScrollY;
        this.scrollTouchDispose = installMobileVerticalTouchScroll(this.scrollHost);
    }

    hide(options?: { readonly persistDesktopCollapse?: boolean }): void {
        if (!this.visible) {
            document.body.classList.remove(QAAP_MOBILE_SESSIONS_SIDEBAR_BODY_CLASS);
            return;
        }
        const isSettings = this.sidebarMode === 'settings';
        this.noticeButton?.closePopover();
        dismissQaapAccountMenu();
        this.delegate.onPullRequestSearchClose?.();
        this.scrollTouchDispose.dispose();
        delete this.scrollHost.dataset.theiaMobileScrollY;
        this.resizeDispose.dispose();
        this.hideDismissHint();
        // Only an explicit collapse in Work Hub should persist across tabs/reloads; panel teardown
        // (e.g. switching to Desktop IDE) or dismissing an overlay in IDE mode must not collapse
        // the user's docked Work Hub sidebar.
        if (options?.persistDesktopCollapse !== false
            && !document.body.classList.contains('theia-mobile-mod-desktop-ide')) {
            markDesktopSessionsSidebarCollapsed(this.delegate.storageScope?.());
        }
        this.visible = false;
        this.root.classList.remove('theia-mod-visible');
        this.root.setAttribute('aria-hidden', 'true');
        // Always clear the body class. Embedded mode can flip after show(); leaving the class
        // stuck hides the Work Hub composer via visibility:hidden (pointer:coarse CSS).
        document.body.classList.remove(QAAP_MOBILE_SESSIONS_SIDEBAR_BODY_CLASS);
        document.removeEventListener('keydown', this.onKeyDown, true);
        document.removeEventListener('click', this.onOutsideClick);
        window.setTimeout(() => {
            if (!this.visible) {
                this.root.hidden = true;
            }
        }, 280);
        if (isSettings) {
            this.settingsOptions?.onClose();
        } else {
            this.delegate.onClose();
        }
        this.notifyShellResize();
    }

    protected showSessionsModeWithoutRefresh(): void {
        this.sidebarMode = 'sessions';
        void this.mainChat?.refreshAvailability();
        this.settingsOptions = undefined;
        this.root.classList.remove('theia-mod-settings');
        this.root.classList.remove('theia-mod-pull-requests');
        this.root.setAttribute('aria-label', nls.localize('qaap/sessionsSidebar/label', 'Sessions and projects'));
        this.backBtn.hidden = true;
        this.footBackBtn.hidden = !this.root.classList.contains('theia-mod-issues');
        this.searchBtn.hidden = false;
        this.settingsSearchBtn.hidden = true;
        this.pullRequestSearchBtn.hidden = true;
        this.nav.hidden = false;
        this.settingsHost.hidden = true;
        this.scrollHost.hidden = false;
        this.delegate.onPullRequestSearchClose?.();
        this.brand.textContent = FrontendApplicationConfigProvider.get().applicationName?.trim()
            || nls.localize('qaap/mobileProjects/title', 'Work Hub');
    }

    protected showPullRequestsModeWithoutRefresh(): void {
        void ensurePullRequestsSurfaceCss();
        this.sidebarMode = 'pullRequests';
        this.settingsOptions = undefined;
        this.root.classList.remove('theia-mod-settings');
        this.root.classList.add('theia-mod-pull-requests');
        this.root.setAttribute('aria-label', nls.localize('qaap/pullRequests/sidebarLabel', 'Pull requests'));
        // Same as Settings: Back lives in the footer, where the eye ends after scrolling the list.
        this.backBtn.hidden = true;
        this.footBackBtn.hidden = false;
        this.searchBtn.hidden = true;
        this.settingsSearchBtn.hidden = true;
        this.pullRequestSearchBtn.hidden = false;
        this.nav.hidden = true;
        this.settingsHost.hidden = true;
        this.scrollHost.hidden = false;
        this.brand.textContent = nls.localize('qaap/sessionsSidebar/pullRequests', 'Pull requests');
    }

    protected showSettingsModeWithoutRefresh(): void {
        this.sidebarMode = 'settings';
        this.root.classList.add('theia-mod-settings');
        this.root.classList.remove('theia-mod-pull-requests');
        this.root.setAttribute('aria-label', nls.localizeByDefault('Settings'));
        // Back lives in the footer here: after picking a section the eye is at the bottom, not the header.
        this.backBtn.hidden = true;
        this.footBackBtn.hidden = false;
        this.searchBtn.hidden = true;
        this.settingsSearchBtn.hidden = false;
        this.pullRequestSearchBtn.hidden = true;
        this.nav.hidden = true;
        this.settingsHost.hidden = false;
        this.scrollHost.hidden = true;
        this.delegate.onPullRequestSearchClose?.();
        this.brand.textContent = nls.localizeByDefault('Settings');
        this.renderSettingsSidebar();
    }

    protected toggleSettingsSearch(): void {
        this.setSettingsSearchOpen(this.settingsSearchField.hidden);
    }

    /** Shows and focuses the settings search field, or hides it and clears any query. */
    protected setSettingsSearchOpen(open: boolean): void {
        this.settingsSearchField.hidden = !open;
        this.settingsSearchBtn.setAttribute('aria-expanded', String(open));
        this.settingsSearchBtn.classList.toggle('theia-mod-active', open);
        if (open) {
            this.settingsSearchInput.focus();
            return;
        }
        if (this.settingsSearchTyped && this.settingsSearchInput.value && !this.settingsSearchInput.readOnly) {
            this.settingsSearchInput.value = '';
            this.settingsOptions?.onSearch('');
            this.renderSettingsSidebar();
        }
        this.settingsSearchTyped = false;
        this.settingsSearchBtn.focus();
    }

    /**
     * Re-sync the selected Settings section in the visible sidebar menu after the owner
     * changed it (e.g. a nav click or a deep link). Toggles the existing items in place so
     * keyboard focus on the clicked item is kept.
     */
    refreshSettingsNavigation(): void {
        const options = this.settingsOptions;
        if (!options || this.sidebarMode !== 'settings') {
            return;
        }
        const activeSectionId = options.activeSectionId();
        for (const item of this.settingsNav.querySelectorAll<HTMLButtonElement>('[data-qaap-settings-section]')) {
            const selected = item.dataset.qaapSettingsSection === activeSectionId;
            item.classList.toggle('theia-mod-selected', selected);
            item.setAttribute('aria-current', selected ? 'page' : 'false');
        }
    }

    /** Re-draws the settings menu from the options' current sections (one appeared or went away after it rendered). */
    refreshSettingsSections(): void {
        if (this.settingsOptions && this.sidebarMode === 'settings') {
            this.renderSettingsSidebar();
        }
    }

    protected renderSettingsSidebar(): void {
        const options = this.settingsOptions;
        if (!options) {
            this.settingsNav.replaceChildren();
            return;
        }
        // Sections fill this input with their own internal query (e.g. "MCP"); that must not open
        // the field — only the header search button does.
        this.settingsSearchInput.value = options.searchValue?.() ?? '';
        this.settingsSearchInput.readOnly = options.searchReadOnly?.() === true;
        // Grouped sections carry their own headings, so the generic "Settings" label would repeat the header.
        this.settingsSectionLabel.hidden = options.sections.some(section => section.group);
        this.settingsNav.replaceChildren(...options.sections.flatMap(section => {
            const item = document.createElement('button');
            item.type = 'button';
            item.className = 'theia-mobile-work-hub-settings-nav-item';
            item.dataset.qaapSettingsSection = section.id;
            item.title = section.label;
            item.setAttribute('aria-label', section.label);
            const navIcon: Element = typeof section.icon === 'string' ? document.createElement('span') : section.icon();
            if (typeof section.icon === 'string') {
                navIcon.classList.add('codicon', `codicon-${section.icon}`);
            }
            navIcon.setAttribute('aria-hidden', 'true');
            const navLabel = document.createElement('span');
            navLabel.textContent = section.label;
            item.append(navIcon, navLabel);
            const selected = section.id === options.activeSectionId();
            item.classList.toggle('theia-mod-selected', selected);
            item.setAttribute('aria-current', selected ? 'page' : 'false');
            item.addEventListener('click', () => {
                options.onSectionSelected(section.id);
                this.hideForMobileOverlay();
            });
            if (!section.group) {
                return [item];
            }
            const heading = document.createElement('div');
            heading.className = 'theia-mobile-work-hub-settings-group-label';
            heading.setAttribute('role', 'presentation');
            heading.textContent = section.group;
            return [heading, item];
        }));
    }

    /** Close after navigation on mobile overlays and in the IDE's embedded chat sidebar.
     *  Wide Work Hub keeps the sessions list open so users can jump between chats
     *  without reopening ☰ — including coarse-pointer tablets in landscape. */
    hideForMobileOverlay(): void {
        if (shouldKeepSessionsSidebarOpenAfterNavigation()) {
            return;
        }
        this.hide();
    }

    /**
     * Re-measure the desktop Work Hub after a conversation or execution surface changes.
     * The sidebar owns the desktop grid boundary, so keeping this synchronization here avoids
     * letting individual conversation views guess how Theia's split panels are laid out.
     */
    syncDesktopLayout(): void {
        if (!this.visible || !isDesktopSessionsSidebarLayout()) {
            return;
        }
        this.notifyShellResize();
    }

    /**
     * Notify the Theia shell that the available area changed so SplitPanels
     * (e.g. `#theia-left-right-split-panel`) recalculate their child sizes
     * after the sidebar opens/collapses and the grid column width shifts.
     *
     * Uses a ResizeObserver on `#theia-app-shell` to dispatch `resize` events
     * deterministically whenever the container's actual dimensions change —
     * not at guessed timeouts. The observer auto-disconnects after the
     * transition settles (no changes for 200ms).
     */
    protected notifyShellResize(): void {
        if (!isDesktopSessionsSidebarLayout()) {
            return;
        }
        this.scheduleShellResize();
        this.disposeShellResizeObserver();
        if (typeof ResizeObserver === 'undefined') {
            return;
        }
        const shell = document.getElementById('theia-app-shell');
        if (!shell) {
            return;
        }
        let lastW = shell.offsetWidth;
        let lastH = shell.offsetHeight;
        const ro = new ResizeObserver(entries => {
            for (const entry of entries) {
                const w = entry.contentRect.width;
                const h = entry.contentRect.height;
                if (Math.abs(w - lastW) > 0.5 || Math.abs(h - lastH) > 0.5) {
                    lastW = w;
                    lastH = h;
                    // Coalesced: at most one `resize` per animation frame during the transition.
                    this.scheduleShellResize();
                }
            }
            window.clearTimeout(this.shellResizeSettleTimer);
            this.shellResizeSettleTimer = window.setTimeout(() => {
                // Final resize after transition fully settles.
                this.flushShellResize();
                this.disposeShellResizeObserver();
            }, 200);
        });
        this.shellResizeObserver = ro;
        ro.observe(shell);
        // Safety: disconnect after the sidebar transition even if the shell dimensions do not
        // produce a ResizeObserver callback (for example when a browser batches grid updates).
        this.shellResizeFallbackTimer = window.setTimeout(() => {
            this.flushShellResize();
            this.disposeShellResizeObserver();
        }, 700);
    }

    /** Final (settle) resize: drop any frame-coalesced dispatch still pending and dispatch once now. */
    protected flushShellResize(): void {
        if (this.shellResizeRaf) {
            window.cancelAnimationFrame(this.shellResizeRaf);
            this.shellResizeRaf = 0;
        }
        this.dispatchShellResize();
    }

    protected scheduleShellResize(): void {
        if (this.shellResizeRaf) {
            return;
        }
        this.shellResizeRaf = window.requestAnimationFrame(() => {
            this.shellResizeRaf = 0;
            this.dispatchShellResize();
        });
    }

    protected dispatchShellResize(): void {
        if (typeof window === 'undefined'
            || typeof window.dispatchEvent !== 'function'
            || typeof window.Event !== 'function') {
            return;
        }
        window.dispatchEvent(new window.Event('resize'));
    }

    protected disposeShellResizeObserver(): void {
        this.shellResizeObserver?.disconnect();
        this.shellResizeObserver = undefined;
        window.clearTimeout(this.shellResizeSettleTimer);
        this.shellResizeSettleTimer = 0;
        window.clearTimeout(this.shellResizeFallbackTimer);
        this.shellResizeFallbackTimer = 0;
    }

    toggle(): void {
        if (this.visible) {
            this.hide();
        } else {
            this.show();
        }
    }

    scheduleRefreshList(): void {
        // The defer/throttle decision belongs to refreshList alone: asking here too would
        // record a refresh that never painted and make the frame below defer itself forever.
        if (this.refreshListRaf) {
            return;
        }
        this.refreshListRaf = window.requestAnimationFrame(() => {
            this.refreshListRaf = 0;
            this.refreshList();
        });
    }

    protected isListScrollGestureActive(): boolean {
        return this.listTouchActive || Date.now() < this.listScrollActiveUntil;
    }

    protected scheduleDeferredRefresh(): void {
        if (this.refreshDeferTimer) {
            return;
        }
        this.refreshDeferTimer = window.setTimeout(() => {
            this.refreshDeferTimer = 0;
            this.scheduleRefreshList();
        }, 250);
    }

    refreshList(options?: { force?: boolean }): void {
        this.mainChat?.sync();
        const pullRequests = this.sidebarMode === 'pullRequests';
        if (pullRequests && this.isListScrollGestureActive()) {
            // Pull request refreshes (inbox polling, search pages) are always forced and replace
            // the whole list: doing that under the finger drops the touch scroll and its momentum.
            this.scheduleDeferredRefresh();
            return;
        }
        if (!pullRequests && !options?.force && this.delegate.shouldDeferSessionListRefresh?.()) {
            this.scheduleDeferredRefresh();
            return;
        }
        if (!pullRequests && !options?.force && this.delegate.tryPatchSessionList?.(this.listHost)) {
            this.delegate.rememberSessionListFingerprint?.(this.listHost);
            return;
        }
        if (!pullRequests && !options?.force && this.delegate.shouldSkipSessionListRefresh?.()) {
            return;
        }
        const previousScrollTop = this.scrollHost.scrollTop;
        // Carry only keyboard focus across the swap. A script focus matches :focus-visible, so
        // restoring a row the pointer selected would run the hover marquee on it for good
        // (title clipped and shifted left without an ellipsis, fade block at the end).
        const activeElement = this.listHost.contains(document.activeElement) ? document.activeElement : undefined;
        const activeConversationId = activeElement?.matches(':focus-visible')
            ? activeElement.closest<HTMLElement>('[data-qaap-conversation-id]')?.dataset.qaapConversationId
            : undefined;
        if (pullRequests) {
            // The pull request UI keeps references to the container and results nodes it renders
            // into and fills them asynchronously when GitHub answers, so it must always render
            // into the live list host; a throwaway node would leave it painting detached DOM.
            this.delegate.renderPullRequestList?.(this.listHost);
            this.scrollHost.scrollTop = previousScrollTop;
            this.updateProjectsHeading();
            this.delegate.rememberSessionListFingerprint?.(this.listHost);
            if (this.visible) {
                this.ensureScrollTouchFallback();
            }
            return;
        }
        const nextList = document.createElement('div');
        nextList.className = this.listHost.className;
        this.delegate.renderSessionList(nextList);
        if (!options?.force && this.sessionListMarkup(this.listHost) === this.sessionListMarkup(nextList)) {
            this.delegate.rememberSessionListFingerprint?.(this.listHost);
            this.updateProjectsHeading();
            return;
        }
        this.listHost.replaceChildren(...Array.from(nextList.childNodes));
        this.scrollHost.scrollTop = previousScrollTop;
        this.updateProjectsHeading();
        if (activeConversationId) {
            const nextFocus = this.listHost
                .querySelector<HTMLElement>(`[data-qaap-conversation-id="${cssEscapeAttribute(activeConversationId)}"] button`);
            nextFocus?.focus({ preventScroll: true });
        }
        this.delegate.rememberSessionListFingerprint?.(this.listHost);
        if (this.visible) {
            this.ensureScrollTouchFallback();
        }
    }

    /**
     * List markup without what only the live list carries or what changes on every render: the
     * title marquee measurement, the stamped row fingerprints and the Projects heading tooltip
     * (written after the list is laid out, never on a detached render), and the per-render ids
     * of agent icon gradients. Comparing any of them made two identical lists always differ, so
     * every refresh replaced the whole list (the hovered row was rebuilt, a marquee restarted).
     */
    protected sessionListMarkup(host: HTMLElement): string {
        return host.innerHTML
            .replace(TASK_TITLE_OVERFLOW_CLASS_MARKUP, '')
            .replace(TASK_TITLE_OVERFLOW_STYLE_MARKUP, '')
            .replace(ROW_FINGERPRINT_MARKUP, '')
            .replace(PROJECTS_HEADING_TITLE_MARKUP, '$1')
            .replace(SVG_INSTANCE_ID_SUFFIX_MARKUP, '$1');
    }

    /**
     * Keep the sticky Projects heading anchored to the project whose folder row has just
     * scrolled past it. The project rows stay in the list, so this is purely presentational
     * and does not affect the active project or the accordion state.
     */
    protected updateProjectsHeading(): void {
        const heading = this.listHost.querySelector<HTMLElement>('.theia-mod-sessions-sidebar-projects-head');
        if (heading?.classList.contains('theia-mod-project-focused')) {
            return;
        }
        const label = heading?.querySelector<HTMLElement>('.theia-mobile-tasks-inbox-section-label');
        if (!heading || !label) {
            return;
        }
        const headingTop = heading.getBoundingClientRect().top;
        let currentProjectName: string | undefined;
        const groups = this.listHost.querySelectorAll<HTMLElement>('.theia-mobile-work-hub-sessions-sidebar-project-group');
        for (const group of groups) {
            const row = group.querySelector<HTMLElement>('.theia-mobile-work-hub-sessions-sidebar-project-row');
            const name = group.querySelector<HTMLElement>('.theia-mobile-work-hub-sessions-sidebar-project-name')?.textContent?.trim();
            if (row && name && row.getBoundingClientRect().top <= headingTop + 1) {
                currentProjectName = name;
            }
        }

        const nextLabel = currentProjectName
            ? nls.localize('qaap/sessionsSidebar/projectsSectionWithProject', 'Projects · {0}', currentProjectName)
            : nls.localize('qaap/sessionsSidebar/projectsSection', 'Projects');
        if (label.textContent !== nextLabel) {
            label.textContent = nextLabel;
        }
        label.title = currentProjectName || nls.localize('qaap/sessionsSidebar/projectsSection', 'Projects');
        label.classList.toggle('theia-mod-project-context', !!currentProjectName);
    }

    protected onKeyDown(event: KeyboardEvent): void {
        if (event.key !== 'Escape') {
            return;
        }
        if (this.noticeButton?.isOpen) {
            // The notices layer is on top: its own capture listener (registered later, on the same document) closes
            // just the layer. Reading the button's state is exact; sniffing the DOM could match a stale layer.
            return;
        }
        if (isDesktopSessionsSidebarLayout()) {
            // The docked desktop sidebar is persistent chrome: Escape only leaves Settings, it never collapses it.
            if (this.sidebarMode === 'settings' && !event.defaultPrevented) {
                event.preventDefault();
                event.stopPropagation();
                this.settingsOptions?.onBack();
            }
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        this.hide();
    }

    protected installDesktopResize(): void {
        this.resizeDispose.dispose();
        const toDispose = new DisposableCollection();
        toDispose.push(installMobilePanelResizeDrag({
            handle: this.resizeHandle,
            enabled: () => isDesktopSessionsSidebarLayout(),
            onStart: () => {
                document.body.classList.add('theia-mobile-mod-sessions-sidebar-resizing');
            },
            onMove: ({ clientX }) => {
                this.setDesktopWidth(clientX);
            },
            onEnd: () => {
                document.body.classList.remove('theia-mobile-mod-sessions-sidebar-resizing');
            },
        }));
        this.resizeHandle.addEventListener('keydown', this.onResizeHandleKeyDown);
        toDispose.push(Disposable.create(() => {
            this.resizeHandle.removeEventListener('keydown', this.onResizeHandleKeyDown);
        }));
        this.resizeDispose = toDispose;
    }

    protected onResizeHandleKeyDown(event: KeyboardEvent): void {
        if (!isDesktopSessionsSidebarLayout()) {
            return;
        }
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight' && event.key !== 'Home' && event.key !== 'End') {
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        const current = readDesktopSessionsSidebarWidth(this.delegate.storageScope?.());
        if (event.key === 'Home') {
            this.setDesktopWidth(DESKTOP_SIDEBAR_MIN_WIDTH);
        } else if (event.key === 'End') {
            this.setDesktopWidth(DESKTOP_SIDEBAR_MAX_WIDTH);
        } else {
            this.setDesktopWidth(current + (event.key === 'ArrowRight' ? 16 : -16));
        }
    }

    protected installDesktopWidthPreference(): void {
        this.setDesktopWidth(readDesktopSessionsSidebarWidth(this.delegate.storageScope?.()));
    }

    protected setDesktopWidth(widthPx: number): void {
        const width = clampDesktopSessionsSidebarWidth(widthPx);
        document.documentElement.style.setProperty('--qaap-work-hub-desktop-sidebar-width', `${width}px`);
        try {
            const scopedKey = scopedDesktopSessionsSidebarStorageKey(QAAP_SESSIONS_SIDEBAR_DESKTOP_WIDTH_KEY, this.delegate.storageScope?.());
            window.localStorage.setItem(scopedKey, String(width));
            if (scopedKey !== QAAP_SESSIONS_SIDEBAR_DESKTOP_WIDTH_KEY) {
                window.localStorage.removeItem(QAAP_SESSIONS_SIDEBAR_DESKTOP_WIDTH_KEY);
            }
        } catch {
            /* private browsing / quota */
        }
    }

    protected maybeShowDismissHint(): void {
        if (typeof window === 'undefined' || hasSeenSessionsSidebarDismissHint()) {
            return;
        }
        markSessionsSidebarDismissHintSeen();
        if (!this.dismissHint) {
            this.dismissHint = document.createElement('p');
            this.dismissHint.className = 'theia-mobile-work-hub-sessions-sidebar-dismiss-hint';
            this.dismissHint.setAttribute('role', 'status');
            this.dismissHint.textContent = nls.localize(
                'qaap/sessionsSidebar/dismissHint',
                'Swipe left or tap outside to return to chat',
            );
            this.root.append(this.dismissHint);
        }
        this.dismissHint.hidden = false;
        void this.dismissHint.offsetWidth;
        this.dismissHint.classList.add('theia-mod-visible');
        if (this.dismissHintTimer !== undefined) {
            window.clearTimeout(this.dismissHintTimer);
        }
        this.dismissHintTimer = window.setTimeout(() => this.hideDismissHint(), DISMISS_HINT_DURATION_MS);
    }

    protected hideDismissHint(): void {
        if (this.dismissHintTimer !== undefined) {
            window.clearTimeout(this.dismissHintTimer);
            this.dismissHintTimer = undefined;
        }
        if (!this.dismissHint) {
            return;
        }
        this.dismissHint.classList.remove('theia-mod-visible');
        window.setTimeout(() => {
            if (this.dismissHint && !this.dismissHint.classList.contains('theia-mod-visible')) {
                this.dismissHint.hidden = true;
            }
        }, 220);
    }

    /** "Automations" under "New task": opens scheduled tasks in the center column (calendar-clock icon). */
    protected createMainChatNavButton(): HTMLButtonElement[] {
        if (!this.delegate.mainChat) {
            return [];
        }
        this.mainChat = new QaapMainChatNavEntry(this.createNavButton('codicon-comment', mainChatLabel()), this.delegate.mainChat,
            () => this.hideForMobileOverlay());
        return [this.mainChat.button];
    }

    protected createAutomationsNavButton(): HTMLButtonElement[] {
        if (!this.delegate.onAutomations) {
            return [];
        }
        const button = this.createNavButton(
            QAAP_AUTOMATIONS_NAV_ICON_CLASS,
            nls.localize('qaap/sessionsSidebar/automations', 'Automations'),
            () => {
                this.hideForMobileOverlay();
                this.delegate.onAutomations?.();
            },
        );
        button.classList.add('theia-mod-automations');
        button.querySelector(`.${QAAP_AUTOMATIONS_NAV_ICON_CLASS}`)?.append(createLucideCalendarClockIcon());
        this.automationsNavButton = button;
        return [button];
    }

    /** "Plugins" under "Automations": opens the plugin marketplace page. Shown only while the plugin API is on. */
    protected createPluginsNavButton(): HTMLButtonElement[] {
        if (!this.delegate.onPlugins) {
            return [];
        }
        const button = this.createNavButton('codicon-extensions', nls.localize('qaap/sessionsSidebar/plugins', 'Plugins'), () => {
            this.hideForMobileOverlay();
            this.delegate.onPlugins?.();
        });
        button.classList.add('theia-mod-plugins');
        button.hidden = !isQaapPluginsMarketplaceEnabled();
        return [button];
    }

    /** Shows or hides the Plugins entry of every sessions sidebar under `root`, as the plugin API comes and goes. */
    static setPluginsAvailableIn(root: ParentNode, available: boolean): void {
        for (const entry of Array.from(root.querySelectorAll<HTMLElement>('.theia-mobile-work-hub-sessions-sidebar-nav-item.theia-mod-plugins'))) {
            entry.hidden = !available;
        }
    }

    /** Marks the Plugins entry of every sessions sidebar under `root` as the page on screen. */
    static setPluginsActiveIn(root: ParentNode, active: boolean): void {
        for (const entry of Array.from(root.querySelectorAll<HTMLElement>('.theia-mobile-work-hub-sessions-sidebar-nav-item.theia-mod-plugins'))) {
            MobileWorkHubSessionsSidebar.markAutomationsEntry(entry, active);
        }
    }

    /** Marks the Automations entry as the page on screen. */
    setAutomationsActive(active: boolean): void {
        if (this.automationsNavButton) {
            MobileWorkHubSessionsSidebar.markAutomationsEntry(this.automationsNavButton, active);
        }
    }

    /**
     * Marks the Automations entry of every sessions sidebar under `root`: the page lives in the Work Hub panel, while
     * the shared sidebar may have been created by another panel instance.
     */
    static setAutomationsActiveIn(root: ParentNode, active: boolean): void {
        for (const entry of Array.from(root.querySelectorAll<HTMLElement>('.theia-mobile-work-hub-sessions-sidebar-nav-item.theia-mod-automations'))) {
            MobileWorkHubSessionsSidebar.markAutomationsEntry(entry, active);
        }
    }

    /** Marks the Issues page as active on screen and toggles the footer "Back to app" control. */
    setIssuesActive(active: boolean): void {
        MobileWorkHubSessionsSidebar.markIssuesSidebar(this.root, active);
    }

    /** Marks the Issues state on every sessions sidebar under `root`. */
    static setIssuesActiveIn(root: ParentNode, active: boolean): void {
        for (const sidebar of Array.from(root.querySelectorAll<HTMLElement>('.theia-mobile-work-hub-sessions-sidebar'))) {
            MobileWorkHubSessionsSidebar.markIssuesSidebar(sidebar, active);
        }
    }

    protected static markIssuesSidebar(sidebar: HTMLElement, active: boolean): void {
        sidebar.classList.toggle('theia-mod-issues', active);
        const issuesButton = sidebar.querySelector<HTMLElement>('.theia-mobile-work-hub-sessions-sidebar-issues-button');
        if (issuesButton) {
            MobileWorkHubSessionsSidebar.markAutomationsEntry(issuesButton, active);
        }
        const footBack = sidebar.querySelector<HTMLButtonElement>('.theia-mobile-work-hub-sessions-sidebar-foot-back');
        if (footBack) {
            const keepBack = active
                || sidebar.classList.contains('theia-mod-settings')
                || sidebar.classList.contains('theia-mod-pull-requests');
            footBack.hidden = !keepBack;
        }
    }

    protected static markAutomationsEntry(entry: HTMLElement, active: boolean): void {
        entry.classList.toggle('theia-mod-active', active);
        if (active) {
            entry.setAttribute('aria-current', 'page');
        } else {
            entry.removeAttribute('aria-current');
        }
    }

    protected createNavButton(iconClass: string, label: string, onClick?: () => void): HTMLButtonElement {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'theia-mobile-work-hub-sessions-sidebar-nav-item';
        const icon = document.createElement('span');
        icon.className = iconClass.startsWith('codicon-') ? `codicon ${iconClass}` : iconClass;
        icon.setAttribute('aria-hidden', 'true');
        btn.append(icon, document.createTextNode(label));
        if (onClick) {
            btn.addEventListener('click', () => {
                onClick();
            });
        }
        return btn;
    }
}

function cssEscapeAttribute(value: string): string {
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
        return CSS.escape(value);
    }
    return value.replace(/["\\]/g, '\\$&');
}

export function hasSeenSessionsSidebarDismissHint(): boolean {
    if (typeof window === 'undefined') {
        return true;
    }
    try {
        return window.localStorage.getItem(QAAP_SESSIONS_SIDEBAR_DISMISS_HINT_KEY) === '1';
    } catch {
        return true;
    }
}

export function markSessionsSidebarDismissHintSeen(): void {
    if (typeof window === 'undefined') {
        return;
    }
    try {
        window.localStorage.setItem(QAAP_SESSIONS_SIDEBAR_DISMISS_HINT_KEY, '1');
    } catch {
        /* private browsing / quota */
    }
}

export function hasDesktopSessionsSidebarCollapsed(scope?: string): boolean {
    if (typeof window === 'undefined') {
        return false;
    }
    try {
        const scopedKey = scopedDesktopSessionsSidebarStorageKey(QAAP_SESSIONS_SIDEBAR_DESKTOP_COLLAPSED_KEY, scope);
        return window.localStorage.getItem(scopedKey) === '1'
            || (scopedKey !== QAAP_SESSIONS_SIDEBAR_DESKTOP_COLLAPSED_KEY
                && window.localStorage.getItem(QAAP_SESSIONS_SIDEBAR_DESKTOP_COLLAPSED_KEY) === '1');
    } catch {
        return false;
    }
}

export function clearDesktopSessionsSidebarCollapsed(scope?: string): void {
    if (typeof window === 'undefined') {
        return;
    }
    try {
        const scopedKey = scopedDesktopSessionsSidebarStorageKey(QAAP_SESSIONS_SIDEBAR_DESKTOP_COLLAPSED_KEY, scope);
        window.localStorage.removeItem(scopedKey);
        if (scopedKey !== QAAP_SESSIONS_SIDEBAR_DESKTOP_COLLAPSED_KEY) {
            window.localStorage.removeItem(QAAP_SESSIONS_SIDEBAR_DESKTOP_COLLAPSED_KEY);
        }
    } catch {
        /* private browsing / quota */
    }
}

export function markDesktopSessionsSidebarCollapsed(scope?: string): void {
    if (typeof window === 'undefined' || !isDesktopSessionsSidebarLayout()) {
        return;
    }
    try {
        const scopedKey = scopedDesktopSessionsSidebarStorageKey(QAAP_SESSIONS_SIDEBAR_DESKTOP_COLLAPSED_KEY, scope);
        window.localStorage.setItem(scopedKey, '1');
        if (scopedKey !== QAAP_SESSIONS_SIDEBAR_DESKTOP_COLLAPSED_KEY) {
            window.localStorage.removeItem(QAAP_SESSIONS_SIDEBAR_DESKTOP_COLLAPSED_KEY);
        }
    } catch {
        /* private browsing / quota */
    }
}

export function isDesktopSessionsSidebarLayout(): boolean {
    return typeof window !== 'undefined'
        && window.matchMedia?.(QAAP_DESKTOP_SESSIONS_SIDEBAR_MEDIA_QUERY).matches === true;
}

/**
 * Keep the sessions list visible after picking a task/chat when the viewport is
 * wide enough for side-by-side navigation. Narrow phones still close the sheet.
 * Classic IDE embeds always close (they use the right-panel chat sidebar).
 */
export function shouldKeepSessionsSidebarOpenAfterNavigation(): boolean {
    if (typeof document !== 'undefined'
        && document.body.classList.contains('theia-mobile-mod-desktop-ide')) {
        return false;
    }
    return !matchesMobileNarrowViewport();
}

function readDesktopSessionsSidebarWidth(scope?: string): number {
    if (typeof window === 'undefined') {
        return DESKTOP_SIDEBAR_DEFAULT_WIDTH;
    }
    try {
        const scopedKey = scopedDesktopSessionsSidebarStorageKey(QAAP_SESSIONS_SIDEBAR_DESKTOP_WIDTH_KEY, scope);
        const raw = window.localStorage.getItem(scopedKey)
            ?? (scopedKey !== QAAP_SESSIONS_SIDEBAR_DESKTOP_WIDTH_KEY
                ? window.localStorage.getItem(QAAP_SESSIONS_SIDEBAR_DESKTOP_WIDTH_KEY)
                : null);
        const stored = raw === null ? Number.NaN : Number(raw);
        if (Number.isFinite(stored)) {
            return clampDesktopSessionsSidebarWidth(stored);
        }
    } catch {
        /* private browsing / quota */
    }
    return DESKTOP_SIDEBAR_DEFAULT_WIDTH;
}

function clampDesktopSessionsSidebarWidth(widthPx: number): number {
    return Math.round(Math.max(DESKTOP_SIDEBAR_MIN_WIDTH, Math.min(DESKTOP_SIDEBAR_MAX_WIDTH, widthPx)));
}

function scopedDesktopSessionsSidebarStorageKey(baseKey: string, scope?: string): string {
    const resolvedScope = scope?.trim() || workspaceScopeFromLocation();
    return resolvedScope ? `${baseKey}.${hashString(resolvedScope)}` : baseKey;
}

function workspaceScopeFromLocation(): string | undefined {
    if (typeof window === 'undefined') {
        return undefined;
    }
    const hash = decodeURIComponent(window.location.hash.replace(/^#/, '').trim());
    return hash.length > 0 && hash !== '/' ? hash : undefined;
}
