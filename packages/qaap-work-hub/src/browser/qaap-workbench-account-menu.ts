// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { CommandRegistry, nls } from '@theia/core/lib/common';
import type { MobileViewToggleId } from '@theia/qaap-shared-core/lib/common/qaap-mobile-work-surface-preference';
import { CommonCommands } from '@theia/core/lib/browser/common-commands';
import { QAAP_MESSAGE_CIRCLE_ICON_CLASS } from '@theia/qaap-shared-core/lib/common/qaap-scm-changes-icon';
import { createSegmentedField, type QaapSegmentedFieldController } from '@theia/qaap-shared-core/lib/browser/qaap-mobile-form-ui';
import type { QaapAppearanceMode } from '@theia/qaap-shared-core/lib/common/qaap-appearance-mode';
import { createLucideMonitorIcon, createLucideMoonIcon, createLucideSunIcon } from '@theia/qaap-adapters/lib/browser/qaap-lucide-icons';

export const QAAP_AUTH_SIGN_IN_GITHUB_COMMAND = 'qaap.auth.signInGithub';
export const QAAP_AUTH_SIGN_OUT_COMMAND = 'qaap.auth.signOut';
export const QAAP_WORK_HUB_OVERVIEW_COMMAND = 'qaap.workHub.showOverview';
export const QAAP_MOBILE_OPEN_DESKTOP_IDE_COMMAND = 'qaap.mobile.openDesktopIde';

const WORKBENCH_SHOW_COMMANDS = 'workbench.action.showCommands';
const WORKBENCH_OPEN_EXTENSIONS = 'workbench.view.extensions';
const WORKBENCH_OPEN_KEYBINDINGS = 'workbench.action.openGlobalKeybindings';

/**
 * Light / Dark / System control for the menu. Structural (not the DI service) so this file stays free of DI;
 * `QaapAppearanceModeService` satisfies it.
 */
export interface QaapAccountMenuAppearanceOptions {
    getMode(): QaapAppearanceMode;
    setMode(mode: QaapAppearanceMode): void;
}

/** The signed-in account, shown as the menu's first row (name in bold, `@login` below it). */
export interface QaapAccountMenuProfileOptions {
    name: string;
    login?: string;
    /** Draws the avatar into `host`, the same visual as the top bar's. */
    renderAvatar(host: HTMLElement): void;
}

export interface QaapAccountMenuEntry {
    kind: 'action' | 'separator' | 'appearance' | 'profile';
    label?: string;
    commandId?: string;
    iconClass?: string;
    args?: unknown[];
    activeMark?: boolean;
    run?: () => void | Promise<void>;
    /** Only on `kind: 'appearance'`: the theme row rendered in place of an action. */
    appearance?: QaapAccountMenuAppearanceOptions;
    /** Only on `kind: 'profile'`: the account row. It is not a button. */
    profile?: QaapAccountMenuProfileOptions;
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

export interface QaapAccountMenuOpenOptions {
    /** Prefer opening above the anchor (e.g. sessions sidebar footer). */
    readonly placement?: 'below' | 'above';
    /** Gap in px between menu and anchor (default 4 above, 8 below). */
    readonly anchorGap?: number;
    /** Invoked when the user picks a menu item (before dismiss). The theme row does not dismiss the menu. */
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
    /** Open the in-app feedback dialog. Shown only when signed in, on the Work Hub and the IDE menu. */
    readonly openFeedback?: () => void | Promise<void>;
    /** The signed-in account for the first row (see `resolveQaapAccountMenuProfile`). Omitted when signed out. */
    readonly profile?: QaapAccountMenuProfileOptions;
    /**
     * Work Hub: open the Work Hub search dialog on its Commands tab. When set, the Command Palette entry
     * runs this instead of the IDE quick-command palette (which is not the product palette on the hub).
     */
    readonly openCommandSearch?: () => void | Promise<void>;
    /** Active billing plan id (`free` / `starter` / `pro`) for the Billing menu label. */
    readonly currentPlanId?: string;
    /** Light / Dark / System row after Settings. Omitted when the host has no appearance service. */
    readonly appearance?: QaapAccountMenuAppearanceOptions;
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
    if (id === 'free') {
        return nls.localize('qaap/accountMenu/billingFree', 'Billing · Free');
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

function appearanceMenuEntry(options?: QaapAccountMenuEntriesOptions): QaapAccountMenuEntry | undefined {
    if (!options?.appearance) {
        return undefined;
    }
    return {
        kind: 'appearance',
        label: nls.localize('qaap/accountMenu/theme', 'Theme'),
        appearance: options.appearance,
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
    const appearance = appearanceMenuEntry(options);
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
    const feedback: QaapAccountMenuEntry[] = options?.openFeedback
        ? [{
            kind: 'action',
            label: nls.localize('qaap/accountMenu/feedback', 'Feedback'),
            iconClass: 'codicon-feedback',
            run: () => options.openFeedback?.(),
        }]
        : [];
    const profile: QaapAccountMenuEntry[] = options?.profile ? [{ kind: 'profile', profile: options.profile }] : [];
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
            ...(appearance ? [appearance] : []),
        ];
    }
    return [
        ...profile,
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
        ...feedback,
        ...settings,
        ...(appearance ? [appearance] : []),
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
    openOptions?: QaapAccountMenuOpenOptions,
): void {
    if (isQaapAccountMenuOpen(anchor)) {
        dismissQaapAccountMenu();
        return;
    }
    openQaapAccountMenu(anchor, commands, entries, openOptions);
}

export function openQaapAccountMenu(
    anchor: HTMLElement,
    commands: CommandRegistry,
    entries: QaapAccountMenuEntry[],
    openOptions?: QaapAccountMenuOpenOptions,
): void {
    if (activeAnchor !== anchor) {
        dismissQaapAccountMenu();
    }

    const panel = document.createElement('div');
    panel.className = 'theia-qaap-account-menu';
    panel.setAttribute('role', 'menu');
    panel.tabIndex = -1;

    for (const entry of entries) {
        if (entry.kind === 'separator') {
            continue;
        }
        if (entry.kind === 'profile') {
            if (entry.profile) {
                panel.appendChild(createAccountMenuProfileRow(entry.profile));
            }
            continue;
        }
        if (entry.kind === 'appearance') {
            if (entry.appearance) {
                panel.appendChild(createAccountMenuAppearanceRow(entry.appearance));
            }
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

/**
 * The account row: avatar, name (bold) and `@login` underneath when it differs from the name. Not a button; the hairline
 * under it is the row's own border, so the menu has no separator element for it.
 */
function createAccountMenuProfileRow(profile: QaapAccountMenuProfileOptions): HTMLElement {
    const row = document.createElement('div');
    row.className = 'theia-qaap-account-menu-profile';
    row.setAttribute('role', 'group');
    const name = profile.name.trim();
    const login = profile.login?.trim() ?? '';
    const showLogin = !!login && login !== name;
    row.setAttribute('aria-label', showLogin ? `${name}, @${login}` : name);

    const avatar = document.createElement('span');
    avatar.className = 'theia-qaap-account-menu-profile-avatar';
    avatar.setAttribute('aria-hidden', 'true');
    profile.renderAvatar(avatar);

    const text = document.createElement('span');
    text.className = 'theia-qaap-account-menu-profile-text';
    text.setAttribute('aria-hidden', 'true');
    const nameSpan = document.createElement('span');
    nameSpan.className = 'theia-qaap-account-menu-profile-name';
    nameSpan.textContent = name;
    nameSpan.title = name;
    text.append(nameSpan);
    if (showLogin) {
        const loginSpan = document.createElement('span');
        loginSpan.className = 'theia-qaap-account-menu-profile-login';
        loginSpan.textContent = `@${login}`;
        text.append(loginSpan);
    }
    row.append(avatar, text);
    return row;
}

interface QaapAccountMenuAppearanceChoice {
    readonly id: QaapAppearanceMode;
    readonly label: string;
    readonly createIcon: () => SVGSVGElement;
}

/**
 * Theme row: Light / Dark / System as a compact radio group. A pick applies at once and keeps the menu open.
 * Arrow keys move and apply the selection (radio group convention); only the checked option is a tab stop.
 */
function createAccountMenuAppearanceRow(appearance: QaapAccountMenuAppearanceOptions): HTMLElement {
    const row = document.createElement('div');
    row.className = 'theia-qaap-account-menu-theme';
    row.setAttribute('role', 'none');

    const label = nls.localize('qaap/accountMenu/theme', 'Theme');
    const labelSpan = document.createElement('span');
    labelSpan.className = 'theia-qaap-account-menu-theme-label';
    labelSpan.textContent = label;

    const group = document.createElement('div');
    group.className = 'theia-qaap-account-menu-theme-switch';
    group.setAttribute('role', 'radiogroup');
    group.setAttribute('aria-label', label);

    const choices: readonly QaapAccountMenuAppearanceChoice[] = [
        { id: 'system', label: nls.localize('qaap/accountMenu/themeSystem', 'System'), createIcon: createLucideMonitorIcon },
        { id: 'light', label: nls.localize('qaap/accountMenu/themeLight', 'Light'), createIcon: createLucideSunIcon },
        { id: 'dark', label: nls.localize('qaap/accountMenu/themeDark', 'Dark'), createIcon: createLucideMoonIcon },
    ];

    const select = (index: number, focus: boolean): void => {
        appearance.setMode(choices[index].id);
        sync();
        if (focus) {
            buttons[index].focus();
        }
    };

    const buttons = choices.map((choice, index) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'theia-qaap-account-menu-theme-option';
        button.setAttribute('role', 'radio');
        button.setAttribute('aria-label', choice.label);
        button.title = choice.label;
        button.append(choice.createIcon());
        button.addEventListener('click', () => select(index, false));
        return button;
    });

    const sync = (): void => {
        const current = appearance.getMode();
        choices.forEach((choice, index) => {
            const checked = choice.id === current;
            buttons[index].setAttribute('aria-checked', String(checked));
            buttons[index].tabIndex = checked ? 0 : -1;
            buttons[index].classList.toggle('theia-mod-selected', checked);
        });
    };

    group.addEventListener('keydown', (event: KeyboardEvent) => {
        const step = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1
            : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 0;
        if (step === 0) {
            return;
        }
        event.preventDefault();
        const from = Math.max(0, buttons.indexOf(event.target as HTMLButtonElement));
        select((from + step + choices.length) % choices.length, true);
    });

    group.append(...buttons);
    // The same leading 16 px icon as the menu items, so "Theme" lines up with the other labels.
    const icon = document.createElement('span');
    icon.className = 'codicon codicon-symbol-color theia-qaap-account-menu-theme-icon';
    icon.setAttribute('aria-hidden', 'true');
    row.append(icon, labelSpan, group);
    sync();
    return row;
}
