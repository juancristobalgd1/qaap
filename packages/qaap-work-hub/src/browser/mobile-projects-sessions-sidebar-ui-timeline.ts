import type { MobileProjectsSessionsSidebarUiContext } from './mobile-projects-sessions-sidebar-ui-context';
// Extracted from mobile-projects-sessions-sidebar-ui.ts

import { environment } from '@theia/core/lib/common';
import { nls } from '@theia/core/lib/common/nls';
import {
    readStoredAgent,
    SHELL_AGENT_ID,
    writeStoredAgent,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-task-client';
import {
    agentSupportsModelPicker,
    writeStoredAgentModel,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-model-selection';
import { requestTaskComposerFocusOnOpen } from '@theia/qaap-composer/lib/browser/qaap-task-open-composer-focus';
import type { QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { isQaapGithubAccountConnected } from '@theia/qaap-adapters/lib/browser/qaap-github-auth-client';
import { buildQaapAccountMenuEntries, QAAP_MOBILE_IDE_HEADER_VIEW_ACTIVATE, QAAP_MOBILE_OPEN_DESKTOP_IDE_COMMAND, toggleQaapAccountMenu } from './qaap-workbench-account-menu';
import { resolveQaapAccountMenuProfile } from './qaap-account-avatar-visual';
import { openQaapFeedbackDialog } from './qaap-feedback-dialog';
import { MobileWorkHubUnifiedSearchDialog, type MobileWorkHubUnifiedSearchTab } from './mobile-work-hub-unified-search-dialog';
import { isDesktopSessionsSidebarLayout } from './mobile-work-hub-sessions-sidebar';
import { QAAP_AGENTS_HUB_IDLE_CONVERSATION_ID } from '@theia/qaap-shared-core/lib/common/qaap-agents-hub-landing';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import type { MobileViewToggleId } from '@theia/qaap-shared-core/lib/common/qaap-mobile-work-surface-preference';
import { QAAP_WORK_HUB_OPEN_SETTINGS_COMMAND } from '../common/qaap-work-hub-command-palette';

export function createSessionsSidebarProjectGroupExtracted(ctx: MobileProjectsSessionsSidebarUiContext, project: MobileProjectEntry,
    conversations: readonly QaapAgentConversationSummaryDTO[],
    onActivate: () => void,
    bypassConversationLimit = false,): HTMLElement {
    const useBreadcrumbDrillDown = typeof ctx.openSessionsSidebarProjectFocus === 'function';
    const expanded = useBreadcrumbDrillDown
        ? bypassConversationLimit
        : ctx.host.sessionsSidebarExpandedProjectIds.has(project.id);
    const section = document.createElement('section');
    section.className = 'theia-mobile-work-hub-sessions-sidebar-project-group';
    if (!expanded) {
        section.classList.add('theia-mod-collapsed');
    }
    const syncExpandedState = (): void => {
        const isExpanded = ctx.host.sessionsSidebarExpandedProjectIds.has(project.id);
        section.classList.toggle('theia-mod-collapsed', !isExpanded);
        // The chevron and the folder row both toggle the group, so both carry the disclosure state.
        const toggleControls = head.querySelectorAll<HTMLElement>(
            '.theia-mobile-work-hub-sessions-sidebar-project-chevron-btn, .theia-mobile-work-hub-sessions-sidebar-project-row'
        );
        const toggleLabel = isExpanded
            ? nls.localize('qaap/sessionsSidebar/collapseProject', 'Collapse {0}', project.name)
            : nls.localize('qaap/sessionsSidebar/expandProject', 'Expand {0}', project.name);
        toggleControls.forEach(control => {
            control.setAttribute('aria-expanded', String(isExpanded));
            control.setAttribute('aria-label', toggleLabel);
        });
        const folderIcon = head.querySelector('.theia-mobile-work-hub-sessions-sidebar-project-folder');
        if (folderIcon) {
            folderIcon.classList.toggle('codicon-folder', !isExpanded);
            folderIcon.classList.toggle('codicon-folder-opened', isExpanded);
        }
    };
    const setExpanded = (isExpanded: boolean): void => {
        if (isExpanded) {
            ctx.host.sessionsSidebarExpandedProjectIds.add(project.id);
        } else {
            ctx.host.sessionsSidebarExpandedProjectIds.delete(project.id);
        }
        syncExpandedState();
    };
    const toggleExpand = (): void => {
        setExpanded(!ctx.host.sessionsSidebarExpandedProjectIds.has(project.id));
    };
    const head = ctx.createSessionsSidebarProjectRowHead(project, expanded, toggleExpand);
    const list = document.createElement('div');
    list.className = 'theia-mobile-projects-chats-list';
    ctx.appendSessionsSidebarConversationItems(list, project, conversations, onActivate, bypassConversationLimit);
    section.append(head, list);
    return section;
}

export function createSessionsSidebarProjectRowHeadExtracted(ctx: MobileProjectsSessionsSidebarUiContext, project: MobileProjectEntry,
    expanded: boolean,
    onToggleExpand: () => void,): HTMLElement {
    const row = document.createElement('div');
    row.className = 'theia-mobile-work-hub-sessions-sidebar-project-row-wrap';
    if (project.isCurrent) {
        row.classList.add('theia-mod-current');
    }
    const chevronBtn = document.createElement('button');
    chevronBtn.type = 'button';
    chevronBtn.className = 'theia-mobile-work-hub-sessions-sidebar-project-chevron-btn';
    const chevron = document.createElement('span');
    chevron.className = 'codicon codicon-chevron-right theia-mobile-work-hub-sessions-sidebar-project-chevron';
    chevron.setAttribute('aria-hidden', 'true');
    chevronBtn.append(chevron);
    const head = document.createElement('button');
    head.type = 'button';
    head.className = 'theia-mobile-work-hub-sessions-sidebar-project-row';
    if (ctx.host.agentsHubSelectedProjectId === project.id) {
        head.setAttribute('aria-current', 'true');
    }
    const useBreadcrumbDrillDown = typeof ctx.openSessionsSidebarProjectFocus === 'function';
    const syncToggleAria = (isExpanded: boolean): void => {
        const label = useBreadcrumbDrillDown
            ? nls.localize('qaap/sessionsSidebar/openProject', 'Open {0}', project.name)
            : isExpanded
                ? nls.localize('qaap/sessionsSidebar/collapseProject', 'Collapse {0}', project.name)
                : nls.localize('qaap/sessionsSidebar/expandProject', 'Expand {0}', project.name);
        for (const control of [chevronBtn, head]) {
            if (!useBreadcrumbDrillDown) {
                control.setAttribute('aria-expanded', String(isExpanded));
            }
            control.setAttribute('aria-label', label);
        }
    };
    syncToggleAria(expanded);
    const toggleFromControl = (ev: MouseEvent): void => {
        ev.stopPropagation();
        onToggleExpand();
        syncToggleAria(ctx.host.sessionsSidebarExpandedProjectIds.has(project.id));
    };
    // Clicking anywhere on the project row (chevron, folder, or name) drills the Projects section
    // into `Projects / <name>`, showing only this project and all its sessions.
    const openProjectFromRow = (ev: MouseEvent): void => {
        if (isSessionsSidebarIdleNewTaskScreen(ctx) && ctx.host.agentsHubSelectedProjectId !== project.id) {
            const sidebarEl = ctx.host.sessionsSidebar?.node;
            if (sidebarEl) {
                const currentRows = sidebarEl.querySelectorAll('.theia-mobile-work-hub-sessions-sidebar-project-row[aria-current]');
                currentRows.forEach(el => el.removeAttribute('aria-current'));
            }
            head.setAttribute('aria-current', 'true');
            void scopeIdleComposerToProject(ctx, project);
        }
        if (typeof ctx.openSessionsSidebarProjectFocus === 'function') {
            ev.stopPropagation();
            ctx.openSessionsSidebarProjectFocus(project);
            return;
        }
        toggleFromControl(ev);
    };
    chevronBtn.addEventListener('click', openProjectFromRow);
    const folder = document.createElement('span');
    folder.className = 'theia-mobile-work-hub-sessions-sidebar-project-folder codicon '
        + (expanded ? 'codicon-folder-opened' : 'codicon-folder');
    folder.setAttribute('aria-hidden', 'true');
    const name = document.createElement('span');
    name.className = 'theia-mobile-work-hub-sessions-sidebar-project-name';
    name.textContent = project.name;
    name.title = project.name;
    head.append(folder, name);
    // Native button activation maps Enter and Space to this click, so keyboard users get the same drill-down.
    head.addEventListener('click', openProjectFromRow);
    const actions = document.createElement('div');
    actions.className = 'theia-mobile-work-hub-sessions-sidebar-project-actions';
    actions.append(ctx.createSessionsSidebarNewAgentControl(project));
    const menu = ctx.host.cardMenuUi.buildProjectOptionsMenu(project);
    const menuBtn = document.createElement('button');
    menuBtn.type = 'button';
    menuBtn.className = 'theia-mobile-projects-card-menu-btn theia-mobile-projects-row-menu';
    menuBtn.setAttribute('aria-label', nls.localize('qaap/mobileProjects/cardMenu', 'Project options'));
    menuBtn.setAttribute('aria-haspopup', 'menu');
    menuBtn.setAttribute('aria-expanded', 'false');
    const menuIcon = document.createElement('span');
    menuIcon.className = 'codicon codicon-kebab-vertical';
    menuIcon.setAttribute('aria-hidden', 'true');
    menuBtn.append(menuIcon);
    menuBtn.addEventListener('click', ev => {
        ev.stopPropagation();
        ctx.host.cardMenuUi.toggleCardMenu(row, menu, menuBtn);
    });
    row.append(chevronBtn, head, actions, menuBtn, menu);
    return row;
}

export function createSessionsSidebarNewAgentControlExtracted(ctx: MobileProjectsSessionsSidebarUiContext, project: MobileProjectEntry): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'theia-mobile-work-hub-sessions-sidebar-project-new-agent';
    const newAgentLabel = nls.localize('qaap/sessionsSidebar/newTask', 'New task');
    btn.setAttribute('aria-label', newAgentLabel);
    btn.title = newAgentLabel;
    const icon = document.createElement('span');
    icon.className = 'codicon codicon-add';
    icon.setAttribute('aria-hidden', 'true');
    btn.append(icon);
    btn.addEventListener('click', ev => {
        ev.stopPropagation();
        void ctx.openEmptyMobileChatSheet(project);
    });
    btn.addEventListener('keydown', ev => ev.stopPropagation());
    return btn;
}

export function onSessionsSidebarViewModeChangeExtracted(ctx: MobileProjectsSessionsSidebarUiContext, id: MobileViewToggleId): void {
    if (id === 'editor') {
        if (!ctx.host.commands.getCommand(QAAP_MOBILE_OPEN_DESKTOP_IDE_COMMAND)
            || !ctx.host.commands.isEnabled(QAAP_MOBILE_OPEN_DESKTOP_IDE_COMMAND)) {
            return;
        }
        void ctx.host.commands.executeCommand(QAAP_MOBILE_OPEN_DESKTOP_IDE_COMMAND)
            .catch((error: unknown) => {
                console.warn('[qaap-mobile-shell] failed to open the desktop IDE', error);
            });
        return;
    }
    if (!ctx.host.commands.getCommand(QAAP_MOBILE_IDE_HEADER_VIEW_ACTIVATE)
        || !ctx.host.commands.isEnabled(QAAP_MOBILE_IDE_HEADER_VIEW_ACTIVATE)) {
        return;
    }
    void ctx.host.commands.executeCommand(QAAP_MOBILE_IDE_HEADER_VIEW_ACTIVATE, id)
        .catch((error: unknown) => {
            console.warn('[qaap-mobile-shell] failed to activate the IDE header view', error);
        });
}

export async function onWorkHubSessionsSidebarNewChatExtracted(ctx: MobileProjectsSessionsSidebarUiContext): Promise<void> {
    ctx.host.closeAutomationsPage?.();
    ctx.host.closeIssuesPage?.();
    ctx.host.closePullRequestDetail?.();
    const project = ctx.resolveWorkHubSessionsSidebarProject();
    if (!project) {
        await ctx.host.onNewClick();
        return;
    }
    await ctx.openEmptyMobileChatSheet(project);
}

/** True while the Agents shell shows the idle "new task" composer (no real conversation open). */
function isSessionsSidebarIdleNewTaskScreen(ctx: MobileProjectsSessionsSidebarUiContext): boolean {
    if (!ctx.host.shouldUseAgentsHubLanding?.() || ctx.host.isProjectDetailView?.()) {
        return false;
    }
    const openId = ctx.host.transcriptOpenSummaryId;
    return !openId || openId === QAAP_AGENTS_HUB_IDLE_CONVERSATION_ID;
}

function resolveNewTaskAgent(ctx: MobileProjectsSessionsSidebarUiContext, project: MobileProjectEntry): string {
    const cwd = ctx.host.projectsService.getProjectCwd(project);
    const selectedProjectAgent = ctx.host.transcriptStickyComposerUi.resolvePinnedAgentIdForProject(project);
    const selectedProjectModel = ctx.host.transcriptStickyComposerUi.resolvePinnedAgentModelForProject?.(project);
    if (cwd && selectedProjectAgent) {
        writeStoredAgent(cwd, selectedProjectAgent);
        // Preserve the model of the conversation the user just started a New task from, so paid
        // harnesses (Codex, Claude) keep their active model instead of falling back to OpenCode.
        if (selectedProjectModel?.modelId && agentSupportsModelPicker(selectedProjectAgent)) {
            writeStoredAgentModel(cwd, selectedProjectAgent, selectedProjectModel);
        }
    }
    return selectedProjectAgent
        ?? (cwd ? readStoredAgent(cwd) : undefined)
        ?? ctx.host.activeTasks?.getDefaultAgent()
        ?? SHELL_AGENT_ID;
}

/** Scopes the idle Agents shell (header, composer, next send) to `project`, keeping the sidebar as it is. */
async function scopeIdleComposerToProject(ctx: MobileProjectsSessionsSidebarUiContext, project: MobileProjectEntry): Promise<void> {
    const defaultAgent = resolveNewTaskAgent(ctx, project);
    // Without activateAgentsHubProject, closeAgentsHubSession falls back to the workspace /
    // pinned project and the new section appears under the wrong repo.
    await ctx.host.activateAgentsHubProject(project);
    // Reset composer defaults before mounting the idle shell so its first render and async catalog
    // refresh already see the preserved harness and model, and request desktop textarea focus.
    ctx.host.transcriptStickyComposerUi.resetToProjectComposerDefaults(project, defaultAgent);
    requestTaskComposerFocusOnOpen(QAAP_AGENTS_HUB_IDLE_CONVERSATION_ID);
    ctx.host.resetAgentsHubIdleTranscriptShell(project);
    ctx.host.executionSurfaceTabsUi.setExecutionSurfaceTab(project, 'messages');
    if (ctx.host.visible) {
        ctx.host.renderHeader();
        ctx.host.renderSubtitle();
    }
    ctx.host.stickyComposerRenderUi.renderStickyComposer();
}

export async function openEmptyMobileChatSheetExtracted(ctx: MobileProjectsSessionsSidebarUiContext, project: MobileProjectEntry): Promise<void> {
    ctx.host.closeAutomationsPage?.();
    ctx.host.closeIssuesPage?.();
    ctx.host.closePullRequestDetail?.();
    // A drawer over the content closes so the new chat shows; the desktop sidebar docked beside it keeps the
    // state the user left it in (open stays open, closed stays closed), like opening a conversation does.
    const docked = isDesktopSessionsSidebarLayout() && !document.body.classList.contains('theia-mobile-mod-desktop-ide');
    if (!docked) {
        ctx.host.sessionsSidebar?.hide();
    }
    if (ctx.host.shouldUseAgentsHubLanding() && !ctx.host.isProjectDetailView()) {
        // Card-menu / sidebar "New agent" must scope the idle Agents shell to THIS project.
        await scopeIdleComposerToProject(ctx, project);
        return;
    }
    const cwd = ctx.host.projectsService.getProjectCwd(project);
    const defaultAgent = resolveNewTaskAgent(ctx, project);
    // Non–Agents-hub path: open a pending empty transcript scoped to the card project.
    ctx.host.agentsHubSelectedProjectId = project.id;
    const summary: QaapAgentConversationSummaryDTO = {
        id: `pending-new-chat-${project.id}-${Date.now()}`,
        cwd: cwd ?? '',
        workspacePath: cwd,
        agentId: defaultAgent,
        title: nls.localize('qaap/mobileProjects/newChatTitle', 'New agent'),
        status: 'idle',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        messageCount: 0,
    };
    requestTaskComposerFocusOnOpen(summary.id);
    await ctx.host.transcriptSheetUi.openTranscriptSheet(project, summary);
}

export function onSessionsSidebarAccountClickExtracted(ctx: MobileProjectsSessionsSidebarUiContext, anchor: HTMLButtonElement): void {
    toggleQaapAccountMenu(
        anchor,
        ctx.host.commands,
        buildQaapAccountMenuEntries(isQaapGithubAccountConnected(), {
            workHub: true,
            // The desktop app is free: there is no plan to show or change there.
            openBilling: environment.electron.is() ? undefined : () => ctx.host.openBillingSheet?.(),
            openSettings: () => {
                ctx.host.closeAutomationsPage?.();
                ctx.host.closeIssuesPage?.();
                ctx.host.closePullRequestDetail?.();
                return ctx.host.commands.executeCommand(QAAP_WORK_HUB_OPEN_SETTINGS_COMMAND);
            },
            openFeedback: () => openQaapFeedbackDialog(ctx.host.commands),
            openCommandSearch: () => openSessionsSidebarSearchExtracted(ctx, 'commands'),
            appearance: ctx.host.appearanceModeService,
            profile: resolveQaapAccountMenuProfile(),
        }),
        {
            placement: 'above',
            anchorGap: 2,
            onMenuAction: () => {
                if (typeof ctx.host.sessionsSidebar?.hideForMobileOverlay === 'function') {
                    ctx.host.sessionsSidebar.hideForMobileOverlay();
                } else {
                    ctx.host.sessionsSidebar?.hide();
                }
            },
        },
    );
}

/**
 * The keybinding of a command as the platform writes it (⌥⌘N on macOS, Ctrl+Alt+N elsewhere), user overrides
 * included; undefined when it has none. Pseudo commands (passthrough) are not keybindings of the command.
 */
export function describeWorkHubCommandKeybinding(
    keybindings: import('@theia/core/lib/browser/keybinding').KeybindingRegistry | undefined,
    commandId: string,
): string | undefined {
    const binding = keybindings?.getKeybindingsForCommand(commandId)[0];
    if (!binding || !keybindings) {
        return undefined;
    }
    const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
    return keybindings.acceleratorFor(binding, isMac ? '' : '+').join(' ');
}

export async function openSessionsSidebarSearchExtracted(
    ctx: MobileProjectsSessionsSidebarUiContext,
    initialTab?: MobileWorkHubUnifiedSearchTab,
): Promise<void> {
    if (initialTab === undefined && MobileWorkHubUnifiedSearchDialog.dismissActive()) {
        return;
    }
    const projects = Array.isArray(ctx.host.projects) ? ctx.host.projects : [];
    const chats = projects.flatMap(project =>
        (ctx.host.conversationIndexUi?.conversationsForProject(project) ?? [])
            .map(summary => ({ project, summary })));
    const hideSidebarForOverlay = (): void => {
        if (typeof ctx.host.sessionsSidebar?.hideForMobileOverlay === 'function') {
            ctx.host.sessionsSidebar.hideForMobileOverlay();
        } else {
            ctx.host.sessionsSidebar?.hide();
        }
    };
    const dialog = new MobileWorkHubUnifiedSearchDialog(
        ctx.host.commands,
        chats,
        chat => {
            ctx.host.closeAutomationsPage?.();
            ctx.host.closeIssuesPage?.();
            ctx.host.closePullRequestDetail?.();
            hideSidebarForOverlay();
            void ctx.host.openConversationSummary(chat.project, chat.summary);
        },
        command => {
            hideSidebarForOverlay();
            void ctx.host.commands.executeCommand(command.id).catch(error => {
                console.warn('[qaap-unified-search] command failed', command.id, error);
            });
        },
        ctx.host.sessionsSidebar?.node ?? document.activeElement as HTMLElement,
        initialTab,
        commandId => describeWorkHubCommandKeybinding(ctx.host.keybindingRegistry, commandId),
    );
    dialog.show();
}
