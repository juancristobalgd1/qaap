// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { CommandRegistry, nls } from '@theia/core/lib/common';
import type { MobileViewToggleId } from '@theia/qaap-shared-core/lib/common/qaap-mobile-work-surface-preference';
import { CommonCommands } from '@theia/core/lib/browser/common-commands';
import type { WorkHubCatalogAction, WorkHubCatalogItem, WorkHubCatalogSection } from '@theia/qaap-shared-core/lib/common/mobile-work-hub-catalog';
import { bindCatalogCardTapFeedback } from './qaap-catalog-card-tap-feedback';
import { QAAP_MESSAGE_CIRCLE_ICON_CLASS } from '@theia/qaap-shared-core/lib/common/qaap-scm-changes-icon';
import { createSegmentedField, type QaapSegmentedFieldController } from '@theia/qaap-shared-core/lib/browser/qaap-mobile-form-ui';

export const QAAP_AUTH_SIGN_IN_GITHUB_COMMAND = 'qaap.auth.signInGithub';
export const QAAP_AUTH_SIGN_OUT_COMMAND = 'qaap.auth.signOut';
export const QAAP_WORK_HUB_OVERVIEW_COMMAND = 'qaap.workHub.showOverview';
export const QAAP_MOBILE_OPEN_DESKTOP_IDE_COMMAND = 'qaap.mobile.openDesktopIde';

const WORKBENCH_SHOW_COMMANDS = 'workbench.action.showCommands';
const WORKBENCH_OPEN_EXTENSIONS = 'workbench.view.extensions';
const WORKBENCH_OPEN_KEYBINDINGS = 'workbench.action.openGlobalKeybindings';

export interface QaapAccountMenuEntry {
    kind: 'action' | 'separator';
    label?: string;
    commandId?: string;
    iconClass?: string;
    args?: unknown[];
    activeMark?: boolean;
    run?: () => void | Promise<void>;
}

export interface QaapAccountMenuViewToggleOptions {
    readonly activeId: MobileViewToggleId;
    readonly onSelect: (id: MobileViewToggleId) => void;
    /** Optional handler when the already-active surface segment is clicked again (e.g. return to Agents home). */
    readonly onReselect?: (id: MobileViewToggleId) => void;
}

/** Shared IDE/Agents selector used by desktop navigation surfaces. */
export function createQaapViewModeSwitch(
    options: QaapAccountMenuViewToggleOptions,
): QaapSegmentedFieldController<MobileViewToggleId> {
    const field = createSegmentedField<MobileViewToggleId>({
        segments: [
            {
                id: 'editor',
                label: nls.localize('qaap/mobileBottomBar/ide', 'IDE'),
                title: nls.localize('qaap/workbench/viewModeIdeTooltip', 'Open the IDE (editor, terminal, files)'),
                iconClass: 'codicon-code',
            },
            {
                id: 'agent',
                label: nls.localize('qaap/mobileBottomBar/ade', 'ADE'),
                title: nls.localize('qaap/workbench/viewModeAdeTooltip', 'ADE — Agentic Development Environment (agents and tasks)'),
                iconClass: QAAP_MESSAGE_CIRCLE_ICON_CLASS,
            },
        ],
        value: options.activeId,
        iconOnly: true,
        // Desktop shows the labels; mobile and narrow containers hide them via CSS.
        showLabels: true,
        onChange: options.onSelect,
        onReselect: options.onReselect,
    });
    field.root.classList.add('theia-mod-header-surface');
    return field;
}

export interface QaapAccountMenuGettingStartedOptions {
    readonly section: WorkHubCatalogSection;
    readonly onCatalogAction: (action: WorkHubCatalogAction) => void;
}

export interface QaapAccountMenuOpenOptions {
    /** Prefer opening above the anchor (e.g. sessions sidebar footer). */
    readonly placement?: 'below' | 'above';
    /** Gap in px between menu and anchor (default 4 above, 8 below). */
    readonly anchorGap?: number;
    /** Invoked when the user picks a menu item or catalog card (before dismiss). */
    readonly onMenuAction?: () => void;
}

let activeMenu: HTMLElement | undefined;
let activeDismiss: (() => void) | undefined;
let activeAnchor: HTMLElement | undefined;

export const QAAP_MOBILE_IDE_HEADER_VIEW_ACTIVATE = 'qaap.mobile.ideHeaderView.activate';

export interface QaapAccountMenuEntriesOptions {
    /**
     * Work Hub surface marker: omit Settings / Extensions / Keybindings from the avatar menu.
     * Settings stays available via Getting started / Command Palette sheets.
     */
    readonly workHub?: boolean;
    /** Work Hub: open the Billing sheet. */
    readonly openBilling?: () => void | Promise<void>;
    /**
     * Work Hub: open the Work Hub Settings sheet (App + Account, including Usage). Without it the hub menu has no
     * Settings row: the IDE preferences command would open behind the hub.
     */
    readonly openSettings?: () => void | Promise<void>;
    /** Work Hub: open the Usage dialog (cost, tokens, providers), otherwise only the sidebar's chart icon. */
    readonly openUsage?: () => void | Promise<void>;
    /**
     * Work Hub: open the Work Hub search dialog on its Commands tab. When set, the Command Palette entry
     * runs this instead of the IDE quick-command palette (which is not the product palette on the hub).
     */
    readonly openCommandSearch?: () => void | Promise<void>;
    /** Active billing plan id (`starter` / `pro`) for the Billing menu label. */
    readonly currentPlanId?: string;
}

/** Last known plan from Billing sheet / checkout return — used when menu opens without a fresh fetch. */
let cachedAccountBillingPlanId: string | undefined;

export function rememberQaapAccountBillingPlanId(planId: string | undefined): void {
    cachedAccountBillingPlanId = planId?.trim() || undefined;
}

function billingPlanMenuLabel(planId: string | undefined): string {
    const id = (planId || '').toLowerCase();
    if (id === 'pro') {
        return nls.localize('qaap/accountMenu/billingPro', 'Billing · Pro');
    }
    if (id === 'starter') {
        return nls.localize('qaap/accountMenu/billingStarter', 'Billing · Starter');
    }
    return nls.localize('qaap/accountMenu/billing', 'Billing');
}

function settingsMenuEntry(): QaapAccountMenuEntry {
    return {
        kind: 'action',
        label: nls.localize('qaap/accountMenu/settings', 'Settings'),
        iconClass: 'codicon-settings-gear',
        commandId: CommonCommands.OPEN_PREFERENCES.id,
    };
}

function billingMenuEntry(options?: QaapAccountMenuEntriesOptions): QaapAccountMenuEntry | undefined {
    if (!options?.openBilling) {
        return undefined;
    }
    return {
        kind: 'action',
        label: billingPlanMenuLabel(options.currentPlanId ?? cachedAccountBillingPlanId),
        iconClass: 'codicon-credit-card',
        run: () => options.openBilling?.(),
    };
}

export function buildQaapAccountMenuEntries(
    signedIn: boolean = true,
    options?: QaapAccountMenuEntriesOptions,
): QaapAccountMenuEntry[] {
    const workHub = !!options?.workHub || !!options?.openBilling;
    const billing = billingMenuEntry(options);
    // Extensions / Keybindings open IDE views behind the hub.
    const ideWorkbenchLinks: QaapAccountMenuEntry[] = workHub ? [] : [
        {
            kind: 'action',
            label: nls.localize('qaap/accountMenu/extensions', 'Extensions'),
            iconClass: 'codicon-extensions',
            commandId: WORKBENCH_OPEN_EXTENSIONS,
        },
        {
            kind: 'action',
            label: nls.localize('qaap/accountMenu/keybindings', 'Keyboard Shortcuts'),
            iconClass: 'codicon-keyboard',
            commandId: WORKBENCH_OPEN_KEYBINDINGS,
        },
    ];
    const settings: QaapAccountMenuEntry[] = !workHub
        ? [settingsMenuEntry()]
        : options?.openSettings
            ? [{
                kind: 'action',
                label: nls.localize('qaap/accountMenu/settings', 'Settings'),
                iconClass: 'codicon-settings-gear',
                run: () => options.openSettings?.(),
            }]
            : [];
    const usage: QaapAccountMenuEntry[] = workHub && options?.openUsage
        ? [{
            kind: 'action',
            label: nls.localizeByDefault('Usage'),
            iconClass: 'codicon-graph',
            run: () => options.openUsage?.(),
        }]
        : [];
    if (!signedIn) {
        return [
            {
                kind: 'action',
                label: nls.localize('qaap/accountMenu/signInGithub', 'Sign in with GitHub'),
                iconClass: 'codicon-github',
                commandId: QAAP_AUTH_SIGN_IN_GITHUB_COMMAND,
            },
            { kind: 'separator' },
            ...(billing ? [billing] : []),
            ...settings,
        ];
    }
    return [
        {
            kind: 'action',
            label: nls.localize('qaap/accountMenu/commandPalette', 'Command Palette…'),
            iconClass: 'codicon-terminal-cmd',
            ...(options?.openCommandSearch
                ? { run: () => options.openCommandSearch?.() }
                : { commandId: WORKBENCH_SHOW_COMMANDS }),
        },
        { kind: 'separator' },
        ...(billing ? [billing] : []),
        ...usage,
        ...settings,
        ...ideWorkbenchLinks,
        { kind: 'separator' },
        {
            kind: 'action',
            label: nls.localize('qaap/accountMenu/signOut', 'Sign Out'),
            iconClass: 'codicon-sign-out',
            commandId: QAAP_AUTH_SIGN_OUT_COMMAND,
        },
    ];
}

export function dismissQaapAccountMenu(): void {
    activeDismiss?.();
}

export function isQaapAccountMenuOpen(anchor?: HTMLElement): boolean {
    if (!activeMenu || !activeDismiss) {
        return false;
    }
    if (anchor !== undefined && activeAnchor !== anchor) {
        return false;
    }
    return true;
}

/** Open the account menu, or close it if it is already open for the same anchor. */
export function toggleQaapAccountMenu(
    anchor: HTMLElement,
    commands: CommandRegistry,
    entries: QaapAccountMenuEntry[],
    gettingStarted?: QaapAccountMenuGettingStartedOptions,
    openOptions?: QaapAccountMenuOpenOptions,
): void {
    if (isQaapAccountMenuOpen(anchor)) {
        dismissQaapAccountMenu();
        return;
    }
    openQaapAccountMenu(anchor, commands, entries, gettingStarted, openOptions);
}

export function openQaapAccountMenu(
    anchor: HTMLElement,
    commands: CommandRegistry,
    entries: QaapAccountMenuEntry[],
    gettingStarted?: QaapAccountMenuGettingStartedOptions,
    openOptions?: QaapAccountMenuOpenOptions,
): void {
    if (activeAnchor !== anchor) {
        dismissQaapAccountMenu();
    }

    const panel = document.createElement('div');
    panel.className = 'theia-qaap-account-menu';
    panel.setAttribute('role', 'menu');
    panel.tabIndex = -1;

    if (gettingStarted && gettingStarted.section.items.length > 0) {
        panel.classList.add('theia-mod-with-getting-started');
        panel.appendChild(createAccountMenuGettingStartedBlock(
            gettingStarted.section,
            gettingStarted.onCatalogAction,
            openOptions?.onMenuAction,
        ));
    }

    for (const entry of entries) {
        if (entry.kind === 'separator') {
            continue;
        }
        const commandId = entry.commandId;
        const run = entry.run;
        if ((!commandId && !run) || !entry.label) {
            continue;
        }
        const isQaapAuthCommand = commandId === QAAP_AUTH_SIGN_OUT_COMMAND
            || commandId === QAAP_AUTH_SIGN_IN_GITHUB_COMMAND;
        if (!run && commandId && !isQaapAuthCommand && !commands.getCommand(commandId)) {
            continue;
        }
        if (!run && commandId && !isQaapAuthCommand && !commands.isEnabled(commandId)) {
            continue;
        }
        const item = document.createElement('button');
        item.type = 'button';
        item.className = 'theia-qaap-account-menu-item';
        item.setAttribute('role', 'menuitem');
        if (entry.activeMark) {
            item.classList.add('theia-mod-active');
            item.setAttribute('aria-checked', 'true');
        }
        if (entry.iconClass) {
            const icon = document.createElement('span');
            icon.className = `codicon ${entry.iconClass}`;
            icon.setAttribute('aria-hidden', 'true');
            item.append(icon);
        }
        const labelSpan = document.createElement('span');
        labelSpan.className = 'theia-qaap-account-menu-item-label';
        labelSpan.textContent = entry.label;
        item.append(labelSpan);
        item.addEventListener('click', () => {
            openOptions?.onMenuAction?.();
            dismissQaapAccountMenu();
            if (run) {
                void Promise.resolve(run()).catch(() => undefined);
            } else if (commandId && (isQaapAuthCommand || (commands.getCommand(commandId) && commands.isEnabled(commandId)))) {
                void commands.executeCommand(commandId, ...(entry.args ?? [])).catch(() => undefined);
            }
        });
        panel.appendChild(item);
    }

    if (!panel.childElementCount) {
        return;
    }

    document.body.appendChild(panel);
    activeMenu = panel;
    activeAnchor = anchor;
    anchor.setAttribute('aria-expanded', 'true');

    const positionPanel = (): void => {
        const rect = anchor.getBoundingClientRect();
        const margin = 8;
        const gap = openOptions?.anchorGap ?? (openOptions?.placement === 'above' ? 4 : 8);
        const maxLeft = window.innerWidth - panel.offsetWidth - margin;
        let left = openOptions?.placement === 'above' ? rect.left : rect.right - panel.offsetWidth;
        left = Math.max(margin, Math.min(left, maxLeft));
        panel.style.left = `${left}px`;
        if (openOptions?.placement === 'above') {
            panel.style.top = 'auto';
            panel.style.bottom = `${window.innerHeight - rect.top + gap}px`;
            const maxHeight = Math.max(160, rect.top - gap - margin);
            panel.style.maxHeight = `${maxHeight}px`;
            panel.style.overflowY = 'auto';
            return;
        }
        panel.style.bottom = 'auto';
        panel.style.maxHeight = '';
        panel.style.overflowY = '';
        let top = rect.bottom + gap;
        const maxTop = window.innerHeight - panel.offsetHeight - margin;
        if (top > maxTop) {
            top = Math.max(margin, rect.top - panel.offsetHeight - gap);
        }
        panel.style.top = `${top}px`;
    };

    const onPointerDown = (event: PointerEvent): void => {
        const target = event.target as Node | null;
        if (target && (panel.contains(target) || anchor.contains(target))) {
            return;
        }
        dismissQaapAccountMenu();
    };
    const onKeyDown = (event: KeyboardEvent): void => {
        if (event.key === 'Escape') {
            event.preventDefault();
            dismissQaapAccountMenu();
            anchor.focus();
        }
    };

    const dismiss = (): void => {
        document.removeEventListener('pointerdown', onPointerDown, true);
        document.removeEventListener('keydown', onKeyDown, true);
        panel.remove();
        if (activeMenu === panel) {
            activeMenu = undefined;
        }
        if (activeDismiss === dismiss) {
            activeDismiss = undefined;
        }
        if (activeAnchor === anchor) {
            anchor.setAttribute('aria-expanded', 'false');
            anchor.classList.remove('theia-mod-active');
            activeAnchor = undefined;
        }
    };

    activeDismiss = dismiss;
    anchor.classList.add('theia-mod-active');
    requestAnimationFrame(() => {
        positionPanel();
        document.addEventListener('pointerdown', onPointerDown, true);
        document.addEventListener('keydown', onKeyDown, true);
        panel.focus();
    });
}

function createAccountMenuGettingStartedBlock(
    section: WorkHubCatalogSection,
    onCatalogAction: (action: WorkHubCatalogAction) => void,
    onMenuAction?: () => void,
): HTMLElement {
    const block = document.createElement('div');
    block.className = 'theia-qaap-account-menu-getting-started';

    const head = document.createElement('div');
    head.className = 'theia-qaap-account-menu-getting-started-head';
    const title = document.createElement('span');
    title.className = 'theia-qaap-account-menu-getting-started-title';
    title.textContent = section.title;
    head.append(title);

    const list = document.createElement('div');
    list.className = 'theia-qaap-account-menu-getting-started-cards';
    for (const item of section.items) {
        list.appendChild(createAccountMenuCatalogCard(item, onCatalogAction, onMenuAction));
    }

    block.append(head, list);
    return block;
}

function createAccountMenuCatalogCard(
    item: WorkHubCatalogItem,
    onCatalogAction: (action: WorkHubCatalogAction) => void,
    onMenuAction?: () => void,
): HTMLElement {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'theia-qaap-account-menu-catalog-card';
    card.setAttribute('role', 'menuitem');
    if (item.accent) {
        card.style.setProperty('--qaap-hub-catalog-accent', item.accent);
    }

    const icon = document.createElement('span');
    icon.className = `theia-qaap-account-menu-catalog-card-icon codicon ${item.iconClass}`;
    icon.setAttribute('aria-hidden', 'true');

    const body = document.createElement('div');
    body.className = 'theia-qaap-account-menu-catalog-card-body';

    const title = document.createElement('span');
    title.className = 'theia-qaap-account-menu-catalog-card-title';
    title.textContent = item.title;

    body.append(title);
    if (item.subtitle) {
        const subtitle = document.createElement('span');
        subtitle.className = 'theia-qaap-account-menu-catalog-card-subtitle';
        subtitle.textContent = item.subtitle;
        body.append(subtitle);
    }

    if (item.progress !== undefined) {
        const progressWrap = document.createElement('div');
        progressWrap.className = 'theia-qaap-account-menu-catalog-card-progress';
        progressWrap.setAttribute('role', 'progressbar');
        progressWrap.setAttribute('aria-valuemin', '0');
        progressWrap.setAttribute('aria-valuemax', '100');
        const percent = Math.round(Math.max(0, Math.min(1, item.progress)) * 100);
        progressWrap.setAttribute('aria-valuenow', String(percent));
        const bar = document.createElement('span');
        bar.className = 'theia-qaap-account-menu-catalog-card-progress-bar';
        bar.style.width = `${percent}%`;
        progressWrap.append(bar);
        body.append(progressWrap);
    }

    if (item.meta) {
        const meta = document.createElement('span');
        meta.className = 'theia-qaap-account-menu-catalog-card-meta';
        meta.textContent = item.meta;
        body.append(meta);
    }

    card.append(icon, body);
    bindCatalogCardTapFeedback(card);
    card.addEventListener('click', () => {
        onMenuAction?.();
        dismissQaapAccountMenu();
        onCatalogAction(item.action);
    });
    return card;
}
