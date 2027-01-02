import type { MobileProjectsSessionsSidebarUiContext } from './mobile-projects-sessions-sidebar-ui-context';
import { FileUri } from '@theia/core/lib/common/file-uri';
// Extracted from mobile-projects-sessions-sidebar-ui.ts

import type { SessionsSidebarConversationEntry } from './mobile-projects-sessions-sidebar-ui';
import { collectSidebarThreads, decorateSidebarThreadRow, expandSidebarThreads } from './qaap-sidebar-threads';
import { conversationWorktreeSourceCwd, mergeConversationCwdProjects, worktreeSourceCwdOf } from './mobile-projects-sessions-sidebar-conversation-projects';
import type { QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import { MobileWorkHubSessionsSidebar, isDesktopSessionsSidebarLayout } from './mobile-work-hub-sessions-sidebar';
import { createQaapViewModeSwitch } from './qaap-workbench-account-menu';
import { onSessionsSidebarViewModeChangeExtracted } from './mobile-projects-sessions-sidebar-ui-timeline';
import { buildWorkHubSessionsSidebarRowFingerprint, buildWorkHubSessionsSidebarVisibleStructureFingerprint, QAAP_SESSIONS_SIDEBAR_ROW_FP_ATTR, QAAP_SESSIONS_SIDEBAR_STRUCTURE_FP_ATTR } from '../common/qaap-work-hub-sessions-sidebar-fingerprint';
import { buildSessionsSidebarControlTowerFingerprint } from './mobile-work-hub-control-tower-ui';
import { isQaapAgentTaskUnreadReply, resolveQaapAgentTaskVisualStatus } from '@theia/qaap-shared-core/lib/common/qaap-agent-task-visual-status';
import { SESSIONS_SIDEBAR_INTERACTION_GUARD_MS, SESSIONS_SIDEBAR_STREAM_REFRESH_MS } from './mobile-projects-sessions-sidebar-ui';
import { collapseSessionsSidebarFailedDuplicates, collectFocusedProjectSettledConversations, sortSessionsSidebarProjectsExtracted } from './mobile-projects-sessions-sidebar-ui-streaming';
import { sidebarRowFailureKey } from './mobile-projects-project-rows-ui-timeline';
import { readLocalRemovedProjects } from '@theia/qaap-shared-core/lib/browser/mobile-projects-session-cache';
import { withoutRemovedMobileProjects } from '@theia/qaap-shared-core/lib/browser/mobile-projects-dedup';
import { qaapProjectCloneIdentities } from '@theia/qaap-shared-core/lib/common/qaap-project-clone-identity';
import { qaapProjectRemovalIdentity } from '@theia/qaap-shared-core/lib/common/qaap-project-removal-identity';

export function isIdeChatSessionsSidebarExtracted(ctx: MobileProjectsSessionsSidebarUiContext): boolean {
    if (typeof document === 'undefined' || !document.body?.classList.contains('theia-mobile-mod-desktop-ide')) {
        return false;
    }
    const sidebarNode = ctx.host.sessionsSidebar?.node;
    if (sidebarNode?.classList.contains('theia-mod-settings')
        || sidebarNode?.classList.contains('theia-mod-pull-requests')) {
        return false;
    }
    if (ctx.host.ideChatPanel === true) {
        return true;
    }
    const container = ctx.host.sessionsSidebarContainer?.() ?? ctx.host.root;
    if (!container) {
        return false;
    }
    return container.classList.contains('qaap-work-hub-chat-view-panel')
        || container.classList.contains('qaap-work-hub-chat-view-widget')
        || Boolean(container.closest?.('.qaap-work-hub-chat-view-widget, .qaap-work-hub-chat-view-panel'));
}

export function resolveIdeChatSessionsSidebarProjectExtracted(
    ctx: MobileProjectsSessionsSidebarUiContext,
    projects: readonly MobileProjectEntry[],
): MobileProjectEntry | undefined {
    if (projects.length === 0) {
        return ctx.host.projectsService?.resolveCurrentWorkspaceProject?.(projects)
            ?? ctx.host.projectNavigationUi?.resolveSelectedProject?.();
    }
    const current = projects.find(p => p.isCurrent);
    if (current) {
        return current;
    }
    const workspaceCurrent = ctx.host.projectsService?.resolveCurrentWorkspaceProject?.(projects);
    if (workspaceCurrent) {
        const matched = projects.find(p => p.id === workspaceCurrent.id
            || (!!workspaceCurrent.uri && p.uri?.toString() === workspaceCurrent.uri.toString()));
        return matched ?? workspaceCurrent;
    }
    const navSelected = ctx.host.projectNavigationUi?.resolveSelectedProject?.();
    if (navSelected) {
        const matched = projects.find(p => p.id === navSelected.id
            || (!!navSelected.uri && p.uri?.toString() === navSelected.uri.toString()));
        if (matched) {
            return matched;
        }
    }
    if (ctx.host.agentsHubSelectedProjectId) {
        const selected = projects.find(p => p.id === ctx.host.agentsHubSelectedProjectId);
        if (selected) {
            return selected;
        }
    }
    return projects[0];
}

export function openWorkHubSessionsSidebarExtracted(ctx: MobileProjectsSessionsSidebarUiContext): void {
    const sidebar = ctx.ensureWorkHubSessionsSidebar();
    // Seed before the first paint: loadProjects() omits composer-targetable
    // workspaces (local monorepos, ephemeral folders) that Working still uses.
    ctx.seedSessionsSidebarProjectsForPaint();
    if (!sidebar.isVisible()) {
        sidebar.show();
    } else {
        sidebar.refreshList({ force: true });
    }
    void ctx.prepareSessionsSidebarData().then(() => {
        sidebar.refreshList({ force: true });
    });
}

export function toggleWorkHubSessionsSidebarExtracted(ctx: MobileProjectsSessionsSidebarUiContext): void {
    const sidebar = ctx.ensureWorkHubSessionsSidebar();
    if (sidebar.isVisible()) {
        sidebar.hide();
        return;
    }
    ctx.seedSessionsSidebarProjectsForPaint();
    sidebar.show();
    void ctx.prepareSessionsSidebarData().then(() => {
        sidebar.refreshList({ force: true });
    });
}

export async function prepareSessionsSidebarDataExtracted(ctx: MobileProjectsSessionsSidebarUiContext): Promise<void> {
    ctx.host.activeTasks?.start();
    ctx.host.conversations?.start();
    try {
        ctx.host.projects = await ctx.host.projectsService.loadProjects();
    } catch {
        /* keep in-memory list */
    }
    ctx.host.projects = ctx.mergeSessionsSidebarProjects(ctx.host.projects);
    await ctx.host.conversations?.refreshTheiaChatSessionsForProjects(ctx.host.projects);
    await ctx.host.chatServiceSummariesUi.refreshChatServiceSessionSummaries();
}

export function mergeSessionsSidebarProjectsExtracted(ctx: MobileProjectsSessionsSidebarUiContext, projects: readonly MobileProjectEntry[]): MobileProjectEntry[] {
    // The authenticated history can arrive before the repository catalog or workspace service.
    // Keep those real sessions reachable instead of claiming there is no history. Worktree
    // conversations are labelled `<projectName>_<n>` rather than by their hash directory.
    const projectsService = ctx.host.projectsService;
    const removedProjects = readLocalRemovedProjects();
    const summaries = ctx.host.conversations?.threadStore?.listAllSummaries?.() ?? [];
    projects = mergeConversationCwdProjects(
        projects,
        summaries,
        (projectId, uri) => projectsService.isProjectRemovalPending?.(projectId, uri) === true,
        removedProjects,
    );
    const current = ctx.host.projectsService.resolveCurrentWorkspaceProject(projects);
    // A workspace still open on a removed clone must not bring its card back either, nor a task worktree
    // checked out from one (its own removal identity is `worktree:`, not the source's).
    // Skip the scan over the history when nothing was removed (the common case).
    const sourceIdentity = current && removedProjects.size > 0
        ? qaapProjectRemovalIdentity(worktreeSourceCwdOf(current.uri, summaries))
        : undefined;
    if (!current || withoutRemovedMobileProjects([current], removedProjects, () => undefined).length === 0
        || (!!sourceIdentity && removedProjects.has(sourceIdentity))) {
        return [...projects];
    }
    const currentUri = current.uri?.toString();
    // A task worktree open right now is listed under its source project, never as a second card.
    const currentWorktreeSource = worktreeSourceCwdOf(current.uri, summaries);
    if (currentWorktreeSource && projects.some(project => project.uri?.toString().toLowerCase().replace(/\/+$/, '')
        === FileUri.create(currentWorktreeSource).toString().toLowerCase().replace(/\/+$/, ''))) {
        return [...projects];
    }
    const currentIdentities = qaapProjectCloneIdentities({ ...current, isCurrent: true });
    if (projects.some(project => project.id === current.id
        || (!!currentUri && project.uri?.toString() === currentUri)
        || qaapProjectCloneIdentities(project).some(identity => currentIdentities.includes(identity)))) {
        return [...projects];
    }
    const currentKey = currentUri?.toLowerCase().replace(/\/+$/, '');
    const foldsWorktrees = !!currentKey && summaries.some(summary => {
        const source = conversationWorktreeSourceCwd(summary);
        return !!source && FileUri.create(source).toString().toLowerCase().replace(/\/+$/, '') === currentKey;
    });
    if (!foldsWorktrees) {
        return [current, ...projects];
    }
    // The open workspace can be the only card of a repository whose remaining threads all run in task worktrees
    // (the rest merged or deleted): the merge above saw no source card and gave each worktree a `<project>_<n>`
    // card. Merge again with the current card in place so those worktree cards fold back under it.
    return mergeConversationCwdProjects(
        [current, ...projects],
        summaries,
        (projectId, uri) => projectsService.isProjectRemovalPending?.(projectId, uri) === true,
        removedProjects,
    );
}

export function seedSessionsSidebarProjectsForPaintExtracted(ctx: MobileProjectsSessionsSidebarUiContext): void {
    if (ctx.host.projects.length === 0) {
        const cached = ctx.host.projectsService.peekCachedProjects();
        if (cached.length > 0) {
            ctx.host.projects = cached;
        }
    }
    ctx.host.projects = ctx.mergeSessionsSidebarProjects(ctx.host.projects);
}

export function ensureWorkHubSessionsSidebarExtracted(ctx: MobileProjectsSessionsSidebarUiContext): MobileWorkHubSessionsSidebar {
    if (!ctx.host.sessionsSidebar) {
        ctx.host.sessionsSidebar = new MobileWorkHubSessionsSidebar({
            renderSessionList: host => ctx.renderWorkHubSessionsSidebarList(host),
            renderPullRequestList: host => ctx.renderSessionsSidebarPullRequestList(host),
            shouldSkipSessionListRefresh: () => ctx.shouldSkipSessionsSidebarListRender(),
            tryPatchSessionList: host => ctx.tryPatchSessionsSidebarList(host),
            rememberSessionListFingerprint: host => ctx.rememberSessionsSidebarListFingerprint(host),
            shouldDeferSessionListRefresh: () => ctx.shouldDeferSessionsSidebarListRefresh(),
            runInRefreshScope: run => ctx.host.conversationIndexUi.runInProjectLookupScope(run),
            onSessionListHostReady: host => {
                ctx.bindSessionsSidebarInteractionGuard(host);
                ctx.bindSessionsSidebarThreadStoreSubscriptions();
            },
            onNewChat: () => { void ctx.onWorkHubSessionsSidebarNewChat(); },
            createViewModeSwitch: () => {
                // The Work Hub is showing (this sidebar is its own), so Work Hub is the selected side.
                const control = createQaapViewModeSwitch({
                    activeId: 'agent',
                    onSelect: id => onSessionsSidebarViewModeChangeExtracted(ctx, id),
                });
                const wrapper = document.createElement('span');
                wrapper.className = 'theia-workbench-view-mode-switch';
                wrapper.append(control.root);
                return wrapper;
            },
            onStartNewProject: () => { void ctx.host.onStartNewProject(); },
            sidebarNotices: ctx.host.sidebarNotices,
            onClose: () => {
                ctx.host.cardMenuUi.closeCardMenu();
                ctx.exitClearFailedMode({ refresh: false });
                if (ctx.host.sessionsSidebar?.isPullRequestsModeActive()) {
                    ctx.host.renderHeader();
                }
            },
            storageScope: () => ctx.host.projectsService.getCurrentWorkspaceCwd(),
            onAccountMenu: anchor => { ctx.onSessionsSidebarAccountClick(anchor); },
            onSettings: () => {
                ctx.host.closeAutomationsPage?.();
                ctx.host.closeIssuesPage?.();
                return ctx.host.openPreferencesSheet?.();
            },
            onSearch: () => {
                void ctx.openSessionsSidebarSearch().catch((error: unknown) => {
                    console.warn('[qaap-unified-search] failed to open search', error);
                });
            },
            onPullRequestSearch: anchor => { ctx.togglePullRequestSearch(anchor); },
            onPullRequestSearchClose: () => { ctx.closePullRequestSearch?.(); },
            onPullRequests: () => {
                ctx.host.closeAutomationsPage?.();
                ctx.host.closeIssuesPage?.();
                void ctx.openSessionsSidebarPullRequests();
            },
            onAutomations: ctx.host.openAutomationsPage ? () => ctx.host.openAutomationsPage?.() : undefined,
            onPlugins: ctx.host.openPluginsPage ? () => ctx.host.openPluginsPage?.() : undefined,
            onIssues: ctx.host.openIssuesPage ? () => ctx.host.openIssuesPage?.() : undefined,
            onIssuesBack: () => { ctx.host.closeIssuesPage?.(); },
            onPullRequestsBack: () => { ctx.closePullRequestDetail?.(); },
            isEmbedded: () => (!isDesktopSessionsSidebarLayout() || document.body.classList.contains('theia-mobile-mod-desktop-ide')) && ctx.host.sessionsSidebarContainer?.() !== undefined,
        });
    }
    const useBodyGrid = isDesktopSessionsSidebarLayout()
        && !document.body.classList.contains('theia-mobile-mod-desktop-ide');
    const embeddedContainer = ctx.host.sessionsSidebarContainer?.();
    const container = useBodyGrid
        ? document.body
        : (embeddedContainer ?? document.body);
    // A panel can be recreated while an earlier async bootstrap is still finishing.  That old
    // panel may have left its sidebar node mounted in <body>; keeping both nodes makes the two
    // dialogs compete for the same grid column and produces the clipped Work Hub paint seen
    // after returning from the IDE.  The sidebar held by the current panel is the single source
    // of truth, so remove any orphaned DOM instances before mounting it.
    const sidebarNode = ctx.host.sessionsSidebar.node;
    for (const orphan of Array.from(document.querySelectorAll<HTMLElement>('.theia-mobile-work-hub-sessions-sidebar'))) {
        if (orphan !== sidebarNode) {
            orphan.remove();
        }
    }
    if (sidebarNode.parentElement !== container) {
        container.append(sidebarNode);
    }
    ctx.host.sessionsSidebar.syncEmbeddedState?.(!useBodyGrid && embeddedContainer !== undefined);
    return ctx.host.sessionsSidebar;
}

export function shouldSkipSessionsSidebarListRenderExtracted(ctx: MobileProjectsSessionsSidebarUiContext): boolean {
    if (!ctx.sessionsSidebarListFingerprint) {
        return false;
    }
    if (ctx.sessionsSidebarOpeningConversationId) {
        return true;
    }
    if (ctx.isSessionsSidebarInteractionGuardActive()) {
        return true;
    }
    return false;
}

export function shouldDeferSessionsSidebarListRefreshExtracted(ctx: MobileProjectsSessionsSidebarUiContext): boolean {
    // Transient blockers defer (the sidebar retries) instead of skipping: an update that lands
    // while a tap or an open settles must still be painted once it does.
    if (ctx.isSessionsSidebarInteractionGuardActive() || ctx.sessionsSidebarOpeningConversationId) {
        return true;
    }
    const now = Date.now();
    if (now - ctx.sessionsSidebarLastStreamRefreshAt < SESSIONS_SIDEBAR_STREAM_REFRESH_MS) {
        return true;
    }
    ctx.sessionsSidebarLastStreamRefreshAt = now;
    return false;
}

export function bindSessionsSidebarInteractionGuardExtracted(ctx: MobileProjectsSessionsSidebarUiContext, listHost: HTMLElement): void {
    if (ctx.sessionsSidebarInteractionBound) {
        return;
    }
    ctx.sessionsSidebarInteractionBound = true;
    const arm = (): void => {
        ctx.sessionsSidebarInteractionUntil = Date.now() + SESSIONS_SIDEBAR_INTERACTION_GUARD_MS;
    };
    listHost.addEventListener('pointerdown', arm, { capture: true });
    listHost.addEventListener('touchstart', arm, { capture: true, passive: true });
}

export function buildSessionsSidebarStructureFingerprintExtracted(ctx: MobileProjectsSessionsSidebarUiContext): string {
    const ideChatMode = isIdeChatSessionsSidebarExtracted(ctx);
    const projects = sortSessionsSidebarProjectsExtracted(ctx, ctx.host.projects);
    const query = ctx.host.query.trim().toLowerCase();
    // ADE always resolves the focused project (as HEAD did): the control tower fingerprint is a non-empty
    // string even when empty, so it must not gate the focused project.
    const focusedProject = ideChatMode
        ? resolveIdeChatSessionsSidebarProjectExtracted(ctx, projects)
        : (typeof ctx.resolveFocusedSessionsSidebarProject === 'function'
            ? ctx.resolveFocusedSessionsSidebarProject(projects)
            : (ctx.focusedProjectId ? projects.find(p => p.id === ctx.focusedProjectId) : undefined));
    const pinnedGroups = focusedProject ? [] : ctx.collectSessionsSidebarPinnedGroups(projects, query);
    const visibleProjectGroupIds: string[] = [];
    const threads = collectSidebarThreads(ctx);
    const targetProjects = focusedProject ? [focusedProject] : projects;
    for (const project of targetProjects) {
        let conversations = [...ctx.host.conversationIndexUi.conversationsForProject(project)].filter(summary => !threads.isNested(summary.id))
            .filter(summary => focusedProject ? true : !ctx.isSessionsSidebarPinnedConversation(summary))
            .sort((a, b) => ctx.host.conversationIndexUi.compareConversationOrder(a, b));
        if (query) {
            conversations = conversations.filter(c => ctx.host.hubQueryUi.conversationMatchesQuery(c, query));
            if (conversations.length === 0) {
                continue;
            }
        }
        // Without a search query, always include the project group (even with 0 sessions).
        visibleProjectGroupIds.push(project.id);
    }
    const visibleSlots = ctx.collectSessionsSidebarConversationEntries().map(entry => ({
        projectId: entry.project.id,
        conversation: entry.summary,
        pinned: entry.pinned,
    }));
    // The IDE chat panel shows one project and no control tower.
    const controlTowerFingerprint = !ideChatMode && !query && ctx.host.conversationIndexUi
        ? buildSessionsSidebarControlTowerFingerprint(ctx, projects)
        : undefined;
    const settledCount = focusedProject
        ? collectFocusedProjectSettledConversations(ctx, focusedProject, query).length
        : 0;
    const focusedFingerprintKey = focusedProject
        ? `${focusedProject.id}:settled:${ctx.focusedProjectSettledExpanded ? ctx.focusedProjectSettledVisibleCount : 0}:${settledCount}`
        : undefined;
    return buildWorkHubSessionsSidebarVisibleStructureFingerprint({
        query,
        transcriptOpenSummaryId: ctx.host.transcriptOpenSummaryId,
        expandedProjectIds: ctx.host.sessionsSidebarExpandedProjectIds,
        visibleConversationCountByProjectId: ctx.host.sessionsSidebarVisibleConversationCountByProjectId,
        visibleProjectGroupIds,
        pinnedSectionProjectIds: pinnedGroups.map(group => group.project.id),
        visibleSlots,
        controlTowerFingerprint,
        focusedProjectId: focusedFingerprintKey,
    });
}

export function rememberSessionsSidebarListFingerprintExtracted(ctx: MobileProjectsSessionsSidebarUiContext, listHost: HTMLElement): void {
    const structure = ctx.buildSessionsSidebarStructureFingerprint();
    ctx.sessionsSidebarListFingerprint = structure;
    listHost.setAttribute(QAAP_SESSIONS_SIDEBAR_STRUCTURE_FP_ATTR, structure);
    ctx.stampSessionsSidebarRowFingerprints(listHost);
}

export function tryPatchSessionsSidebarListExtracted(ctx: MobileProjectsSessionsSidebarUiContext, listHost: HTMLElement): boolean {
    if (ctx.clearFailedModeProjectId) {
        return false;
    }
    if (ctx.isSessionsSidebarInteractionGuardActive()) {
        // Nothing was patched: reporting success would stamp fresh row fingerprints over
        // stale rows and the caller would never retry.
        return false;
    }
    const structure = ctx.buildSessionsSidebarStructureFingerprint();
    if (listHost.getAttribute(QAAP_SESSIONS_SIDEBAR_STRUCTURE_FP_ATTR) !== structure) {
        return false;
    }
    let patchedAny = false;
    const entries = ctx.collectSessionsSidebarConversationEntries();
    const rowsByConversationId = new Map<string, HTMLElement>();
    for (const row of listHost.querySelectorAll<HTMLElement>(
        '.theia-mobile-projects-task-row[data-qaap-conversation-id]',
    )) {
        const conversationId = row.dataset.qaapConversationId;
        if (conversationId) {
            rowsByConversationId.set(conversationId, row);
        }
    }
    for (const entry of entries) {
        const failureKey = sidebarRowFailureKey(entry.summary);
        const nextFingerprint = ctx.buildSidebarRowFingerprint(entry, failureKey);
        const existingRow = rowsByConversationId.get(entry.summary.id);
        if (!existingRow) {
            return false;
        }
        if (existingRow.getAttribute(QAAP_SESSIONS_SIDEBAR_ROW_FP_ATTR) === nextFingerprint) {
            if (entry.summary.status === 'streaming') {
                const task = ctx.host.conversationIndexUi.summaryToTaskView(entry.summary);
                if (ctx.host.projectRowsUi.patchSidebarCompactTaskRow(existingRow, entry.project, task, entry.summary, {
                    isCurrent: ctx.host.transcriptOpenSummaryId === entry.summary.id,
                })) {
                    patchedAny = true;
                }
            }
            continue;
        }
        const task = ctx.host.conversationIndexUi.summaryToTaskView(entry.summary);
        // The in-place patch updates status and text, not the "+N failed" badge: recreate the row
        // when the number of collapsed failed duplicates changed.
        const failedDuplicatesChanged = (existingRow.dataset.qaapFailedDuplicates ?? '0') !== String(entry.failedDuplicateCount ?? 0);
        const failureChanged = (existingRow.dataset.qaapFailureKey ?? '') !== failureKey;
        if (!failedDuplicatesChanged && !failureChanged && ctx.host.projectRowsUi.patchSidebarCompactTaskRow(existingRow, entry.project, task, entry.summary, {
            isCurrent: ctx.host.transcriptOpenSummaryId === entry.summary.id,
        })) {
            existingRow.setAttribute(QAAP_SESSIONS_SIDEBAR_ROW_FP_ATTR, nextFingerprint);
            patchedAny = true;
            continue;
        }
        const parentIds = entry.parentIds;
        const activeInfo = ctx.host.conversationIndexUi.activeInfoForProject(entry.project);
        const nextRow = ctx.host.projectRowsUi.createTaskItem(
            entry.project,
            task,
            activeInfo,
            entry.summary,
            parentIds,
            {
                compact: true,
                failedDuplicateCount: entry.failedDuplicateCount ?? 0,
                onActivate: () => {
                    ctx.beginSessionsSidebarConversationActivation(entry.summary.id);
                    entry.onActivate?.();
                },
            },
        );
        nextRow.setAttribute(QAAP_SESSIONS_SIDEBAR_ROW_FP_ATTR, nextFingerprint);
        decorateSidebarThreadRow(nextRow, entry.summary, collectSidebarThreads(ctx), () => ctx.refreshWorkHubSessionsSidebarList(true));
        existingRow.replaceWith(nextRow);
        patchedAny = true;
    }
    if (patchedAny) {
        listHost.classList.add('theia-mod-live-sync');
        window.requestAnimationFrame(() => listHost.classList.remove('theia-mod-live-sync'));
    }
    return true;
}

export function stampSessionsSidebarRowFingerprintsExtracted(ctx: MobileProjectsSessionsSidebarUiContext, listHost: HTMLElement): void {
    const rowsByConversationId = new Map<string, HTMLElement>();
    for (const row of listHost.querySelectorAll<HTMLElement>(
        '.theia-mobile-projects-task-row[data-qaap-conversation-id]',
    )) {
        const conversationId = row.dataset.qaapConversationId;
        if (conversationId) {
            rowsByConversationId.set(conversationId, row);
        }
    }
    for (const entry of ctx.collectSessionsSidebarConversationEntries()) {
        const row = rowsByConversationId.get(entry.summary.id);
        if (row) {
            row.setAttribute(QAAP_SESSIONS_SIDEBAR_ROW_FP_ATTR, ctx.buildSidebarRowFingerprint(entry));
        }
    }
}

export function buildSidebarRowFingerprintExtracted(
    ctx: MobileProjectsSessionsSidebarUiContext,
    entry: SessionsSidebarConversationEntry,
    failureKey: string = sidebarRowFailureKey(entry.summary),
): string {
    const task = ctx.host.conversationIndexUi.summaryToTaskView(entry.summary);
    const unread = ctx.host.conversationIndexUi.isConversationUnread(entry.summary);
    const visualStatusId = resolveQaapAgentTaskVisualStatus(task, entry.summary, unread).id;
    return buildWorkHubSessionsSidebarRowFingerprint(entry.summary, {
        pinned: entry.pinned,
        isCurrent: ctx.host.transcriptOpenSummaryId === entry.summary.id,
        visualStatusId,
        unread: isQaapAgentTaskUnreadReply(entry.summary, unread),
        failedDuplicateCount: entry.failedDuplicateCount ?? 0,
        failureKey,
    });
}

export function collectSessionsSidebarConversationEntriesExtracted(ctx: MobileProjectsSessionsSidebarUiContext): SessionsSidebarConversationEntry[] {
    const ideChatMode = isIdeChatSessionsSidebarExtracted(ctx);
    const projects = sortSessionsSidebarProjectsExtracted(ctx, ctx.host.projects);
    const query = ctx.host.query.trim().toLowerCase();
    const focusedProject = ideChatMode
        ? resolveIdeChatSessionsSidebarProjectExtracted(ctx, projects)
        : (typeof ctx.resolveFocusedSessionsSidebarProject === 'function'
            ? ctx.resolveFocusedSessionsSidebarProject(projects)
            : (ctx.focusedProjectId ? projects.find(p => p.id === ctx.focusedProjectId) : undefined));
    const bypassConversationLimit = query.length > 0 || focusedProject !== undefined;
    const onActivate = (): void => {
        ctx.host.sessionsSidebar?.hideForMobileOverlay();
    };
    const threads = collectSidebarThreads(ctx);
    const projectOfRow = (listed: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO): MobileProjectEntry =>
        threads.isNested(summary.id) ? threads.projectOf(summary.id) ?? listed : listed;
    const entries: SessionsSidebarConversationEntry[] = [];
    if (focusedProject) {
        const allForProject = [...ctx.host.conversationIndexUi.conversationsForProject(focusedProject)].filter(summary => !threads.isNested(summary.id))
            .filter(summary => !ctx.host.conversationIndexUi.resolveConversationFlags(summary).paused);
        const pinnedForProject = allForProject
            .filter(summary => ctx.isSessionsSidebarPinnedConversation(summary))
            .sort((a, b) => ctx.host.conversationIndexUi.compareConversationOrder(a, b));
        const regularForProject = allForProject
            .filter(summary => !ctx.isSessionsSidebarPinnedConversation(summary))
            .sort((a, b) => ctx.host.conversationIndexUi.compareConversationOrder(a, b));
        let conversations = [...pinnedForProject, ...regularForProject];
        if (query) {
            conversations = conversations.filter(c => ctx.host.hubQueryUi.conversationMatchesQuery(c, query));
        }
        if (conversations.length > 0) {
            const collapsed = collapseSessionsSidebarFailedDuplicates(ctx, focusedProject, conversations);
            conversations = collapsed.conversations;
            const parentIds = ctx.collectParentIds(conversations);
            const { visible } = ctx.resolveSessionsSidebarVisibleConversations(
                focusedProject,
                conversations,
                true,
            );
            for (const summary of expandSidebarThreads(visible, threads)) {
                const failedDuplicateCount = collapsed.hiddenFailedByKeptId.get(summary.id) ?? 0;
                entries.push({ project: projectOfRow(focusedProject, summary), summary, pinned: false, parentIds, failedDuplicateCount, onActivate });
            }
        }
        if (ctx.focusedProjectSettledExpanded) {
            const settled = collectFocusedProjectSettledConversations(ctx, focusedProject, query);
            const visibleSettled = settled.slice(0, Math.max(0, ctx.focusedProjectSettledVisibleCount ?? 10));
            const emptyParents = new Set<string>();
            for (const summary of visibleSettled) {
                entries.push({ project: focusedProject, summary, pinned: false, parentIds: emptyParents, failedDuplicateCount: 0, onActivate });
            }
        }
        return entries;
    }
    const pinnedGroups = ctx.collectSessionsSidebarPinnedGroups(projects, query);
    for (const { project, conversations: all } of pinnedGroups) {
        // Same rows as the renderer (see collapseSessionsSidebarFailedDuplicates).
        const collapsed = collapseSessionsSidebarFailedDuplicates(ctx, project, all);
        const conversations = collapsed.conversations;
        const parentIds = ctx.collectParentIds(conversations);
        const { visible } = ctx.resolveSessionsSidebarVisibleConversations(
            project,
            conversations,
            bypassConversationLimit,
        );
        for (const summary of expandSidebarThreads(visible, threads)) {
            const failedDuplicateCount = collapsed.hiddenFailedByKeptId.get(summary.id) ?? 0;
            entries.push({ project: projectOfRow(project, summary), summary, pinned: true, parentIds, failedDuplicateCount, onActivate });
        }
    }
    for (const project of projects) {
        let conversations = [...ctx.host.conversationIndexUi.conversationsForProject(project)].filter(summary => !threads.isNested(summary.id))
            .filter(summary => !ctx.isSessionsSidebarPinnedConversation(summary))
            .sort((a, b) => ctx.host.conversationIndexUi.compareConversationOrder(a, b));
        if (query) {
            conversations = conversations.filter(c => ctx.host.hubQueryUi.conversationMatchesQuery(c, query));
            if (conversations.length === 0) {
                continue;
            }
        } else if (conversations.length === 0) {
            continue;
        }
        const collapsed = collapseSessionsSidebarFailedDuplicates(ctx, project, conversations);
        conversations = collapsed.conversations;
        const parentIds = ctx.collectParentIds(conversations);
        const { visible } = ctx.resolveSessionsSidebarVisibleConversations(
            project,
            conversations,
            bypassConversationLimit,
        );
        for (const summary of expandSidebarThreads(visible, threads)) {
            const failedDuplicateCount = collapsed.hiddenFailedByKeptId.get(summary.id) ?? 0;
            entries.push({ project: projectOfRow(project, summary), summary, pinned: false, parentIds, failedDuplicateCount, onActivate });
        }
    }
    return entries;
}

export function collectParentIdsExtracted(ctx: MobileProjectsSessionsSidebarUiContext, conversations: readonly QaapAgentConversationSummaryDTO[],): ReadonlySet<string> {
    const parentIds = new Set<string>();
    for (const summary of conversations) {
        if (summary.forkedFromId) {
            parentIds.add(summary.forkedFromId);
        }
    }
    return parentIds;
}

export function beginSessionsSidebarConversationActivationExtracted(ctx: MobileProjectsSessionsSidebarUiContext, conversationId: string): void {
    ctx.host.closeAutomationsPage?.();
    ctx.host.closeIssuesPage?.();
    ctx.sessionsSidebarInteractionUntil = Date.now() + SESSIONS_SIDEBAR_INTERACTION_GUARD_MS;
    ctx.sessionsSidebarOpeningConversationId = conversationId;
    if (ctx.sessionsSidebarOpeningTimer !== undefined) {
        window.clearTimeout(ctx.sessionsSidebarOpeningTimer);
    }
    ctx.sessionsSidebarOpeningTimer = window.setTimeout(() => {
        ctx.sessionsSidebarOpeningConversationId = undefined;
        ctx.sessionsSidebarOpeningTimer = undefined;
    }, SESSIONS_SIDEBAR_INTERACTION_GUARD_MS);
}

export function refreshWorkHubSessionsSidebarListExtracted(ctx: MobileProjectsSessionsSidebarUiContext, force = false): void {
    if (force) {
        ctx.resetSessionsSidebarListFingerprint();
    }
    ctx.host.sessionsSidebar?.refreshList?.(force ? { force: true } : undefined);
}

export function resolveWorkHubSessionsSidebarProjectExtracted(ctx: MobileProjectsSessionsSidebarUiContext): MobileProjectEntry | undefined {
    if (isIdeChatSessionsSidebarExtracted(ctx)) {
        return resolveIdeChatSessionsSidebarProjectExtracted(ctx, ctx.host.projects);
    }
    const focused = typeof ctx.resolveFocusedSessionsSidebarProject === 'function'
        ? ctx.resolveFocusedSessionsSidebarProject(ctx.host.projects)
        : (ctx.focusedProjectId ? ctx.host.projects.find(p => p.id === ctx.focusedProjectId) : undefined);
    if (focused) {
        return focused;
    }
    if (ctx.host.agentsHubSelectedProjectId) {
        const selected = ctx.host.projects.find(p => p.id === ctx.host.agentsHubSelectedProjectId);
        if (selected) {
            return selected;
        }
    }
    return ctx.host.projects.find(p => p.isCurrent)
        ?? ctx.host.resolveHomePinnedProject();
}
