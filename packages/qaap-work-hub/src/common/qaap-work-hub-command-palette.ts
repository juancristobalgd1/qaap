// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { Command } from '@theia/core/lib/common/command';
import {
    QAAP_WORK_HUB_AI_FEATURES_COMMAND,
    QAAP_WORK_HUB_COLOR_THEME_COMMAND,
} from '@theia/qaap-shared-core/lib/common/mobile-work-hub-catalog';
import { QAAP_OPEN_BILLING_COMMAND_ID } from '@theia/qaap-adapters/lib/common/qaap-plan-limit';

/** Opens the Work Hub Settings sheet (preferences embedded overlay). */
export const QAAP_WORK_HUB_OPEN_SETTINGS_COMMAND = 'qaap.workHub.openSettings';

/** Opens the Work Hub Billing sheet. */
export const QAAP_WORK_HUB_OPEN_BILLING_COMMAND = QAAP_OPEN_BILLING_COMMAND_ID;

/** Starts a new agent / empty chat on the Work Hub surface. */
export const QAAP_WORK_HUB_NEW_AGENT_COMMAND = 'qaap.workHub.newAgent';

/** Opens the Work Hub search quick-pick. */
export const QAAP_WORK_HUB_SEARCH_COMMAND = 'qaap.workHub.search';

/** Opens the Work Hub search dialog with the Commands tab active (the Work Hub command palette). */
export const QAAP_WORK_HUB_OPEN_COMMAND_SEARCH_COMMAND = 'qaap.workHub.openCommandSearch';

/** Opens the Work Hub add/open repository dialog. */
export const QAAP_WORK_HUB_OPEN_REPOSITORY_COMMAND = 'qaap.workHub.openRepository';

/**
 * Shared (non-`qaap.*`) command ids that remain useful on the Work Hub surface.
 * Handlers for AI Features / Preferences are remapped to sheets
 * while the user is on Work Hub (see `qaap-work-hub-surface-redirects.ts`); Color Theme opens Settings > Appearance.
 */
export const WORK_HUB_COMMAND_PALETTE_SHARED_IDS: ReadonlySet<string> = new Set([
    QAAP_WORK_HUB_COLOR_THEME_COMMAND,
    QAAP_WORK_HUB_AI_FEATURES_COMMAND,
    'preferences:open',
    'clear.command.history',
    'theia.mobile.onboarding.replay',
]);

/**
 * Labeled `qaap.*` commands that need args, target IDE chrome, or open the wrong
 * surface — hide from the Work Hub palette so picks do not fail or flash the IDE.
 */
export const WORK_HUB_COMMAND_PALETTE_EXCLUDED_QAAP_IDS: ReadonlySet<string> = new Set([
    'qaap.workHub.submitComposerPrompt',
    'qaap.workHub.pickAgentAndSubmitComposerPrompt',
    'qaap.workHub.attachComposerContext',
    'qaap.workHub.attachComposerImages',
    'qaap.mobile.openAgentOnTask',
    'qaap.mobile.ideHeaderView.options',
    'qaap.mobile.ideHeaderView.active',
    'qaap.mobile.ideHeaderView.activate',
    'qaap.chat.maximize',
    'qaap.hub.resumePreview',
    'qaap.element-inspector.copySelector',
    'qaap.element-inspector.askAgent',
    'qaap.element-inspector.generateVariant',
    'qaap.pickElement',
    'qaap.ai.captureMissionSnapshot',
]);

/** True when the command should appear in the Work Hub command palette. */
export function isWorkHubCommandPaletteCommand(command: Command, options?: { readonly mobile?: boolean }): boolean {
    const id = command.id;
    if (options?.mobile && id === 'qaap.mobile.openDesktopIde') {
        return false;
    }
    if (WORK_HUB_COMMAND_PALETTE_SHARED_IDS.has(id)) {
        return true;
    }
    if (!id.startsWith('qaap.')) {
        return false;
    }
    return !WORK_HUB_COMMAND_PALETTE_EXCLUDED_QAAP_IDS.has(id);
}

/** Opens the Work Hub search dialog on its Chats tab (the sessions sidebar's Search button). */
export const QAAP_WORK_HUB_SEARCH_CHATS_COMMAND = 'qaap.workHub.searchChats';

/** Opens Automations (scheduled agent tasks) in the Work Hub's center column. */
export const QAAP_WORK_HUB_OPEN_AUTOMATIONS_COMMAND = 'qaap.workHub.openAutomations';

/** Opens GitHub Issues in the Work Hub's center column. */
export const QAAP_WORK_HUB_OPEN_ISSUES_COMMAND = 'qaap.workHub.openIssues';

/** Shows or hides the Work Hub sessions sidebar (the left one), on every Work Hub layout. */
export const QAAP_WORK_HUB_TOGGLE_SIDEBAR_COMMAND = 'qaap.workHub.toggleSidebar';

/** Opens or closes the desktop right (views) panel. */
export const QAAP_WORK_HUB_TOGGLE_VIEWS_PANEL_COMMAND = 'qaap.workHub.toggleViewsPanel';

/** Conversation tab strip of the Work Hub header. */
export const QAAP_WORK_HUB_NEW_TAB_COMMAND = 'qaap.workHub.newTab';
export const QAAP_WORK_HUB_CLOSE_TAB_COMMAND = 'qaap.workHub.closeTab';
export const QAAP_WORK_HUB_REOPEN_CLOSED_TAB_COMMAND = 'qaap.workHub.reopenClosedTab';
export const QAAP_WORK_HUB_NEXT_TAB_COMMAND = 'qaap.workHub.nextTab';
export const QAAP_WORK_HUB_PREVIOUS_TAB_COMMAND = 'qaap.workHub.previousTab';

/**
 * The Work Hub search dialog's Commands tab: only these, in this order (each shown when visible), with its
 * keybinding on the right. IDE and editor commands live in the IDE's own palette.
 */
export const QAAP_WORK_HUB_UNIFIED_PALETTE_COMMAND_IDS: readonly string[] = [
    QAAP_WORK_HUB_NEW_AGENT_COMMAND,
    QAAP_WORK_HUB_SEARCH_CHATS_COMMAND,
    QAAP_WORK_HUB_OPEN_AUTOMATIONS_COMMAND,
    QAAP_WORK_HUB_OPEN_ISSUES_COMMAND,
    QAAP_WORK_HUB_NEW_TAB_COMMAND,
    QAAP_WORK_HUB_CLOSE_TAB_COMMAND,
    QAAP_WORK_HUB_REOPEN_CLOSED_TAB_COMMAND,
    QAAP_WORK_HUB_NEXT_TAB_COMMAND,
    QAAP_WORK_HUB_PREVIOUS_TAB_COMMAND,
    QAAP_WORK_HUB_TOGGLE_SIDEBAR_COMMAND,
    QAAP_WORK_HUB_TOGGLE_VIEWS_PANEL_COMMAND,
    'qaap.projectSwitcher.open',
    QAAP_WORK_HUB_OPEN_REPOSITORY_COMMAND,
    'qaap.mobile.openDesktopIde',
    QAAP_WORK_HUB_OPEN_SETTINGS_COMMAND,
    QAAP_WORK_HUB_COLOR_THEME_COMMAND,
    QAAP_WORK_HUB_OPEN_BILLING_COMMAND,
    'qaap.auth.signInGithub',
    'qaap.auth.signOut',
];

/** Context of the Work Hub keybindings: the Work Hub surface is on screen (not the classic IDE). */
export const QAAP_WORK_HUB_SURFACE_KEYBINDING_CONTEXT = 'qaapWorkHubSurface';

/**
 * Default Work Hub keybindings, active only on the Work Hub surface: later registrations win in Theia, so on that
 * surface they take over keys the IDE uses for its own commands (new file, close other tabs, …), and the IDE keeps
 * them everywhere else. Cmd+N / T / W are left alone: browsers keep them for their own windows and tabs.
 */
export const QAAP_WORK_HUB_DEFAULT_KEYBINDINGS: ReadonlyArray<{ readonly command: string; readonly keybinding: string }> = [
    { command: QAAP_WORK_HUB_NEW_AGENT_COMMAND, keybinding: 'ctrlcmd+alt+n' },
    { command: QAAP_WORK_HUB_SEARCH_CHATS_COMMAND, keybinding: 'ctrlcmd+alt+k' },
    { command: QAAP_WORK_HUB_NEW_TAB_COMMAND, keybinding: 'ctrlcmd+alt+t' },
    { command: QAAP_WORK_HUB_CLOSE_TAB_COMMAND, keybinding: 'ctrlcmd+alt+w' },
    { command: QAAP_WORK_HUB_REOPEN_CLOSED_TAB_COMMAND, keybinding: 'ctrlcmd+alt+shift+t' },
    { command: QAAP_WORK_HUB_NEXT_TAB_COMMAND, keybinding: 'ctrlcmd+alt+]' },
    { command: QAAP_WORK_HUB_PREVIOUS_TAB_COMMAND, keybinding: 'ctrlcmd+alt+[' },
    { command: QAAP_WORK_HUB_TOGGLE_SIDEBAR_COMMAND, keybinding: 'ctrlcmd+b' },
    { command: QAAP_WORK_HUB_TOGGLE_VIEWS_PANEL_COMMAND, keybinding: 'ctrlcmd+alt+b' },
    { command: 'qaap.projectSwitcher.open', keybinding: 'ctrlcmd+alt+p' },
    { command: QAAP_WORK_HUB_OPEN_REPOSITORY_COMMAND, keybinding: 'ctrlcmd+alt+o' },
    { command: 'qaap.mobile.openDesktopIde', keybinding: 'ctrlcmd+alt+g' },
    { command: QAAP_WORK_HUB_OPEN_SETTINGS_COMMAND, keybinding: 'ctrlcmd+,' },
];
