// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { Disposable, DisposableCollection } from '@theia/core/lib/common/disposable';
import { Emitter, Event } from '@theia/core/lib/common/event';
import { nls } from '@theia/core/lib/common/nls';
import type { QaapOfficeContextRequest } from '@theia/qaap-plugins/lib/common/qaap-office-apps';
import { isWorkHubTheiaDialogOpen } from '../common/qaap-work-hub-dialog-utils';
import {
    createQaapWorkHubPluginIcon,
    listQaapWorkHubPluginApps,
    QAAP_WORK_HUB_NO_AUX_PLUGINS,
    QaapWorkHubAuxPluginView,
    type QaapWorkHubAuxPluginsHost,
    type QaapWorkHubPluginApp,
} from './qaap-work-hub-aux-plugin-view';
import {
    createQaapWorkHubPinnedPullRequestTarget,
    type QaapWorkHubPullRequestRef,
    type QaapWorkHubPullRequestTarget,
} from './qaap-work-hub-aux-pull-request-model';
import { QaapWorkHubAuxPullRequestView, type QaapWorkHubAuxPullRequestWatchAction } from './qaap-work-hub-aux-pull-request-view';
import type { QaapGithubPullRequestSummary } from '@theia/qaap-adapters/lib/common/qaap-github-api-types';
import { QAAP_WORK_HUB_NO_SIDE_CHAT_HOST, QaapWorkHubAuxSideChatView, type QaapWorkHubAuxSideChatHost } from './qaap-work-hub-aux-side-chat-view';

/** A plugin app tab, keyed `plugin:<pluginId>/<appId>` like the desktop Work Hub's plugin tabs. */
export type MobileWorkHubAuxPluginTab = `plugin:${string}`;

/** The views the mobile sheet offers: the same two the desktop right panel has, plus one tab per plugin app. */
export type MobileWorkHubAuxSheetTab = 'side-chat' | 'pull-request' | MobileWorkHubAuxPluginTab;

const MOBILE_AUX_PLUGIN_TAB_PREFIX = 'plugin:';

/** The sheet tab that shows the plugin app with `key` (`<pluginId>/<appId>`). */
export function mobileAuxPluginTab(key: string): MobileWorkHubAuxPluginTab {
    return `${MOBILE_AUX_PLUGIN_TAB_PREFIX}${key}`;
}

export function isMobileAuxPluginTab(tab: MobileWorkHubAuxSheetTab): tab is MobileWorkHubAuxPluginTab {
    return tab.startsWith(MOBILE_AUX_PLUGIN_TAB_PREFIX);
}

/** The plugin app key of a plugin tab. */
export function mobileAuxPluginKey(tab: MobileWorkHubAuxPluginTab): string {
    return tab.slice(MOBILE_AUX_PLUGIN_TAB_PREFIX.length);
}

/**
 * Opens a bundled plugin app from the marketplace: in the desktop right panel when it is laid out, otherwise as the
 * mobile sheet's plugin tab (the same tab the views menu opens). `false` when neither can show the app.
 */
export async function openMarketplacePluginApp(
    target: {
        desktopPanel(): { openPluginApp(pluginId: string, appId: string): Promise<boolean> } | undefined;
        openMobileSheet(tab: MobileWorkHubAuxSheetTab): boolean;
    },
    pluginId: string,
    appId: string,
): Promise<boolean> {
    const panel = target.desktopPanel();
    if (panel) {
        return panel.openPluginApp(pluginId, appId);
    }
    return target.openMobileSheet(mobileAuxPluginTab(`${pluginId}/${appId}`));
}

/** What the sheet needs from the Work Hub: the same hooks the desktop panel gets. */
export interface MobileWorkHubAuxSheetHost {
    /** The pull request of the open conversation's branch, or `undefined` while no project is open. */
    resolvePullRequestTarget(): QaapWorkHubPullRequestTarget | undefined;
    /** The project the view is about even when it has no pull request target (e.g. a project not on GitHub). */
    resolvePullRequestProjectName?(): string | undefined;
    /** Opens a web page in a new tab. */
    openExternal(url: string): void;
    /** Optional Watch / Stop watching action for the open task's pull request. */
    resolvePullRequestWatchAction?(pr: QaapGithubPullRequestSummary): QaapWorkHubAuxPullRequestWatchAction | undefined;
    /** The side chat's Work Hub hooks. */
    readonly sideChat?: QaapWorkHubAuxSideChatHost;
    /** The installed plugin apps and the plugin host they run on. Without it the sheet has no plugin tabs. */
    readonly plugins?: QaapWorkHubAuxPluginsHost;
    /** Routes an office selection from a plugin app to the chat composer. */
    readonly useOfficeSelection?: (request: QaapOfficeContextRequest) => boolean | Promise<boolean>;
}

export interface MobileWorkHubAuxSheetOptions {
    readonly host: MobileWorkHubAuxSheetHost;
    /** Injected for tests; by default the same view classes the desktop panel uses. */
    readonly pullRequestView?: QaapWorkHubAuxPullRequestView;
    readonly sideChatView?: QaapWorkHubAuxSideChatView;
}

export interface MobileWorkHubAuxSheetTabSpec {
    readonly id: MobileWorkHubAuxSheetTab;
    readonly label: () => string;
    readonly icon: string;
}

/** Shared view definitions for the mobile drawer and the header views dropdown. */
export const MOBILE_WORK_HUB_AUX_SHEET_TABS: readonly MobileWorkHubAuxSheetTabSpec[] = [
    { id: 'side-chat', label: () => nls.localize('qaap/workHubAuxPanel/sideChat', 'Side chat'), icon: 'codicon-comment-discussion' },
    { id: 'pull-request', label: () => nls.localize('qaap/workHubAuxPanel/pullRequest', 'Pull request'), icon: 'codicon-git-pull-request' },
];

/** Matches the execution surface drawer's slide-out (`transition: transform 220ms`). */
const AUX_SHEET_CLOSE_MS = 220;

/**
 * The mobile twin of the desktop Work Hub right panel. It opens "Side chat" or "Pull request" in the SAME drawer the
 * other views use (Browser, Changes, Files, Terminal): the `theia-mobile-execution-surface-sidebar` structure and
 * styles, full screen from the right, a header with the view's icon and title and a ✕, and the view below. It hosts
 * the very same view instances as the desktop panel, follows the visual viewport so the side chat composer stays
 * above the keyboard, and closes with the ✕, a backdrop tap or Escape.
 */
export class MobileWorkHubAuxSheet implements Disposable {
    readonly node: HTMLElement;
    readonly pullRequestView: QaapWorkHubAuxPullRequestView;
    readonly sideChatView: QaapWorkHubAuxSideChatView;
    /** The one plugin app mounted at a time: it is disposed when the drawer closes or switches to another view. */
    readonly pluginView: QaapWorkHubAuxPluginView;
    protected readonly onDidChangeStateEmitter = new Emitter<void>();
    /** Fires when the drawer opens or closes, switches view, or mounts a plugin app. */
    readonly onDidChangeState: Event<void> = this.onDidChangeStateEmitter.event;
    protected activePluginApp: QaapWorkHubPluginApp | undefined;
    /** Bumped whenever the plugin tab changes, so a slow plugin listing cannot mount over a newer choice. */
    protected pluginRequest = 0;

    protected readonly backdrop: HTMLButtonElement;
    protected readonly sheet: HTMLElement;
    protected readonly titleIcon: HTMLElement;
    protected readonly title: HTMLElement;
    protected readonly closeButton: HTMLButtonElement;
    protected readonly toDispose = new DisposableCollection();
    protected visible = false;
    protected active: MobileWorkHubAuxSheetTab = 'side-chat';
    protected pinnedPullRequest: QaapWorkHubPullRequestRef | undefined;
    protected returnFocus: HTMLElement | undefined;
    protected viewportDispose: Disposable = Disposable.NULL;
    protected closeTimer: ReturnType<typeof setTimeout> | undefined;

    protected readonly onKeyDown = (event: KeyboardEvent): void => {
        if (!this.visible) {
            return;
        }
        if (event.key === 'Escape') {
            if (isWorkHubTheiaDialogOpen() || document.querySelector('.qaap-work-hub-aux-side-chat-picker:not([hidden]), .qaap-work-hub-aux-side-chat-picker:not([aria-hidden="true"])')) {
                return;
            }
            event.preventDefault();
            event.stopPropagation();
            this.close();
        } else if (event.key === 'Tab') {
            this.trapFocus(event);
        }
    };

    constructor(protected readonly options: MobileWorkHubAuxSheetOptions) {
        const host = options.host;
        this.pullRequestView = options.pullRequestView ?? new QaapWorkHubAuxPullRequestView({
            openExternal: url => host.openExternal(url),
            resolveWatchAction: pr => host.resolvePullRequestWatchAction?.(pr),
        });
        this.sideChatView = options.sideChatView ?? new QaapWorkHubAuxSideChatView({
            host: host.sideChat ?? QAAP_WORK_HUB_NO_SIDE_CHAT_HOST,
            onTitle: () => undefined,
            // Bring back, delete and the view's own close all end the side chat: forget it and close the sheet.
            onClose: () => {
                this.sideChatView.reset();
                this.close();
            },
        });
        this.pluginView = new QaapWorkHubAuxPluginView(host.plugins ?? QAAP_WORK_HUB_NO_AUX_PLUGINS, host.useOfficeSelection);
        this.toDispose.push(this.pullRequestView);
        this.toDispose.push(this.sideChatView);
        this.toDispose.push(this.pluginView);
        this.toDispose.push(this.onDidChangeStateEmitter);

        const closeLabel = nls.localize('qaap/mobileProjects/closeExecutionSurface', 'Close view');

        this.node = document.createElement('div');
        this.node.className = 'theia-mobile-work-hub-aux-sheet';
        this.node.hidden = true;

        this.backdrop = document.createElement('button');
        this.backdrop.type = 'button';
        this.backdrop.className = 'theia-mobile-execution-surface-sidebar-backdrop theia-mobile-work-hub-aux-sheet-backdrop';
        this.backdrop.setAttribute('aria-label', closeLabel);
        this.backdrop.title = closeLabel;
        this.backdrop.tabIndex = -1;
        this.backdrop.addEventListener('click', () => this.close());

        this.sheet = document.createElement('section');
        this.sheet.className = 'theia-mobile-execution-surface-sidebar theia-mobile-work-hub-aux-sheet-panel';
        this.sheet.setAttribute('role', 'dialog');
        this.sheet.setAttribute('aria-modal', 'true');

        const header = document.createElement('header');
        header.className = 'theia-mobile-execution-surface-sidebar-header theia-mobile-work-hub-aux-sheet-header';
        this.titleIcon = document.createElement('span');
        this.titleIcon.setAttribute('aria-hidden', 'true');
        this.title = document.createElement('h2');
        this.title.className = 'theia-mobile-execution-surface-sidebar-title';
        this.title.id = `qaap-mobile-aux-sheet-title-${Date.now().toString(36)}`;
        this.sheet.setAttribute('aria-labelledby', this.title.id);
        const divider = document.createElement('span');
        divider.className = 'theia-mobile-execution-surface-sidebar-header-divider';
        divider.setAttribute('aria-hidden', 'true');
        this.closeButton = document.createElement('button');
        this.closeButton.type = 'button';
        this.closeButton.className = 'theia-mobile-execution-surface-sidebar-close theia-mobile-work-hub-aux-sheet-close codicon codicon-close';
        this.closeButton.title = closeLabel;
        this.closeButton.setAttribute('aria-label', closeLabel);
        this.closeButton.addEventListener('click', () => this.close());
        header.append(this.titleIcon, this.title, divider, this.closeButton);

        const body = document.createElement('div');
        body.className = 'theia-mobile-execution-surface-sidebar-content theia-mobile-work-hub-aux-sheet-body';
        body.append(this.sideChatView.element, this.pullRequestView.element, this.pluginView.element);

        this.sheet.append(header, body);
        this.node.append(this.backdrop, this.sheet);
    }

    get isOpen(): boolean {
        return this.visible;
    }

    get activeTab(): MobileWorkHubAuxSheetTab {
        return this.active;
    }

    /** The plugin app the drawer shows, while a plugin tab is mounted. */
    get activePlugin(): QaapWorkHubPluginApp | undefined {
        return this.activePluginApp;
    }

    /**
     * Opens the drawer on `tab`. A `pullRequest` ref shows exactly that pull request (a chip in the transcript)
     * instead of the branch's one, until "Back to the branch pull request".
     */
    open(tab: MobileWorkHubAuxSheetTab, pullRequest?: QaapWorkHubPullRequestRef): void {
        if (pullRequest) {
            this.pinnedPullRequest = pullRequest;
        } else if (tab === 'pull-request' && !this.visible) {
            this.pinnedPullRequest = undefined;
        }
        if (!this.node.isConnected) {
            document.body.append(this.node);
        }
        if (this.closeTimer !== undefined) {
            clearTimeout(this.closeTimer);
            this.closeTimer = undefined;
        }
        if (!this.visible) {
            const active = document.activeElement;
            this.returnFocus = active instanceof HTMLElement ? active : undefined;
            this.visible = true;
            this.node.hidden = false;
            this.sheet.classList.remove('theia-mod-closing');
            this.backdrop.classList.remove('theia-mod-closing');
            document.body.classList.add('theia-mobile-mod-aux-sheet-open');
            document.addEventListener('keydown', this.onKeyDown, true);
            this.viewportDispose = this.trackVisualViewport();
            // Next frame, like the other views' drawer: the slide-in transition needs the closed state painted first.
            const reveal = (): void => {
                if (this.visible) {
                    this.backdrop.classList.add('theia-mod-open');
                    this.sheet.classList.add('theia-mod-open');
                }
            };
            if (typeof window.requestAnimationFrame === 'function') {
                window.requestAnimationFrame(reveal);
            } else {
                setTimeout(reveal, 0);
            }
        }
        this.select(tab);
        this.onDidChangeStateEmitter.fire();
        this.closeButton.focus({ preventScroll: true });
    }

    close(): void {
        if (!this.visible) {
            return;
        }
        this.visible = false;
        this.viewportDispose.dispose();
        this.viewportDispose = Disposable.NULL;
        document.removeEventListener('keydown', this.onKeyDown, true);
        document.body.classList.remove('theia-mobile-mod-aux-sheet-open');
        this.sideChatView.hide();
        this.pullRequestView.stop();
        this.releasePluginView();
        this.onDidChangeStateEmitter.fire();
        this.backdrop.classList.remove('theia-mod-open');
        this.sheet.classList.remove('theia-mod-open');
        this.backdrop.classList.add('theia-mod-closing');
        this.sheet.classList.add('theia-mod-closing');
        this.closeTimer = setTimeout(() => {
            this.closeTimer = undefined;
            if (!this.visible) {
                this.node.hidden = true;
            }
        }, AUX_SHEET_CLOSE_MS);
        const focus = this.returnFocus;
        this.returnFocus = undefined;
        if (focus?.isConnected) {
            focus.focus({ preventScroll: true });
        }
    }

    /** Re-reads the pull request target, e.g. after the open conversation changed under the drawer. */
    refresh(): void {
        if (this.visible) {
            this.select(this.active);
        }
    }

    dispose(): void {
        this.close();
        if (this.closeTimer !== undefined) {
            clearTimeout(this.closeTimer);
            this.closeTimer = undefined;
        }
        this.toDispose.dispose();
        this.node.remove();
    }

    protected select(tab: MobileWorkHubAuxSheetTab): void {
        this.active = tab;
        this.sheet.dataset.surface = tab;
        this.node.dataset.view = tab;
        const sideChat = tab === 'side-chat';
        const pullRequest = tab === 'pull-request';
        this.sideChatView.element.hidden = !sideChat;
        this.pullRequestView.element.hidden = !pullRequest;
        this.pluginView.element.hidden = true;
        if (sideChat) {
            this.pullRequestView.stop();
            this.releasePluginView();
            this.renderHeader(undefined, tab);
            this.sideChatView.show();
        } else if (pullRequest) {
            this.sideChatView.hide();
            this.releasePluginView();
            this.renderHeader(undefined, tab);
            this.syncPullRequest();
        } else {
            this.sideChatView.hide();
            this.pullRequestView.stop();
            this.showPluginView(mobileAuxPluginKey(tab));
        }
    }

    /** Sets the header to the view's icon and title, or to the plugin app's icon and name while it loads. */
    protected renderHeader(app: QaapWorkHubPluginApp | undefined, tab: MobileWorkHubAuxSheetTab): void {
        this.titleIcon.replaceChildren();
        if (app) {
            this.titleIcon.className = 'theia-mobile-execution-surface-sidebar-icon theia-mobile-work-hub-aux-sheet-plugin-icon';
            this.titleIcon.append(createQaapWorkHubPluginIcon(app.plugin.iconUrl, true));
            this.title.textContent = app.title;
            return;
        }
        const spec = MOBILE_WORK_HUB_AUX_SHEET_TABS.find(candidate => candidate.id === tab);
        this.titleIcon.className = `theia-mobile-execution-surface-sidebar-icon codicon ${spec?.icon ?? 'codicon-extensions'}`;
        this.title.textContent = spec?.label() ?? nls.localize('qaap/workHubAuxPanel/pluginApp', 'Plugin app');
    }

    /**
     * Mounts the plugin app `key` in the drawer. The listing is async, so a choice made meanwhile wins; an app
     * that is no longer installed or enabled falls back to Side chat.
     */
    protected showPluginView(key: string): void {
        const request = ++this.pluginRequest;
        this.renderHeader(undefined, mobileAuxPluginTab(key));
        void listQaapWorkHubPluginApps(this.options.host.plugins ?? QAAP_WORK_HUB_NO_AUX_PLUGINS).then(apps => {
            if (request !== this.pluginRequest || !this.visible) {
                return;
            }
            const app = apps.find(candidate => candidate.key === key);
            if (!app) {
                this.select('side-chat');
                this.onDidChangeStateEmitter.fire();
                return;
            }
            this.activePluginApp = app;
            // At most one live plugin frame on mobile: every other app is disposed when this one mounts.
            this.pluginView.reconcile(new Map([[key, app]]));
            this.pluginView.element.hidden = false;
            this.pluginView.show(app);
            this.renderHeader(app, mobileAuxPluginTab(key));
            this.onDidChangeStateEmitter.fire();
        });
    }

    /** Disposes the mounted plugin app, so a closed or switched-away plugin keeps no frame in memory. */
    protected releasePluginView(): void {
        this.pluginRequest++;
        this.activePluginApp = undefined;
        this.pluginView.reconcile(new Map());
        this.pluginView.element.hidden = true;
    }

    protected syncPullRequest(): void {
        const branchTarget = this.options.host.resolvePullRequestTarget();
        const pinned = this.pinnedPullRequest;
        this.pullRequestView.setProjectName(this.options.host.resolvePullRequestProjectName?.());
        this.pullRequestView.sync(
            pinned ? createQaapWorkHubPinnedPullRequestTarget(pinned) : branchTarget,
            this.visible,
            pinned && branchTarget ? () => {
                this.pinnedPullRequest = undefined;
                this.syncPullRequest();
            } : undefined,
        );
    }

    /** Keeps Tab inside the modal drawer. */
    protected trapFocus(event: KeyboardEvent): void {
        const focusable = Array.from(this.sheet.querySelectorAll<HTMLElement>(
            'button, [href], input, textarea, select, [tabindex]:not([tabindex="-1"])',
        )).filter(element => !element.hidden && !element.closest('[hidden]') && !(element as HTMLButtonElement).disabled);
        if (!focusable.length) {
            return;
        }
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        const current = document.activeElement;
        if (!this.sheet.contains(current)) {
            event.preventDefault();
            first.focus();
        } else if (event.shiftKey && current === first) {
            event.preventDefault();
            last.focus();
        } else if (!event.shiftKey && current === last) {
            event.preventDefault();
            first.focus();
        }
    }

    /**
     * Fits the drawer to the visual viewport: with the on-screen keyboard open its height and offset shrink to the
     * visible band, so the side chat composer at the bottom sits right above the keyboard.
     */
    protected trackVisualViewport(): Disposable {
        const viewport = typeof window !== 'undefined' ? window.visualViewport : undefined;
        if (!viewport) {
            return Disposable.NULL;
        }
        const apply = (): void => {
            this.node.style.setProperty('--theia-mobile-aux-sheet-vv-height', `${Math.round(viewport.height)}px`);
            this.node.style.setProperty('--theia-mobile-aux-sheet-vv-top', `${Math.round(viewport.offsetTop)}px`);
            const occluded = Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop);
            this.node.classList.toggle('theia-mod-keyboard-open', occluded > 80);
        };
        apply();
        viewport.addEventListener('resize', apply);
        viewport.addEventListener('scroll', apply);
        return Disposable.create(() => {
            viewport.removeEventListener('resize', apply);
            viewport.removeEventListener('scroll', apply);
            this.node.style.removeProperty('--theia-mobile-aux-sheet-vv-height');
            this.node.style.removeProperty('--theia-mobile-aux-sheet-vv-top');
            this.node.classList.remove('theia-mod-keyboard-open');
        });
    }
}
