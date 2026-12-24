import type { MobileProjectsExecutionSurfaceTabsUiContext } from './mobile-projects-execution-surface-tabs-ui-context';
// Extracted from mobile-projects-execution-surface-tabs-ui.ts

import { matchesMobileNarrowViewport, matchesMobileOneColumnLayout } from '@theia/core/lib/browser/shell/mobile-layout-state';
import type { ExecutionSurfaceTabId as TranscriptTab } from '@theia/qaap-shared-core/lib/common/qaap-execution-surface-tabs';
import { Disposable } from '@theia/core/lib/common/disposable';
import { nls } from '@theia/core/lib/common/nls';
import {
    type QaapAgentConversationSummaryDTO,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import {
    appendExecutionSurfaceTabIcon,
    createExecutionSurfaceIconElement,
    isExecutionSurfaceIconElement,
    QAAP_MESSAGE_CIRCLE_ICON_CLASS,
} from '@theia/qaap-shared-core/lib/common/qaap-scm-changes-icon';
import { applyExecutionSurfaceHeaderChrome, queryExecutionSurfaceViewSelect } from '@theia/qaap-shared-core/lib/browser/qaap-execution-surface-header-chrome';
import { appendAgentBrandIcon } from '@theia/qaap-shared-core/lib/common/qaap-agent-branding';
import { resolveAgentDisplayLabel } from '@theia/qaap-agents-ui/lib/browser/qaap-agent-ui';
import { resolveInteractiveAgentCliBin } from '@theia/qaap-shared-core/lib/common/qaap-agent-tui-command';
import { peekPreferDesktopIde } from '@theia/qaap-shared-core/lib/browser/mobile-projects-open';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import { clearQaapPreviewDismissedByUser, markQaapPreviewDismissedByUser } from '@theia/qaap-shared-core/lib/browser/qaap-preview-user-dismissal';
import { executionSurfacePreviewDirectory } from './mobile-projects-execution-surface-tabs-ui-render';
import { attachQaapScrollEdgeFades } from '@theia/qaap-mobile-shell/lib/browser/qaap-scroll-edge-fades';
import { QAAP_WORK_HUB_AUX_PANEL_TOGGLE_CLASS, type QaapWorkHubAuxPanel } from './qaap-work-hub-aux-panel';
import { QAAP_WORK_HUB_RIGHT_PANEL_GLYPH_PATH } from './qaap-work-hub-right-panel-glyph';
import { MOBILE_WORK_HUB_AUX_SHEET_TABS, mobileAuxPluginTab } from './mobile-work-hub-aux-sheet';
import { createQaapWorkHubPluginIcon, listQaapWorkHubPluginApps, type QaapWorkHubPluginApp } from './qaap-work-hub-aux-plugin-view';
import { getQaapPluginsMarketplaceEntry, isQaapPluginsMarketplaceEnabled } from '@theia/qaap-composer/lib/common/qaap-plugins-marketplace-entry';

export function applyExecutionSurfaceIconSelectDisplayExtracted(ctx: MobileProjectsExecutionSurfaceTabsUiContext, strip: HTMLElement, activeTab: TranscriptTab): void {
    const selectBtn = queryExecutionSurfaceViewSelect(strip);
    const symbol = selectBtn?.querySelector<HTMLElement>('.theia-mobile-transcript-tab-icon-select-symbol');
    if (!selectBtn || !symbol) {
        return;
    }
    const displayTabId = ctx.resolveExecutionSurfaceIconSelectDisplayTab(activeTab);
    const spec = ctx.executionSurfaceTabSpecs().find(entry => entry.id === displayTabId)
        ?? (displayTabId === 'messages'
            ? { id: 'messages' as TranscriptTab, label: nls.localize('qaap/mobileProjects/tabChat', 'Chat'), icon: QAAP_MESSAGE_CIRCLE_ICON_CLASS }
            : undefined);
    if (!spec) {
        return;
    }
    selectBtn.dataset.tab = spec.id;
    selectBtn.classList.toggle('theia-mobile-transcript-tab-icon-select-chat', spec.id === 'messages');
    selectBtn.title = spec.label;
    selectBtn.setAttribute('aria-label', `${spec.label}, ${nls.localize('qaap/mobileProjects/tabOverflow', 'Change view')}`);
    applyWorkHubAuxPanelTriggerChrome(ctx, selectBtn);
    const iconUnchanged = isExecutionSurfaceIconElement(symbol, spec.icon);
    if (!iconUnchanged) {
        symbol.replaceWith(createExecutionSurfaceIconElement(spec.icon, 'theia-mobile-transcript-tab-icon-select-symbol'));
    }
    const triggerLabel = selectBtn.querySelector<HTMLElement>('.theia-mobile-transcript-tab-icon-select-label');
    if (triggerLabel) {
        triggerLabel.textContent = spec.label;
    }
    for (const item of Array.from(strip.querySelectorAll<HTMLButtonElement>('.theia-mobile-transcript-tab-icon-select-option'))) {
        const tabId = item.dataset.tab as TranscriptTab | undefined;
        item.classList.toggle('theia-mod-active', tabId === activeTab);
    }
}

/** Stroke paths in the trigger's 16px glyph: the views-menu chevrons and the desktop right-panel toggle. */
const VIEW_MENU_GLYPH_PATH = 'M3 4.5 8 9.5l5-5 M3 8 8 13l5-5';

/** On the desktop Work Hub the view chevron is the right panel's toggle, not a menu button. */
function applyWorkHubAuxPanelTriggerChrome(ctx: MobileProjectsExecutionSurfaceTabsUiContext, trigger: HTMLElement): QaapWorkHubAuxPanel | undefined {
    const auxPanel = ctx.resolveWorkHubAuxPanel();
    trigger.classList.toggle(QAAP_WORK_HUB_AUX_PANEL_TOGGLE_CLASS, !!auxPanel);
    if (auxPanel) {
        trigger.setAttribute('aria-haspopup', 'false');
        trigger.setAttribute('aria-expanded', String(auxPanel.isOpen));
        trigger.title = nls.localize('qaap/workHubAuxPanel/toggle', 'Toggle views panel');
        trigger.setAttribute('aria-label', trigger.title);
    } else {
        // The window may have left the desktop layout since the strip was built.
        trigger.setAttribute('aria-haspopup', 'menu');
    }
    return auxPanel;
}

export function buildTranscriptTabStripExtracted(ctx: MobileProjectsExecutionSurfaceTabsUiContext, project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO): HTMLElement {
    return ctx.buildExecutionViewTabStrip(
        ctx.executionSurfaceTabForProject(project),
        tab => ctx.selectTranscriptTab(tab, project, summary),
    );
}

/**
 * The header views picker (double chevron). Note for future changes: in the classic
 * IDE this picker is intentionally hidden (CSS in mobile-workbench-base.css, pinned by
 * qaap-ide-chat-panel-css.spec.ts) because the IDE has its own Browser, Explorer and
 * terminal views; do not re-show it there.
 */
export function buildExecutionViewTabStripExtracted(ctx: MobileProjectsExecutionSurfaceTabsUiContext, activeTab: TranscriptTab,
    onSelect: (tab: TranscriptTab) => void,): HTMLElement {
    const strip = document.createElement('div');
    strip.className = 'theia-mobile-transcript-tabs theia-mod-header-inline';
    strip.setAttribute('role', 'tablist');
    const tabSpecs = ctx.executionSurfaceTabSpecs();
    const selectTab = (tab: TranscriptTab): void => {
        ctx.closeExecutionTabOverflowMenu();
        recordUserPreviewSurfaceChoiceExtracted(ctx, tab);
        onSelect(tab);
    };
    const displayTabId = ctx.resolveExecutionSurfaceIconSelectDisplayTab(activeTab);
    strip.append(ctx.createExecutionSurfaceIconSelect(
        displayTabId,
        activeTab,
        tabSpecs,
        selectTab,
    ));
    applyExecutionSurfaceHeaderChrome(strip, activeTab);
    return strip;
}

/**
 * A tab-strip pick is an explicit user choice: picking Preview lifts a previous "closed by the
 * user" mark, leaving an open Preview for another surface records one.
 */
export function recordUserPreviewSurfaceChoiceExtracted(ctx: MobileProjectsExecutionSurfaceTabsUiContext, tab: TranscriptTab): void {
    const project = ctx.resolveExecutionSurfaceProject() ?? ctx.host.transcriptOpenProject;
    if (!project) {
        return;
    }
    const directory = executionSurfacePreviewDirectory(ctx, project, ctx.host.transcriptOpenSummary);
    if (tab === 'preview') {
        clearQaapPreviewDismissedByUser(directory);
    } else if (ctx.executionSurfaceTabForProject(project) === 'preview') {
        markQaapPreviewDismissedByUser(directory);
    }
}

export function createTerminalAgentTuiSelectExtracted(ctx: MobileProjectsExecutionSurfaceTabsUiContext): HTMLElement {
    const wrap = document.createElement('div');
    wrap.className = 'theia-mobile-transcript-tab-icon-select-host theia-mobile-transcript-terminal-agent-tui-host';

    const menuLabel = nls.localize('qaap/mobileProjects/terminalAgentTui', 'Open agent TUI');
    const menu = document.createElement('div');
    menu.className = 'theia-mobile-transcript-tab-icon-select-menu theia-mobile-transcript-terminal-agent-tui-menu';
    menu.hidden = true;
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', menuLabel);

    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.className = 'theia-mobile-transcript-tab-icon-select theia-mobile-transcript-terminal-agent-tui';
    trigger.setAttribute('role', 'button');
    trigger.setAttribute('aria-haspopup', 'menu');
    trigger.setAttribute('aria-expanded', 'false');
    trigger.title = menuLabel;
    trigger.setAttribute('aria-label', menuLabel);

    const chevron = document.createElement('span');
    chevron.className = 'theia-mobile-transcript-tab-icon-select-chevron codicon codicon-chevron-down';
    chevron.setAttribute('aria-hidden', 'true');
    trigger.append(chevron);
    ctx.syncTerminalAgentTuiTrigger(trigger);

    const loading = document.createElement('div');
    loading.className = 'theia-mobile-transcript-terminal-agent-tui-status';
    loading.textContent = nls.localize('qaap/mobileProjects/terminalAgentTuiLoading', 'Loading agents…');
    menu.append(loading);

    const populate = async (): Promise<void> => {
        const project = ctx.host.transcriptOpenProject ?? ctx.resolveExecutionSurfaceProject();
        if (!project) {
            menu.replaceChildren();
            const empty = document.createElement('div');
            empty.className = 'theia-mobile-transcript-terminal-agent-tui-status';
            empty.textContent = nls.localize(
                'qaap/mobileProjects/terminalAgentTuiNoProject',
                'Open a project to launch an agent.',
            );
            menu.append(empty);
            return;
        }
        try {
            const agents = await ctx.host.stickyComposerAgentsUi.ensureStickyComposerAgentsLoaded(project);
            menu.replaceChildren();
            const launchable = agents.filter(agent => resolveInteractiveAgentCliBin(agent.id, agent.cliBin));
            const activeAgentId = ctx.resolveTerminalAgentTuiActiveAgentId(project);

            if (launchable.length === 0) {
                const empty = document.createElement('div');
                empty.className = 'theia-mobile-transcript-terminal-agent-tui-status';
                empty.textContent = nls.localize(
                    'qaap/mobileProjects/terminalAgentTuiEmpty',
                    'No interactive agents available on this machine.',
                );
                menu.append(empty);
                return;
            }
            for (const agent of launchable) {
                const item = document.createElement('button');
                item.type = 'button';
                item.className = 'theia-mobile-transcript-tab-icon-select-option';
                item.dataset.agentId = agent.id;
                item.setAttribute('role', 'menuitem');
                item.title = agent.label;
                item.setAttribute('aria-label', agent.label);
                // The TUI is the way to sign in, so only an agent without any session answer is unusable here.
                const tuiUnavailable = agent.available === false && agent.session === undefined;
                item.toggleAttribute('disabled', tuiUnavailable);
                item.classList.toggle('theia-mod-active', agent.id === activeAgentId);
                appendAgentBrandIcon(item, agent.id, 'sm');
                const itemLabel = document.createElement('span');
                itemLabel.className = 'theia-mobile-transcript-tab-icon-select-option-label';
                itemLabel.textContent = resolveAgentDisplayLabel(agent.id, agent.label);
                item.append(itemLabel);
                if (tuiUnavailable) {
                    item.classList.add('theia-mod-unavailable');
                }
                item.addEventListener('click', event => {
                    event.stopPropagation();
                    if (tuiUnavailable) {
                        return;
                    }
                    // Pin the terminal's own mode; the composer's agent selection stays untouched.
                    ctx.host.transcriptTerminalPinnedMode = agent.id;
                    ctx.syncTerminalAgentTuiTrigger(trigger, agent.id);
                    ctx.closeExecutionTabOverflowMenu();
                    void ctx.host.transcriptSurfacesUi.launchAgentTuiInTranscriptTerminal(
                        project,
                        ctx.host.transcriptOpenSummary ?? ctx.host.resolveAgentsHubShellSummary(project),
                        agent.id,
                        { cliBin: agent.cliBin },
                    );
                });
                menu.append(item);
            }
        } catch {
            menu.replaceChildren();
            const err = document.createElement('div');
            err.className = 'theia-mobile-transcript-terminal-agent-tui-status';
            err.textContent = nls.localize(
                'qaap/mobileProjects/terminalAgentTuiFailed',
                'Could not load agents.',
            );
            menu.append(err);
        }
    };

    trigger.addEventListener('click', event => {
        event.stopPropagation();
        if (ctx.host.executionTabOverflowMenu?.classList.contains('theia-mod-open')) {
            ctx.closeExecutionTabOverflowMenu();
            return;
        }
        void populate().then(() => {
            ctx.openExecutionTabOverflowMenu(trigger, menu);
        });
    });

    wrap.append(trigger, menu);
    return wrap;
}

export function resolveTerminalAgentTuiActiveAgentIdExtracted(ctx: MobileProjectsExecutionSurfaceTabsUiContext, project?: MobileProjectEntry): string | undefined {
    // The terminal menu has its own pinned mode ('terminal' for a plain shell,
    // or an agent id) that is independent from the composer's agent selection.
    // Default to 'terminal' (plain shell) when nothing is pinned yet.
    if (ctx.host.transcriptTerminalPinnedMode) {
        return ctx.host.transcriptTerminalPinnedMode;
    }
    return 'terminal';
}

export function syncTerminalAgentTuiTriggersInStripExtracted(ctx: MobileProjectsExecutionSurfaceTabsUiContext, strip: HTMLElement): void {
    for (const trigger of Array.from(strip.querySelectorAll<HTMLButtonElement>('.theia-mobile-transcript-terminal-agent-tui'))) {
        ctx.syncTerminalAgentTuiTrigger(trigger);
    }
    // Also sync the TUI trigger that lives in the terminal toolbar (moved out of the header strip).
    const toolbar = ctx.host.transcriptTerminalToolbar;
    if (toolbar instanceof HTMLElement) {
        for (const trigger of Array.from(toolbar.querySelectorAll<HTMLButtonElement>('.theia-mobile-transcript-terminal-agent-tui'))) {
            ctx.syncTerminalAgentTuiTrigger(trigger);
        }
    }
}

export function syncTerminalAgentTuiTriggerExtracted(ctx: MobileProjectsExecutionSurfaceTabsUiContext, trigger: HTMLButtonElement, agentId?: string): void {
    const resolvedId = agentId ?? ctx.resolveTerminalAgentTuiActiveAgentId();
    const isPlainTerminal = resolvedId === 'terminal';
    const label = isPlainTerminal
        ? nls.localize('qaap/mobileProjects/terminalPlain', 'Terminal')
        : resolvedId
            ? resolveAgentDisplayLabel(resolvedId)
            : nls.localize('qaap/mobileProjects/terminalAgentTui', 'Open agent TUI');
    // Only keep the chevron — no agent/terminal symbol icon.
    const chevron = trigger.querySelector('.theia-mobile-transcript-tab-icon-select-chevron');
    for (const child of Array.from(trigger.children)) {
        if (child !== chevron) {
            child.remove();
        }
    }
    if (resolvedId) {
        trigger.dataset.agentId = resolvedId;
    } else {
        delete trigger.dataset.agentId;
    }
    trigger.title = label;
    trigger.setAttribute('aria-label', label);
    // Never inherit view-switcher selected chrome.
    trigger.classList.remove('theia-mod-selected');
    delete trigger.dataset.surfaceActive;
    delete trigger.dataset.tab;
    trigger.removeAttribute('aria-selected');
}

export function executionSurfaceTabSpecsExtracted(ctx: MobileProjectsExecutionSurfaceTabsUiContext): Array<{ id: TranscriptTab; label: string; icon: string }> {
    // The classic IDE never opens in mobile mode, so a stale desktop-IDE preference (sessionStorage)
    // must not strip the Work Hub surfaces there.
    if (!matchesMobileOneColumnLayout() && peekPreferDesktopIde()) {
        return [
            { id: 'preview', label: nls.localize('qaap/mobileProjects/tabPreview', 'Browser'), icon: 'codicon-globe' },
        ];
    }
    return [
        { id: 'preview', label: nls.localize('qaap/mobileProjects/tabPreview', 'Browser'), icon: 'codicon-globe' },
        // Changes opens the files surface in Changes mode (the surface's own switch is hidden here).
        { id: 'review', label: nls.localizeByDefault('Changes'), icon: 'codicon-git-compare' },
        { id: 'files', label: nls.localize('qaap/mobileProjects/tabFiles', 'Files'), icon: 'codicon-files' },
        { id: 'terminal', label: nls.localize('qaap/mobileProjects/tabTerminal', 'Terminal'), icon: 'codicon-terminal' },
    ];
}

export function createExecutionSurfaceIconSelectExtracted(ctx: MobileProjectsExecutionSurfaceTabsUiContext, displayTabId: TranscriptTab,
    activeTab: TranscriptTab,
    tabSpecs: Array<{ id: TranscriptTab; label: string; icon: string }>,
    onSelect: (tab: TranscriptTab) => void,): HTMLElement {
    const wrap = document.createElement('div');
    wrap.className = 'theia-mobile-transcript-tab-icon-select-host';

    const displaySpec = tabSpecs.find(entry => entry.id === displayTabId)
        ?? (displayTabId === 'messages'
            ? { id: 'messages' as TranscriptTab, label: nls.localize('qaap/mobileProjects/tabChat', 'Chat'), icon: QAAP_MESSAGE_CIRCLE_ICON_CLASS }
            : tabSpecs[0]);
    const menuLabel = nls.localize('qaap/mobileProjects/tabOverflow', 'Change view');
    const menuOptions = ctx.executionSurfaceTabSpecs().filter((spec: { id: TranscriptTab }) => spec.id !== 'messages');

    const menu = document.createElement('div');
    menu.className = 'theia-mobile-transcript-tab-icon-select-menu';
    menu.hidden = true;
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', menuLabel);

    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.className = 'theia-mobile-transcript-tab-icon-select';
    trigger.dataset.tab = displaySpec.id;
    trigger.setAttribute('role', 'button');
    trigger.setAttribute('aria-haspopup', 'menu');
    trigger.setAttribute('aria-expanded', 'false');
    trigger.classList.remove('theia-mod-active');
    trigger.classList.add('theia-mod-selected');
    trigger.classList.toggle('theia-mobile-transcript-tab-icon-select-chat', displaySpec.id === 'messages');
    trigger.dataset.surfaceActive = 'true';
    trigger.setAttribute('aria-selected', 'true');
    trigger.title = displaySpec.label;
    trigger.setAttribute('aria-label', `${displaySpec.label}, ${menuLabel}`);

    appendExecutionSurfaceTabIcon(trigger, displaySpec.icon, 'theia-mobile-transcript-tab-icon-select-symbol');
    const triggerLabel = document.createElement('span');
    triggerLabel.className = 'theia-mobile-transcript-tab-icon-select-label';
    triggerLabel.textContent = displaySpec.label;
    triggerLabel.setAttribute('aria-hidden', 'true');
    const chevron = document.createElement('span');
    chevron.className = 'theia-mobile-transcript-tab-icon-select-chevron theia-mobile-transcript-tab-icon-select-double-chevron codicon codicon-chevron-down';
    chevron.setAttribute('aria-hidden', 'true');
    const chevronIcon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    chevronIcon.setAttribute('viewBox', '0 0 16 16');
    chevronIcon.setAttribute('focusable', 'false');
    // Both glyphs are drawn; CSS picks the panel one only while the desktop layout
    // applies, so crossing the mobile breakpoint swaps it back without a rebuild.
    const chevronPath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    chevronPath.setAttribute('class', 'qaap-glyph-view-menu');
    chevronPath.setAttribute('d', VIEW_MENU_GLYPH_PATH);
    const panelPath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    panelPath.setAttribute('class', 'qaap-glyph-right-panel');
    panelPath.setAttribute('d', QAAP_WORK_HUB_RIGHT_PANEL_GLYPH_PATH);
    chevronIcon.append(chevronPath, panelPath);
    chevron.append(chevronIcon);
    trigger.append(triggerLabel, chevron);
    trigger.addEventListener('click', event => {
        event.stopPropagation();
        // Desktop Work Hub: the chevron toggles the docked right panel instead of the menu.
        const auxPanel = ctx.claimWorkHubAuxPanel();
        if (auxPanel) {
            ctx.closeExecutionTabOverflowMenu();
            auxPanel.toggle();
            trigger.setAttribute('aria-expanded', String(auxPanel.isOpen));
            return;
        }
        if (ctx.host.executionTabOverflowMenu?.classList.contains('theia-mod-open')) {
            ctx.closeExecutionTabOverflowMenu();
            return;
        }
        syncMobileAuxSheetMenuOptions(ctx, menu, trigger);
        ctx.openExecutionTabOverflowMenu(trigger, menu);
    });

    // Chat is the persistent surface underneath this picker. Only secondary
    // execution views belong in the menu; selecting one opens the full-screen
    // execution sidebar without replacing the conversation.
    const viewsPanel = createMobileAuxMenuPanels(ctx, menu, trigger);
    for (const spec of menuOptions) {
        const item = document.createElement('button');
        item.type = 'button';
        item.className = 'theia-mobile-transcript-tab-icon-select-option';
        item.dataset.tab = spec.id;
        item.setAttribute('role', 'menuitem');
        item.classList.toggle('theia-mod-active', spec.id === activeTab);
        item.title = spec.label;
        item.setAttribute('aria-label', spec.label);
        appendExecutionSurfaceTabIcon(item, spec.icon, '');
        const itemLabel = document.createElement('span');
        itemLabel.className = 'theia-mobile-transcript-tab-icon-select-option-label';
        itemLabel.textContent = spec.label;
        item.append(itemLabel);
        item.addEventListener('click', event => {
            event.stopPropagation();
            ctx.closeExecutionTabOverflowMenu();
            onSelect(spec.id);
        });
        viewsPanel.append(item);
    }
    syncMobileAuxSheetMenuOptions(ctx, menu, trigger);

    wrap.append(trigger, menu);
    const auxPanel = applyWorkHubAuxPanelTriggerChrome(ctx, trigger);
    if (auxPanel) {
        // A rebuilt header means a task (re)opened: let the panel bring its view back.
        // Only the Work Hub on screen drives it, never a hidden twin.
        ctx.scheduleExecutionSurfaceFrame(() => {
            if (ctx.isRenderedOnScreen()) {
                ctx.claimWorkHubAuxPanel();
                auxPanel.syncWithOpenTask();
            }
        });
    }
    return wrap;
}

/** Set on the slider while the plugins panel is the visible one; CSS slides the track to show it. */
const MOBILE_AUX_PLUGINS_PANEL_CLASS = 'theia-mod-plugins-panel';

/** The latest plugin listing requested per menu. A listing that resolves after a newer one is dropped. */
const mobileAuxPluginsRequests = new WeakMap<HTMLElement, number>();

/**
 * Builds the menu's sliding panels once: the views panel (its "Plugins ›" header sits above every view option) and the
 * plugins panel (a "‹ Views" header, the plugin rows, and the empty state). Returns the views panel, which receives the
 * view options.
 */
function createMobileAuxMenuPanels(ctx: MobileProjectsExecutionSurfaceTabsUiContext, menu: HTMLElement, trigger: HTMLButtonElement): HTMLElement {
    const clip = document.createElement('div');
    clip.className = 'theia-mobile-aux-menu-clip';
    const track = document.createElement('div');
    track.className = 'theia-mobile-aux-menu-track';

    const views = document.createElement('div');
    views.className = 'theia-mobile-aux-menu-views';
    views.setAttribute('role', 'group');
    views.setAttribute('aria-label', nls.localize('qaap/mobileProjects/viewsGroup', 'Views'));
    const header = document.createElement('div');
    header.className = 'theia-mobile-aux-menu-header';
    header.hidden = true;
    const viewsTitle = document.createElement('span');
    viewsTitle.className = 'theia-mobile-aux-menu-header-title';
    viewsTitle.textContent = nls.localize('qaap/mobileProjects/viewsTitle', 'Views');
    const pluginsLabel = nls.localize('qaap/workHubAuxPanel/launcherPlugins', 'Plugins');
    const pluginsToggle = document.createElement('button');
    pluginsToggle.type = 'button';
    pluginsToggle.className = 'theia-mobile-aux-menu-plugins-toggle';
    pluginsToggle.setAttribute('aria-label', pluginsLabel);
    pluginsToggle.setAttribute('aria-expanded', 'false');
    const pluginsToggleText = document.createElement('span');
    pluginsToggleText.textContent = pluginsLabel;
    const pluginsToggleChevron = document.createElement('span');
    pluginsToggleChevron.setAttribute('aria-hidden', 'true');
    pluginsToggleChevron.textContent = '›';
    pluginsToggle.append(pluginsToggleText, pluginsToggleChevron);
    pluginsToggle.addEventListener('click', event => {
        event.stopPropagation();
        setMobileAuxPluginsPanelOpen(menu, true);
        menu.querySelector<HTMLElement>('.theia-mobile-aux-menu-back')?.focus({ preventScroll: true });
    });
    header.append(viewsTitle, pluginsToggle);
    views.append(header);

    const plugins = document.createElement('div');
    plugins.className = 'theia-mobile-aux-menu-plugins';
    plugins.setAttribute('role', 'group');
    plugins.setAttribute('aria-label', pluginsLabel);
    const pluginsHead = document.createElement('div');
    pluginsHead.className = 'theia-mobile-aux-menu-plugins-head';
    const back = document.createElement('button');
    back.type = 'button';
    back.className = 'theia-mobile-aux-menu-back';
    back.setAttribute('aria-label', nls.localize('qaap/mobileProjects/viewsBackLabel', 'Back to views'));
    back.append(createMobileAuxCodicon('codicon-chevron-left'));
    const backText = document.createElement('span');
    backText.textContent = nls.localize('qaap/mobileProjects/viewsBack', 'Views');
    back.append(backText);
    back.addEventListener('click', event => {
        event.stopPropagation();
        setMobileAuxPluginsPanelOpen(menu, false);
        pluginsToggle.focus({ preventScroll: true });
    });
    const seeAll = document.createElement('button');
    seeAll.type = 'button';
    seeAll.className = 'theia-mobile-aux-menu-link';
    seeAll.setAttribute('aria-label', nls.localize('qaap/workHubAuxPanel/pluginsSeeAll', 'See all plugins'));
    seeAll.textContent = nls.localize('qaap/mobileProjects/pluginsSeeAllShort', 'See all');
    seeAll.addEventListener('click', event => {
        event.stopPropagation();
        openMobileAuxPluginsMarketplace(ctx);
    });
    pluginsHead.append(back, seeAll);
    const list = document.createElement('div');
    list.className = 'theia-mobile-aux-menu-plugins-list';
    plugins.append(pluginsHead, list);
    // Closed panels are inert so Tab and screen readers skip them while they are off-screen.
    plugins.toggleAttribute('inert', true);
    plugins.setAttribute('aria-hidden', 'true');

    track.append(views, plugins);
    clip.append(track);
    menu.append(clip);
    return views;
}

/** The panel that holds the view options. */
function mobileAuxViewsPanel(menu: HTMLElement): HTMLElement {
    return menu.querySelector<HTMLElement>('.theia-mobile-aux-menu-views') ?? menu;
}

/** Slides the menu to the plugins panel (`open`) or back to the views panel, and keeps the ARIA state in step. */
function setMobileAuxPluginsPanelOpen(menu: HTMLElement, open: boolean): void {
    menu.querySelector<HTMLElement>('.theia-mobile-aux-menu-track')?.classList.toggle(MOBILE_AUX_PLUGINS_PANEL_CLASS, open);
    const views = menu.querySelector<HTMLElement>('.theia-mobile-aux-menu-views');
    views?.toggleAttribute('inert', open);
    views?.setAttribute('aria-hidden', String(open));
    const plugins = menu.querySelector<HTMLElement>('.theia-mobile-aux-menu-plugins');
    plugins?.toggleAttribute('inert', !open);
    plugins?.setAttribute('aria-hidden', String(!open));
    menu.querySelector<HTMLElement>('.theia-mobile-aux-menu-plugins-toggle')?.setAttribute('aria-expanded', String(open));
}

/** The "Plugins ›" header shows whenever the plugin marketplace is on, so the empty state stays reachable. */
function setMobileAuxPluginsHeaderVisible(menu: HTMLElement, visible: boolean): void {
    const header = menu.querySelector<HTMLElement>('.theia-mobile-aux-menu-header');
    if (header) {
        header.hidden = !visible;
    }
}

/**
 * Keeps the mobile "Side chat" entry in sync inside the header views dropdown.
 * Shown on the narrow viewport only (desktop uses the docked right panel); disabled while no real
 * conversation is open.
 */
function syncMobileAuxSheetMenuOptions(
    ctx: MobileProjectsExecutionSurfaceTabsUiContext,
    menu: HTMLElement,
    trigger: HTMLButtonElement,
): void {
    // A rebuilt menu always starts on the views panel, with no plugin listing from the last open.
    mobileAuxPluginsRequests.set(menu, (mobileAuxPluginsRequests.get(menu) ?? 0) + 1);
    setMobileAuxPluginsPanelOpen(menu, false);
    setMobileAuxPluginsHeaderVisible(menu, false);
    menu.querySelector('.theia-mobile-aux-menu-plugins-list')?.replaceChildren();
    for (const existing of Array.from(menu.querySelectorAll<HTMLElement>('.theia-mobile-transcript-tab-icon-select-option[data-aux-tab]'))) {
        existing.remove();
    }
    if (!matchesMobileNarrowViewport() || peekPreferDesktopIde() || ctx.resolveWorkHubAuxPanel()) {
        return;
    }
    const views = mobileAuxViewsPanel(menu);
    const conversationOpen = ctx.hasOpenConversationForMobileAuxSheet();
    for (const spec of MOBILE_WORK_HUB_AUX_SHEET_TABS) {
        if (spec.id === 'pull-request') {
            // Opened from a pull request (the composer's pill, a chip of the transcript, the list), never as an empty view.
            continue;
        }
        const item = document.createElement('button');
        const label = spec.label();
        item.type = 'button';
        item.className = 'theia-mobile-transcript-tab-icon-select-option';
        item.dataset.auxTab = spec.id;
        item.setAttribute('role', 'menuitem');
        item.title = label;
        item.setAttribute('aria-label', label);
        item.disabled = !conversationOpen;
        if (!conversationOpen) {
            item.setAttribute('aria-disabled', 'true');
        }
        appendExecutionSurfaceTabIcon(item, spec.icon, '');
        const itemLabel = document.createElement('span');
        itemLabel.className = 'theia-mobile-transcript-tab-icon-select-option-label';
        itemLabel.textContent = label;
        item.append(itemLabel);
        item.addEventListener('click', event => {
            event.stopPropagation();
            if (item.disabled || !ctx.hasOpenConversationForMobileAuxSheet()) {
                return;
            }
            ctx.closeExecutionTabOverflowMenu();
            // Taps do not focus buttons everywhere (iOS Safari): focus the views trigger first so closing the sheet returns focus here.
            trigger.focus({ preventScroll: true });
            ctx.openMobileAuxSheet(spec.id);
        });
        views.append(item);
    }
    if (isQaapPluginsMarketplaceEnabled()) {
        setMobileAuxPluginsHeaderVisible(menu, true);
        refreshMobileAuxPluginsPanel(ctx, menu, trigger);
    }
}

/**
 * Lists the enabled plugin apps for the plugins panel. The panel is rebuilt when the listing resolves, so the rows
 * appear even though the menu opened first. A listing that fails reads as no apps.
 */
function refreshMobileAuxPluginsPanel(ctx: MobileProjectsExecutionSurfaceTabsUiContext, menu: HTMLElement, trigger: HTMLButtonElement): void {
    const request = mobileAuxPluginsRequests.get(menu);
    void listQaapWorkHubPluginApps(ctx.resolveMobileAuxPluginsHost()).then(apps => {
        if (mobileAuxPluginsRequests.get(menu) !== request) {
            return;
        }
        renderMobileAuxPluginsPanel(ctx, menu, trigger, apps);
    });
}

function renderMobileAuxPluginsPanel(
    ctx: MobileProjectsExecutionSurfaceTabsUiContext,
    menu: HTMLElement,
    trigger: HTMLButtonElement,
    apps: readonly QaapWorkHubPluginApp[],
): void {
    const list = menu.querySelector<HTMLElement>('.theia-mobile-aux-menu-plugins-list');
    if (!list) {
        return;
    }
    list.replaceChildren();
    if (apps.length === 0) {
        list.append(createMobileAuxPluginsEmptyState(ctx));
        return;
    }
    for (const app of apps) {
        list.append(createMobileAuxPluginRow(ctx, trigger, app));
    }
}

/** One enabled plugin app. Tapping it opens the app full-screen in the mobile sheet and closes the menu. */
function createMobileAuxPluginRow(ctx: MobileProjectsExecutionSurfaceTabsUiContext, trigger: HTMLButtonElement, app: QaapWorkHubPluginApp): HTMLButtonElement {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'theia-mobile-transcript-tab-icon-select-option theia-mobile-aux-plugin-row';
    row.dataset.pluginKey = app.key;
    row.setAttribute('role', 'menuitem');
    row.title = app.title;
    row.setAttribute('aria-label', app.title);
    row.append(createQaapWorkHubPluginIcon(app.plugin.iconUrl, true));
    const itemLabel = document.createElement('span');
    itemLabel.className = 'theia-mobile-transcript-tab-icon-select-option-label';
    itemLabel.textContent = app.title;
    row.append(itemLabel);
    row.addEventListener('click', event => {
        event.stopPropagation();
        ctx.closeExecutionTabOverflowMenu();
        // Taps do not focus buttons everywhere (iOS Safari): focus the views trigger so closing the sheet returns focus here.
        trigger.focus({ preventScroll: true });
        ctx.openMobileAuxSheet(mobileAuxPluginTab(app.key));
    });
    return row;
}

function createMobileAuxPluginsEmptyState(ctx: MobileProjectsExecutionSurfaceTabsUiContext): HTMLElement {
    const empty = document.createElement('div');
    empty.className = 'theia-mobile-aux-plugins-empty';
    const text = document.createElement('p');
    text.className = 'theia-mobile-aux-plugins-empty-text';
    text.textContent = nls.localize('qaap/workHubAuxPanel/pluginsNoneInstalled', 'No plugins installed');
    const seeAll = document.createElement('button');
    seeAll.type = 'button';
    seeAll.className = 'theia-mobile-aux-menu-link';
    seeAll.textContent = nls.localize('qaap/workHubAuxPanel/pluginsSeeAll', 'See all plugins');
    seeAll.addEventListener('click', event => {
        event.stopPropagation();
        openMobileAuxPluginsMarketplace(ctx);
    });
    empty.append(text, seeAll);
    return empty;
}

function openMobileAuxPluginsMarketplace(ctx: MobileProjectsExecutionSurfaceTabsUiContext): void {
    ctx.closeExecutionTabOverflowMenu();
    getQaapPluginsMarketplaceEntry()?.open('browse');
}

function createMobileAuxCodicon(codicon: string, extraClass = ''): HTMLElement {
    const icon = document.createElement('span');
    icon.className = `codicon ${codicon} ${extraClass}`.trim();
    icon.setAttribute('aria-hidden', 'true');
    return icon;
}

/**
 * Shows the mobile sheet's plugin app as the current view on a view switcher trigger, and restores the trigger's
 * own view when the sheet closes or switches to another tab (`plugin` is `undefined`).
 */
export function syncMobileAuxSheetTriggerExtracted(
    ctx: MobileProjectsExecutionSurfaceTabsUiContext,
    trigger: HTMLButtonElement,
    plugin: QaapWorkHubPluginApp | undefined,
): void {
    const menuLabel = nls.localize('qaap/mobileProjects/tabOverflow', 'Change view');
    const triggerLabel = trigger.querySelector<HTMLElement>('.theia-mobile-transcript-tab-icon-select-label');
    const symbol = trigger.querySelector<HTMLElement>('.theia-mobile-transcript-tab-icon-select-symbol');
    if (plugin) {
        // `data-tab` keeps the underlying view, so closing the sheet can restore it.
        trigger.dataset.auxPlugin = plugin.key;
        const icon = document.createElement('span');
        icon.className = 'theia-mobile-transcript-tab-icon-select-symbol';
        icon.append(createQaapWorkHubPluginIcon(plugin.plugin.iconUrl, true));
        if (symbol) {
            symbol.replaceWith(icon);
        } else {
            trigger.prepend(icon);
        }
        if (triggerLabel) {
            triggerLabel.textContent = plugin.title;
        }
        trigger.title = plugin.title;
        trigger.setAttribute('aria-label', `${plugin.title}, ${menuLabel}`);
        return;
    }
    if (!trigger.dataset.auxPlugin) {
        return;
    }
    delete trigger.dataset.auxPlugin;
    const tabId = trigger.dataset.tab;
    const spec = ctx.executionSurfaceTabSpecs().find(entry => entry.id === tabId)
        ?? (tabId === 'messages'
            ? { id: 'messages' as TranscriptTab, label: nls.localize('qaap/mobileProjects/tabChat', 'Chat'), icon: QAAP_MESSAGE_CIRCLE_ICON_CLASS }
            : undefined);
    if (!spec) {
        return;
    }
    if (symbol) {
        symbol.replaceWith(createExecutionSurfaceIconElement(spec.icon, 'theia-mobile-transcript-tab-icon-select-symbol'));
    }
    if (triggerLabel) {
        triggerLabel.textContent = spec.label;
    }
    trigger.title = spec.label;
    trigger.setAttribute('aria-label', `${spec.label}, ${menuLabel}`);
}

export function resolveExecutionTabOverflowMenuPortalExtracted(ctx: MobileProjectsExecutionSurfaceTabsUiContext, anchor: HTMLElement): HTMLElement {
    // Secondary surfaces are mounted as full-screen drawers above the persistent
    // Chat root. Keep their menus inside the drawer's stacking context; otherwise
    // the menu is appended to the underlying Work Hub root and ends up behind the
    // drawer even though it has a floating z-index.
    const sidebar = anchor.closest('.theia-mobile-execution-surface-sidebar');
    if (sidebar instanceof HTMLElement) {
        return sidebar;
    }
    const transcriptRoot = anchor.closest('.theia-mobile-agent-transcript-root');
    if (transcriptRoot instanceof HTMLElement) {
        return transcriptRoot;
    }
    return ctx.host.root;
}

export function openExecutionTabOverflowMenuExtracted(ctx: MobileProjectsExecutionSurfaceTabsUiContext, anchor: HTMLButtonElement, menu: HTMLElement): void {
    ctx.closeExecutionTabOverflowMenu();
    ctx.host.cardMenuUi.closeCardMenu();
    ctx.host.executionTabOverflowAnchor = anchor;
    ctx.host.executionTabOverflowMenu = menu;
    anchor.setAttribute('aria-expanded', 'true');
    menu.hidden = false;
    menu.classList.add('theia-mod-open', 'theia-mod-floating');
    ctx.resolveExecutionTabOverflowMenuPortal(anchor).append(menu);
    // Every tab/agent select menu shares this path: a tall list scrolls and fades on the hidden edges.
    const edgeFades = attachQaapScrollEdgeFades(menu);
    ctx.scheduleExecutionSurfaceFrame(() => {
        if (ctx.host.executionTabOverflowMenu === menu && ctx.host.executionTabOverflowAnchor === anchor) {
            ctx.positionExecutionTabOverflowMenu(menu, anchor);
        }
    });
    const onDismiss = (event: Event): void => {
        const target = event.target;
        if (target instanceof Node && (menu.contains(target) || anchor.contains(target))) {
            return;
        }
        ctx.closeExecutionTabOverflowMenu();
    };
    const onReposition = (): void => {
        if (ctx.host.executionTabOverflowMenu === menu && ctx.host.executionTabOverflowAnchor === anchor) {
            ctx.positionExecutionTabOverflowMenu(menu, anchor);
        }
    };
    window.setTimeout(() => {
        window.addEventListener('pointerdown', onDismiss, true);
    }, 0);
    window.addEventListener('resize', onReposition);
    ctx.host.scroll.addEventListener('scroll', onReposition, { passive: true });
    ctx.host.executionTabOverflowDispose = Disposable.create(() => {
        window.removeEventListener('pointerdown', onDismiss, true);
        window.removeEventListener('resize', onReposition);
        ctx.host.scroll.removeEventListener('scroll', onReposition);
        edgeFades.dispose();
    });
}

export function executionTabOverflowMenuMinTopExtracted(ctx: MobileProjectsExecutionSurfaceTabsUiContext, anchor: HTMLElement): number {
    const gap = 6;
    const titleRow = anchor.closest('.theia-mobile-transcript-tabs')
        ?.closest('.theia-mobile-projects-title-row, .theia-mobile-agent-log-title-row');
    if (titleRow) {
        return titleRow.getBoundingClientRect().bottom + gap;
    }
    const header = anchor.closest('.theia-mobile-agent-log-header, .theia-mobile-projects-header');
    if (header) {
        return header.getBoundingClientRect().bottom + gap;
    }
    return anchor.getBoundingClientRect().bottom + gap;
}
