import { QAAP_BROWSER_TAB_HIDDEN_CLASS, QAAP_BROWSER_TAB_PANEL_CLASS } from './qaap-transcript-browser-tabs';
import type { MobileProjectsExecutionSurfaceTabsUiContext } from './mobile-projects-execution-surface-tabs-ui-context';
// Extracted from mobile-projects-execution-surface-tabs-ui.ts

import type { ExecutionSurfaceTabId as TranscriptTab } from '@theia/qaap-shared-core/lib/common/qaap-execution-surface-tabs';
import type { MobileProjectsExecutionSurfaceSidebarState } from './mobile-projects-execution-surface-tabs-ui';
import { nls } from '@theia/core/lib/common/nls';
import {
    createQaapPreviewToolbarSkeleton,
    QAAP_PREVIEW_TOOLBAR_SKELETON_CLASS,
} from '@theia/qaap-adapters/lib/browser/qaap-agent-preview-toolbar-skeleton';
import {
    type QaapAgentConversationSummaryDTO,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import {
    recordExecutionSurfaceTabUse,
} from '@theia/qaap-shared-core/lib/common/qaap-execution-surface-tabs';
import {
    createExecutionSurfaceIconElement,
    QAAP_MESSAGE_CIRCLE_ICON_CLASS,
    QAAP_SCM_CHANGES_ICON_CLASS,
} from '@theia/qaap-shared-core/lib/common/qaap-scm-changes-icon';
import { applyExecutionSurfaceHeaderChrome, queryExecutionSurfaceViewSelect } from '@theia/qaap-shared-core/lib/browser/qaap-execution-surface-header-chrome';
import { readPendingTranscriptFilesViewMode, writePendingTranscriptFilesViewMode } from '@theia/qaap-transcript/lib/browser/qaap-transcript-files-view';
import { matchesMobileOneColumnLayout } from '@theia/core/lib/browser/shell/mobile-layout-state';
import { peekPreferDesktopIde } from '@theia/qaap-shared-core/lib/browser/mobile-projects-open';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import { markQaapPreviewDismissedByUser, qaapProjectPreviewDirectory } from '@theia/qaap-shared-core/lib/browser/qaap-preview-user-dismissal';

export function resolveExecutionSurfaceProjectExtracted(ctx: MobileProjectsExecutionSurfaceTabsUiContext): MobileProjectEntry | undefined {
    const projectId = ctx.host.projectDetailExpandedId ?? ctx.host.expandedId;
    if (projectId) {
        return ctx.host.projects.find(p => p.id === projectId)
            ?? ctx.host.hubQueryUi.projectsForCurrentHubList().find(p => p.id === projectId);
    }
    // Agents Hub shell keeps the workspace project via agentsHubSelectedProjectId /
    // resolveCurrentWorkspaceProject — not expandedId (cleared on activateAgentsHubProject).
    if (ctx.host.agentsHubShellActive) {
        return ctx.host.resolveAgentsHubShellProject();
    }
    return undefined;
}

export function syncExecutionSurfaceChromeExtracted(ctx: MobileProjectsExecutionSurfaceTabsUiContext, project: MobileProjectEntry): void {
    const tab = ctx.executionSurfaceTabForProject(project);
    ctx.syncExecutionSurfaceChromeInHost(ctx.host.headerExecutionTabsHost, tab, linked => {
        ctx.host.projectDetailTabStrip = linked;
    });
    if (ctx.host.transcriptSheet?.isConnected) {
        ctx.syncExecutionSurfaceChromeInHost(ctx.host.transcriptSheet, tab, linked => {
            ctx.host.transcriptTabStrip = linked;
        });
    } else if (ctx.host.transcriptTabStrip?.isConnected) {
        ctx.refreshExecutionSurfaceTabStripState(ctx.host.transcriptTabStrip, tab);
    }
}

export function syncExecutionSurfaceChromeInHostExtracted(ctx: MobileProjectsExecutionSurfaceTabsUiContext, host: HTMLElement,
    tab: TranscriptTab,
    linkStrip: (strip: HTMLElement) => void,): void {
    const strips = host.querySelectorAll<HTMLElement>('.theia-mobile-transcript-tabs.theia-mod-header-inline');
    if (strips.length === 0) {
        return;
    }
    strips.forEach(strip => ctx.refreshExecutionSurfaceTabStripState(strip, tab));
    linkStrip(strips[strips.length - 1]!);
}

export function resolveExecutionSurfaceTabStripHostExtracted(ctx: MobileProjectsExecutionSurfaceTabsUiContext, strip: HTMLElement | undefined): HTMLElement | undefined {
    if (!strip) {
        return undefined;
    }
    const host = strip.closest('.theia-mobile-projects-header-execution-tabs');
    return host instanceof HTMLElement ? host : strip.parentElement ?? undefined;
}

export function appendExecutionSurfaceTabStripToTitleRowExtracted(ctx: MobileProjectsExecutionSurfaceTabsUiContext, titleRow: HTMLElement, strip: HTMLElement): void {
    const host = document.createElement('div');
    host.className = 'theia-mobile-projects-header-execution-tabs';
    host.append(strip);
    titleRow.append(host);
}

export function mountTranscriptExecutionHeaderExtracted(ctx: MobileProjectsExecutionSurfaceTabsUiContext, header: HTMLElement,
    project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO,
    titleText: string,): { back: HTMLButtonElement; tabStrip: HTMLElement } {
    header.classList.add('theia-mod-execution-tabs');
    const title = document.createElement('h2');
    title.textContent = titleText;
    const back = ctx.host.appendTranscriptHeaderActions(header, title);
    ctx.host.transcriptHeaderSubtitle = undefined;
    const titleWrap = title.parentElement;
    if (titleWrap) {
        const workspaceContext = document.createElement('div');
        workspaceContext.className = 'theia-mobile-projects-subtitle qaap-transcript-workspace-context';
        ctx.host.transcriptHeaderUi.renderTranscriptWorkspaceContext(workspaceContext, project, summary);
        titleWrap.append(workspaceContext);
    }
    ctx.host.transcriptSurfacesUi.updateTranscriptHeader(project, summary);
    const activeTab = ctx.executionSurfaceTabForProject(project);
    const tabStrip = ctx.buildTranscriptTabStrip(project, summary);
    const titleRow = header.querySelector('.theia-mobile-agent-log-title-row');
    if (titleRow instanceof HTMLElement) {
        ctx.appendExecutionSurfaceTabStripToTitleRow(titleRow, tabStrip);
    }
    ctx.refreshExecutionSurfaceTabStripState(tabStrip, activeTab);
    return { back, tabStrip };
}

/**
 * `true` while the classic desktop IDE is the foreground surface. The IDE owns its Browser (the
 * mini-browser widget in its own tabs), so a restored Work Hub Preview must not paint over it.
 */
function isClassicIdeForegroundExtracted(): boolean {
    return !matchesMobileOneColumnLayout() && peekPreferDesktopIde();
}

export function restoreActiveExecutionSurfaceExtracted(ctx: MobileProjectsExecutionSurfaceTabsUiContext, project: MobileProjectEntry,
    summary?: QaapAgentConversationSummaryDTO,): void {
    const openSidebar = ctx.host.executionSurfaceSidebar;
    if (isClassicIdeForegroundExtracted()
        && ctx.executionSurfaceTabForProject(project) === 'preview'
        && (!openSidebar || openSidebar.element.classList.contains('qaap-mod-docked'))) {
        // The Browser tab was selected while the Work Hub was in front (or on a hidden twin of this
        // panel, like the IDE chat view). Nothing asked for it here: no drawer is open, or the one
        // that is was docked in the Work Hub right panel, which does not exist in the IDE. Opening it
        // would mount a body-level modal drawer that covers the whole IDE, i.e. "the switch opened
        // the browser maximized". Show Chat instead; the IDE has its own Browser tab.
        ctx.dismissExecutionSurfaceSidebar();
        ctx.setExecutionSurfaceTab(project, 'messages');
    }
    // 'review' (Changes) stays its own tab; it mounts the files surface in Changes mode.
    const activeTab = ctx.executionSurfaceTabForProject(project);
    ctx.showOnlyExecutionSurfaceTab(activeTab);
    const activeSummary = summary
        ?? ctx.host.transcriptOpenSummary
        ?? (ctx.host.agentsHubShellActive ? ctx.host.resolveAgentsHubShellSummary?.(project) : undefined);
    if (activeSummary) {
        ctx.mountExecutionSurfaceTabContent(project, activeSummary, activeTab);
    }
    ctx.syncExecutionSurfaceChrome(project);
    // Restoring a remembered view is not a request from the user. In the classic IDE the view has no
    // right panel to dock in, so the drawer would be a body-level modal over the whole IDE.
    if (activeSummary && activeTab !== 'messages' && !isClassicIdeForegroundExtracted()) {
        // Open after shell/header synchronization so a restored surface is not
        // immediately reattached to the inline transcript host.
        ctx.openExecutionSurfaceSidebar(activeTab, project, activeSummary, 'transcript');
    }
}

function resolveExecutionSurfaceSidebarHostExtracted(ctx: MobileProjectsExecutionSurfaceTabsUiContext, tab: TranscriptTab): HTMLElement | undefined {
    const activeSurface = tab === 'review' ? 'files' : tab;
    const transcriptHost = activeSurface === 'preview'
        ? ctx.host.transcriptPreviewHost
        : activeSurface === 'files'
            ? ctx.host.transcriptFilesHost
            : activeSurface === 'terminal'
                ? ctx.host.transcriptTerminalHost
                : undefined;
    const hostClass = activeSurface === 'preview'
        ? 'theia-mobile-transcript-preview'
        : activeSurface === 'files'
            ? 'theia-mobile-transcript-files-host'
            : activeSurface === 'terminal'
                ? 'theia-mobile-transcript-terminal-host'
                : undefined;
    if (hostClass) {
        // Header/shell refreshes can leave an empty host from the previous
        // Work Hub surface connected next to the live host. Resolve from the
        // visible active root first so the drawer receives the actual view.
        const activeRoots = Array.from(document.querySelectorAll<HTMLElement>(
            `.theia-mobile-agents-hub-inline-execution[data-active-surface="${activeSurface}"]`,
        )).filter(root => root.isConnected && !root.hidden && root.getBoundingClientRect().width > 0);
        for (const root of activeRoots) {
            const liveHost = directChildWithClassExtracted(ctx, root, hostClass);
            if (liveHost?.isConnected && !liveHost.hidden) {
                return liveHost;
            }
        }
    }
    // Work Hub can render project-detail surfaces without reporting itself as the
    // legacy project-detail view. Prefer the live transcript host when the inline
    // Agents shell owns it, then fall back to the project-detail host whenever it
    // is the only connected surface. This keeps secondary views in the drawer in
    // both entry paths instead of silently replacing Chat in the center.
    if (transcriptHost?.isConnected) {
        return transcriptHost;
    }
    const targets = ctx.host.projectDetailSurfaceTargets;
    if (targets) {
        if (activeSurface === 'preview') {
            return targets.previewHost;
        }
        if (activeSurface === 'files') {
            return targets.filesHost;
        }
        if (activeSurface === 'terminal') {
            return targets.terminalHost;
        }
    }
    return transcriptHost;
}

function restoreExecutionSurfaceSidebarHostExtracted(sidebar: MobileProjectsExecutionSurfaceSidebarState): void {
    const host = sidebar.activeHost as HTMLElement | undefined;
    if (!host) {
        return;
    }
    const placeholder = sidebar.placeholder as Comment | undefined;
    if (placeholder?.isConnected && placeholder.parentNode) {
        // A state-preserving move: a live preview iframe in this host would otherwise reload.
        moveExecutionSurfaceHostKeepingState(placeholder.parentNode, host, placeholder);
        placeholder.remove();
    } else {
        host.remove();
    }
    host.hidden = true;
    sidebar.activeHost = undefined;
    sidebar.placeholder = undefined;
}

function restoreExecutionSurfaceSidebarViewModeHostExtracted(sidebar: MobileProjectsExecutionSurfaceSidebarState): void {
    sidebar.viewModeObserver?.disconnect();
    sidebar.viewModeObserver = undefined;
    const host = sidebar.viewModeHost as HTMLElement | undefined;
    if (!host) {
        return;
    }
    const placeholder = sidebar.viewModePlaceholder as Comment | undefined;
    if (placeholder?.isConnected) {
        placeholder.replaceWith(host);
    } else {
        host.remove();
    }
    host.hidden = true;
    sidebar.viewModeHost = undefined;
    sidebar.viewModePlaceholder = undefined;
    sidebar.viewModeCandidate = undefined;
}

function restoreExecutionSurfaceSidebarPreviewHeaderExtracted(sidebar: MobileProjectsExecutionSurfaceSidebarState): void {
    sidebar.previewHeaderObserver?.disconnect();
    sidebar.previewHeaderObserver = undefined;
    const previewHeader = sidebar.previewHeaderHost as HTMLElement | undefined;
    if (!previewHeader) {
        return;
    }
    const placeholder = sidebar.previewHeaderPlaceholder as Comment | undefined;
    if (placeholder?.isConnected) {
        placeholder.replaceWith(previewHeader);
    } else {
        previewHeader.remove();
    }
    previewHeader.classList.remove('theia-mobile-execution-surface-sidebar-preview-header');
    const changesHeader = sidebar.previewChangesHeaderHost as HTMLElement | undefined;
    if (changesHeader && changesHeader.parentElement === sidebar.element.querySelector('.theia-mobile-execution-surface-sidebar-header')) {
        changesHeader.remove();
    }
    sidebar.previewHeaderHost = undefined;
    sidebar.previewHeaderPlaceholder = undefined;
    sidebar.previewChangesHeaderHost = undefined;
}

function restoreExecutionSurfaceSidebarPreviewHeaderMountExtracted(sidebar: MobileProjectsExecutionSurfaceSidebarState): void {
    const mount = sidebar.previewHeaderMount as {
        attachPreviewHeaderHost?: (host: HTMLElement | undefined) => void;
        attachChangesHeaderActionHost?: (host: HTMLElement | undefined) => void;
    } | undefined;
    mount?.attachChangesHeaderActionHost?.(undefined);
    mount?.attachPreviewHeaderHost?.(undefined);
    sidebar.previewHeaderMount = undefined;
}

function createExecutionSurfaceSidebarChangesHeaderExtracted(): HTMLElement {
    const changesHeader = document.createElement('div');
    changesHeader.className = 'theia-mobile-transcript-files-changes-header';
    const icon = createExecutionSurfaceIconElement(QAAP_SCM_CHANGES_ICON_CLASS, 'theia-mobile-transcript-files-changes-header-icon');
    const label = document.createElement('span');
    label.className = 'theia-mobile-transcript-files-changes-header-label';
    label.textContent = nls.localize('qaap/mobileProjects/tabChanges', 'Changes');
    changesHeader.append(icon, label);
    changesHeader.setAttribute('aria-label', label.textContent);
    return changesHeader;
}

function executionSurfaceSidebarChangesModeSelectedExtracted(sidebar: MobileProjectsExecutionSurfaceSidebarState): boolean {
    const switchElement = sidebar.element?.querySelector<HTMLElement>('.theia-mobile-transcript-files-view-mode-switch');
    const changesButton = switchElement?.querySelector<HTMLElement>('[data-view-mode="changes"]')
        ?? switchElement?.querySelectorAll<HTMLElement>('[aria-selected]')[1];
    return changesButton?.getAttribute('aria-selected') === 'true';
}

function syncExecutionSurfaceSidebarFallbackPreviewHeaderExtracted(sidebar: MobileProjectsExecutionSurfaceSidebarState,
    header: HTMLElement,
    close: HTMLElement,
    previewHeader: HTMLElement,): void {
    const changesMode = executionSurfaceSidebarChangesModeSelectedExtracted(sidebar);
    let changesHeader = sidebar.previewChangesHeaderHost as HTMLElement | undefined;
    if (changesMode && !changesHeader) {
        changesHeader = header.querySelector<HTMLElement>('.theia-mobile-transcript-files-changes-header')
            ?? createExecutionSurfaceSidebarChangesHeaderExtracted();
        sidebar.previewChangesHeaderHost = changesHeader;
    }
    if (!changesHeader) {
        return;
    }
    const activeHeader = changesMode ? changesHeader : previewHeader;
    const inactiveHeader = changesMode ? previewHeader : changesHeader;
    if (inactiveHeader.parentElement === header) {
        inactiveHeader.remove();
    }
    if (activeHeader.parentElement !== header) {
        const before = sidebar.viewModeHost?.parentElement === header
            ? sidebar.viewModeHost
            : executionSurfaceSidebarHeaderActionsAnchorExtracted(header, close);
        header.insertBefore(activeHeader, before);
    }
}

function restoreExecutionSurfaceSidebarToolbarHostExtracted(sidebar: MobileProjectsExecutionSurfaceSidebarState): void {
    sidebar.toolbarObserver?.disconnect();
    sidebar.toolbarObserver = undefined;
    syncExecutionSurfacePreviewToolbarSkeletonExtracted(
        sidebar.element?.querySelector<HTMLElement>('.theia-mobile-execution-surface-sidebar-header'), undefined, false);
    const host = sidebar.toolbarHost as HTMLElement | undefined;
    if (!host) {
        return;
    }
    const placeholder = sidebar.toolbarPlaceholder as Comment | undefined;
    // The placeholder lives inside the surface host, which is restored (or detached when its
    // inline slot is gone) before this runs. Put the toolbar back into that host either way:
    // dropping it here leaves the next drawer for the same host with an empty header.
    if (placeholder?.parentNode) {
        placeholder.replaceWith(host);
    } else {
        host.remove();
    }
    host.classList.remove('theia-mobile-execution-surface-sidebar-toolbar');
    sidebar.toolbarHost = undefined;
    sidebar.toolbarPlaceholder = undefined;
}

function resolveExecutionSurfaceSidebarToolbarHostExtracted(activeSurface: string, host: HTMLElement): HTMLElement | undefined {
    if (activeSurface === 'preview') {
        // With browser tabs, the header shows the toolbar of the tab on screen and nothing else
        // (falling back to a hidden tab's toolbar would swap the two back and forth forever).
        if (host.querySelector(`:scope > .${QAAP_BROWSER_TAB_PANEL_CLASS}`)) {
            return host.querySelector<HTMLElement>(
                `:scope > .${QAAP_BROWSER_TAB_PANEL_CLASS}:not(.${QAAP_BROWSER_TAB_HIDDEN_CLASS}) .qaap-agent-preview-embedded-toolbar`) ?? undefined;
        }
        return host.querySelector<HTMLElement>('.qaap-agent-preview-embedded-toolbar') ?? undefined;
    }
    if (activeSurface === 'terminal') {
        return host.querySelector<HTMLElement>('.theia-mobile-transcript-terminal-toolbar') ?? undefined;
    }
    return undefined;
}

function executionSurfaceSidebarHeaderActionsAnchorExtracted(header: HTMLElement, close: HTMLElement): HTMLElement {
    return header.querySelector<HTMLElement>('.theia-mobile-execution-surface-sidebar-header-divider') ?? close;
}

function promoteExecutionSurfaceSidebarToolbarExtracted(sidebar: MobileProjectsExecutionSurfaceSidebarState): void {
    const activeHost = sidebar.activeHost as HTMLElement | undefined;
    const header = sidebar.element?.querySelector<HTMLElement>('.theia-mobile-execution-surface-sidebar-header');
    const close = header?.querySelector<HTMLElement>('.theia-mobile-execution-surface-sidebar-close');
    const toolbar = activeHost && resolveExecutionSurfaceSidebarToolbarHostExtracted(sidebar.activeTab, activeHost);
    const promoted = sidebar.toolbarHost as HTMLElement | undefined;
    const promotedPlaceholder = sidebar.toolbarPlaceholder as Comment | undefined;
    if (promoted && !toolbar && promotedPlaceholder?.isConnected && activeHost && !activeHost.contains(promotedPlaceholder)
        && promotedPlaceholder.parentElement?.closest(`.${QAAP_BROWSER_TAB_PANEL_CLASS}`)) {
        // The promoted toolbar's browser tab left this surface (parked with its conversation):
        // hand the toolbar back to it instead of showing another conversation's address bar.
        promoted.classList.remove('theia-mobile-execution-surface-sidebar-toolbar');
        promotedPlaceholder.replaceWith(promoted);
        sidebar.toolbarHost = undefined;
        sidebar.toolbarPlaceholder = undefined;
    }
    // Once promoted, the real toolbar lives in the header, not in the surface host: look there too,
    // or the skeleton was re-added next to it (duplicated, greyed-out controls).
    const headerHasRealToolbar = !!header?.querySelector(
        `:scope > .qaap-agent-preview-embedded-toolbar:not(.${QAAP_PREVIEW_TOOLBAR_SKELETON_CLASS})`);
    syncExecutionSurfacePreviewToolbarSkeletonExtracted(header, close,
        sidebar.activeTab === 'preview' && !toolbar?.parentNode && !headerHasRealToolbar);
    if (!header || !close || !toolbar?.parentNode) {
        return;
    }
    const actionsAnchor = executionSurfaceSidebarHeaderActionsAnchorExtracted(header, close);
    const currentToolbar = sidebar.toolbarHost as HTMLElement | undefined;
    if (currentToolbar === toolbar && currentToolbar.parentElement === header
        && (currentToolbar.compareDocumentPosition(actionsAnchor) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0) {
        return;
    }
    if (currentToolbar && currentToolbar !== toolbar) {
        // A terminal/preview host can recreate its toolbar after interaction.
        // Drop the stale promoted copy before moving the fresh one into the
        // drawer header, otherwise both bars remain visible. The toolbar of
        // another browser tab (its chrome is still alive) goes back to that tab.
        const previousPlaceholder = sidebar.toolbarPlaceholder as Comment | undefined;
        const previousPanel = previousPlaceholder?.parentElement?.closest(`.${QAAP_BROWSER_TAB_PANEL_CLASS}`);
        if (previousPlaceholder?.isConnected && previousPanel && previousPanel !== toolbar.closest(`.${QAAP_BROWSER_TAB_PANEL_CLASS}`)) {
            currentToolbar.classList.remove('theia-mobile-execution-surface-sidebar-toolbar');
            previousPlaceholder.replaceWith(currentToolbar);
        } else {
            currentToolbar.remove();
            previousPlaceholder?.remove();
        }
        sidebar.toolbarHost = undefined;
        sidebar.toolbarPlaceholder = undefined;
    }
    if (!sidebar.toolbarPlaceholder?.isConnected) {
        const placeholder = document.createComment('qaap execution surface toolbar host');
        toolbar.parentNode.insertBefore(placeholder, toolbar);
        sidebar.toolbarPlaceholder = placeholder;
    }
    toolbar.classList.add('theia-mobile-execution-surface-sidebar-toolbar');
    header.insertBefore(toolbar, actionsAnchor);
    sidebar.toolbarHost = toolbar;
    syncExecutionSurfacePreviewToolbarSkeletonExtracted(header, close, false);
}

/**
 * While the Preview drawer has no mounted preview yet (the dev server is still starting, or the
 * embedded chrome has not rendered), the header showed only the close button over a black pane.
 * A disabled copy of the preview controls holds the header instead, with the loading bar running,
 * and is dropped as soon as the real toolbar is promoted.
 */
function syncExecutionSurfacePreviewToolbarSkeletonExtracted(header: HTMLElement | null | undefined, close: HTMLElement | null | undefined, show: boolean): void {
    if (!header) {
        return;
    }
    const existing = header.querySelector<HTMLElement>(`:scope > .${QAAP_PREVIEW_TOOLBAR_SKELETON_CLASS}`);
    if (!show) {
        existing?.remove();
        return;
    }
    if (existing || !close) {
        return;
    }
    const skeleton = createQaapPreviewToolbarSkeleton({
        placeholder: nls.localize('qaap/mobileProjects/previewStarting', 'Starting preview…'),
    });
    header.insertBefore(skeleton, executionSurfaceSidebarHeaderActionsAnchorExtracted(header, close));
}

function observeExecutionSurfaceSidebarToolbarExtracted(sidebar: MobileProjectsExecutionSurfaceSidebarState): void {
    if (sidebar.toolbarObserver || typeof MutationObserver === 'undefined') {
        return;
    }
    const activeHost = sidebar.activeHost as HTMLElement | undefined;
    if (!activeHost) {
        return;
    }
    // Browser tabs switch by toggling their panel's class (there is no strip to re-render any more),
    // so a class change on a tab panel must re-promote the active tab's toolbar too. Other class
    // changes (loading bar, menu state, the promotion itself) are ignored, or they would loop.
    const observer = new MutationObserver(records => {
        if (records.some(record => record.type === 'childList'
            || (record.target instanceof HTMLElement
                && record.target.parentElement === activeHost
                && record.target.classList.contains(QAAP_BROWSER_TAB_PANEL_CLASS)))) {
            promoteExecutionSurfaceSidebarToolbarExtracted(sidebar);
        }
    });
    observer.observe(activeHost, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
    sidebar.toolbarObserver = observer;
}

function promoteExecutionSurfaceSidebarViewModeHostExtracted(sidebar: MobileProjectsExecutionSurfaceSidebarState): void {
    if (sidebar.activeTab !== 'files') {
        return;
    }
    const header = sidebar.element?.querySelector<HTMLElement>('.theia-mobile-execution-surface-sidebar-header');
    const close = header?.querySelector<HTMLElement>('.theia-mobile-execution-surface-sidebar-close');
    const storedCandidate = sidebar.viewModeHost as HTMLElement | undefined;
    const visibleCandidate = Array.from(document.querySelectorAll<HTMLElement>(
        '.theia-mobile-projects-header-view-mode-switch',
    )).find(candidate => !candidate.hidden
        && !candidate.closest('.theia-mobile-execution-surface-sidebar')
        && candidate.querySelector('.theia-mobile-transcript-files-view-mode-switch'));
    const candidate = storedCandidate?.parentElement === header
        ? storedCandidate
        : visibleCandidate ?? storedCandidate ?? sidebar.viewModeCandidate as HTMLElement | undefined;
    if (!header || !close || !candidate || candidate.hidden || (!candidate.parentNode && candidate !== storedCandidate)) {
        return;
    }
    if (!candidate.querySelector('.theia-mobile-transcript-files-view-mode-switch')) {
        return;
    }
    if (!sidebar.viewModeHost || sidebar.viewModeHost !== candidate) {
        sidebar.viewModeHost = candidate;
        if (!sidebar.viewModePlaceholder?.isConnected && candidate.parentNode) {
            sidebar.viewModePlaceholder = document.createComment('qaap execution surface view mode host');
            candidate.replaceWith(sidebar.viewModePlaceholder);
        }
    }
    const actionsAnchor = executionSurfaceSidebarHeaderActionsAnchorExtracted(header, close);
    if (candidate.parentElement !== header
        || (candidate.compareDocumentPosition(actionsAnchor) & Node.DOCUMENT_POSITION_FOLLOWING) === 0) {
        // Keep the placeholder in the drawer header so dismissing the drawer can
        // restore the original header position even if the global header rerenders
        // while the drawer is open.
        header.insertBefore(candidate, actionsAnchor);
    }
}

function observeExecutionSurfaceSidebarViewModeHostExtracted(sidebar: MobileProjectsExecutionSurfaceSidebarState): void {
    if (sidebar.viewModeObserver || typeof MutationObserver === 'undefined' || !sidebar.viewModeCandidate) {
        return;
    }
    const observer = new MutationObserver(() => {
        if (!sidebar.element?.isConnected) {
            observer.disconnect();
            if (sidebar.viewModeObserver === observer) {
                sidebar.viewModeObserver = undefined;
            }
            return;
        }
        promoteExecutionSurfaceSidebarViewModeHostExtracted(sidebar);
    });
    observer.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['class', 'hidden'],
    });
    sidebar.viewModeObserver = observer;
}

function promoteExecutionSurfaceSidebarPreviewHeaderExtracted(sidebar: MobileProjectsExecutionSurfaceSidebarState): void {
    if (sidebar.activeTab !== 'files') {
        return;
    }
    const activeHost = sidebar.activeHost as HTMLElement | undefined;
    const header = sidebar.element?.querySelector<HTMLElement>('.theia-mobile-execution-surface-sidebar-header');
    const close = header?.querySelector<HTMLElement>('.theia-mobile-execution-surface-sidebar-close');
    const mount = sidebar.previewHeaderMount as {
        attachPreviewHeaderHost?: (host: HTMLElement | undefined) => void;
    } | undefined;
    if (mount?.attachPreviewHeaderHost && header && close) {
        mount.attachPreviewHeaderHost(header);
        const previewHeader = header.querySelector<HTMLElement>('.theia-mobile-transcript-files-preview-header');
        const before = sidebar.viewModeHost?.parentElement === header
            ? sidebar.viewModeHost
            : executionSurfaceSidebarHeaderActionsAnchorExtracted(header, close);
        if (previewHeader && previewHeader.nextElementSibling !== before) {
            header.insertBefore(previewHeader, before);
        }
        return;
    }
    const mountedPreviewHeader = activeHost?.querySelector<HTMLElement>('.theia-mobile-transcript-files-preview-header');
    const storedPreviewHeader = sidebar.previewHeaderHost as HTMLElement | undefined;
    const previewHeader = mountedPreviewHeader ?? storedPreviewHeader;
    if (!activeHost || !header || !close || !previewHeader || (!previewHeader.parentNode && previewHeader !== storedPreviewHeader)) {
        return;
    }
    if (executionSurfaceSidebarChangesModeSelectedExtracted(sidebar)) {
        syncExecutionSurfaceSidebarFallbackPreviewHeaderExtracted(sidebar, header, close, previewHeader);
        return;
    }
    if (storedPreviewHeader && storedPreviewHeader !== previewHeader && storedPreviewHeader.parentElement === header) {
        storedPreviewHeader.remove();
    }
    if (!sidebar.previewHeaderHost || sidebar.previewHeaderHost !== previewHeader) {
        sidebar.previewHeaderHost = previewHeader;
        if (!sidebar.previewHeaderPlaceholder?.isConnected && previewHeader.parentNode) {
            sidebar.previewHeaderPlaceholder = document.createComment('qaap execution surface preview header');
            previewHeader.replaceWith(sidebar.previewHeaderPlaceholder);
        }
        previewHeader.classList.add('theia-mobile-execution-surface-sidebar-preview-header');
    }
    const before = sidebar.viewModeHost?.parentElement === header
        ? sidebar.viewModeHost
        : executionSurfaceSidebarHeaderActionsAnchorExtracted(header, close);
    if (previewHeader.parentElement !== header || previewHeader.nextElementSibling !== before) {
        header.insertBefore(previewHeader, before);
    }
    syncExecutionSurfaceSidebarFallbackPreviewHeaderExtracted(sidebar, header, close, previewHeader);
}

function observeExecutionSurfaceSidebarPreviewHeaderExtracted(sidebar: MobileProjectsExecutionSurfaceSidebarState): void {
    if (sidebar.previewHeaderObserver || typeof MutationObserver === 'undefined' || !sidebar.activeHost) {
        return;
    }
    const observer = new MutationObserver(() => {
        if (!sidebar.element?.isConnected) {
            observer.disconnect();
            if (sidebar.previewHeaderObserver === observer) {
                sidebar.previewHeaderObserver = undefined;
            }
            return;
        }
        promoteExecutionSurfaceSidebarPreviewHeaderExtracted(sidebar);
    });
    observer.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['aria-selected', 'class', 'hidden'],
    });
    sidebar.previewHeaderObserver = observer;
}

function executionSurfaceSidebarSpecExtracted(ctx: MobileProjectsExecutionSurfaceTabsUiContext, tab: TranscriptTab): { label: string; icon: string } {
    const activeSurface = tab === 'review' ? 'files' : tab;
    return ctx.executionSurfaceTabSpecs().find((entry: { id: TranscriptTab }) => entry.id === activeSurface)
        ?? {
            label: nls.localize('qaap/mobileProjects/tabChat', 'Chat'),
            icon: QAAP_MESSAGE_CIRCLE_ICON_CLASS,
        };
}

export function openExecutionSurfaceSidebarWhenReadyExtracted(ctx: MobileProjectsExecutionSurfaceTabsUiContext, tab: TranscriptTab,
    project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO,
    origin: 'transcript' | 'project-detail',): void {
    // One pending loop per UI: a newer request (or a cancel/dismiss/dispose) supersedes this one.
    ctx.cancelExecutionSurfaceSidebarOpenRetry();
    if (isClassicIdeForegroundExtracted()) {
        // Automatic requests never mount the drawer over the classic IDE, not even once its host mounts late.
        return;
    }
    const retry: ExecutionSurfaceSidebarOpenRetry = { timer: undefined, clear: undefined };
    ctx.executionSurfaceSidebarOpenRetry = retry;
    let attempts = 0;
    const attemptOpen = (): void => {
        retry.timer = undefined;
        retry.clear = undefined;
        if (ctx.executionSurfaceSidebarOpenRetry !== retry) {
            return;
        }
        const surfaceGone = typeof document === 'undefined' || typeof window === 'undefined'
            // The classic IDE came to the front while this request waited for its host.
            || isClassicIdeForegroundExtracted()
            // On a retry: the user went back to Chat, or another project took over the transcript.
            || (attempts > 0 && (ctx.executionSurfaceTabForProject(project) === 'messages'
                || (!!ctx.host.transcriptOpenProject && ctx.host.transcriptOpenProject.id !== project.id)));
        // Only a drawer already showing this surface satisfies the request; a drawer open on
        // another surface (Terminal while Browser was asked for) must still be replaced.
        if (surfaceGone || executionSurfaceSidebarShowsSurfaceExtracted(ctx, tab) || attempts >= 100) {
            ctx.executionSurfaceSidebarOpenRetry = undefined;
            return;
        }
        attempts += 1;
        ctx.openExecutionSurfaceSidebar(tab, project, summary, origin);
        const win = window;
        if (ctx.host.executionSurfaceSidebar || ctx.executionSurfaceSidebarOpenRetry !== retry || typeof win.setTimeout !== 'function') {
            if (ctx.executionSurfaceSidebarOpenRetry === retry) {
                ctx.executionSurfaceSidebarOpenRetry = undefined;
            }
            return;
        }
        const timer = win.setTimeout(attemptOpen, 100);
        retry.timer = timer;
        retry.clear = () => win.clearTimeout(timer);
    };
    attemptOpen();
}

/** True when the connected drawer already hosts `tab`'s live surface. */
function executionSurfaceSidebarShowsSurfaceExtracted(ctx: MobileProjectsExecutionSurfaceTabsUiContext, tab: TranscriptTab): boolean {
    const activeSurface = tab === 'review' ? 'files' : tab;
    const sidebar = ctx.host.executionSurfaceSidebar;
    const activeHost = sidebar?.activeHost;
    return activeSurface !== 'messages'
        && !!sidebar?.element?.isConnected
        && sidebar.activeTab === activeSurface
        && !!activeHost
        && sidebar.element.contains(activeHost);
}

/** Pending retry armed by {@link openExecutionSurfaceSidebarWhenReadyExtracted}. */
export interface ExecutionSurfaceSidebarOpenRetry {
    timer: number | undefined;
    /** Clears the timer on the window that armed it (tests and reloads may swap `window`). */
    clear: (() => void) | undefined;
}

export function cancelExecutionSurfaceSidebarOpenRetryExtracted(ctx: MobileProjectsExecutionSurfaceTabsUiContext): void {
    const retry = ctx.executionSurfaceSidebarOpenRetry;
    ctx.executionSurfaceSidebarOpenRetry = undefined;
    retry?.clear?.();
}

export function openExecutionSurfaceSidebarExtracted(ctx: MobileProjectsExecutionSurfaceTabsUiContext, tab: TranscriptTab,
    project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO,
    origin: 'transcript' | 'project-detail',): void {
    const activeSurface = tab === 'review' ? 'files' : tab;
    if (activeSurface === 'messages') {
        return;
    }
    const host = resolveExecutionSurfaceSidebarHostExtracted(ctx, activeSurface);
    if (!host) {
        return;
    }

    const previous = ctx.host.executionSurfaceSidebar;
    if (previous) {
        restoreExecutionSurfaceSidebarHostExtracted(previous);
        restoreExecutionSurfaceSidebarViewModeHostExtracted(previous);
        restoreExecutionSurfaceSidebarPreviewHeaderMountExtracted(previous);
        restoreExecutionSurfaceSidebarPreviewHeaderExtracted(previous);
        restoreExecutionSurfaceSidebarToolbarHostExtracted(previous);
        if (previous.element.classList.contains('qaap-mod-docked')) {
            ctx.undockWorkHubAuxPanelSurface(previous.element);
        }
        previous.element.remove();
        previous.backdrop.remove();
        if (previous.closeTimer) {
            window.clearTimeout(previous.closeTimer);
        }
        ctx.host.executionSurfaceSidebar = undefined;
    }
    for (const closing of Array.from(ctx.host.root.querySelectorAll<HTMLElement>('.theia-mobile-execution-surface-sidebar.theia-mod-closing'))) {
        closing.remove();
    }

    const spec = executionSurfaceSidebarSpecExtracted(ctx, activeSurface);
    const closeLabel = nls.localize('qaap/mobileProjects/closeExecutionSurface', 'Close view');
    const backdrop = document.createElement('button');
    backdrop.type = 'button';
    backdrop.className = 'theia-mobile-execution-surface-sidebar-backdrop';
    backdrop.setAttribute('aria-label', closeLabel);
    backdrop.title = closeLabel;
    backdrop.addEventListener('click', () => ctx.closeExecutionSurfaceSidebar());

    const sidebar = document.createElement('section');
    sidebar.className = 'theia-mobile-execution-surface-sidebar';
    sidebar.dataset.surface = activeSurface;
    sidebar.setAttribute('role', 'dialog');
    sidebar.setAttribute('aria-modal', 'true');

    const heading = document.createElement('h2');
    heading.className = 'theia-mobile-execution-surface-sidebar-title';
    heading.id = `qaap-execution-surface-sidebar-${Date.now().toString(36)}`;
    heading.textContent = spec.label;
    const compactHeader = activeSurface === 'preview' || activeSurface === 'terminal';
    const filesHeader = activeSurface === 'files';
    if (compactHeader || filesHeader) {
        sidebar.setAttribute('aria-label', spec.label);
    } else {
        sidebar.setAttribute('aria-labelledby', heading.id);
    }

    const header = document.createElement('header');
    header.className = 'theia-mobile-execution-surface-sidebar-header';
    const icon = createExecutionSurfaceIconElement(spec.icon, 'theia-mobile-execution-surface-sidebar-icon');
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'theia-mobile-execution-surface-sidebar-close codicon codicon-close';
    close.title = closeLabel;
    close.setAttribute('aria-label', close.title);
    close.addEventListener('click', () => ctx.closeExecutionSurfaceSidebar());

    let viewModeHost: HTMLElement | undefined;
    let viewModePlaceholder: Comment | undefined;
    const viewModeCandidate = activeSurface === 'files'
        ? ctx.host.headerViewModeSwitchHost as HTMLElement | undefined
        : undefined;
    let toolbarHost: HTMLElement | undefined;
    let toolbarPlaceholder: Comment | undefined;
    if (!compactHeader && !filesHeader) {
        header.append(icon, heading);
    }
    if (viewModeHost) {
        header.append(viewModeHost);
    }
    if (compactHeader) {
        const candidate = resolveExecutionSurfaceSidebarToolbarHostExtracted(activeSurface, host);
        if (candidate?.parentNode) {
            toolbarHost = candidate;
            toolbarPlaceholder = document.createComment('qaap execution surface toolbar host');
            candidate.replaceWith(toolbarPlaceholder);
            candidate.classList.add('theia-mobile-execution-surface-sidebar-toolbar');
            header.append(candidate);
        }
    }
    const closeDivider = document.createElement('span');
    closeDivider.className = 'theia-mobile-execution-surface-sidebar-header-divider';
    closeDivider.setAttribute('aria-hidden', 'true');
    header.append(closeDivider, close);

    const content = document.createElement('div');
    content.className = 'theia-mobile-execution-surface-sidebar-content';
    sidebar.append(header, content);

    // The host stays where it is until the drawer is in the document (moved in below), so a live
    // preview iframe inside it moves without a reload.
    const placeholder = document.createComment('qaap execution surface sidebar host');

    const filesMount = activeSurface === 'files'
        ? (() => {
            const workspaceKey = ctx.host.transcriptSurfacesUi?.resolveTranscriptWorkspaceKey?.(project, summary);
            return workspaceKey
                ? ctx.host.transcriptWorkspaceSurfaces?.peekFiles(workspaceKey)
                : undefined;
        })()
        : undefined;

    // Desktop Work Hub docks the surface in the right panel beside the chat.
    // Elsewhere, mount at the document level so the fixed drawer can cover the
    // Work Hub sessions sidebar as well as the Agents content area.
    sidebar.classList.add('qaap-mod-docked');
    sidebar.removeAttribute('aria-modal');
    sidebar.setAttribute('role', 'region');
    // The files surface docks under the right panel's Changes or Files view, by its current mode.
    // The files surface docks under Changes when it was opened as Changes (the 'review' tab), or when
    // its mode is Changes (a first mount may not have applied a pending Changes request yet).
    const filesMode = readPendingTranscriptFilesViewMode() ?? filesMount?.viewMode?.();
    const dockedView = activeSurface === 'files' && (tab === 'review' || filesMode === 'changes') ? 'changes' : activeSurface;
    if (!ctx.claimWorkHubAuxPanel()?.dockSurface(dockedView, sidebar)) {
        sidebar.classList.remove('qaap-mod-docked');
        sidebar.setAttribute('role', 'dialog');
        sidebar.setAttribute('aria-modal', 'true');
        document.body.append(backdrop, sidebar);
    }
    if (host.parentNode) {
        host.parentNode.insertBefore(placeholder, host);
    }
    host.hidden = false;
    moveExecutionSurfaceHostKeepingState(content, host, null);
    const state = {
        element: sidebar,
        backdrop,
        content,
        activeHost: host,
        placeholder,
        viewModeHost,
        viewModePlaceholder,
        viewModeCandidate,
        previewHeaderHost: undefined,
        previewHeaderPlaceholder: undefined,
        previewHeaderMount: filesMount,
        previewChangesHeaderHost: undefined,
        toolbarHost,
        toolbarPlaceholder,
        activeTab: activeSurface,
        project,
        summary,
        origin,
    };
    ctx.host.executionSurfaceSidebar = state;
    promoteExecutionSurfaceSidebarViewModeHostExtracted(state);
    observeExecutionSurfaceSidebarViewModeHostExtracted(state);
    promoteExecutionSurfaceSidebarPreviewHeaderExtracted(state);
    observeExecutionSurfaceSidebarPreviewHeaderExtracted(state);
    promoteExecutionSurfaceSidebarToolbarExtracted(state);
    observeExecutionSurfaceSidebarToolbarExtracted(state);
    // The tool host has left the inline surface, so keep the underlying
    // conversation selected in the legacy visibility selectors.
    ctx.host.agentsHubInlineExecutionRoot?.setAttribute('data-active-surface', 'messages');
    ctx.host.transcriptSheet?.querySelector('.theia-mobile-agent-log-sheet')?.setAttribute('data-active-surface', 'messages');
    ctx.host.root.querySelector('.theia-mobile-projects-detail-surfaces-body')?.setAttribute('data-active-surface', 'messages');
    const reveal = (): void => sidebar.classList.add('theia-mod-open');
    const revealBackdrop = (): void => backdrop.classList.add('theia-mod-open');
    if (typeof window.requestAnimationFrame === 'function') {
        window.requestAnimationFrame(() => {
            revealBackdrop();
            reveal();
        });
    } else {
        window.setTimeout(() => {
            revealBackdrop();
            reveal();
        }, 0);
    }
}

export function dismissExecutionSurfaceSidebarExtracted(ctx: MobileProjectsExecutionSurfaceTabsUiContext): void {
    ctx.cancelExecutionSurfaceSidebarOpenRetry();
    const sidebar = ctx.host.executionSurfaceSidebar;
    if (!sidebar) {
        return;
    }
    restoreExecutionSurfaceSidebarHostExtracted(sidebar);
    restoreExecutionSurfaceSidebarViewModeHostExtracted(sidebar);
    restoreExecutionSurfaceSidebarPreviewHeaderMountExtracted(sidebar);
    restoreExecutionSurfaceSidebarPreviewHeaderExtracted(sidebar);
    restoreExecutionSurfaceSidebarToolbarHostExtracted(sidebar);
    ctx.host.executionSurfaceSidebar = undefined;
    if (sidebar.element.classList.contains('qaap-mod-docked')) {
        // No drawer animation for the docked panel; hand its slot back at once.
        ctx.undockWorkHubAuxPanelSurface(sidebar.element);
        sidebar.backdrop.remove();
        return;
    }
    sidebar.backdrop.classList.remove('theia-mod-open');
    sidebar.backdrop.classList.add('theia-mod-closing');
    sidebar.element.classList.remove('theia-mod-open');
    sidebar.element.classList.add('theia-mod-closing');
    sidebar.closeTimer = window.setTimeout(() => {
        sidebar.backdrop.remove();
        sidebar.element.remove();
    }, 220);
}

export function closeExecutionSurfaceSidebarExtracted(ctx: MobileProjectsExecutionSurfaceTabsUiContext): void {
    const sidebar = ctx.host.executionSurfaceSidebar;
    const project = sidebar?.project ?? ctx.resolveExecutionSurfaceProject();
    const summary = sidebar?.summary
        ?? ctx.host.transcriptOpenSummary
        ?? (project && ctx.host.agentsHubShellActive ? ctx.host.resolveAgentsHubShellSummary(project) : undefined);
    const origin = sidebar?.origin ?? 'transcript';
    if (project && (sidebar?.element.dataset.surface ?? ctx.executionSurfaceTabForProject(project)) === 'preview') {
        // Closing the preview is a decision: no port/server-ready/poll event may reopen it.
        markQaapPreviewDismissedByUser(executionSurfacePreviewDirectory(ctx, project, summary));
    }
    ctx.dismissExecutionSurfaceSidebar();
    if (project && summary) {
        ctx.activateExecutionSurfaceTab('messages', project, summary, origin);
    }
}

export function replaceExecutionSurfaceTabStripExtracted(ctx: MobileProjectsExecutionSurfaceTabsUiContext, currentStrip: HTMLElement | undefined, nextStrip: HTMLElement): void {
    const host = ctx.resolveExecutionSurfaceTabStripHost(currentStrip);
    if (host) {
        host.replaceChildren(nextStrip);
        return;
    }
    currentStrip?.replaceWith(nextStrip);
}

export function activateExecutionSurfaceTabExtracted(ctx: MobileProjectsExecutionSurfaceTabsUiContext, tab: TranscriptTab,
    project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO,
    origin: 'transcript' | 'project-detail',): void {
    if (tab === 'review' && !matchesMobileOneColumnLayout() && peekPreferDesktopIde()) {
        void ctx.host.openTranscriptChanges?.();
        return;
    }
    // 'review' (Changes) is its own view: it shares the files surface, opened in Changes mode.
    // Keeping it as the tab (not folding it into 'files') means a later re-mount (header rebuild,
    // restore) stays on Changes instead of forcing the file tree.
    const mountTab = tab;
    if (tab === 'review') {
        writePendingTranscriptFilesViewMode('changes');
    }
    if (tab === 'messages') {
        ctx.dismissExecutionSurfaceSidebar();
    }
    const sameTab = ctx.executionSurfaceTabForProject(project) === tab;
    if (sameTab) {
        // Persist even an explicit Chat selection; re-renders must not infer state from a
        // missing map entry and silently choose a default later.
        ctx.setExecutionSurfaceTab(project, tab);
        ctx.syncExecutionSurfaceChrome(project);
        if (tab === 'messages') {
            ctx.closeExecutionTabOverflowMenu();
        }
    } else {
        recordExecutionSurfaceTabUse(tab);
        ctx.setExecutionSurfaceTab(project, tab);
        ctx.rebuildExecutionSurfaceTabStrips(project, tab);
        if (origin === 'transcript') {
            ctx.host.transcriptSurfacesUi.updateTranscriptHeader(project);
        } else {
            ctx.host.renderHeader();
            ctx.host.renderSubtitle();
        }
    }
    if (ctx.host.agentsHubShellActive && tab !== 'messages') {
        ctx.host.ensureAgentsHubExecutionShellRendered();
    }
    ctx.showOnlyExecutionSurfaceTab(tab);
    ctx.mountExecutionSurfaceTabContent(project, summary, mountTab);
    try {
        ctx.host.root.classList.add('theia-mod-project-surface-chat');
        ctx.host.root.classList.remove('theia-mod-project-surface-tools');
        ctx.host.stickyComposerRenderUi.renderStickyComposer();
        ctx.syncExecutionSurfaceChrome(project);
        ctx.host.renderHeader();
        if (tab === 'preview') {
            ctx.host.transcriptSurfacesUi.syncHeaderPreviewRunButton(project, summary);
        } else {
            ctx.host.transcriptSurfacesUi.hideHeaderPreviewRunButton();
        }
        if (tab === 'files' || tab === 'review') {
            ctx.host.transcriptSurfacesUi.syncHeaderFilesMoreButton(project, summary);
            ctx.host.transcriptSurfacesUi.syncHeaderViewModeSwitch(project, summary);
        } else {
            ctx.host.transcriptSurfacesUi.hideHeaderFilesMoreButton();
            ctx.host.transcriptSurfacesUi.hideHeaderViewModeSwitch();
        }
        ctx.host.syncDesktopWorkHubLayout?.();
    } finally {
        if (tab !== 'messages') {
            // Keep the live tool surface in the overlay even when a secondary
            // header/layout synchronizer fails or rebuilds the shell.
            openExecutionSurfaceSidebarWhenReadyExtracted(ctx, tab, project, summary, origin);
        }
    }
}

export function showOnlyExecutionSurfaceTabExtracted(ctx: MobileProjectsExecutionSurfaceTabsUiContext, tab: TranscriptTab): void {
    ctx.syncConnectedTranscriptSurfaceHosts();
    const activeSurface = tab === 'review' ? 'files' : tab;
    if (activeSurface === 'messages') {
        ctx.dismissExecutionSurfaceSidebar();
    }
    // Conversation selection and shell restoration call this shared visibility path directly,
    // without going through activateExecutionSurfaceTab(). Keep the root layout mode in sync too;
    // otherwise a previous Files/Preview/Terminal selection leaves the no-inset tools class on a
    // newly selected Chat conversation and shifts both transcript and composer to the left.
    ctx.host.root.classList.add('theia-mod-project-surface-chat');
    ctx.host.root.classList.remove('theia-mod-project-surface-tools');
    // 'review' is merged into 'files' — show the files host for both.
    const showFiles = activeSurface === 'files';
    if (ctx.host.agentsHubInlineTranscriptRoot) {
        ctx.host.agentsHubInlineTranscriptRoot.hidden = false;
    }
    if (ctx.host.transcriptChatHost) {
        ctx.host.transcriptChatHost.hidden = false;
    }
    if (ctx.host.transcriptChatInputHost) {
        ctx.host.transcriptChatInputHost.hidden = false;
    }
    if (ctx.host.transcriptReviewHost) {
        ctx.host.transcriptReviewHost.hidden = true;
    }
    if (ctx.host.transcriptPreviewHost) {
        ctx.host.transcriptPreviewHost.hidden = activeSurface !== 'preview';
    }
    if (ctx.host.transcriptFilesHost) {
        ctx.host.transcriptFilesHost.hidden = !showFiles;
    }
    if (ctx.host.transcriptTerminalHost) {
        ctx.host.transcriptTerminalHost.hidden = activeSurface !== 'terminal';
    }
    const targets = ctx.host.projectDetailSurfaceTargets;
    if (targets) {
        targets.chatHost.hidden = false;
        targets.reviewHost.hidden = true;
        targets.previewHost.hidden = activeSurface !== 'preview';
        targets.filesHost.hidden = !showFiles;
        targets.terminalHost.hidden = activeSurface !== 'terminal';
    }
    if (ctx.host.agentsHubShellActive) {
        ctx.host.stickyComposerHost.hidden = false;
        ctx.host.root.classList.toggle('theia-mod-sticky-composer', true);
        // Quick-action chips are an empty-chat affordance, not a Messages-tab one:
        // re-derive their visibility from the conversation instead of force-showing
        // them on every return to Messages (which surfaced them on non-empty chats).
        const quickActionsSummary = ctx.host.transcriptComposerSummary ?? ctx.host.transcriptOpenSummary;
        if (quickActionsSummary) {
            ctx.host.transcriptStickyComposerUi.syncTranscriptComposerQuickActionsVisibility?.(ctx.host.stickyComposerHost, quickActionsSummary);
        } else {
            // No conversation resolved yet — pre-first-message state, keep the chips.
            ctx.host.stickyComposerHost.classList.add('theia-mod-show-quick-actions');
        }
    }
    // When the drawer already hosts this surface, its host has left the inline shell and the
    // drawer will not be reopened (which is what normally resets the column to 'messages').
    // Selecting the surface's inline layout here would hide the transcript and leave an empty
    // column beside the drawer, so keep the conversation selected instead.
    const drawerShowsSurface = executionSurfaceSidebarShowsSurfaceExtracted(ctx, activeSurface);
    const inlineSurface = drawerShowsSurface ? 'messages' : activeSurface;
    ctx.host.agentsHubInlineExecutionRoot?.setAttribute('data-active-surface', inlineSurface);
    ctx.host.transcriptSheet?.querySelector('.theia-mobile-agent-log-sheet')?.setAttribute('data-active-surface', inlineSurface);
    ctx.host.root.querySelector('.theia-mobile-projects-detail-surfaces-body')?.setAttribute('data-active-surface', inlineSurface);
    if (activeSurface !== 'preview') {
        ctx.host.transcriptSurfacesUi.suspendTranscriptPreviewIframe();
    }
    if (activeSurface !== 'messages' && !drawerShowsSurface) {
        const project = ctx.host.transcriptOpenProject
            ?? ctx.resolveExecutionSurfaceProject()
            ?? ctx.host.projectNavigationUi?.resolveSelectedProject?.();
        const summary = ctx.host.transcriptOpenSummary
            ?? (project && ctx.host.agentsHubShellActive ? ctx.host.resolveAgentsHubShellSummary(project) : undefined)
            ?? (project ? ctx.host.projectDetailUi?.projectDetailSurfaceSummary?.(project) : undefined);
        if (project && summary) {
            openExecutionSurfaceSidebarWhenReadyExtracted(ctx, activeSurface, project, summary, 'transcript');
        }
    }
}

export function syncConnectedTranscriptSurfaceHostsExtracted(ctx: MobileProjectsExecutionSurfaceTabsUiContext): void {
    const inlineRoot = ctx.host.agentsHubInlineExecutionRoot;
    if (inlineRoot?.isConnected) {
        const transcriptRoot = ctx.directChildWithClass(inlineRoot, 'theia-mobile-agents-hub-inline-transcript');
        if (transcriptRoot) {
            ctx.host.agentsHubInlineTranscriptRoot = transcriptRoot;
            const chatHost = ctx.directChildWithClass(transcriptRoot, 'theia-mobile-agent-transcript-real-chat');
            if (chatHost) {
                ctx.host.transcriptChatHost = chatHost;
            }
        }
        ctx.syncSurfaceHostsFromContainer(inlineRoot);
    }

    const sheet = ctx.host.transcriptSheet
        ?.querySelector<HTMLElement>('.theia-mobile-agent-log-sheet.theia-mod-transcript');
    if (sheet?.isConnected) {
        const chatHost = ctx.directChildWithClass(sheet, 'theia-mobile-agent-transcript-real-chat');
        if (chatHost) {
            ctx.host.transcriptChatHost = chatHost;
        }
        const inputHost = ctx.directChildWithClass(sheet, 'theia-mobile-agent-transcript-chat-input');
        if (inputHost) {
            ctx.host.transcriptChatInputHost = inputHost;
        }
        ctx.syncSurfaceHostsFromContainer(sheet);
    }

    const sidebar = ctx.host.executionSurfaceSidebar;
    if (sidebar?.element?.isConnected && sidebar.activeHost?.isConnected) {
        if (sidebar.activeTab === 'preview') {
            ctx.host.transcriptPreviewHost = sidebar.activeHost;
        } else if (sidebar.activeTab === 'files') {
            ctx.host.transcriptFilesHost = sidebar.activeHost;
        } else if (sidebar.activeTab === 'terminal') {
            ctx.host.transcriptTerminalHost = sidebar.activeHost;
        }
    }
}

export function syncSurfaceHostsFromContainerExtracted(ctx: MobileProjectsExecutionSurfaceTabsUiContext, container: HTMLElement): void {
    ctx.host.transcriptReviewHost = ctx.directChildWithClass(container, 'theia-mobile-transcript-review') ?? ctx.host.transcriptReviewHost;
    ctx.host.transcriptPreviewHost = ctx.directChildWithClass(container, 'theia-mobile-transcript-preview') ?? ctx.host.transcriptPreviewHost;
    ctx.host.transcriptFilesHost = ctx.directChildWithClass(container, 'theia-mobile-transcript-files-host') ?? ctx.host.transcriptFilesHost;
    ctx.host.transcriptTerminalHost = ctx.directChildWithClass(container, 'theia-mobile-transcript-terminal-host') ?? ctx.host.transcriptTerminalHost;
}

export function directChildWithClassExtracted(ctx: MobileProjectsExecutionSurfaceTabsUiContext, parent: HTMLElement, className: string): HTMLElement | undefined {
    let firstMatch: HTMLElement | undefined;
    let populatedMatch: HTMLElement | undefined;
    let visibleMatch: HTMLElement | undefined;
    for (const child of Array.from(parent.children)) {
        if (child instanceof HTMLElement && child.classList.contains(className)) {
            firstMatch ??= child;
            if (!child.hidden) {
                visibleMatch ??= child;
            }
            if (child.children.length > 0) {
                populatedMatch ??= child;
                if (!child.hidden) {
                    return child;
                }
            }
        }
    }
    // Cached surface hosts can leave an empty placeholder next to the live
    // host. Prefer the populated host so the drawer receives the actual view
    // instead of an empty shell.
    return populatedMatch ?? visibleMatch ?? firstMatch;
}

export function mountExecutionSurfaceTabContentExtracted(ctx: MobileProjectsExecutionSurfaceTabsUiContext, project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO,
    tab: TranscriptTab,): void {
    if (ctx.host.transcriptSheet || ctx.host.agentsHubShellActive) {
        ctx.mountTranscriptSurfaceTab(project, summary, tab);
        return;
    }
    ctx.host.transcriptSurfacesUi.mountProjectDetailSurfaceTab(project, summary, tab);
}

export function syncHeaderExecutionTabStripExtracted(ctx: MobileProjectsExecutionSurfaceTabsUiContext): void {
    if (ctx.host.agentsHubShellActive) {
        return;
    }
    const project = ctx.host.isProjectDetailView() ? ctx.host.projectNavigationUi.resolveSelectedProject() : undefined;
    if (!project) {
        ctx.host.headerExecutionTabsHost.hidden = true;
        ctx.host.headerExecutionTabsHost.replaceChildren();
        ctx.host.projectDetailTabStrip = undefined;
        ctx.host.headerExecutionTabsProjectId = undefined;
        // Do not hide the preview-run control here — hub re-renders call this with no
        // project detail selection even while an Agents Hub Preview session is open.
        return;
    }
    ctx.host.headerExecutionTabsHost.hidden = false;
    const activeTab = ctx.executionSurfaceTabForProject(project);
    const needsRebuild = ctx.host.headerExecutionTabsProjectId !== project.id
        || !ctx.host.projectDetailTabStrip
        || !ctx.host.headerExecutionTabsHost.contains(ctx.host.projectDetailTabStrip);
    if (needsRebuild) {
        ctx.host.headerExecutionTabsProjectId = project.id;
        const tabStrip = ctx.buildExecutionViewTabStrip(
            activeTab,
            tab => ctx.host.projectDetailUi.selectProjectDetailTab(tab, project),
        );
        ctx.host.headerExecutionTabsHost.replaceChildren(tabStrip);
        ctx.host.projectDetailTabStrip = tabStrip;
        applyExecutionSurfaceHeaderChrome(tabStrip, activeTab);
        ctx.applyExecutionSurfaceIconSelectDisplay(tabStrip, activeTab);
        return;
    }
    ctx.syncProjectDetailTabStrip();
}

export function syncProjectDetailTabStripExtracted(ctx: MobileProjectsExecutionSurfaceTabsUiContext): void {
    const project = ctx.resolveExecutionSurfaceProject();
    if (!project) {
        return;
    }
    ctx.syncExecutionSurfaceChrome(project);
}

export function rebuildExecutionSurfaceTabStripsExtracted(ctx: MobileProjectsExecutionSurfaceTabsUiContext, project: MobileProjectEntry, activeTab: TranscriptTab): void {
    ctx.closeExecutionTabOverflowMenu();
    const summary = ctx.host.transcriptOpenSummary ?? ctx.host.resolveAgentsHubShellSummary(project);
    if (ctx.host.agentsHubShellActive && !ctx.host.headerExecutionTabsHost.hidden) {
        const strip = ctx.buildExecutionViewTabStrip(
            activeTab,
            tab => ctx.selectTranscriptTab(tab, project, summary),
        );
        ctx.host.headerExecutionTabsHost.replaceChildren(strip);
        ctx.host.transcriptTabStrip = strip;
        ctx.host.agentsHubInlineTabStrip = strip;
        ctx.refreshExecutionSurfaceTabStripState(strip, activeTab);
    } else if (ctx.host.projectDetailTabStrip && ctx.host.headerExecutionTabsHost.contains(ctx.host.projectDetailTabStrip)) {
        const strip = ctx.buildExecutionViewTabStrip(
            activeTab,
            tab => ctx.host.projectDetailUi.selectProjectDetailTab(tab, project),
        );
        ctx.host.headerExecutionTabsHost.replaceChildren(strip);
        ctx.host.projectDetailTabStrip = strip;
        ctx.refreshExecutionSurfaceTabStripState(strip, activeTab);
    }
    if (ctx.host.transcriptTabStrip?.isConnected
        && ctx.host.transcriptOpenSummary
        && ctx.host.transcriptTabStrip !== ctx.host.agentsHubInlineTabStrip) {
        const strip = ctx.buildExecutionViewTabStrip(
            activeTab,
            tab => ctx.selectTranscriptTab(tab, project, summary),
        );
        ctx.replaceExecutionSurfaceTabStrip(ctx.host.transcriptTabStrip, strip);
        ctx.host.transcriptTabStrip = strip;
        ctx.refreshExecutionSurfaceTabStripState(strip, activeTab);
    }
}

export function refreshExecutionSurfaceTabStripStateExtracted(ctx: MobileProjectsExecutionSurfaceTabsUiContext, strip: HTMLElement, activeTab: TranscriptTab): void {
    if (activeTab === 'messages') {
        ctx.closeExecutionTabOverflowMenu();
    }
    applyExecutionSurfaceHeaderChrome(strip, activeTab);
    const selectBtn = queryExecutionSurfaceViewSelect(strip);
    selectBtn?.setAttribute('aria-expanded', 'false');
    ctx.applyExecutionSurfaceIconSelectDisplay(strip, activeTab);
    ctx.syncTerminalAgentTuiTriggersInStrip(strip);
    ctx.centerExecutionSurfaceActiveControl(strip);
}

export function centerExecutionSurfaceActiveControlExtracted(ctx: MobileProjectsExecutionSurfaceTabsUiContext, strip: HTMLElement): void {
    ctx.scheduleExecutionSurfaceFrame(() => {
        const active = strip.querySelector<HTMLElement>(
            '.theia-mobile-transcript-tab-icon-select[data-surface-active="true"]:not(.theia-mobile-transcript-terminal-agent-tui), .theia-mobile-transcript-tab.theia-mod-active',
        );
        if (!active?.isConnected) {
            return;
        }
        active.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'smooth' });
    });
}

export function scheduleExecutionSurfaceFrameExtracted(ctx: MobileProjectsExecutionSurfaceTabsUiContext, callback: () => void): void {
    if (typeof window.requestAnimationFrame === 'function') {
        window.requestAnimationFrame(callback);
        return;
    }
    window.setTimeout(callback, 0);
}

export function navigateExecutionSurfaceBackExtracted(ctx: MobileProjectsExecutionSurfaceTabsUiContext, project: MobileProjectEntry): boolean {
    if (ctx.executionSurfaceTabForProject(project) === 'messages') {
        return false;
    }
    const agentsSummary = ctx.host.transcriptOpenSummary
        ?? (ctx.host.agentsHubShellActive ? ctx.host.resolveAgentsHubShellSummary(project) : undefined);
    if ((ctx.host.transcriptSheet || ctx.host.agentsHubShellActive) && agentsSummary) {
        ctx.selectTranscriptTab('messages', project, agentsSummary);
        return true;
    }
    if (ctx.host.isProjectDetailView() && ctx.host.expandedId === project.id) {
        ctx.host.projectDetailUi.selectProjectDetailTab('messages', project);
        return true;
    }
    return false;
}

export function executionSurfacePreviewDirectory(ctx: MobileProjectsExecutionSurfaceTabsUiContext, project: MobileProjectEntry,
    summary?: QaapAgentConversationSummaryDTO,): string | undefined {
    return qaapProjectPreviewDirectory(ctx.host.projectsService, project, ctx.host.preparedCwdByProjectId, summary?.cwd);
}

/**
 * Moves a surface host without resetting it: a plain DOM move detaches a live preview iframe and
 * reloads the app (Browser -> Changes -> Browser flashed). `moveBefore` keeps the state when both
 * ends are in the document; otherwise it falls back to `insertBefore`.
 */
function moveExecutionSurfaceHostKeepingState(parent: Node, node: Node, before: Node | null): void {
    const atomicMove = (parent as Node & { moveBefore?: (node: Node, child: Node | null) => void }).moveBefore;
    if (typeof atomicMove === 'function' && parent.isConnected && node.isConnected) {
        try {
            atomicMove.call(parent, node, before);
            return;
        } catch {
            // A move the browser refuses falls back to a plain insert.
        }
    }
    parent.insertBefore(node, before);
}
