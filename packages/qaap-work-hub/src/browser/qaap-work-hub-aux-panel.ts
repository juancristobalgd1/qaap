// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { ConfirmDialog } from '@theia/core/lib/browser/dialogs';
import { Disposable, DisposableCollection } from '@theia/core/lib/common/disposable';
import { Emitter } from '@theia/core/lib/common/event';
import { nls } from '@theia/core/lib/common/nls';
import { matchesMobileOneColumnLayout } from '@theia/core/lib/browser/shell/mobile-layout-state';
import { peekPreferDesktopIde } from '@theia/qaap-shared-core/lib/browser/mobile-projects-open';
import { isQaapSshRemoteWindow } from '@theia/qaap-shared-core/lib/browser/qaap-ssh-remote-window';
import {
    fetchQaapUserComposerPreferences,
    saveQaapDesktopAuxPanelPreference,
    type QaapDesktopAuxPanelPreference,
    type QaapDesktopAuxPanelTabKind,
} from '@theia/qaap-shared-core/lib/common/qaap-user-composer-preferences';
import { installMobilePanelResizeDrag } from '@theia/qaap-mobile-shell/lib/browser/mobile-panel-resize-drag';
import { isDesktopSessionsSidebarLayout, QAAP_DESKTOP_SESSIONS_SIDEBAR_MEDIA_QUERY } from './mobile-work-hub-sessions-sidebar';
import {
    clampQaapWorkHubAuxPanelWidth,
    isQaapWorkHubAuxPanelSurfaceKind,
    QAAP_WORK_HUB_AUX_PANEL_SSH_FIRST_VIEWS,
    QAAP_WORK_HUB_AUX_PANEL_STORAGE_KEY,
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
import { getQaapWorkHubDeviceViewHost } from './qaap-work-hub-device-bridge';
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

/**
 * Local desktop Electron assigns a new ephemeral `http://127.0.0.1:<port>` origin on every launch,
 * so neither `sessionStorage` nor `localStorage` survives a quit/relaunch. Persist the right-panel
 * snapshot in the local backend's user-preferences SQLite store exclusively on local desktop
 * Electron (never on web or remote SSH windows).
 */
function isDesktopElectronAuxPanelPersistenceEnabled(): boolean {
    return typeof window !== 'undefined'
        && typeof (window as { electronTheiaCore?: unknown }).electronTheiaCore !== 'undefined'
        && !isQaapSshRemoteWindow();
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
        case 'device':
            return {
                label: nls.localize('qaap/workHubAuxPanel/device', 'Device'),
                description: nls.localize('qaap/workHubAuxPanel/deviceDescription', 'Watch and control an iOS Simulator or Android Emulator.'),
                icon: 'codicon-device-mobile',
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

/** The two panes of the "New tab" launcher: the views, and the plugin apps ("Plugins ›"). */
export type QaapWorkHubAuxLauncherSegment = 'views' | 'plugins';

/** The launcher panes a session can remember. */
const QAAP_WORK_HUB_AUX_LAUNCHER_SEGMENTS: readonly QaapWorkHubAuxLauncherSegment[] = ['views', 'plugins'];

/** The session key of the last launcher segment the user chose. */
export const QAAP_WORK_HUB_AUX_LAUNCHER_SEGMENT_STORAGE_KEY = 'qaap.workHub.auxLauncher.segment';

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
    /** The panel's own "Device" view: hosts the `@theia/qaap-devices` panel (see `qaap-work-hub-device-bridge.ts`). */
    protected readonly deviceView: HTMLElement;
    protected readonly pluginsHost: QaapWorkHubAuxPluginsHost;
    protected readonly pluginApps = new Map<string, QaapWorkHubPluginApp>();
    /** The open workbook of a spreadsheet tab, shown as the tab's title. */
    protected readonly workbookNames = new Map<string, string>();
    /** The pane the launcher shows; the last one chosen in this session (Views by default). */
    protected launcherSegment: QaapWorkHubAuxLauncherSegment = QaapWorkHubAuxPanel.readLauncherSegment();
    /** The track that holds the views and plugins panes; rendered only while the plugin feature is on. */
    protected launcherTrack: HTMLElement | undefined;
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
    protected disposed = false;
    protected userMutatedState = false;
    protected applyingHydratedDesktopPref = false;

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
        const hasSessionSnapshot = (() => {
            try {
                return Boolean(storage?.getItem(QAAP_WORK_HUB_AUX_PANEL_STORAGE_KEY));
            } catch {
                return false;
            }
        })();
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
        this.pluginView = new QaapWorkHubAuxPluginView(this.pluginsHost, host.useOfficeSelection, (key, name) => {
            if (this.workbookNames.get(key) !== name) {
                if (name) {
                    this.workbookNames.set(key, name);
                } else {
                    this.workbookNames.delete(key);
                }
                this.renderTabs();
            }
        });
        this.toDispose.push(this.pluginView);
        const body = document.createElement('div');
        body.className = 'qaap-work-hub-aux-panel-body';
        this.launcher = document.createElement('div');
        this.launcher.className = 'qaap-work-hub-aux-panel-launcher';
        this.surfaceSlot = document.createElement('div');
        this.surfaceSlot.className = 'qaap-work-hub-aux-panel-surface';
        this.emptyState = document.createElement('div');
        this.emptyState.className = 'qaap-work-hub-aux-panel-empty';
        this.deviceView = document.createElement('div');
        this.deviceView.className = 'qaap-work-hub-aux-device-view';
        this.deviceView.hidden = true;
        body.append(this.launcher, this.surfaceSlot, this.emptyState, this.pullRequestView.element, this.sideChatView.element, this.pluginView.element, this.deviceView);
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
        if (!hasSessionSnapshot && isDesktopElectronAuxPanelPersistenceEnabled()) {
            void this.hydrateDesktopPreference();
        }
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

    /** Opens (or focuses) the "Device" tab, e.g. when an agent opens a simulator. `false` outside this layout or when devices are off. */
    openDevice(): boolean {
        if (!isQaapWorkHubAuxPanelLayout() || !getQaapWorkHubDeviceViewHost()?.isEnabled()) {
            return false;
        }
        this.reveal();
        this.restoredTabId = undefined;
        this.activateTab(this.model.openView('device'));
        return true;
    }

    /** Mounts the device widget while the "Device" tab is shown in an open panel, unmounts it otherwise (both idempotent). */
    protected syncDeviceView(show: boolean): void {
        const host = getQaapWorkHubDeviceViewHost();
        if (!host) {
            return;
        }
        if (show) {
            host.attach(this.deviceView);
        } else {
            host.detach(this.deviceView);
        }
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
        this.disposed = true;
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
        this.syncDeviceView(false);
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
        if (tab.kind === 'plugin' && tab.key && this.pluginView.hasUnsaved(tab.key)) {
            void this.confirmDiscard(tab).then(discard => {
                if (discard) {
                    this.closeTabNow(tab);
                }
            });
            return;
        }
        this.closeTabNow(tab);
    }

    protected async confirmDiscard(tab: QaapWorkHubAuxPanelTab): Promise<boolean> {
        return await new ConfirmDialog({
            title: nls.localize('qaap/workHubAuxPanel/discardTitle', 'Close without saving?'),
            msg: nls.localize('qaap/workHubAuxPanel/discardMessage', '“{0}” is not saved in any file. Its changes will be lost.', this.workbookNames.get(tab.key!) ?? ''),
            ok: nls.localize('qaap/workHubAuxPanel/discard', 'Close without saving'),
        }).open() === true;
    }

    protected closeTabNow(tab: QaapWorkHubAuxPanelTab): void {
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
        const showDevice = active?.kind === 'device';
        this.launcher.hidden = !showLauncher;
        this.deviceView.hidden = !showDevice;
        this.pullRequestView.element.hidden = !showPullRequest;
        this.sideChatView.element.hidden = !showSideChat;
        this.pluginView.element.hidden = !showPlugin;
        this.surfaceSlot.hidden = showLauncher || showPullRequest || showSideChat || showPlugin || showDevice || !this.dockedElement;
        this.emptyState.hidden = showLauncher || showPullRequest || showSideChat || showPlugin || showDevice || !!this.dockedElement;
        this.syncDeviceView(showDevice && this.isOpen);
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
        const children: HTMLElement[] = [];
        this.launcherTrack = undefined;
        if (this.host.pluginsEnabled?.()) {
            // The views and the plugin apps are two panes of one track; "Plugins ›" slides the track to the plugins pane.
            const views = document.createElement('div');
            views.className = 'qaap-work-hub-aux-panel-launcher-pane qaap-work-hub-aux-panel-launcher-views';
            views.append(this.createLauncherHead(), this.createViewsList());
            const track = document.createElement('div');
            track.className = 'qaap-work-hub-aux-panel-launcher-track';
            track.append(views, this.createPluginsSection());
            const slider = document.createElement('div');
            slider.className = 'qaap-work-hub-aux-panel-launcher-slider';
            slider.append(track);
            this.launcherTrack = track;
            this.paintLauncherPane();
            children.push(slider);
        } else {
            children.push(this.createLauncherHead(), this.createViewsList());
        }
        if (!this.host.canShowSurfaces()) {
            children.push(this.createHint());
        }
        this.launcher.replaceChildren(...children);
    }

    /** The launcher header: the "Views" title and, while the plugin feature is on, the "Plugins ›" link to its pane. */
    protected createLauncherHead(): HTMLElement {
        const head = document.createElement('div');
        head.className = 'qaap-work-hub-aux-panel-launcher-head';
        const title = document.createElement('h2');
        title.className = 'qaap-work-hub-aux-panel-launcher-title';
        title.textContent = nls.localize('qaap/mobileProjects/viewsTitle', 'Views');
        head.append(title);
        if (this.host.pluginsEnabled?.()) {
            const pluginsLabel = nls.localize('qaap/workHubAuxPanel/launcherPlugins', 'Plugins');
            const plugins = document.createElement('button');
            plugins.type = 'button';
            plugins.className = 'qaap-work-hub-aux-panel-launcher-link qaap-work-hub-aux-panel-launcher-plugins-link';
            plugins.setAttribute('aria-label', pluginsLabel);
            plugins.append(document.createTextNode(pluginsLabel));
            const chevron = document.createElement('span');
            chevron.setAttribute('aria-hidden', 'true');
            chevron.textContent = '›';
            plugins.append(chevron);
            plugins.addEventListener('click', () => this.showLauncherPane('plugins'));
            head.append(plugins);
        }
        return head;
    }

    /** Slides the launcher to the chosen pane, moves focus to the first item of that pane and remembers the choice. */
    protected showLauncherPane(segment: QaapWorkHubAuxLauncherSegment): void {
        this.launcherSegment = segment;
        QaapWorkHubAuxPanel.writeLauncherSegment(segment);
        this.paintLauncherPane();
        const first = segment === 'plugins'
            ? this.launcherTrack?.querySelector<HTMLElement>('.qaap-work-hub-aux-panel-launcher-back')
            : this.launcherTrack?.querySelector<HTMLElement>('.qaap-work-hub-aux-panel-launcher-item:not(:disabled)');
        first?.focus({ preventScroll: true });
    }

    /** Slides the track to the chosen pane; the hidden pane leaves the tab order and the accessibility tree. */
    protected paintLauncherPane(): void {
        const track = this.launcherTrack;
        if (!track) {
            return;
        }
        const plugins = this.launcherSegment === 'plugins';
        track.classList.toggle('qaap-work-hub-aux-panel-launcher-track-plugins', plugins);
        const views = track.querySelector<HTMLElement>('.qaap-work-hub-aux-panel-launcher-views');
        const pluginsPane = track.querySelector<HTMLElement>('.qaap-work-hub-aux-panel-plugins');
        views?.toggleAttribute('inert', plugins);
        views?.setAttribute('aria-hidden', String(plugins));
        pluginsPane?.toggleAttribute('inert', !plugins);
        pluginsPane?.setAttribute('aria-hidden', String(!plugins));
    }

    /** The built-in view tiles: a surface, the side chat, each opening its own tab. */
    protected createViewsList(): HTMLElement {
        const list = document.createElement('div');
        list.className = 'qaap-work-hub-aux-panel-launcher-list';
        const surfacesEnabled = this.host.canShowSurfaces();
        const sideChatOpen = this.host.sideChat?.resolveParent() !== undefined;
        const devicesEnabled = getQaapWorkHubDeviceViewHost()?.isEnabled() === true;
        for (const kind of QAAP_WORK_HUB_AUX_PANEL_TAB_KINDS) {
            if (kind === 'device' && !devicesEnabled) {
                // Device support is desktop-only (Xcode / Android SDK): no tile at all elsewhere.
                continue;
            }
            if (kind === 'pull-request') {
                // Opened from a pull request (the composer's pill, a chip of the transcript, the list), never as an empty view.
                continue;
            }
            const spec = viewSpec(kind);
            // Surfaces need an open task, and a side chat a conversation.
            const enabled = kind === 'side-chat' ? sideChatOpen : kind === 'device' ? true : surfacesEnabled;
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

    /**
     * The plugin apps of the "Plugins" segment. Each row is the button that opens the app in its own tab.
     */
    protected createPluginsSection(): HTMLElement {
        const section = document.createElement('section');
        section.className = 'qaap-work-hub-aux-panel-plugins qaap-work-hub-aux-panel-launcher-pane';
        section.setAttribute('aria-label', nls.localize('qaap/workHubAuxPanel/launcherPlugins', 'Plugins'));
        const header = document.createElement('div');
        header.className = 'qaap-work-hub-aux-panel-plugins-header';
        const back = document.createElement('button');
        back.type = 'button';
        back.className = 'qaap-work-hub-aux-panel-launcher-link qaap-work-hub-aux-panel-launcher-back';
        back.setAttribute('aria-label', nls.localize('qaap/mobileProjects/viewsBackLabel', 'Back to views'));
        const backChevron = document.createElement('span');
        backChevron.setAttribute('aria-hidden', 'true');
        backChevron.textContent = '‹';
        back.append(backChevron, document.createTextNode(nls.localize('qaap/mobileProjects/viewsBack', 'Views')));
        back.addEventListener('click', () => this.showLauncherPane('views'));
        const seeAll = document.createElement('button');
        seeAll.type = 'button';
        seeAll.className = 'qaap-work-hub-aux-panel-launcher-link qaap-work-hub-aux-panel-plugins-all';
        seeAll.setAttribute('aria-label', nls.localize('qaap/workHubAuxPanel/pluginsSeeAll', 'See all plugins'));
        seeAll.textContent = nls.localize('qaap/mobileProjects/pluginsSeeAllShort', 'See all');
        seeAll.addEventListener('click', () => this.pluginsHost.openMarketplace());
        header.append(back, seeAll);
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
        this.persist(false);
        this.render();
    }

    /** The label and icon of a tab: a plugin tab carries its plugin's name, every other kind its own view spec. */
    protected specOf(kind: QaapWorkHubAuxPanelViewKind, key?: string): ViewSpec {
        return key !== undefined
            ? { label: this.workbookNames.get(key) ?? this.pluginApps.get(key)?.title ?? key, description: '', icon: 'codicon-extensions' }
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

    protected setWidth(width: number, syncDesktop = true): void {
        const clamped = clampQaapWorkHubAuxPanelWidth(width, this.availableWidth());
        this.model.width = clamped;
        this.applyWidth(clamped);
        this.persist(syncDesktop);
        this.notifyLayout();
    }

    protected installResize(): void {
        this.toDispose.push(installMobilePanelResizeDrag({
            handle: this.resizeHandle,
            enabled: () => this.isOpen && !this.model.maximized,
            onStart: () => document.body.classList.add('qaap-mod-work-hub-aux-panel-resizing'),
            onMove: ({ clientX }) => {
                const view = this.element.ownerDocument.defaultView;
                // Avoid flooding keepalive PUTs on every pointermove frame; flush once on drag end.
                this.setWidth((view?.innerWidth ?? 0) - clientX, false);
            },
            onEnd: () => {
                document.body.classList.remove('qaap-mod-work-hub-aux-panel-resizing');
                this.persist(true);
            },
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
                this.persist(false);
            }
        };
        query.addEventListener('change', onChange);
        this.toDispose.push(Disposable.create(() => query.removeEventListener('change', onChange)));
    }

    protected async hydrateDesktopPreference(): Promise<void> {
        const preferences = await fetchQaapUserComposerPreferences();
        const saved = preferences?.desktopAuxPanel;
        if (this.disposed || this.userMutatedState || !saved) {
            return;
        }
        this.model.restore({
            open: saved.open,
            ...(saved.width !== undefined ? { width: saved.width } : {}),
            ...(saved.maximized !== undefined ? { maximized: saved.maximized } : {}),
            ...(saved.tabs !== undefined ? { tabs: [...saved.tabs] } : {}),
            ...(saved.activeIndex !== undefined ? { activeIndex: saved.activeIndex } : {}),
        });
        this.model.save(this.storage);
        if (this.model.open) {
            this.applyingHydratedDesktopPref = true;
            try {
                this.syncWithOpenTask();
            } finally {
                this.applyingHydratedDesktopPref = false;
            }
        }
    }

    protected persist(syncDesktop = true): void {
        this.model.save(this.storage);
        if (!syncDesktop || this.applyingHydratedDesktopPref) {
            return;
        }
        this.userMutatedState = true;
        if (!isDesktopElectronAuxPanelPersistenceEnabled()) {
            return;
        }
        const snapshot = this.model.snapshot();
        const tabs: QaapDesktopAuxPanelTabKind[] = [];
        for (const item of snapshot.tabs) {
            if (typeof item === 'string' && item !== 'plugin') {
                tabs.push(item);
            }
        }
        const activeTab = this.model.activeTab;
        const activeIndex = activeTab && activeTab.key === undefined && activeTab.kind !== 'plugin'
            ? tabs.indexOf(activeTab.kind)
            : -1;
        const preference: QaapDesktopAuxPanelPreference = {
            open: snapshot.open,
            width: snapshot.width,
            maximized: snapshot.maximized,
            tabs,
            activeIndex,
        };
        void saveQaapDesktopAuxPanelPreference(preference);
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
