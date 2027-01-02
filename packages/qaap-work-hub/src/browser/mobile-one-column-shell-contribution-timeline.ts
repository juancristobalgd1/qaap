import type { MobileOneColumnShellContributionContext } from './mobile-one-column-shell-contribution-context';
// Extracted from mobile-one-column-shell-contribution.ts

import { toArray } from '@lumino/algorithm';
import { Widget as LuminoWidget } from '@lumino/widgets';
import { Disposable } from '@theia/core/lib/common/disposable';
import { CommandRegistry } from '@theia/core/lib/common/command';
import { nls } from '@theia/core/lib/common/nls';
import { ApplicationShell } from '@theia/core/lib/browser/shell/application-shell';
import {
    matchesMobileOneColumnLayout,
    matchesMobileNarrowViewport,
} from '@theia/core/lib/browser/shell/mobile-layout-state';
import { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import { resolveWorkHubDeepLinkProject } from './qaap-work-hub-deep-link-project';
import { isQaapWorkspaceContainerPath } from '@theia/qaap-adapters/lib/common/qaap-workspace-container-path';
import {
    isDesktopIdeOtherWorktreeOpen,
    isDesktopIdeProjectAlreadyOpen,
    planDesktopIdeWorkspaceOpen,
    QaapDesktopIdeHubProject,
    QaapDesktopIdeWorktree,
    resolveDesktopIdeWorktree,
    sameDesktopIdeCwd
} from '../common/qaap-desktop-ide-workspace-plan';
import { FileUri } from '@theia/core/lib/common/file-uri';
import { readQaapWorktreeOrigin, rememberQaapWorktreeOrigin } from '@theia/qaap-shared-core/lib/common/qaap-worktree-workspace';
import type { QaapWorkspaceService } from '@theia/qaap-shared-core/lib/browser/qaap-workspace-service';
import type { QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { MobileSnackbar } from '@theia/qaap-mobile-shell/lib/browser/mobile-snackbar';
import { MobileAgentTaskComposer } from '@theia/qaap-composer/lib/browser/mobile-agent-task-composer';
import { MobileWorkHubPreferencesSheet } from './mobile-work-hub-preferences-sheet';
import { MobileWorkHubPanelProjectsSource } from './mobile-work-hub-projects-source';
import type { MobileWorkHubProjectsSource } from './mobile-work-hub-projects-section';
import { environment } from '@theia/core/lib/common';
import { planLabel } from './mobile-work-hub-billing-section';
import { workHubSettingsSectionQuery } from '../common/qaap-work-hub-surface-redirects';
import {
    markPreferAgentsSurface,
    markPreferDesktopIde,
    peekPreferDesktopIde,
    setMobileWorkHubComposerHeaderChrome,
    setMobileWorkHubSideSheetOpen,
    syncMobileWorkHubHideIdeSidePanelsFromComposerHeader,
} from '@theia/qaap-shared-core/lib/browser/mobile-projects-open';
import { QaapMobileProjectsDashboardCommands } from '@theia/qaap-shared-core/lib/browser/mobile-projects-dashboard-commands';
import { QaapWorkbenchHistoryNavWidget, QaapWorkbenchRightControlsWidget } from './qaap-workbench-top-bar-widgets';
import {
    QAAP_MOBILE_OPEN_DESKTOP_IDE_COMMAND,
    QAAP_WORK_HUB_OVERVIEW_COMMAND,
} from './qaap-workbench-account-menu';
import {
    QAAP_WORK_HUB_AI_CONFIGURATION_COMMAND,
    QAAP_WORK_HUB_AI_FEATURES_COMMAND,
} from '@theia/qaap-shared-core/lib/common/mobile-work-hub-catalog';
import {
    QAAP_WORK_HUB_NEW_AGENT_COMMAND,
    QAAP_WORK_HUB_OPEN_BILLING_COMMAND,
    QAAP_WORK_HUB_OPEN_REPOSITORY_COMMAND,
    QAAP_WORK_HUB_OPEN_SETTINGS_COMMAND,
    QAAP_WORK_HUB_OPEN_COMMAND_SEARCH_COMMAND,
    QAAP_WORK_HUB_SEARCH_COMMAND,
    QAAP_WORK_HUB_SEARCH_CHATS_COMMAND,
    QAAP_WORK_HUB_OPEN_AUTOMATIONS_COMMAND,
    QAAP_WORK_HUB_OPEN_ISSUES_COMMAND,
    QAAP_WORK_HUB_TOGGLE_SIDEBAR_COMMAND,
    QAAP_WORK_HUB_TOGGLE_VIEWS_PANEL_COMMAND,
    QAAP_WORK_HUB_NEW_TAB_COMMAND,
    QAAP_WORK_HUB_CLOSE_TAB_COMMAND,
    QAAP_WORK_HUB_REOPEN_CLOSED_TAB_COMMAND,
    QAAP_WORK_HUB_NEXT_TAB_COMMAND,
    QAAP_WORK_HUB_PREVIOUS_TAB_COMMAND,
} from '../common/qaap-work-hub-command-palette';
import {
    EXPLORER_VIEW_CONTAINER_ID,
    isMiniBrowserPreviewWidgetId,
    MobileBottomButtonId,
    WORKBENCH_CHAT_VIEW_WIDGET_ID,
} from '@theia/qaap-mobile-shell/lib/browser/mobile-shell-bottom-bar-widget';

/**
 * Work Hub commands with a default keybinding (QAAP_WORK_HUB_DEFAULT_KEYBINDINGS): the sessions sidebar, the right
 * panel and the header's conversation tabs. Category "Work Hub", so Settings > Keybindings lists and rebinds them.
 */
function registerWorkHubShortcutCommands(ctx: MobileOneColumnShellContributionContext, registry: CommandRegistry): void {
    const onWorkHub = (): boolean => !peekPreferDesktopIde() && !!ctx.projectsPanel;
    registry.registerCommand({
        id: QAAP_WORK_HUB_SEARCH_CHATS_COMMAND,
        label: nls.localize('qaap/sessionsSidebar/searchChats', 'Search chats'),
        category: 'Work Hub',
    }, {
        execute: () => ctx.projectsPanel?.openWorkHubChatSearch(),
        isEnabled: onWorkHub,
        isVisible: onWorkHub,
    });
    registry.registerCommand({
        id: QAAP_WORK_HUB_OPEN_AUTOMATIONS_COMMAND,
        label: nls.localize('qaap/workHub/openAutomations', 'Open automations'),
        category: 'Work Hub',
    }, {
        execute: () => ctx.projectsPanel?.openAutomationsPage(),
        isEnabled: onWorkHub,
        isVisible: onWorkHub,
    });
    registry.registerCommand({
        id: QAAP_WORK_HUB_OPEN_ISSUES_COMMAND,
        label: nls.localize('qaap/workHub/openIssues', 'Open issues'),
        category: 'Work Hub',
    }, {
        execute: () => ctx.projectsPanel?.openIssuesPage(),
        isEnabled: onWorkHub,
        isVisible: onWorkHub,
    });
    registry.registerCommand({
        id: QAAP_WORK_HUB_TOGGLE_SIDEBAR_COMMAND,
        label: nls.localize('qaap/workHub/toggleSidebar', 'Toggle sidebar'),
        category: 'Work Hub',
    }, {
        execute: () => ctx.toggleWorkHubSessionsSidebar(),
        isEnabled: onWorkHub,
        isVisible: onWorkHub,
    });
    registry.registerCommand({
        id: QAAP_WORK_HUB_TOGGLE_VIEWS_PANEL_COMMAND,
        label: nls.localize('qaap/workHubAuxPanel/toggle', 'Toggle views panel'),
        category: 'Work Hub',
    }, {
        execute: () => ctx.projectsPanel?.toggleWorkHubViewsPanel(),
        isEnabled: () => onWorkHub() && !!ctx.projectsPanel?.hasWorkHubViewsPanel(),
        isVisible: () => onWorkHub() && !!ctx.projectsPanel?.hasWorkHubViewsPanel(),
    });
    const tabCommands = [
        { id: QAAP_WORK_HUB_NEW_TAB_COMMAND, action: 'new', label: nls.localize('qaap/workHub/tabMenuNewTab', 'New tab') },
        { id: QAAP_WORK_HUB_CLOSE_TAB_COMMAND, action: 'close', label: nls.localize('qaap/workHub/tabMenuClose', 'Close tab') },
        { id: QAAP_WORK_HUB_REOPEN_CLOSED_TAB_COMMAND, action: 'reopen', label: nls.localize('qaap/workHub/tabMenuReopenClosed', 'Reopen closed tab') },
        { id: QAAP_WORK_HUB_NEXT_TAB_COMMAND, action: 'next', label: nls.localize('qaap/workHub/nextTab', 'Next tab') },
        { id: QAAP_WORK_HUB_PREVIOUS_TAB_COMMAND, action: 'previous', label: nls.localize('qaap/workHub/previousTab', 'Previous tab') },
    ] as const;
    for (const command of tabCommands) {
        registry.registerCommand({ id: command.id, label: command.label, category: 'Work Hub' }, {
            execute: () => { ctx.projectsPanel?.runConversationTabAction(command.action); },
            isEnabled: onWorkHub,
            isVisible: onWorkHub,
        });
    }
}

export function registerCommandsExtracted(ctx: MobileOneColumnShellContributionContext, registry: CommandRegistry): void {
    registry.registerCommand(QaapMobileProjectsDashboardCommands.TOGGLE, {
        execute: () => {
            if (peekPreferDesktopIde()) {
                ctx.returnToAgentsFromDesktopIde();
                return;
            }
            return ctx.toggleProjectsPanel();
        },
        isEnabled: () => peekPreferDesktopIde()
            || (ctx.shouldActivateMobileLayout() && ctx.workspaceService.opened),
        isVisible: () => peekPreferDesktopIde()
            || (matchesMobileOneColumnLayout() && ctx.workspaceService.opened),
    });
    // Project card "Open agent" button. Submits to the backend agent-task runner so the work
    // is a detached child process, not a tab-bound chat; the agent keeps going after the
    // user closes the tab.
    registry.registerCommand({ id: 'qaap.mobile.openAgentOnTask' }, {
        execute: (project: MobileProjectEntry) => ctx.openAgentTaskComposer(project),
    });
    registry.registerCommand({
        id: 'qaap.mobile.toggleSessionsSidebar',
        label: nls.localize('qaap/mobile/toggleSessionsSidebar', 'Toggle Sessions Sidebar'),
        category: 'Work Hub',
    }, {
        execute: () => ctx.toggleWorkHubSessionsSidebar(),
        isEnabled: () => ctx.mobileActive && ctx.workspaceService.opened,
        isVisible: () => matchesMobileOneColumnLayout() && ctx.workspaceService.opened,
    });
    registry.registerCommand({
        id: QAAP_WORK_HUB_OVERVIEW_COMMAND,
        label: nls.localize('qaap/accountMenu/workHubOverview', 'Work Hub overview'),
    }, {
        execute: () => ctx.openMobileWorkHubLanding('tasks'),
        isEnabled: () => ctx.mobileActive,
        isVisible: () => matchesMobileOneColumnLayout(),
    });
    registry.registerCommand({
        id: QAAP_WORK_HUB_OPEN_SETTINGS_COMMAND,
        label: nls.localize('qaap/accountMenu/settings', 'Settings'),
        category: 'Work Hub',
    }, {
        execute: (query?: string) => ctx.openWorkHubPreferencesSheet(query),
        isEnabled: () => !peekPreferDesktopIde(),
        isVisible: () => !peekPreferDesktopIde(),
    });
    registry.registerCommand({
        id: QAAP_WORK_HUB_OPEN_BILLING_COMMAND,
        label: nls.localize('qaap/accountMenu/billing', 'Billing'),
        category: 'Work Hub',
    }, {
        execute: () => ctx.openWorkHubBillingSheet(),
        isEnabled: () => !peekPreferDesktopIde(),
        isVisible: () => !peekPreferDesktopIde(),
    });
    registry.registerCommand({
        id: QAAP_WORK_HUB_NEW_AGENT_COMMAND,
        label: nls.localize('qaap/sessionsSidebar/newTask', 'New task'),
        category: 'Work Hub',
    }, {
        execute: () => ctx.projectsPanel?.startNewWorkHubAgent(),
        isEnabled: () => !peekPreferDesktopIde() && !!ctx.projectsPanel,
        isVisible: () => !peekPreferDesktopIde(),
    });
    registry.registerCommand({
        id: QAAP_WORK_HUB_SEARCH_COMMAND,
        label: nls.localize('qaap/workHub/search', 'Search Work Hub…'),
        category: 'Work Hub',
    }, {
        execute: () => ctx.projectsPanel?.openWorkHubSearch(),
        isEnabled: () => !peekPreferDesktopIde() && !!ctx.projectsPanel,
        isVisible: () => !peekPreferDesktopIde(),
    });
    registry.registerCommand({
        id: QAAP_WORK_HUB_OPEN_COMMAND_SEARCH_COMMAND,
        label: nls.localize('qaap/workHub/commandSearch', 'Work Hub: Command Palette…'),
    }, {
        execute: () => ctx.projectsPanel?.openWorkHubCommandSearch(),
        isEnabled: () => !peekPreferDesktopIde() && !!ctx.projectsPanel,
        // Entry point only (avatar menu, F1 / Cmd+Shift+P); listing it inside the palette itself is noise.
        isVisible: () => false,
    });
    registerWorkHubShortcutCommands(ctx, registry);
    registry.registerCommand({
        id: QAAP_WORK_HUB_OPEN_REPOSITORY_COMMAND,
        label: nls.localize('qaap/mobileProjects/newRepository', 'Add repository'),
        category: 'Work Hub',
    }, {
        execute: () => ctx.projectsPanel?.showOpenRepositoryDialog(),
        isEnabled: () => !peekPreferDesktopIde() && !!ctx.projectsPanel,
        isVisible: () => !peekPreferDesktopIde(),
    });
    // Settings (`preferences:open`) is answered by QaapWorkHubSurfaceRedirectContribution: it registers
    // in onStart, after every registerCommands, so an OPEN_PREFERENCES handler here could never be picked.
    registry.registerHandler(QAAP_WORK_HUB_AI_FEATURES_COMMAND, {
        execute: () => ctx.openWorkHubPreferencesSheet('ai-features'),
        isEnabled: () => !peekPreferDesktopIde(),
        isVisible: () => !peekPreferDesktopIde(),
    });
    registry.registerHandler(QAAP_WORK_HUB_AI_CONFIGURATION_COMMAND, {
        // Keep old deep links working, but land them in the organized AI Features settings.
        execute: () => ctx.openWorkHubPreferencesSheet('ai-features'),
        isEnabled: () => !peekPreferDesktopIde(),
        isVisible: () => !peekPreferDesktopIde(),
    });
    // Register the surface-switch command unconditionally. Command contributions are registered
    // once, while the viewport can change later; registering it only during a non-narrow boot
    // made the Work Hub avatar switch silently disappear from the command registry after a
    // responsive transition. The runtime guard keeps the classic IDE on its normal responsive layout.
    registry.registerCommand({
        id: QAAP_MOBILE_OPEN_DESKTOP_IDE_COMMAND,
        label: nls.localize('qaap/mobile/openDesktopIde', 'Open IDE'),
    }, {
        execute: () => { void ctx.openDesktopIde(); },
        isEnabled: () => !matchesMobileOneColumnLayout()
            && ctx.shouldActivateMobileLayout()
            && !peekPreferDesktopIde(),
        isVisible: () => !matchesMobileOneColumnLayout()
            && ctx.shouldActivateWorkHubLayout(),
    });
    // The in-IDE header-view commands drive the one-column IDE sheets, which no longer exist: the
    // IDE never opens in mobile mode, so these stay registered (ids are referenced) but permanently off.
    if (!matchesMobileNarrowViewport()) {
        registry.registerCommand({ id: 'qaap.mobile.ideHeaderView.options' }, {
            execute: () => ctx.bottomBarController.getMobileIdeHeaderViewButtons(),
            isEnabled: () => false,
            isVisible: () => false,
        });
        registry.registerCommand({ id: 'qaap.mobile.ideHeaderView.active' }, {
            execute: () => ctx.resolveMobileIdeHeaderViewId(),
            isEnabled: () => false,
            isVisible: () => false,
        });
        registry.registerCommand({ id: 'qaap.mobile.ideHeaderView.activate' }, {
            execute: (id: MobileBottomButtonId) => ctx.activateMobileIdeHeaderView(id),
            isEnabled: () => false,
            isVisible: () => false,
        });
    }
}

export async function openDesktopIdeExtracted(ctx: MobileOneColumnShellContributionContext): Promise<void> {
    if (matchesMobileOneColumnLayout() || !ctx.ideFallback) {
        return;
    }

    // Switch the visible shell synchronously. Workspace/project discovery may involve the
    // network, and waiting for it made the avatar switch look like a lost click. The existing
    // workspace is already enough to show the classic IDE; preparation continues in the background.
    // Root the IDE on the project ENTRY the hub header shows, not only its id: on a cold hosted
    // start the header paints from cached project sessions (`github:owner/repo`) while a fresh
    // `loadProjects()` lists the same repository as `recent:file:///…`, so an id lookup missed and
    // the IDE stayed on "No Folder Opened".
    const projectsPanel = ctx.projectsPanel;
    const selected: MobileProjectEntry | string | undefined = projectsPanel?.hubHeaderUi.resolveHeaderProject()
        ?? projectsPanel?.resolveShellProject()
        ?? projectsPanel?.getAgentsHubSelectedProjectId();
    // Read before the surface switches: the chat is no longer on screen afterwards.
    const conversation = projectsPanel?.resolveVisibleConversation();
    // The Work Hub right panel is hidden below. Hand its docked view back through the dismiss path first:
    // hiding the panel alone would record a docked Browser as closed by the user, and would leave the
    // view's host in a detached panel.
    projectsPanel?.executionSurfaceTabsUi.dismissExecutionSurfaceSidebar();
    ctx.ideFallback.openDesktopIde();
    ctx.sideSheetController.releaseSidePanelsToIde();
    let reloading = false;
    try {
        reloading = await ctx.prepareDesktopIdeWorkspaceFromHub(selected, conversation);
    } catch (error) {
        // The surface switch has already succeeded. Do not turn a project-list refresh failure
        // into an unhandled rejection that makes the control appear intermittent.
        console.warn('[qaap-mobile-shell] desktop IDE workspace preparation failed', error);
    }
    // Plugins start on the page that shows the IDE: never on a hub page about to reload into the
    // project, which would boot all of them twice; nor when the user went back to Agents meanwhile.
    if (!reloading && peekPreferDesktopIde()) {
        ctx.pluginStartGate.release();
    }
}

/** Resolves `true` when the page reloads into another workspace (or into no folder). */
export async function prepareDesktopIdeWorkspaceFromHubExtracted(
    ctx: MobileOneColumnShellContributionContext,
    selected?: string | MobileProjectEntry,
    conversation?: QaapDesktopIdeConversation,
): Promise<boolean> {
    const shown = typeof selected === 'object' ? selected : undefined;
    const worktree = shown && conversation ? resolveDesktopIdeWorktree(
        { project: toDesktopIdeHubProject(ctx, conversation.project), summary: conversation.summary },
        toDesktopIdeHubProject(ctx, shown),
    ) : undefined;
    if (shown && worktree) {
        const reloading = await openDesktopIdeWorktreeExtracted(ctx, shown, worktree);
        if (reloading !== undefined) {
            return reloading;
        }
        // The worktree is gone: open the project, keeping the warning on screen.
        return peekPreferDesktopIde() ? openDesktopIdeProjectExtracted(ctx, shown, true) : false;
    }
    if (shown && (ctx.projectsService.getProjectCwd(shown) || shown.github)) {
        // The hub already knows what it shows; do not wait on a slow `/github/project-sessions`.
        return openDesktopIdeProjectExtracted(ctx, shown);
    }
    const projects = await ctx.projectsService.loadProjects();
    if (!peekPreferDesktopIde()) {
        // The user went back to Agents while the project list was loading.
        return false;
    }
    const plan = planDesktopIdeWorkspaceOpen(
        projects.map(project => toDesktopIdeHubProject(ctx, project)),
        // Without an open workspace the current cwd can only be the remembered one: not a real open folder.
        // An open task worktree stands for its repository here.
        ctx.workspaceService.opened
            ? readQaapWorktreeOrigin(ctx.projectsService.getCurrentWorkspaceCwd()) ?? ctx.projectsService.getCurrentWorkspaceCwd()
            : undefined,
        shown ? toDesktopIdeHubProject(ctx, shown) : selected,
    );
    if (plan.kind === 'reload-empty') {
        MobileSnackbar.show(
            nls.localize(
                'qaap/mobile/openDesktopIdeEmptyWorkspace',
                'Opening the IDE without a folder. Pin a project in Work Hub to open it directly.',
            ),
            { duration: 4200 },
        );
        markPreferDesktopIde();
        await ctx.workspaceService.close();
        return true;
    }
    if (plan.kind === 'open-project') {
        const project = projects[plan.projectIndex];
        return project ? openDesktopIdeProjectExtracted(ctx, project) : false;
    }
    return false;
}

function toDesktopIdeHubProject(ctx: MobileOneColumnShellContributionContext, project: MobileProjectEntry): QaapDesktopIdeHubProject {
    return {
        id: project.id,
        cwd: ctx.projectsService.getProjectCwd(project),
        githubFullName: project.github?.fullName,
        pinned: project.pinned,
    };
}

/** The chat on screen when "Open IDE" was pressed. */
export interface QaapDesktopIdeConversation {
    readonly project: MobileProjectEntry;
    readonly summary: QaapAgentConversationSummaryDTO;
}

/** Roots the IDE on a conversation's worktree. Resolves `true` when the page reloads, `undefined` when the folder is gone. */
async function openDesktopIdeWorktreeExtracted(
    ctx: MobileOneColumnShellContributionContext,
    project: MobileProjectEntry,
    worktree: QaapDesktopIdeWorktree,
): Promise<boolean | undefined> {
    const { worktreeCwd, originCwd } = worktree;
    const isOpen = (): boolean => ctx.workspaceService.opened && sameDesktopIdeCwd(ctx.projectsService.getCurrentWorkspaceCwd(), worktreeCwd);
    // Before opening: the hub repaints on the workspace change and must already know the repository.
    rememberQaapWorktreeOrigin(worktreeCwd, originCwd);
    if (isOpen()) {
        return false;
    }
    const uri = FileUri.create(worktreeCwd);
    const exists = await ctx.projectsService.fileService.resolve(uri).then(stat => stat.isDirectory, () => false);
    if (!peekPreferDesktopIde()) {
        return false;
    }
    if (!exists) {
        MobileSnackbar.show(
            nls.localize(
                'qaap/mobile/openDesktopIdeWorktreeMissing',
                'The worktree of this conversation no longer exists. Opening the project instead; it is on another branch.',
            ),
            { kind: 'warning', duration: 6000 },
        );
        return undefined;
    }
    const workspaceService = ctx.workspaceService as Partial<Pick<QaapWorkspaceService, 'openWithoutReload'>>;
    if (!ctx.workspaceService.opened && await workspaceService.openWithoutReload?.(uri)) {
        return false;
    }
    if (!peekPreferDesktopIde() || isOpen()) {
        return false;
    }
    MobileSnackbar.show(
        nls.localize('qaap/mobile/openDesktopIdeOpeningProject', 'Opening {0} in the IDE…', project.name || project.id),
        { duration: 2800 },
    );
    markPreferDesktopIde();
    return ctx.projectsService.openWorkspaceUri(uri);
}

/** Resolves `true` when the page reloads into the project's workspace (`false` when it opened in place). */
async function openDesktopIdeProjectExtracted(
    ctx: MobileOneColumnShellContributionContext,
    project: MobileProjectEntry,
    quiet = false,
): Promise<boolean> {
    // The Hub can show a cached GitHub entry while Theia has the same repository open under a
    // different workspace path. Keep the current workspace in that case: WorkspaceService.open
    // reloads the page even when the workspace is already inside the selected repository.
    // Only a workspace that is really open counts: the remembered one also "matches" the hub row
    // on a page at `/`, and returning here left the IDE with no folder (the status bar still showed it).
    const otherWorktreeOpen = isDesktopIdeOtherWorktreeOpen(
        ctx.workspaceService.opened ? ctx.projectsService.getCurrentWorkspaceCwd() : undefined,
        ctx.projectsService.getProjectCwd(project),
    );
    if (isDesktopIdeProjectAlreadyOpen(ctx.workspaceService.opened, ctx.projectsService.projectMatchesCurrentWorkspace(project), otherWorktreeOpen)) {
        return false;
    }
    // A hosted desktop hub runs at `/` with no workspace (prod 2026-10-06): open the project in
    // this page instead of reloading into it, which cost ~20 s (modules, backend, plugins again).
    if (!ctx.workspaceService.opened && await ctx.projectsService.openProjectWithoutReload(project)) {
        return false;
    }
    let cwd = ctx.projectsService.getProjectCwd(project);
    if (!cwd && project.github) {
        cwd = await ctx.projectsService.prepareProjectCwd(project);
    }
    if (!cwd) {
        MobileSnackbar.show(
            nls.localize('qaap/mobile/openDesktopIdeNeedsProject', 'Open a project from Work Hub before opening the IDE.'),
            { kind: 'warning' },
        );
        return false;
    }
    if (!sameDesktopIdeCwd(ctx.workspaceService.opened ? ctx.projectsService.getCurrentWorkspaceCwd() : undefined, cwd)) {
        if (!quiet) {
            MobileSnackbar.show(
                nls.localize(
                    'qaap/mobile/openDesktopIdeOpeningProject',
                    'Opening {0} in the IDE…',
                    project.name || project.id,
                ),
                { duration: 2800 },
            );
        }
        markPreferDesktopIde();
        return ctx.projectsService.openInCurrentWindowAsync(project);
    }
    return false;
}

export function enforceWorkHubSurfaceIsolationExtracted(ctx: MobileOneColumnShellContributionContext): void {
    if (peekPreferDesktopIde()) {
        return;
    }
    markPreferAgentsSurface();
    setMobileWorkHubComposerHeaderChrome(true);
    syncMobileWorkHubHideIdeSidePanelsFromComposerHeader();
    void ctx.sideSheetController.collapseMobileSidePanels();
    ctx.sideSheetController.settleMobileSidePanelsCollapsed();
    ctx.scheduleSnapAndUiRefresh();
    ctx.refreshBottomBar();
    ctx.refreshWorkbenchTopBar();
}

export async function openAgentTaskComposerExtracted(ctx: MobileOneColumnShellContributionContext, project: MobileProjectEntry): Promise<void> {
    if (!project) {
        return;
    }
    const cwd = ctx.projectsService.getProjectCwd(project);
    if (!ctx.agentTaskComposer) {
        ctx.agentTaskComposer = new MobileAgentTaskComposer(ctx.activeTasks, {
            onSubmitted: () => {
                MobileSnackbar.show(
                    nls.localize('qaap/mobileProjects/agentTaskQueued', 'Agent task started'),
                    { kind: 'success' }
                );
            },
        }, ctx.backgroundContext);
        document.body.appendChild(ctx.agentTaskComposer.node);
        ctx.toDispose.push(Disposable.create(() => {
            ctx.agentTaskComposer?.dispose();
            ctx.agentTaskComposer?.node.parentElement?.removeChild(ctx.agentTaskComposer.node);
            ctx.agentTaskComposer = undefined;
        }));
    }
    await ctx.agentTaskComposer.show(project, cwd);
}

export async function openWorkHubPreferencesSheetExtracted(ctx: MobileOneColumnShellContributionContext, query?: string): Promise<void> {
    // Dismiss any center-column page (Automations, Plugins, Issues, PR detail) so Settings renders cleanly
    // regardless of the entry point (sidebar footer, Avatar menu, Harnesses, Command Palette, Cmd+,).
    ctx.projectsPanel?.closeAutomationsPage?.();
    ctx.projectsPanel?.closeIssuesPage?.();
    ctx.projectsPanel?.closePullRequestDetail?.();
    if (!ctx.workHubPreferencesSheet) {
        ctx.workHubPreferencesSheet = new MobileWorkHubPreferencesSheet(
            ctx.widgetManager,
            ctx.preferenceService,
            ctx.appearanceModeService,
            ctx.themeService,
            () => {
                const panel = ctx.projectsPanel;
                if (!panel?.isVisible()) {
                    return undefined;
                }
                return panel.node.querySelector<HTMLElement>(':scope > .theia-mobile-projects-scroll') ?? panel.node;
            },
            () => {
                const panel = ctx.projectsPanel;
                if (!panel?.isVisible()) {
                    return undefined;
                }
                return panel.sessionsSidebarUi.ensureWorkHubSessionsSidebar();
            },
            ctx.keybindingsPanel,
            ctx.mcpFrontendService,
            ctx.cloudLinkService,
            () => ctx.projectsService.loadProjects(),
            ctx.cloudHandoff ? { get: () => ctx.cloudHandoff!.getAutoSettings(), set: enabled => ctx.cloudHandoff!.setAutoSettings(enabled), setAcceptRemoteTasks: accept => ctx.cloudHandoff!.setAcceptRemoteTasks(accept) } : undefined,
            (): MobileWorkHubProjectsSource | undefined => ctx.projectsPanel
                ? new MobileWorkHubPanelProjectsSource(() => ctx.projectsPanel, environment.electron.is())
                : undefined,
            ctx.cloudHandoff ? { refresh: async () => (ctx.cloudHandoff!.areDevicesAvailable() || (await ctx.cloudHandoff!.refreshDevices(), ctx.cloudHandoff!.areDevicesAvailable()) ? ctx.cloudHandoff!.listDevices() : undefined), unlink: id => ctx.cloudHandoff!.unlinkDevice(id) } : undefined,
            ctx.desktopSettings,
            ctx.codeThemeService,
            () => ctx.composerPromptService.resolveSelectedProjectCwd(),
        );
        ctx.toDispose.push(Disposable.create(() => {
            ctx.workHubPreferencesSheet?.dispose();
            ctx.workHubPreferencesSheet = undefined;
        }));
    }
    await ctx.workHubPreferencesSheet.show(query);
}

/**
 * Billing is one section of Settings: every entry (avatar menu, command, plan limits, checkout return) opens
 * Settings at Billing. After a checkout the same view confirms the plan the account is now on.
 */
export async function openWorkHubBillingSheetExtracted(
    ctx: MobileOneColumnShellContributionContext,
    options?: { readonly afterCheckout?: boolean; readonly planId?: string },
): Promise<void> {
    await openWorkHubPreferencesSheetExtracted(ctx, workHubSettingsSectionQuery('plan-usage'));
    if (options?.afterCheckout) {
        MobileSnackbar.show(
            options.planId
                ? nls.localize('qaap/billing/paymentConfirmedOn', 'Payment confirmed. You are on {0}.', planLabel(options.planId))
                : nls.localize('qaap/billing/paymentConfirmed', 'Payment confirmed.'),
            { kind: 'success', duration: 3200 },
        );
    }
}

export async function openWorkHubAiConfigurationSheetExtracted(ctx: MobileOneColumnShellContributionContext, _tabId?: string): Promise<void> {
    // Preserve callers used by the composer and old deep links while removing the
    // standalone AI Configuration surface from the product UI.
    await openWorkHubPreferencesSheetExtracted(ctx, 'ai-features');
}

export async function toggleProjectsPanelExtracted(ctx: MobileOneColumnShellContributionContext): Promise<void> {
    if (ctx.projectsPanel?.isHomeMode() && ctx.projectsPanel.isVisible()) {
        return;
    }
    ctx.hidePullRequestPanel();
    await ctx.dismissSheetsAsync();
    if (ctx.shell.isExpanded('bottom')) {
        await ctx.shell.collapsePanel('bottom');
    }
    await ctx.showMobileProjectsHome('tasks');
}

export async function onProjectsPanelOpenExtracted(ctx: MobileOneColumnShellContributionContext, project: MobileProjectEntry): Promise<void> {
    ctx.landing.leaveMobileProjectsLandingNow();
    try {
        if (project.isCurrent) {
            await ctx.onCurrentProjectActivated();
            return;
        }
        await ctx.projectsService.openInCurrentWindowAsync(project);
    } finally {
        ctx.scheduleSnapAndUiRefresh();
    }
}

export async function onProjectsPanelOpenInIdeExtracted(ctx: MobileOneColumnShellContributionContext, project: MobileProjectEntry): Promise<void> {
    if (matchesMobileOneColumnLayout()) {
        await onProjectsPanelOpenExtracted(ctx, project);
        return;
    }
    try {
        // `isCurrent` can come from the remembered workspace URI; only an open workspace is "current".
        if (project.isCurrent && ctx.workspaceService.opened) {
            const cwd = ctx.projectsService.getCurrentWorkspaceCwd();
            if (cwd && isQaapWorkspaceContainerPath(cwd)) {
                markPreferDesktopIde();
                await ctx.projectsService.openInCurrentWindowAsync(project);
                return;
            }
            ctx.ideFallback?.openDesktopIde();
            ctx.pluginStartGate.release();
            await ctx.onCurrentProjectActivated();
            return;
        }
        markPreferDesktopIde();
        if (ctx.ideFallback && !ctx.workspaceService.opened && await ctx.projectsService.openProjectWithoutReload(project)) {
            ctx.ideFallback.openDesktopIde();
            ctx.pluginStartGate.release();
            return;
        }
        await ctx.projectsService.openInCurrentWindowAsync(project);
    } finally {
        if (!peekPreferDesktopIde()) {
            ctx.scheduleSnapAndUiRefresh();
        }
    }
}

export async function onCurrentProjectActivatedExtracted(ctx: MobileOneColumnShellContributionContext): Promise<void> {
    // Mobile mode never lands in the IDE main area: the hub Files tab shows the README.
    if (matchesMobileOneColumnLayout()) {
        return;
    }
    const opened = await ctx.projectsReadme.openReadmeForCurrentWorkspace();
    if (opened) {
        return;
    }
    // No README to show: focus an existing editor if any, so the user lands in the editor area.
    const widgets = toArray(ctx.shell.mainPanel.widgets());
    const target = ctx.shell.activeWidget && widgets.includes(ctx.shell.activeWidget)
        ? ctx.shell.activeWidget
        : widgets[0];
    if (target) {
        void ctx.shell.activateWidget(target.id);
    }
}

export async function prepareSideSheetOpenExtracted(ctx: MobileOneColumnShellContributionContext, side: 'left' | 'right'): Promise<void> {
    const other: 'left' | 'right' = side === 'left' ? 'right' : 'left';
    // Explicit intent to reveal an IDE side sheet in the Work Hub — the only thing that may
    // un-hide the left/right panel while Work Hub is the surface. Cleared when the sheet collapses.
    setMobileWorkHubSideSheetOpen(true);
    ctx.hideProjectsPanel();
    ctx.hidePullRequestPanel();
    if (ctx.shell.isExpanded(other)) {
        await ctx.shell.collapsePanel(other);
    }
}

export async function mountSideSheetWidgetExtracted(ctx: MobileOneColumnShellContributionContext, side: 'left' | 'right', widgetId: string): Promise<void> {
    const widget = await ctx.widgetManager.getOrCreateWidget(widgetId);
    const area = widget.isAttached ? ctx.shell.getAreaFor(widget) : undefined;
    if (!widget.isAttached || area !== side) {
        await ctx.shell.addWidget(widget, { area: side });
    }
    await ctx.shell.activateWidget(widgetId);
    if (!ctx.shell.isExpanded(side)) {
        ctx.shell.expandPanel(side);
    }
}

/**
 * Push-notification deep-link: open the Work Hub on the agent session that raised the
 * notification. Always lands on the home-mode (Work Hub) panel — the IDE-style
 * (non-home) projects panel must never appear from a notification tap on mobile.
 */
export async function openConversationInWorkHubExtracted(ctx: MobileOneColumnShellContributionContext, conversationId: string, cwd?: string): Promise<void> {
    try {
        const conversationClientImport = await import('@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client.js');
        const conversationClientModule = (conversationClientImport as unknown as {
            default?: typeof conversationClientImport;
        }).default ?? conversationClientImport;
        const {
            getConversation,
            conversationToSummary,
            QAAP_INITIAL_CONVERSATION_MESSAGE_LIMIT,
        } = conversationClientModule;
        const dto = await getConversation(conversationId, {
            limit: QAAP_INITIAL_CONVERSATION_MESSAGE_LIMIT,
            compact: true,
        });
        const summary = conversationToSummary(dto);
        const projects = await ctx.projectsService.loadProjects();
        // Resolved like the sessions sidebar lists it: a local project has no catalog entry (only its `ws:` card from
        // the conversation cwd), a worktree opens under its source card, and a conversation with a cwd never lands
        // on an unrelated card.
        const project = resolveWorkHubDeepLinkProject(projects, summary, {
            cwd,
            projectCwd: candidate => ctx.projectsService.getProjectCwd(candidate),
        });
        if (!project) {
            console.warn(`[qaap-mobile-shell] no Work Hub project for deep-linked conversation ${conversationId}`);
            return;
        }
        // Mount the unified Agents Work Hub (disposes any IDE-style non-home panel).
        await ctx.showMobileProjectsHome('tasks');
        const panel = ctx.projectsPanel;
        if (!panel) {
            return;
        }
        await panel.openConversationSummary(project, summary);
        ctx.refreshBottomBar();
        ctx.refreshWorkbenchTopBar();
    } catch (error) {
        console.error('[qaap-mobile-shell] failed to open conversation from notification', error);
    }
}

export function refreshWorkbenchTopBarExtracted(ctx: MobileOneColumnShellContributionContext): void {
    for (const widget of toArray(ctx.shell.topPanel.widgets)) {
        if (widget instanceof QaapWorkbenchHistoryNavWidget) {
            widget.refreshChrome();
        }
        if (widget instanceof QaapWorkbenchRightControlsWidget) {
            widget.refreshChrome();
        }
    }
}

export async function executeAndDismissExtracted(ctx: MobileOneColumnShellContributionContext, commandId: string): Promise<void> {
    try {
        await ctx.commands.executeCommand(commandId);
    } catch (e) {
        console.error(`[qaap-mobile-shell] secondary action failed: ${commandId}`, e);
    }
    ctx.scheduleSnapAndUiRefresh();
}

export function resolveMobileIdeHeaderViewIdExtracted(ctx: MobileOneColumnShellContributionContext): MobileBottomButtonId {
    if (ctx.bottomBarController.isMobileBottomButtonActive('agent')) {
        return 'agent';
    }
    const active = ctx.bottomBarController.getMobileIdeHeaderViewButtons()
        .find(def => ctx.bottomBarController.isMobileBottomButtonActive(def.id));
    return active?.id ?? 'editor';
}

export async function activateMobileIdeHeaderViewExtracted(ctx: MobileOneColumnShellContributionContext, id: MobileBottomButtonId): Promise<void> {
    await ctx.bottomBarController.activateMobileIdeHeaderView(id);
    ctx.refreshBottomBar();
    ctx.refreshWorkbenchTopBar();
}

export function relayoutMainPreviewWidgetsExtracted(ctx: MobileOneColumnShellContributionContext): void {
    for (const widget of toArray(ctx.shell.mainPanel.widgets())) {
        if (widget.id.startsWith('mini-browser:')) {
            ctx.sideSheetController.relayoutSheetTree(widget);
        }
    }
}

export async function toggleMobileAgentSheetExtracted(ctx: MobileOneColumnShellContributionContext): Promise<void> {
    ctx.hideProjectsPanel();
    ctx.hidePullRequestPanel();
    if (ctx.isMobileAgentSheetVisible()) {
        await ctx.collapseMobileSidePanels();
        ctx.scheduleSnapAndUiRefresh();
        return;
    }
    const project = await ctx.resolveCurrentProjectForAgent();
    if (project) {
        const cwd = ctx.projectsService.getProjectCwd(project);
        ctx.projectsPanel?.preferComposerSurface('chat', cwd);
    }
    // Mobile "Agent" opens Theia AI Chat in the right sheet.
    await ctx.openMobileSideSheet('right', WORKBENCH_CHAT_VIEW_WIDGET_ID);
    ctx.scheduleSnapAndUiRefresh();
}

export async function resolveCurrentProjectForAgentExtracted(ctx: MobileOneColumnShellContributionContext): Promise<MobileProjectEntry | undefined> {
    try {
        const projects = await ctx.projectsService.loadProjects();
        return ctx.projectsService.resolveCurrentWorkspaceProject(projects);
    } catch {
        return undefined;
    }
}

export async function toggleMobileExploreSheetExtracted(ctx: MobileOneColumnShellContributionContext): Promise<void> {
    ctx.hideProjectsPanel();
    ctx.hidePullRequestPanel();
    if (ctx.isMobileExploreSheetVisible()) {
        await ctx.collapseMobileSidePanels();
        syncMobileWorkHubHideIdeSidePanelsFromComposerHeader();
        ctx.scheduleSnapAndUiRefresh();
        return;
    }
    await ctx.openMobileSideSheet('left', EXPLORER_VIEW_CONTAINER_ID);
    ctx.scheduleSnapAndUiRefresh();
}

export function isMobileExploreSheetVisibleExtracted(ctx: MobileOneColumnShellContributionContext): boolean {
    if (!ctx.shell.isExpanded('left') || ctx.sideSheetController.isSidePanelSheetCollapsedInDom('left')) {
        return false;
    }
    const currentTitle = ctx.shell.leftPanelHandler.tabBar.currentTitle;
    return currentTitle?.owner?.id === EXPLORER_VIEW_CONTAINER_ID;
}

export function getActivePreviewWidgetExtracted(ctx: MobileOneColumnShellContributionContext): LuminoWidget | undefined {
    const active = ctx.shell.activeWidget ?? ctx.shell.currentWidget;
    if (isMiniBrowserPreviewWidgetId(active?.id) && active && ctx.shell.getAreaFor(active) === 'main') {
        return active;
    }
    return undefined;
}

export function findPreviewWidgetExtracted(ctx: MobileOneColumnShellContributionContext): LuminoWidget | undefined {
    for (const area of ['main', 'right', 'left', 'bottom'] as ApplicationShell.Area[]) {
        const match = ctx.shell.getWidgets(area).find(widget => isMiniBrowserPreviewWidgetId(widget.id));
        if (match) {
            return match;
        }
    }
    return undefined;
}

export async function closeStaleMainPreviewWidgetExtracted(ctx: MobileOneColumnShellContributionContext): Promise<void> {
    const preview = ctx.getMainPreviewWidget();
    if (!preview || ctx.isMainPreviewWidgetLive(preview)) {
        return;
    }
    await ctx.shell.closeWidget(preview.id, { save: false });
}
