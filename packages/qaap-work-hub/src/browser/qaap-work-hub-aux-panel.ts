// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { Disposable, DisposableCollection } from '@theia/core/lib/common/disposable';
import { Emitter } from '@theia/core/lib/common/event';
import { nls } from '@theia/core/lib/common/nls';
import { matchesMobileOneColumnLayout } from '@theia/core/lib/browser/shell/mobile-layout-state';
import { peekPreferDesktopIde } from '@theia/qaap-shared-core/lib/browser/mobile-projects-open';
import { isQaapSshRemoteWindow } from '@theia/qaap-shared-core/lib/browser/qaap-ssh-remote-window';
import { installMobilePanelResizeDrag } from '@theia/qaap-mobile-shell/lib/browser/mobile-panel-resize-drag';
import { isDesktopSessionsSidebarLayout, QAAP_DESKTOP_SESSIONS_SIDEBAR_MEDIA_QUERY } from './mobile-work-hub-sessions-sidebar';
import {
    clampQaapWorkHubAuxPanelWidth,
    isQaapWorkHubAuxPanelSurfaceKind,
    QAAP_WORK_HUB_AUX_PANEL_SSH_FIRST_VIEWS,
    QAAP_WORK_HUB_AUX_PANEL_TAB_KINDS,
    QaapWorkHubAuxPanelModel,
    type QaapWorkHubAuxPanelStorage,
    type QaapWorkHubAuxPanelSurfaceKind,
    type QaapWorkHubAuxPanelTab,
    type QaapWorkHubAuxPanelViewKind,
} from './qaap-work-hub-aux-panel-model';
import {
    createQaapWorkHubPinnedPullRequestTarget,
    type QaapWorkHubPullRequestRef,
    type QaapWorkHubPullRequestTarget,
} from './qaap-work-hub-aux-pull-request-model';
import { QaapWorkHubAuxPullRequestView, type QaapWorkHubAuxPullRequestWatchAction } from './qaap-work-hub-aux-pull-request-view';
import type { QaapGithubPullRequestSummary } from '@theia/qaap-adapters/lib/common/qaap-github-api-types';
import { QAAP_WORK_HUB_NO_SIDE_CHAT_HOST, QaapWorkHubAuxSideChatView, type QaapWorkHubAuxSideChatHost } from './qaap-work-hub-aux-side-chat-view';
import { createQaapWorkHubRightPanelGlyph } from './qaap-work-hub-right-panel-glyph';
import type { QaapOfficeContextRequest } from '@theia/qaap-plugins/lib/common/qaap-office-apps';
import type { QaapInstalledPluginDTO } from '@theia/qaap-plugins/lib/common/qaap-plugin-types';
import {
    createQaapWorkHubPluginIcon,
    QAAP_WORK_HUB_NO_AUX_PLUGINS,
    QaapWorkHubAuxPluginView,
    type QaapWorkHubPluginApp,
    type QaapWorkHubAuxPluginsHost,
} from './qaap-work-hub-aux-plugin-view';

/** The execution surface (live widget host) a panel view is backed by: one per view. */
export type QaapWorkHubAuxPanelSurface = QaapWorkHubAuxPanelSurfaceKind;

/** What the panel needs from the Work Hub execution surfaces and the open task or project. */
export interface QaapWorkHubAuxPanelHost {
    /** `true` while a task is open, i.e. while surfaces can be mounted. */
    canShowSurfaces(): boolean;
    /** Activate `kind`; the surface arrives later through {@link QaapWorkHubAuxPanel.dockSurface}. */
    showSurface(kind: QaapWorkHubAuxPanelSurfaceKind): void;
    /** Hand the docked surface back to the transcript. `userClosed` records a closed Preview. */
    releaseSurface(userClosed: boolean): void;
    /** The pull request the "Pull request" view follows, or `undefined` while no project is open. */
    resolvePullRequestTarget(): QaapWorkHubPullRequestTarget | undefined;
    /** The project the view is about even when it has no pull request target (e.g. a project not on GitHub). */
    resolvePullRequestProjectName?(): string | undefined;
    /** Opens a web page: in the system browser on desktop, in a new tab on the web. */
    openExternal(url: string): void;
    /** Optional Watch / Stop watching action for the open task's pull request. */
    resolvePullRequestWatchAction?(pr: QaapGithubPullRequestSummary): QaapWorkHubAuxPullRequestWatchAction | undefined;
    /** The side chat's Work Hub hooks. Without them the "Side chat" view has no parent and stays disabled. */
    readonly sideChat?: QaapWorkHubAuxSideChatHost;
    /** `true` while the plugin marketplace is available; the launcher shows its "Plugins" tile only then. */
    pluginsEnabled?(): boolean;
    /** Opens the central plugin marketplace page. */
    openPlugins?(): void;
    /** The installed plugins, their enable switch, the chat composer and the marketplace. Without it there is no Plugins section. */
    plugins?: QaapWorkHubAuxPluginsHost;
    useOfficeSelection?(request: QaapOfficeContextRequest): boolean | Promise<boolean>;
}

/** Marks the chat-header buttons that open and close the panel. */
export const QAAP_WORK_HUB_AUX_PANEL_TOGGLE_CLASS = 'qaap-mod-aux-panel-toggle';

/** Sub-pixel slack when deciding whether the tab strip still hides tabs at an edge. */
const SCROLL_EDGE_EPSILON = 1;

/** Changes and Files are two views over the same files surface. */
function isFilesSurfaceView(kind: QaapWorkHubAuxPanelSurfaceKind): boolean {
    return kind === 'changes' || kind === 'files';
}

/** `true` where the chevron opens the docked right panel instead of the views menu. */
export function isQaapWorkHubAuxPanelLayout(): boolean {
    return typeof document !== 'undefined'
        && isDesktopSessionsSidebarLayout()
        && !matchesMobileOneColumnLayout()
        && !peekPreferDesktopIde()
        && !document.body.classList.contains('theia-mobile-mod-desktop-ide');
}

interface ViewSpec {
    label: string;
    description: string;
    icon: string;
}

function viewSpec(kind: QaapWorkHubAuxPanelViewKind): ViewSpec {
    switch (kind) {
        case 'preview':
            return {
                label: nls.localizeByDefault('Browser'),
                description: nls.localize('qaap/workHubAuxPanel/browserDescription', 'Browse websites and preview apps.'),
                icon: 'codicon-globe',
            };
        case 'changes':
            return {
                label: nls.localizeByDefault('Changes'),
                description: nls.localize('qaap/workHubAuxPanel/changesDescription', 'Review the changes made in this task.'),
                icon: 'codicon-git-compare',
            };
        case 'files':
            return {
                label: nls.localizeByDefault('Files'),
                description: nls.localize('qaap/workHubAuxPanel/filesOnlyDescription', 'Browse the project files.'),
                icon: 'codicon-files',
            };
        case 'terminal':
            return {
                label: nls.localizeByDefault('Terminal'),
                description: nls.localize('qaap/workHubAuxPanel/terminalDescription', 'Run commands and view output.'),
                icon: 'codicon-terminal',
            };
        case 'pull-request':
            return {
                label: nls.localize('qaap/workHubAuxPanel/pullRequest', 'Pull request'),
                description: nls.localize('qaap/workHubAuxPanel/pullRequestDescription', 'Review the pull request for this branch.'),
                icon: 'codicon-git-pull-request',
            };
        case 'side-chat':
            return {
                label: nls.localize('qaap/workHubAuxPanel/sideChat', 'Side chat'),
                description: nls.localize('qaap/workHubAuxPanel/sideChatDescription', 'Ask a quick question without leaving this task.'),
                icon: 'codicon-comment-discussion',
            };
        default:
            return {
                label: nls.localize('qaap/workHubAuxPanel/newTab', 'New tab'),
                description: '',
                icon: 'codicon-file',
            };
    }
}

function codiconButton(className: string, icon: string, label: string): HTMLButtonElement {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = className;
    button.title = label;
    button.setAttribute('aria-label', label);
    const glyph = document.createElement('span');
    glyph.className = `codicon ${icon}`;
    glyph.setAttribute('aria-hidden', 'true');
    button.append(glyph);
    return button;
}

/** The double chevron of the mobile views menu, so both "views" pickers share one glyph. */
function createDoubleChevronGlyph(): SVGSVGElement {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'qaap-work-hub-aux-panel-double-chevron');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('focusable', 'false');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', 'M3 4.5 8 9.5l5-5 M3 8 8 13l5-5');
    svg.append(path);
    return svg;
}

function formatClosedAgo(closedAt: number, now: number): string {
    const minutes = Math.max(0, Math.floor((now - closedAt) / 60000));
    if (minutes < 1) {
        return nls.localizeByDefault('now');
    }
    if (minutes < 60) {
        return nls.localizeByDefault('{0}m', minutes);
    }
    const hours = Math.floor(minutes / 60);
    return hours < 24
        ? nls.localize('qaap/workHubAuxPanel/hoursAgo', '{0}h', hours)
        : nls.localize('qaap/workHubAuxPanel/daysAgo', '{0}d', Math.floor(hours / 24));
}

/** The two lists of the "New tab" launcher, switched by its segmented control. */
export type QaapWorkHubAuxLauncherSegment = 'views' | 'plugins';

/** The launcher segments in the order their tabs appear (and that the arrow keys step through). */
const QAAP_WORK_HUB_AUX_LAUNCHER_SEGMENTS: readonly QaapWorkHubAuxLauncherSegment[] = ['views', 'plugins'];

/** The session key of the last launcher segment the user chose. */
export const QAAP_WORK_HUB_AUX_LAUNCHER_SEGMENT_STORAGE_KEY = 'qaap.workHub.auxLauncher.segment';

let launcherSequence = 0;

/**
 * Desktop Work Hub right panel: a third column beside the sessions sidebar and
 * the chat, with its own tab bar, a "New tab" launcher, a searchable tab menu,
 * a resize handle and a maximize control (the chat-header toggle closes it). The views themselves are the
 * existing execution surfaces, docked here by the execution-surface tabs UI.
 */
export class QaapWorkHubAuxPanel {
    readonly element: HTMLElement;
    readonly model: QaapWorkHubAuxPanelModel;

    protected readonly tabStrip: HTMLElement;
    protected readonly maximizeButton: HTMLButtonElement;
    protected readonly launcher: HTMLElement;
    protected readonly surfaceSlot: HTMLElement;
    protected readonly emptyState: HTMLElement;
    /** The panel's own "Pull request" view (no execution surface behind it). */
    protected readonly pullRequestView: QaapWorkHubAuxPullRequestView;
    /** The panel's own "Side chat" view: a quick conversation beside the task. One at a time. */
    protected readonly sideChatView: QaapWorkHubAuxSideChatView;
    /** The mounted applications of the open plugin tabs. */
    protected readonly pluginView: QaapWorkHubAuxPluginView;
    protected readonly pluginsHost: QaapWorkHubAuxPluginsHost;
    protected readonly pluginApps = new Map<string, QaapWorkHubPluginApp>();
    /** Prefixes the launcher's segment and tabpanel ids, unique per panel. */
    protected readonly launcherId = `qaap-work-hub-aux-launcher-${++launcherSequence}`;
    /** The segment the launcher shows; the last one chosen in this session (Views by default). */
    protected launcherSegment: QaapWorkHubAuxLauncherSegment = QaapWorkHubAuxPanel.readLauncherSegment();
    /** The "Views | Plugins" control, rendered only while the plugin feature is on. */
    protected launcherControl: HTMLElement | undefined;
    /** The tabpanel under the control: the list of the selected segment. */
    protected launcherBody: HTMLElement | undefined;
    protected readonly menuButton: HTMLButtonElement;
    protected readonly menu: HTMLElement;
    protected readonly menuSearch: HTMLInputElement;
    protected readonly menuList: HTMLElement;
    protected readonly resizeHandle: HTMLElement;
    protected readonly toDispose = new DisposableCollection();
    protected readonly openStateEmitter = new Emitter<boolean>();
    /** Fires with the open state whenever the panel opens or closes, so controls elsewhere (e.g. Settings) stay in step. */
    readonly onDidChangeOpenState = this.openStateEmitter.event;
    protected lastNotifiedOpenState = false;
    protected menuDispose: Disposable = Disposable.NULL;

    protected dockedElement: HTMLElement | undefined;
    protected dockedSurface: QaapWorkHubAuxPanelSurface | undefined;
    /** The view this panel last asked the host to show, until its surface docks. */
    protected requestedSurface: QaapWorkHubAuxPanelSurfaceKind | undefined;
    /** Tab id whose surface was already re-requested, so header rebuilds cannot loop. */
    protected restoredTabId: string | undefined;
    /** Set while the panel itself swaps or closes the docked surface. */
    protected releasing = false;
    /** The specific pull request the "Pull request" view shows instead of the branch's, until Back. */
    protected pinnedPullRequest: QaapWorkHubPullRequestRef | undefined;

    constructor(
        protected readonly host: QaapWorkHubAuxPanelHost,
        protected readonly storage: QaapWorkHubAuxPanelStorage | undefined = QaapWorkHubAuxPanel.defaultStorage(),
        pullRequestView?: QaapWorkHubAuxPullRequestView,
        sideChatView?: QaapWorkHubAuxSideChatView,
    ) {
        this.pullRequestView = pullRequestView ?? new QaapWorkHubAuxPullRequestView({
            openExternal: url => this.host.openExternal(url),
            resolveWatchAction: pr => this.host.resolvePullRequestWatchAction?.(pr),
        });
        this.sideChatView = sideChatView ?? new QaapWorkHubAuxSideChatView({
            host: host.sideChat ?? QAAP_WORK_HUB_NO_SIDE_CHAT_HOST,
            onTitle: title => this.setSideChatTitle(title),
            onClose: () => this.closeSideChatTab(),
        });
        this.model = new QaapWorkHubAuxPanelModel();
        // The window of an SSH server opens with its Files and its Terminal (the server's, on the Terminal) beside the chat;
        // everywhere else the panel starts closed.
        this.model.load(storage, isQaapSshRemoteWindow() ? QAAP_WORK_HUB_AUX_PANEL_SSH_FIRST_VIEWS : undefined);

        this.element = document.createElement('aside');
        this.element.className = 'qaap-work-hub-aux-panel';
        this.element.setAttribute('aria-label', nls.localizeByDefault('Views'));
        this.element.hidden = true;

        this.resizeHandle = document.createElement('div');
        this.resizeHandle.className = 'qaap-work-hub-aux-panel-resize-handle';
        this.resizeHandle.tabIndex = 0;
        this.resizeHandle.setAttribute('role', 'separator');
        this.resizeHandle.setAttribute('aria-orientation', 'vertical');
        this.resizeHandle.setAttribute('aria-label', nls.localize('qaap/workHubAuxPanel/resize', 'Resize views panel'));

        const bar = document.createElement('header');
        bar.className = 'qaap-work-hub-aux-panel-tabbar';
        const tabsLabel = nls.localize('qaap/workHubAuxPanel/tabs', 'Tabs');
        this.menuButton = codiconButton('qaap-work-hub-aux-panel-action qaap-work-hub-aux-panel-menu-button', 'codicon-chevron-down', tabsLabel);
        this.menuButton.replaceChildren(createDoubleChevronGlyph());
        this.menuButton.setAttribute('aria-haspopup', 'menu');
        this.menuButton.setAttribute('aria-expanded', 'false');
        this.menuButton.addEventListener('click', event => {
            event.stopPropagation();
            if (this.menu.hidden) {
                this.openMenu();
            } else {
                this.closeMenu();
            }
        });
        this.tabStrip = document.createElement('div');
        this.tabStrip.className = 'qaap-work-hub-aux-panel-tabs';
        this.tabStrip.setAttribute('role', 'tablist');
        this.tabStrip.setAttribute('aria-label', tabsLabel);
        const addButton = codiconButton('qaap-work-hub-aux-panel-action qaap-work-hub-aux-panel-add', 'codicon-add', viewSpec('launcher').label);
        addButton.addEventListener('click', () => this.activateTab(this.model.addLauncher()));
        const spacer = document.createElement('span');
        spacer.className = 'qaap-work-hub-aux-panel-spacer';
        this.maximizeButton = codiconButton('qaap-work-hub-aux-panel-action qaap-work-hub-aux-panel-maximize', 'codicon-screen-full', '');
        this.maximizeButton.addEventListener('click', () => this.setMaximized(!this.model.maximized));
        // The chat-header toggle, moved into the panel while it is open: it sits on the very spot the header's sits on
        // while the panel is closed (that one hides meanwhile), so opening and closing never moves the pointer.
        const toggleLabel = nls.localize('qaap/workHubAuxPanel/toggle', 'Toggle views panel');
        const closeToggle = document.createElement('button');
        closeToggle.type = 'button';
        closeToggle.className = 'qaap-work-hub-aux-panel-close-toggle';
        closeToggle.title = toggleLabel;
        closeToggle.setAttribute('aria-label', toggleLabel);
        closeToggle.setAttribute('aria-expanded', 'true');
        closeToggle.append(createQaapWorkHubRightPanelGlyph());
        closeToggle.addEventListener('click', () => this.hide());
        bar.append(this.menuButton, this.tabStrip, addButton, spacer, this.maximizeButton, closeToggle);

        this.pluginsHost = host.plugins ?? QAAP_WORK_HUB_NO_AUX_PLUGINS;
        this.pluginView = new QaapWorkHubAuxPluginView(this.pluginsHost, host.useOfficeSelection);
        this.toDispose.push(this.pluginView);
        const body = document.createElement('div');
        body.className = 'qaap-work-hub-aux-panel-body';
        this.launcher = document.createElement('div');
        this.launcher.className = 'qaap-work-hub-aux-panel-launcher';
        this.surfaceSlot = document.createElement('div');
        this.surfaceSlot.className = 'qaap-work-hub-aux-panel-surface';
        this.emptyState = document.createElement('div');
        this.emptyState.className = 'qaap-work-hub-aux-panel-empty';
        body.append(this.launcher, this.surfaceSlot, this.emptyState, this.pullRequestView.element, this.sideChatView.element, this.pluginView.element);
        this.toDispose.push(this.pluginsHost.onDidChangeInstalled(() => { void this.refreshPlugins(); }));
        void this.refreshPlugins();
        this.toDispose.push(this.pullRequestView);
        this.toDispose.push(this.sideChatView);

        this.menu = document.createElement('div');
        this.menu.className = 'qaap-work-hub-aux-panel-menu';
        this.menu.hidden = true;
        this.menu.setAttribute('role', 'menu');
        this.menu.setAttribute('aria-label', tabsLabel);
        this.menuSearch = document.createElement('input');
        this.menuSearch.type = 'search';
        this.menuSearch.className = 'qaap-work-hub-aux-panel-menu-search';
        this.menuSearch.placeholder = nls.localize('qaap/workHubAuxPanel/searchTabs', 'Search tabs…');
        this.menuSearch.setAttribute('aria-label', this.menuSearch.placeholder);
        this.menuSearch.addEventListener('input', () => this.renderMenuList());
        // Inline search row (leading magnifier, hairline below), like the Files view filter.
        const menuSearchRow = document.createElement('div');
        menuSearchRow.className = 'qaap-work-hub-aux-panel-menu-search-row';
        const menuSearchIcon = document.createElement('span');
        menuSearchIcon.className = 'qaap-work-hub-aux-panel-menu-search-icon codicon codicon-search';
        menuSearchIcon.setAttribute('aria-hidden', 'true');
        menuSearchRow.append(menuSearchIcon, this.menuSearch);
        this.menuList = document.createElement('div');
        this.menuList.className = 'qaap-work-hub-aux-panel-menu-list';
        this.menu.append(menuSearchRow, this.menuList);

        this.element.append(this.resizeHandle, bar, body, this.menu);
        this.element.addEventListener('keydown', event => {
            if (event.key === 'Escape' && !this.menu.hidden) {
                event.preventDefault();
                event.stopPropagation();
                this.closeMenu();
                this.menuButton.focus();
            }
        });
        this.installResize();
        this.installLayoutListener();
        this.installTabsScrollEdges();
        this.installLauncherThumbLayout();
    }

    static defaultStorage(): QaapWorkHubAuxPanelStorage | undefined {
        try {
            return typeof window !== 'undefined' ? window.sessionStorage : undefined;
        } catch {
            return undefined;
        }
    }

    /** The launcher segment remembered for this session; Views when none (or storage is unavailable). */
    static readLauncherSegment(): QaapWorkHubAuxLauncherSegment {
        try {
            const stored = QaapWorkHubAuxPanel.defaultStorage()?.getItem(QAAP_WORK_HUB_AUX_LAUNCHER_SEGMENT_STORAGE_KEY);
            return QAAP_WORK_HUB_AUX_LAUNCHER_SEGMENTS.find(segment => segment === stored) ?? 'views';
        } catch {
            return 'views';
        }
    }

    static writeLauncherSegment(segment: QaapWorkHubAuxLauncherSegment): void {
        try {
            QaapWorkHubAuxPanel.defaultStorage()?.setItem(QAAP_WORK_HUB_AUX_LAUNCHER_SEGMENT_STORAGE_KEY, segment);
        } catch {
            /* private browsing / quota: the choice then lasts until the panel is rebuilt */
        }
    }

    get isOpen(): boolean {
        return this.model.open && !this.element.hidden;
    }

    /** The chevron: open the panel (on its last tab, or the launcher) or close it. */
    toggle(): void {
        if (this.isOpen) {
            this.hide();
        } else {
            this.show();
        }
    }

    show(): void {
        if (!isQaapWorkHubAuxPanelLayout()) {
            return;
        }
        this.reveal();
        this.restoredTabId = undefined;
        this.activateTab(this.model.ensureTab());
    }

    async openPluginApp(pluginId: string, appId: string): Promise<boolean> {
        if (!isQaapWorkHubAuxPanelLayout()) {
            return false;
        }
        const key = `${pluginId}/${appId}`;
        if (!this.pluginApps.has(key)) {
            await this.refreshPlugins();
        }
        if (!isQaapWorkHubAuxPanelLayout() || !this.pluginApps.has(key)) {
            return false;
        }
        this.reveal();
        this.restoredTabId = undefined;
        this.activateTab(this.model.openView('plugin', key));
        return true;
    }

    /** Opens the "Pull request" tab on exactly `ref` (a mention in the transcript), not the open branch's pull request. */
    openPullRequest(ref: QaapWorkHubPullRequestRef): boolean {
        if (!isQaapWorkHubAuxPanelLayout()) {
            return false;
        }
        this.pinnedPullRequest = ref;
        this.reveal();
        this.restoredTabId = undefined;
        this.activateTab(this.model.openView('pull-request'));
        return true;
    }

    /** Leaves the specific pull request for the branch's one. */
    protected backToBranchPullRequest(): void {
        this.pinnedPullRequest = undefined;
        this.render();
    }

    hide(): void {
        this.closeMenu();
        this.releaseDocked(true);
        this.model.open = false;
        this.collapse();
        this.persist();
        this.notifyOpenState();
    }

    /**
     * The execution-surface UI calls this when it mounts a surface while the panel
     * layout is active. Returns `false` when the caller should fall back to the
     * full-screen drawer.
     */
    dockSurface(surface: QaapWorkHubAuxPanelSurface, element: HTMLElement): boolean {
        if (!isQaapWorkHubAuxPanelLayout()) {
            return false;
        }
        // Changes and Files share the files surface: dock it under the one this panel just asked for,
        // whatever mode the surface reports while it is still applying that request.
        if (isFilesSurfaceView(surface) && this.requestedSurface && isFilesSurfaceView(this.requestedSurface)) {
            surface = this.requestedSurface;
        }
        this.requestedSurface = undefined;
        if (this.dockedElement && this.dockedElement !== element) {
            this.dockedElement.remove();
        }
        this.dockedElement = element;
        this.dockedSurface = surface;
        const tab = this.model.openView(surface);
        this.restoredTabId = tab.id;
        if (!this.isOpen) {
            this.reveal();
        }
        this.surfaceSlot.replaceChildren(element);
        this.render();
        this.persist();
        return true;
    }

    /** The docked surface left the panel (closed by the panel or by a task/context switch). */
    undockSurface(element: HTMLElement): void {
        if (element !== this.dockedElement) {
            element.remove();
            return;
        }
        element.remove();
        this.dockedElement = undefined;
        this.dockedSurface = undefined;
        if (!this.releasing) {
            // A context switch (another task, project or the Chat surface) took the
            // view away: let the next header build re-request it for the new task.
            this.restoredTabId = undefined;
        }
        this.render();
    }

    /**
     * Called whenever the chat header is (re)built: after a reload or a task
     * switch, re-request the active view once a task can host it.
     */
    syncWithOpenTask(): void {
        if (!this.model.open) {
            return;
        }
        if (!isQaapWorkHubAuxPanelLayout()) {
            return;
        }
        if (this.element.hidden) {
            this.show();
            return;
        }
        this.dropDetachedDockedElement();
        const active = this.model.activeTab;
        // Only execution surfaces are re-requested from the host; the launcher and the panel's own views are not.
        if (!active || !isQaapWorkHubAuxPanelSurfaceKind(active.kind) || this.dockedElement || this.restoredTabId === active.id) {
            this.render();
            return;
        }
        if (!this.host.canShowSurfaces()) {
            return;
        }
        this.restoredTabId = active.id;
        this.requestSurface(active.kind);
    }

    /**
     * A docked element that left the slot without {@link undockSurface} (torn down by its owner
     * elsewhere) is no longer shown: forget it, so the active view is requested again instead of
     * the panel staying empty while it believes the surface is docked.
     */
    protected dropDetachedDockedElement(): void {
        if (this.dockedElement && !this.surfaceSlot.contains(this.dockedElement)) {
            this.dockedElement = undefined;
            this.dockedSurface = undefined;
            this.restoredTabId = undefined;
        }
    }

    dispose(): void {
        this.closeMenu();
        this.toDispose.dispose();
        this.openStateEmitter.dispose();
        this.collapse();
        this.element.remove();
    }

    protected attach(): void {
        if (!this.element.isConnected) {
            document.body.append(this.element);
        }
    }

    protected reveal(): void {
        this.attach();
        this.model.open = true;
        this.element.hidden = false;
        document.body.classList.add('qaap-mod-work-hub-aux-panel-open');
        this.applyWidth(this.model.width);
        this.applyMaximized();
        this.syncToggleButtons();
        this.notifyLayout();
        this.notifyOpenState();
    }

    /** Fires `onDidChangeOpenState` once per real change of the open state. */
    protected notifyOpenState(): void {
        const open = this.isOpen;
        if (open !== this.lastNotifiedOpenState) {
            this.lastNotifiedOpenState = open;
            this.openStateEmitter.fire(open);
        }
    }

    protected collapse(): void {
        this.pullRequestView.stop();
        this.sideChatView.hide();
        this.element.hidden = true;
        document.body.classList.remove('qaap-mod-work-hub-aux-panel-open', 'qaap-mod-work-hub-aux-panel-maximized');
        this.syncToggleButtons();
        this.notifyLayout();
    }

    /**
     * The panel also opens (a surface docks) and closes (last tab closed, layout
     * change) without a header rebuild, so push the state to every toggle.
     */
    protected syncToggleButtons(): void {
        const expanded = String(this.isOpen);
        for (const toggle of Array.from(document.querySelectorAll(`.${QAAP_WORK_HUB_AUX_PANEL_TOGGLE_CLASS}`))) {
            toggle.setAttribute('aria-expanded', expanded);
        }
    }

    protected activateTab(tab: QaapWorkHubAuxPanelTab): void {
        this.model.activate(tab.id);
        this.closeMenu();
        if (isQaapWorkHubAuxPanelSurfaceKind(tab.kind)) {
            if (this.dockedSurface !== tab.kind) {
                this.restoredTabId = tab.id;
                this.requestSurface(tab.kind);
            }
        } else {
            // The launcher and the panel's own views take the place of a docked surface, which goes back to the transcript.
            this.releaseDocked(false);
        }
        this.render();
        this.persist();
    }

    protected closeTab(tab: QaapWorkHubAuxPanelTab): void {
        const wasActive = this.model.activeTab?.id === tab.id;
        // Closing the side chat never empties the panel: the launcher takes its place, so the "+" and the
        // launcher stay reachable after Bring back. Other tabs keep the panel's last-tab behaviour (hide).
        const next = this.model.closeTab(tab.id) ?? (tab.kind === 'side-chat' ? this.model.addLauncher() : undefined);
        if (tab.kind === 'side-chat') {
            this.sideChatView.reset();
        }
        if (tab.kind === 'pull-request') {
            this.pinnedPullRequest = undefined;
        }
        if (!wasActive) {
            this.render();
            this.persist();
            return;
        }
        this.releaseDocked(true);
        if (next) {
            this.activateTab(next);
        } else {
            this.render();
            this.hide();
        }
    }

    protected requestSurface(kind: QaapWorkHubAuxPanelSurfaceKind): void {
        if (!this.host.canShowSurfaces()) {
            // No task yet to mount the view (the window just started): forget that this tab was requested, so the
            // next header rebuild (`syncWithOpenTask`) asks again once there is one, instead of leaving it empty.
            this.restoredTabId = undefined;
            this.render();
            return;
        }
        if (this.dockedSurface && this.dockedSurface !== kind) {
            this.releaseDocked(false);
        }
        // Kept until the surface docks: the drawer may open on a later retry, not synchronously.
        this.requestedSurface = kind;
        this.host.showSurface(kind);
    }

    protected releaseDocked(userClosed: boolean): void {
        if (!this.dockedElement) {
            return;
        }
        this.releasing = true;
        try {
            this.host.releaseSurface(userClosed);
        } finally {
            this.releasing = false;
        }
        if (this.dockedElement) {
            this.undockSurface(this.dockedElement);
        }
    }

    /** Names the side chat tab after its first message; `undefined` restores the view's label. */
    protected setSideChatTitle(title: string | undefined): void {
        const tab = this.model.tabs.find(candidate => candidate.kind === 'side-chat');
        if (!tab) {
            return;
        }
        this.model.setTabTitle(tab.id, title);
        this.render();
    }

    /** The side chat's Bring back and close buttons close its tab; the view itself is reset by `closeTab`. */
    protected closeSideChatTab(): void {
        const tab = this.model.tabs.find(candidate => candidate.kind === 'side-chat');
        if (tab) {
            this.closeTab(tab);
        }
    }

    protected render(): void {
        this.renderTabs();
        const active = this.model.activeTab;
        const showLauncher = !active || active.kind === 'launcher';
        const showPullRequest = active?.kind === 'pull-request';
        const showSideChat = active?.kind === 'side-chat';
        const showPlugin = active?.kind === 'plugin';
        this.launcher.hidden = !showLauncher;
        this.pullRequestView.element.hidden = !showPullRequest;
        this.sideChatView.element.hidden = !showSideChat;
        this.pluginView.element.hidden = !showPlugin;
        this.surfaceSlot.hidden = showLauncher || showPullRequest || showSideChat || showPlugin || !this.dockedElement;
        this.emptyState.hidden = showLauncher || showPullRequest || showSideChat || showPlugin || !!this.dockedElement;
        if (showSideChat && this.isOpen) {
            this.sideChatView.show();
        } else {
            this.sideChatView.hide();
        }
        this.element.dataset.view = active?.kind ?? 'launcher';
        if (showPullRequest) {
            const branchTarget = this.host.resolvePullRequestTarget();
            this.pullRequestView.setProjectName(this.host.resolvePullRequestProjectName?.());
            this.pullRequestView.sync(
                this.pinnedPullRequest ? createQaapWorkHubPinnedPullRequestTarget(this.pinnedPullRequest) : branchTarget,
                this.isOpen,
                this.pinnedPullRequest && branchTarget ? () => this.backToBranchPullRequest() : undefined,
            );
        } else {
            this.pullRequestView.stop();
        }
        if (showLauncher) {
            this.renderLauncher();
        } else if (!this.dockedElement && active && isQaapWorkHubAuxPanelSurfaceKind(active.kind)) {
            this.renderEmptyState(active.kind);
        }
        const openApps = new Map<string, QaapWorkHubPluginApp>();
        for (const tab of this.model.tabs) {
            const app = tab.key && this.pluginApps.get(tab.key);
            if (app) {
                openApps.set(app.key, app);
            }
        }
        this.pluginView.reconcile(openApps);
        this.pluginView.show(showPlugin && active.key ? openApps.get(active.key) : undefined);
        this.maximizeButton.title = this.model.maximized
            ? nls.localize('qaap/workHubAuxPanel/restore', 'Restore views panel')
            : nls.localize('qaap/workHubAuxPanel/maximize', 'Maximize views panel');
        this.maximizeButton.setAttribute('aria-label', this.maximizeButton.title);
        this.maximizeButton.setAttribute('aria-pressed', String(this.model.maximized));
        const glyph = this.maximizeButton.querySelector('.codicon');
        glyph?.classList.toggle('codicon-screen-full', !this.model.maximized);
        glyph?.classList.toggle('codicon-screen-normal', this.model.maximized);
    }

    protected renderTabs(): void {
        const active = this.model.activeTab;
        const closeLabel = nls.localize('qaap/workHubAuxPanel/closeTab', 'Close tab');
        this.tabStrip.replaceChildren(...this.model.tabs.map(tab => {
            const spec = this.specOf(tab.kind, tab.key);
            const item = document.createElement('div');
            item.className = 'qaap-work-hub-aux-panel-tab';
            item.dataset.kind = tab.kind;
            item.classList.toggle('theia-mod-active', tab.id === active?.id);
            const select = document.createElement('button');
            select.type = 'button';
            select.className = 'qaap-work-hub-aux-panel-tab-select';
            select.setAttribute('role', 'tab');
            select.setAttribute('aria-selected', String(tab.id === active?.id));
            const tabLabel = this.model.tabTitle(tab.id) ?? spec.label;
            select.title = tabLabel;
            const icon = this.createTabIcon(tab.kind, tab.key);
            const label = document.createElement('span');
            label.className = 'qaap-work-hub-aux-panel-tab-label';
            label.textContent = tabLabel;
            select.append(icon, label);
            select.addEventListener('click', () => this.activateTab(tab));
            const close = codiconButton('qaap-work-hub-aux-panel-tab-close', 'codicon-close', `${closeLabel}: ${spec.label}`);
            close.addEventListener('click', event => {
                event.stopPropagation();
                this.closeTab(tab);
            });
            item.addEventListener('auxclick', event => {
                if (event.button === 1) {
                    event.preventDefault();
                    this.closeTab(tab);
                }
            });
            item.append(select, close);
            return item;
        }));
        this.syncTabsScrollEdges(this.tabStrip);
    }

    /**
     * Flags the edges of the tab strip that hide tabs, so the CSS can fade them.
     * A resize can reveal or hide tabs without a scroll event, hence the observer too.
     */
    protected syncTabsScrollEdges(tabs: HTMLElement): void {
        const hiddenBefore = tabs.scrollLeft > SCROLL_EDGE_EPSILON;
        const hiddenAfter = tabs.scrollLeft + tabs.clientWidth < tabs.scrollWidth - SCROLL_EDGE_EPSILON;
        tabs.classList.toggle('theia-mod-overflow-start', hiddenBefore);
        tabs.classList.toggle('theia-mod-overflow-end', hiddenAfter);
    }

    protected installTabsScrollEdges(): void {
        const onChange = (): void => this.syncTabsScrollEdges(this.tabStrip);
        this.tabStrip.addEventListener('scroll', onChange, { passive: true });
        this.toDispose.push(Disposable.create(() => this.tabStrip.removeEventListener('scroll', onChange)));
        if (typeof ResizeObserver !== 'function') {
            return;
        }
        const observer = new ResizeObserver(onChange);
        observer.observe(this.tabStrip);
        this.toDispose.push(Disposable.create(() => observer.disconnect()));
    }

    protected renderLauncher(): void {
        const title = document.createElement('h2');
        title.className = 'qaap-work-hub-aux-panel-launcher-title';
        title.textContent = viewSpec('launcher').label;
        const children: HTMLElement[] = [];
        this.launcherControl = undefined;
        this.launcherBody = undefined;
        if (this.host.pluginsEnabled?.()) {
            // With plugins the views and the plugin apps share one body, switched by the segmented control,
            // which sits on the same row as the title (title left, switch right; wraps below on narrow panels).
            this.launcherControl = this.createLauncherSegmentControl();
            const head = document.createElement('div');
            head.className = 'qaap-work-hub-aux-panel-launcher-head';
            head.append(title, this.launcherControl);
            this.launcherBody = document.createElement('div');
            this.launcherBody.className = 'qaap-work-hub-aux-panel-launcher-body';
            this.launcherBody.id = `${this.launcherId}-panel`;
            this.launcherBody.setAttribute('role', 'tabpanel');
            children.push(head, this.launcherBody);
            this.paintLauncherSegment();
        } else {
            children.push(title, this.createViewsList());
        }
        if (!this.host.canShowSurfaces()) {
            children.push(this.createHint());
        }
        this.launcher.replaceChildren(...children);
    }

    /** The built-in view tiles: a surface, the pull request, the side chat, each opening its own tab. */
    protected createViewsList(): HTMLElement {
        const list = document.createElement('div');
        list.className = 'qaap-work-hub-aux-panel-launcher-list';
        const surfacesEnabled = this.host.canShowSurfaces();
        const projectOpen = this.host.resolvePullRequestTarget() !== undefined;
        const sideChatOpen = this.host.sideChat?.resolveParent() !== undefined;
        for (const kind of QAAP_WORK_HUB_AUX_PANEL_TAB_KINDS) {
            const spec = viewSpec(kind);
            // Surfaces need an open task; the panel's own views need only a project, and a side chat a conversation.
            const enabled = kind === 'pull-request' ? projectOpen : kind === 'side-chat' ? sideChatOpen : surfacesEnabled;
            // The whole row is the button: no separate "Open" pill.
            const row = document.createElement('button');
            row.type = 'button';
            row.className = 'qaap-work-hub-aux-panel-launcher-item';
            row.dataset.kind = kind;
            row.setAttribute('aria-label', `${nls.localizeByDefault('Open')} ${spec.label}`);
            row.disabled = !enabled;
            if (!enabled) {
                const disabledReason = kind === 'side-chat'
                    ? nls.localize('qaap/workHubAuxPanel/sideChatDisabledReason', 'Requires an active task conversation.')
                    : kind === 'pull-request'
                        ? nls.localize('qaap/workHubAuxPanel/pullRequestDisabledReason', 'Requires an open project with a Git repository.')
                        : nls.localize('qaap/workHubAuxPanel/openTaskHint', 'Open a task to use these views.');
                row.title = disabledReason;
                row.setAttribute('aria-description', disabledReason);
            }
            row.addEventListener('click', () => this.activateTab(this.model.openView(kind)));
            // The tile centers the glyph; the codicon itself keeps its own inline box.
            const icon = document.createElement('span');
            icon.className = 'qaap-work-hub-aux-panel-launcher-icon';
            icon.setAttribute('aria-hidden', 'true');
            const glyph = document.createElement('span');
            glyph.className = `codicon ${spec.icon}`;
            icon.append(glyph);
            const text = document.createElement('div');
            text.className = 'qaap-work-hub-aux-panel-launcher-text';
            const name = document.createElement('span');
            name.className = 'qaap-work-hub-aux-panel-launcher-name';
            name.textContent = spec.label;
            const description = document.createElement('span');
            description.className = 'qaap-work-hub-aux-panel-launcher-description';
            description.textContent = spec.description;
            text.append(name, description);
            row.append(icon, text);
            list.append(row);
        }
        return list;
    }

    /** The "Views | Plugins" segmented control; its thumb slides between the two segments. */
    protected createLauncherSegmentControl(): HTMLElement {
        const control = document.createElement('div');
        control.className = 'qaap-work-hub-aux-panel-launcher-segments';
        control.setAttribute('role', 'tablist');
        control.setAttribute('aria-label', nls.localize('qaap/workHubAuxPanel/launcherSegments', 'New tab sections'));
        const thumb = document.createElement('span');
        thumb.className = 'qaap-work-hub-aux-panel-launcher-segment-thumb';
        thumb.setAttribute('aria-hidden', 'true');
        control.append(thumb);
        for (const segment of QAAP_WORK_HUB_AUX_LAUNCHER_SEGMENTS) {
            const tab = document.createElement('button');
            tab.type = 'button';
            tab.className = 'qaap-work-hub-aux-panel-launcher-segment';
            tab.id = `${this.launcherId}-tab-${segment}`;
            tab.dataset.segment = segment;
            tab.setAttribute('role', 'tab');
            tab.setAttribute('aria-controls', `${this.launcherId}-panel`);
            tab.textContent = segment === 'views'
                ? nls.localize('qaap/workHubAuxPanel/launcherViews', 'Views')
                : nls.localize('qaap/workHubAuxPanel/launcherPlugins', 'Plugins');
            tab.addEventListener('click', () => this.selectLauncherSegment(segment));
            tab.addEventListener('keydown', event => this.onLauncherSegmentKeydown(event, segment));
            control.append(tab);
        }
        return control;
    }

    /** Arrow keys, Home and End move between the segments (and select the one reached), as in a WAI tablist. */
    protected onLauncherSegmentKeydown(event: KeyboardEvent, segment: QaapWorkHubAuxLauncherSegment): void {
        const count = QAAP_WORK_HUB_AUX_LAUNCHER_SEGMENTS.length;
        const index = QAAP_WORK_HUB_AUX_LAUNCHER_SEGMENTS.indexOf(segment);
        let next: number | undefined;
        switch (event.key) {
            case 'ArrowRight':
                next = (index + 1) % count;
                break;
            case 'ArrowLeft':
                next = (index - 1 + count) % count;
                break;
            case 'Home':
                next = 0;
                break;
            case 'End':
                next = count - 1;
                break;
        }
        if (next === undefined) {
            return;
        }
        event.preventDefault();
        const target = QAAP_WORK_HUB_AUX_LAUNCHER_SEGMENTS[next];
        this.selectLauncherSegment(target);
        this.launcherControl?.querySelector<HTMLElement>(`[data-segment="${target}"]`)?.focus();
    }

    /** Shows the chosen segment's list and remembers the choice for the session. */
    protected selectLauncherSegment(segment: QaapWorkHubAuxLauncherSegment): void {
        if (this.launcherSegment === segment) {
            return;
        }
        this.launcherSegment = segment;
        QaapWorkHubAuxPanel.writeLauncherSegment(segment);
        this.paintLauncherSegment();
    }

    /** Applies the current segment to the control (selected state, roving tab stop) and fills the tabpanel with its list. */
    protected paintLauncherSegment(): void {
        const control = this.launcherControl;
        const body = this.launcherBody;
        if (!control || !body) {
            return;
        }
        const segment = this.launcherSegment;
        control.dataset.segment = segment;
        for (const tab of control.querySelectorAll<HTMLElement>('[role="tab"]')) {
            const selected = tab.dataset.segment === segment;
            tab.setAttribute('aria-selected', selected ? 'true' : 'false');
            tab.tabIndex = selected ? 0 : -1;
        }
        body.setAttribute('aria-labelledby', `${this.launcherId}-tab-${segment}`);
        body.replaceChildren(segment === 'views' ? this.createViewsList() : this.createPluginsSection());
        this.layoutLauncherThumb();
    }

    /**
     * Places the thumb under the selected segment: the segments are sized to their labels, so the thumb takes
     * the selected segment's offset and width. Skipped while the control has no layout (the panel is closed).
     */
    protected layoutLauncherThumb(): void {
        const control = this.launcherControl;
        const thumb = control?.querySelector<HTMLElement>('.qaap-work-hub-aux-panel-launcher-segment-thumb');
        const tab = control?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
        if (!thumb || !tab || tab.offsetWidth === 0) {
            return;
        }
        thumb.style.left = `${tab.offsetLeft}px`;
        thumb.style.width = `${tab.offsetWidth}px`;
    }

    /** Re-places the thumb when the launcher gains a layout (the panel opens) or its width changes. */
    protected installLauncherThumbLayout(): void {
        if (typeof ResizeObserver !== 'function') {
            return;
        }
        const observer = new ResizeObserver(() => this.layoutLauncherThumb());
        observer.observe(this.launcher);
        this.toDispose.push(Disposable.create(() => observer.disconnect()));
    }

    /**
     * The plugin apps of the "Plugins" segment. Each row is the button that opens the app in its own tab.
     */
    protected createPluginsSection(): HTMLElement {
        const section = document.createElement('section');
        section.className = 'qaap-work-hub-aux-panel-plugins';
        const header = document.createElement('div');
        header.className = 'qaap-work-hub-aux-panel-plugins-header';
        const seeAll = document.createElement('button');
        seeAll.type = 'button';
        seeAll.className = 'qaap-work-hub-aux-panel-plugins-all';
        seeAll.append(document.createTextNode(nls.localize('qaap/workHubAuxPanel/pluginsSeeAll', 'See all plugins')));
        const chevron = document.createElement('span');
        chevron.className = 'qaap-work-hub-aux-panel-plugins-chevron';
        chevron.setAttribute('aria-hidden', 'true');
        chevron.textContent = '›';
        seeAll.append(chevron);
        seeAll.addEventListener('click', () => this.pluginsHost.openMarketplace());
        header.append(seeAll);
        section.append(header);

        if (this.pluginApps.size === 0) {
            const empty = document.createElement('p');
            empty.className = 'qaap-work-hub-aux-panel-plugins-empty';
            empty.textContent = nls.localize('qaap/workHubAuxPanel/pluginAppsNone', 'No plugin apps installed.');
            section.append(empty);
            return section;
        }
        const list = document.createElement('div');
        list.className = 'qaap-work-hub-aux-panel-plugins-list';
        for (const app of this.pluginApps.values()) {
            const { plugin, title: label } = app;
            // The whole row is the button; Enter and Space open the app through the native click.
            const row = document.createElement('button');
            row.type = 'button';
            row.className = 'qaap-work-hub-aux-panel-plugin-row';
            row.dataset.pluginId = plugin.id;
            row.setAttribute('aria-label', `${nls.localizeByDefault('Open')} ${label}`);
            const text = document.createElement('span');
            text.className = 'qaap-work-hub-aux-panel-plugin-text';
            const name = document.createElement('span');
            name.className = 'qaap-work-hub-aux-panel-plugin-name';
            name.textContent = label;
            const description = document.createElement('span');
            description.className = 'qaap-work-hub-aux-panel-plugin-description';
            description.textContent = plugin.description ?? '';
            text.append(name, description);
            row.addEventListener('click', () => { void this.openPluginApp(plugin.id, app.id); });
            row.append(createQaapWorkHubPluginIcon(plugin.iconUrl), text);
            list.append(row);
        }
        section.append(list);
        return section;
    }

    /** Reloads the installed plugins, drops the plugin tabs of plugins that are gone or off, and repaints. */
    protected async refreshPlugins(): Promise<void> {
        let plugins: readonly QaapInstalledPluginDTO[];
        try {
            plugins = await this.pluginsHost.listInstalled();
        } catch {
            // The plugin API is off or unreachable: keep what is shown rather than dropping the plugin tabs.
            return;
        }
        this.pluginApps.clear();
        for (const plugin of plugins.filter(item => item.enabled)) {
            for (const app of plugin.apps ?? []) {
                const key = `${plugin.id}/${app.id}`;
                this.pluginApps.set(key, { ...app, key, plugin });
            }
        }
        this.model.prune((_kind, key) => this.pluginApps.has(key));
        this.persist();
        this.render();
    }

    /** The label and icon of a tab: a plugin tab carries its plugin's name, every other kind its own view spec. */
    protected specOf(kind: QaapWorkHubAuxPanelViewKind, key?: string): ViewSpec {
        return key !== undefined
            ? { label: this.pluginApps.get(key)?.title ?? key, description: '', icon: 'codicon-extensions' }
            : viewSpec(kind);
    }

    /**
     * The icon of a tab in the tab strip and the tabs menu: a plugin tab shows its plugin's icon, falling back to the
     * `codicon-extensions` glyph when the plugin has none or it fails to load; every other kind shows its codicon.
     */
    protected createTabIcon(kind: QaapWorkHubAuxPanelViewKind, key?: string): HTMLElement {
        if (key !== undefined) {
            return createQaapWorkHubPluginIcon(this.pluginApps.get(key)?.plugin.iconUrl, true);
        }
        const icon = document.createElement('span');
        icon.className = `codicon ${this.specOf(kind).icon}`;
        icon.setAttribute('aria-hidden', 'true');
        return icon;
    }

    protected renderEmptyState(kind: QaapWorkHubAuxPanelSurfaceKind): void {
        const spec = viewSpec(kind);
        const icon = document.createElement('span');
        icon.className = `qaap-work-hub-aux-panel-empty-icon codicon ${spec.icon}`;
        icon.setAttribute('aria-hidden', 'true');
        const title = document.createElement('p');
        title.className = 'qaap-work-hub-aux-panel-empty-title';
        title.textContent = spec.label;
        const children: HTMLElement[] = [icon, title];
        if (this.host.canShowSurfaces()) {
            const open = document.createElement('button');
            open.type = 'button';
            open.className = 'qaap-work-hub-aux-panel-launcher-open';
            open.textContent = nls.localizeByDefault('Open');
            open.addEventListener('click', () => {
                this.restoredTabId = this.model.activeTab?.id;
                this.requestSurface(kind);
            });
            children.push(open);
        } else {
            children.push(this.createHint());
        }
        this.emptyState.replaceChildren(...children);
    }

    protected createHint(): HTMLElement {
        const hint = document.createElement('p');
        hint.className = 'qaap-work-hub-aux-panel-hint';
        hint.textContent = nls.localize('qaap/workHubAuxPanel/openTaskHint', 'Open a task to use these views.');
        return hint;
    }

    protected openMenu(): void {
        this.menuSearch.value = '';
        this.renderMenuList();
        this.menu.hidden = false;
        this.menuButton.setAttribute('aria-expanded', 'true');
        this.menuSearch.focus();
        const view = this.element.ownerDocument.defaultView ?? window;
        const onDismiss = (event: Event): void => {
            const target = event.target;
            if (target instanceof Node && (this.menu.contains(target) || this.menuButton.contains(target))) {
                return;
            }
            this.closeMenu();
        };
        const timer = view.setTimeout(() => view.addEventListener('pointerdown', onDismiss, true), 0);
        this.menuDispose.dispose();
        this.menuDispose = Disposable.create(() => {
            view.clearTimeout(timer);
            view.removeEventListener('pointerdown', onDismiss, true);
        });
    }

    protected closeMenu(): void {
        this.menuDispose.dispose();
        this.menuDispose = Disposable.NULL;
        this.menu.hidden = true;
        this.menuButton.setAttribute('aria-expanded', 'false');
    }

    protected renderMenuList(): void {
        const { open, recentlyClosed } = this.model.search(this.menuSearch.value, (kind, key) => this.specOf(kind, key).label);
        const active = this.model.activeTab;
        const now = Date.now();
        const sections: HTMLElement[] = [];
        const heading = (text: string): HTMLElement => {
            const element = document.createElement('div');
            element.className = 'qaap-work-hub-aux-panel-menu-heading';
            element.textContent = text;
            return element;
        };
        const row = (kind: QaapWorkHubAuxPanelViewKind, meta: string | undefined, onClick: () => void, current: boolean, key?: string): HTMLElement => {
            const spec = this.specOf(kind, key);
            const item = document.createElement('button');
            item.type = 'button';
            item.className = 'qaap-work-hub-aux-panel-menu-item';
            item.setAttribute('role', 'menuitem');
            item.classList.toggle('theia-mod-active', current);
            const icon = this.createTabIcon(kind, key);
            const label = document.createElement('span');
            label.className = 'qaap-work-hub-aux-panel-menu-item-label';
            label.textContent = spec.label;
            item.append(icon, label);
            if (meta) {
                const time = document.createElement('span');
                time.className = 'qaap-work-hub-aux-panel-menu-item-meta';
                time.textContent = meta;
                item.append(time);
            }
            item.addEventListener('click', onClick);
            return item;
        };
        if (open.length) {
            sections.push(heading(nls.localize('qaap/workHubAuxPanel/openTabs', 'Open tabs')));
            for (const tab of open) {
                sections.push(row(tab.kind, undefined, () => this.activateTab(tab), tab.id === active?.id, tab.key));
            }
        }
        if (recentlyClosed.length) {
            sections.push(heading(nls.localize('qaap/workHubAuxPanel/recentlyClosed', 'Recently closed tabs')));
            for (const entry of recentlyClosed) {
                sections.push(row(entry.kind, formatClosedAgo(entry.closedAt, now), () => {
                    const tab = this.model.reopenClosed(entry.kind, entry.key);
                    if (tab) {
                        this.activateTab(tab);
                    }
                }, false, entry.key));
            }
        }
        if (!sections.length) {
            const empty = document.createElement('div');
            empty.className = 'qaap-work-hub-aux-panel-menu-empty';
            empty.textContent = nls.localize('qaap/workHubAuxPanel/noTabsFound', 'No tabs found');
            sections.push(empty);
        }
        this.menuList.replaceChildren(...sections);
    }

    protected setMaximized(maximized: boolean): void {
        this.model.maximized = maximized;
        this.applyMaximized();
        this.render();
        this.persist();
        this.notifyLayout();
    }

    protected applyMaximized(): void {
        document.body.classList.toggle('qaap-mod-work-hub-aux-panel-maximized', this.model.maximized && !this.element.hidden);
    }

    protected availableWidth(): number {
        const view = this.element.ownerDocument.defaultView;
        const viewport = view?.innerWidth ?? 0;
        const sidebar = document.querySelector('.theia-mobile-work-hub-sessions-sidebar.theia-mod-visible');
        return viewport - (sidebar instanceof HTMLElement ? sidebar.getBoundingClientRect().width : 0);
    }

    protected applyWidth(width: number): void {
        const clamped = clampQaapWorkHubAuxPanelWidth(width, this.availableWidth());
        document.documentElement.style.setProperty('--qaap-work-hub-aux-panel-width', `${clamped}px`);
        this.resizeHandle.setAttribute('aria-valuenow', String(clamped));
    }

    protected setWidth(width: number): void {
        const clamped = clampQaapWorkHubAuxPanelWidth(width, this.availableWidth());
        this.model.width = clamped;
        this.applyWidth(clamped);
        this.persist();
        this.notifyLayout();
    }

    protected installResize(): void {
        this.toDispose.push(installMobilePanelResizeDrag({
            handle: this.resizeHandle,
            enabled: () => this.isOpen && !this.model.maximized,
            onStart: () => document.body.classList.add('qaap-mod-work-hub-aux-panel-resizing'),
            onMove: ({ clientX }) => {
                const view = this.element.ownerDocument.defaultView;
                this.setWidth((view?.innerWidth ?? 0) - clientX);
            },
            onEnd: () => document.body.classList.remove('qaap-mod-work-hub-aux-panel-resizing'),
        }));
        const onKeyDown = (event: KeyboardEvent): void => {
            if (!this.isOpen || this.model.maximized) {
                return;
            }
            // The handle sits on the panel's left edge: moving it left widens the panel.
            const step = event.key === 'ArrowLeft' ? 16 : event.key === 'ArrowRight' ? -16 : 0;
            if (!step) {
                return;
            }
            event.preventDefault();
            event.stopPropagation();
            this.setWidth(this.model.width + step);
        };
        this.resizeHandle.addEventListener('keydown', onKeyDown);
        this.toDispose.push(Disposable.create(() => this.resizeHandle.removeEventListener('keydown', onKeyDown)));
    }

    /** Leaving the desktop layout (narrow window, touch, IDE) hands the view back and hides the panel. */
    protected installLayoutListener(): void {
        const view = this.element.ownerDocument.defaultView;
        const query = view?.matchMedia?.(QAAP_DESKTOP_SESSIONS_SIDEBAR_MEDIA_QUERY);
        const onResize = (): void => {
            if (this.isOpen) {
                this.applyWidth(this.model.width);
            }
        };
        view?.addEventListener('resize', onResize);
        this.toDispose.push(Disposable.create(() => view?.removeEventListener('resize', onResize)));
        if (!query || typeof query.addEventListener !== 'function') {
            return;
        }
        const onChange = (): void => {
            if (isQaapWorkHubAuxPanelLayout()) {
                this.syncWithOpenTask();
                return;
            }
            if (!this.element.hidden) {
                const open = this.model.open;
                this.releaseDocked(false);
                this.collapse();
                // Keep the remembered state: back on desktop, the panel reopens.
                this.model.open = open;
                this.persist();
            }
        };
        query.addEventListener('change', onChange);
        this.toDispose.push(Disposable.create(() => query.removeEventListener('change', onChange)));
    }

    protected persist(): void {
        this.model.save(this.storage);
    }

    /** Theia split panels size themselves from window `resize`; the grid column just changed. */
    protected notifyLayout(): void {
        const view = this.element.ownerDocument.defaultView;
        if (!view || typeof view.requestAnimationFrame !== 'function') {
            return;
        }
        view.requestAnimationFrame(() => view.dispatchEvent(new Event('resize')));
    }
}
