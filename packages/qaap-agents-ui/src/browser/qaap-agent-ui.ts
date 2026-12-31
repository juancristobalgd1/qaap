// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import { appendAgentBrandIcon, createAgentBrandIcon, resolveAgentBrand } from '@theia/qaap-shared-core/lib/common/qaap-agent-branding';
import type { MobileProjectTaskVerification } from '@theia/qaap-shared-core/lib/browser/mobile-projects-active-tasks';
import { appendLlmProviderIcon } from '@theia/qaap-shared-core/lib/common/qaap-llm-provider-branding';
import { formatQaiqModelDisplayLabel } from '@theia/qaap-shared-core/lib/common/qaap-qaiq-model-catalog';
import type { QaapAgentApprovalPolicyOption } from '@theia/qaap-shared-core/lib/common/qaap-sticky-composer-approval-policy';
import type { QaapComposerInteractionModeId } from '@theia/qaap-shared-core/lib/common/qaap-sticky-composer-mode';

export type QaapAgentUiSize = 'sm' | 'md';

export interface QaapAgentOption {
    readonly id: string;
    readonly label: string;
}

export interface QaapAgentChipOptions {
    readonly agentId: string;
    readonly label?: string;
    readonly selected?: boolean;
    readonly disabled?: boolean;
    readonly onClick?: () => void;
}

export interface QaapAgentSelectFieldController {
    readonly root: HTMLElement;
    readonly select: HTMLSelectElement;
    getSelectedId(): string;
    setAgents(agents: readonly QaapAgentOption[], selectedId: string | undefined): void;
}

export function resolveAgentDisplayLabel(agentId: string, fallbackLabel?: string): string {
    return resolveAgentBrand(agentId)?.label ?? fallbackLabel ?? agentId;
}

/**
 * Tooltip and accessible reason for a model shown as Locked. A sign-in gap names the agent to sign
 * in to; only a real plan restriction says the plan is the blocker.
 */
export function resolveUnavailableModelTitle(agentId: string, reason: 'plan' | 'not-connected' | 'unknown' | 'checking' | undefined): string {
    if (reason === 'checking') {
        return nls.localize('qaap/mobileProjects/modelPickerChecking', 'Checking sign-in…');
    }
    if (reason === 'not-connected') {
        return nls.localize(
            'qaap/mobileProjects/modelPickerNotConnected',
            'Sign in to {0} to use this model',
            resolveAgentDisplayLabel(agentId),
        );
    }
    return nls.localize(
        'qaap/mobileProjects/modelPickerUnavailableByPlan',
        'This model requires a plan with hosted model access.',
    );
}

/**
 * Title of a selected agent row: the agent name plus its readable model label (`OpenCode · Beam Free`).
 * The model segment is dropped when it repeats the agent name ignoring case, so the row never reads
 * `OpenCode · Opencode`.
 */
export function formatAgentPickerSelectedLabel(agentLabel: string, model: {
    readonly modelId: string;
    readonly label?: string;
}): string {
    const trimmedAgentLabel = agentLabel.trim();
    const modelLabel = formatQaiqModelDisplayLabel(model);
    if (!modelLabel || modelLabel.toLowerCase() === trimmedAgentLabel.toLowerCase()) {
        return trimmedAgentLabel;
    }
    return `${trimmedAgentLabel} · ${modelLabel}`;
}

/** One short, localized description for every agent in the composer picker. */
export function resolveAgentPickerDescription(agentId: string, fallbackLabel: string): string {
    switch (agentId.trim().toLowerCase()) {
        case 'qaiq':
            return nls.localize('qaap/agentPicker/descriptionQaiq', 'Qaap hosted coding agent');
        case 'codex':
            return nls.localize('qaap/agentPicker/descriptionCodex', 'OpenAI coding agent');
        case 'claude':
            return nls.localize('qaap/agentPicker/descriptionClaude', 'Anthropic coding agent');
        case 'pi':
            return nls.localize('qaap/agentPicker/descriptionPi', 'Minimal terminal coding agent');
        case 'copilot':
            return nls.localize('qaap/agentPicker/descriptionCopilot', 'GitHub coding agent');
        case 'cursor':
        case 'cursor-agent':
            return nls.localize('qaap/agentPicker/descriptionCursor', 'Cursor coding agent');
        case 'antigravity':
        case 'gemini':
            return nls.localize('qaap/agentPicker/descriptionAntigravity', 'Google coding agent');
        case 'opencode':
            return nls.localize('qaap/agentPicker/descriptionOpenCode', 'Open source coding agent');
        case 'qwen':
            return nls.localize('qaap/agentPicker/descriptionQwen', 'Alibaba coding agent');
        case 'kimi':
            return nls.localize('qaap/agentPicker/descriptionKimi', 'Moonshot AI coding agent');
        case 'grok':
        case 'grok-build':
            return nls.localize('qaap/agentPicker/descriptionGrok', 'xAI coding agent');
        case 'shell':
            return nls.localize('qaap/agentPicker/descriptionShell', 'Run local shell commands');
        default:
            return nls.localize('qaap/agentPicker/descriptionOther', '{0} coding agent', fallbackLabel);
    }
}

/** Toggle or static chip with brand icon + label. */
export function createAgentBrandChip(options: QaapAgentChipOptions): HTMLElement {
    const label = options.label ?? resolveAgentDisplayLabel(options.agentId);
    const el = options.onClick ? document.createElement('button') : document.createElement('span');
    el.className = 'theia-qaap-agent-chip';
    if (options.onClick) {
        (el as HTMLButtonElement).type = 'button';
    }
    if (options.selected) {
        el.classList.add('theia-mod-selected');
    }
    if (options.disabled) {
        el.classList.add('theia-mod-disabled');
        if (options.onClick) {
            (el as HTMLButtonElement).disabled = true;
        }
    }
    appendAgentBrandIcon(el, options.agentId, 'sm');
    const text = document.createElement('span');
    text.className = 'theia-qaap-agent-chip-label';
    text.textContent = label;
    el.append(text);
    if (options.onClick) {
        el.setAttribute('aria-pressed', String(!!options.selected));
    }
    if (options.onClick && !options.disabled) {
        el.addEventListener('click', options.onClick);
    }
    return el;
}

export interface QaapAgentBrandSplitChipOptions {
    readonly agentId: string;
    readonly label?: string;
    readonly modelLabel?: string;
    readonly selected?: boolean;
    readonly disabled?: boolean;
    readonly menuExpanded?: boolean;
    readonly onToggle: () => void;
    readonly onOpenModelMenu?: (anchor: HTMLElement) => void;
}

/** Split chip: main toggle + optional trailing model menu button. */
export function createAgentBrandSplitChip(options: QaapAgentBrandSplitChipOptions): HTMLElement {
    const label = options.label ?? resolveAgentDisplayLabel(options.agentId);
    // Keep the main face the same size as a plain chip; model belongs in title/aria, not the label.
    const group = document.createElement('div');
    group.className = 'theia-qaap-agent-chip-group';
    group.setAttribute('role', 'group');
    const groupLabel = options.modelLabel ? `${label} · ${options.modelLabel}` : label;
    group.setAttribute('aria-label', groupLabel);
    if (options.modelLabel) {
        group.title = groupLabel;
    }
    if (options.selected) {
        group.classList.add('theia-mod-selected');
    }
    if (options.disabled) {
        group.classList.add('theia-mod-disabled');
    }

    const mainBtn = document.createElement('button');
    mainBtn.type = 'button';
    mainBtn.className = 'theia-qaap-agent-chip-main';
    mainBtn.setAttribute('aria-pressed', String(!!options.selected));
    mainBtn.setAttribute(
        'aria-label',
        options.selected
            ? nls.localize('qaap/mobileProjects/parallelAgentSelected', '{0}, selected', label)
            : label,
    );
    if (options.disabled) {
        mainBtn.disabled = true;
    }
    appendAgentBrandIcon(mainBtn, options.agentId, 'sm');
    const text = document.createElement('span');
    text.className = 'theia-qaap-agent-chip-label';
    text.textContent = label;
    mainBtn.append(text);
    if (!options.disabled) {
        mainBtn.addEventListener('click', options.onToggle);
    }
    group.append(mainBtn);

    if (options.onOpenModelMenu) {
        const menuBtn = document.createElement('button');
        menuBtn.type = 'button';
        menuBtn.className = 'theia-qaap-agent-chip-menu';
        menuBtn.setAttribute('aria-haspopup', 'menu');
        menuBtn.setAttribute('aria-expanded', String(!!options.menuExpanded));
        menuBtn.setAttribute(
            'aria-label',
            options.modelLabel
                ? nls.localize(
                    'qaap/mobileProjects/parallelChooseModelWithCurrent',
                    'Choose model for {0}, current {1}',
                    label,
                    options.modelLabel,
                )
                : nls.localize('qaap/mobileProjects/stickyComposerPickModelForAgent', 'Choose model for {0}', label),
        );
        if (options.disabled) {
            menuBtn.disabled = true;
        }
        const chevron = document.createElement('span');
        chevron.className = 'codicon codicon-chevron-down';
        chevron.setAttribute('aria-hidden', 'true');
        menuBtn.append(chevron);
        if (!options.disabled) {
            menuBtn.addEventListener('click', event => {
                event.preventDefault();
                event.stopPropagation();
                options.onOpenModelMenu!(menuBtn);
            });
        }
        group.append(menuBtn);
    }

    return group;
}

/** Bottom-sheet row for agent pickers. */
export function createAgentSheetOptionButton(options: {
    readonly agentId: string;
    readonly label: string;
    readonly description?: string;
    readonly selected?: boolean;
    readonly submenuChevron?: 'collapsed' | 'expanded' | 'forward';
    readonly onSelect: () => void;
}): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'theia-mobile-sticky-composer-sheet-option theia-qaap-agent-sheet-option';
    if (options.selected) {
        btn.classList.add('theia-mod-selected');
    }
    const content = document.createElement('span');
    content.className = 'theia-mobile-sticky-composer-sheet-option-content';
    appendAgentBrandIcon(content, options.agentId, 'sm');
    const text = document.createElement('span');
    text.className = 'theia-qaap-agent-sheet-option-text';
    const labelEl = document.createElement('span');
    labelEl.className = 'theia-mobile-sticky-composer-sheet-option-label';
    labelEl.textContent = options.label;
    text.append(labelEl);
    if (options.description) {
        const description = document.createElement('span');
        description.className = 'theia-qaap-agent-sheet-option-description';
        description.textContent = options.description;
        text.append(description);
    }
    content.append(text);
    if (options.selected) {
        const check = document.createElement('span');
        check.className = 'codicon codicon-check theia-mobile-sticky-composer-sheet-option-check';
        check.setAttribute('aria-hidden', 'true');
        content.append(check);
    }
    if (options.submenuChevron) {
        const chevron = document.createElement('span');
        const icon = options.submenuChevron === 'expanded'
            ? 'codicon-chevron-down'
            : 'codicon-chevron-right';
        chevron.className = `codicon ${icon} theia-mobile-sticky-composer-sheet-option-chevron`;
        chevron.setAttribute('aria-hidden', 'true');
        content.append(chevron);
    }
    btn.append(content);
    btn.addEventListener('click', event => {
        event.stopPropagation();
        options.onSelect();
    });
    return btn;
}

/**
 * Bottom-sheet row for a model-capable agent, split into two sibling controls: the main area selects the
 * agent (with its default model) and the trailing chevron button opens the model submenu. They are siblings
 * rather than nested because interactive elements cannot be nested. Styled by `.theia-qaap-agent-sheet-split`
 * in the Work Hub stylesheet.
 */
export function createAgentSheetSplitOptionRow(options: {
    readonly agentId: string;
    readonly label: string;
    readonly agentLabel: string;
    readonly description?: string;
    readonly selected?: boolean;
    /** Inline sign-in action for a signed-out harness; its catalog stays listed beside it. */
    readonly signInAction?: { readonly label: string; readonly onAction: () => void };
    readonly onSelect: () => void;
    readonly onShowModels: () => void;
}): HTMLDivElement {
    const row = document.createElement('div');
    row.className = 'theia-qaap-agent-sheet-row theia-qaap-agent-sheet-split';

    const main = createAgentSheetOptionButton({
        agentId: options.agentId,
        label: options.label,
        description: options.description,
        selected: options.selected,
        onSelect: options.onSelect,
    });
    main.classList.add('theia-qaap-agent-sheet-split-main');

    const chevronButton = document.createElement('button');
    chevronButton.type = 'button';
    chevronButton.className = 'theia-qaap-agent-sheet-split-chevron';
    const chooseModelLabel = nls.localize(
        'qaap/mobileProjects/stickyComposerPickModelForAgent',
        'Choose model for {0}',
        options.agentLabel,
    );
    chevronButton.setAttribute('aria-label', chooseModelLabel);
    chevronButton.title = chooseModelLabel;
    const chevron = document.createElement('span');
    chevron.className = 'codicon codicon-chevron-right theia-mobile-sticky-composer-sheet-option-chevron';
    chevron.setAttribute('aria-hidden', 'true');
    chevronButton.append(chevron);
    chevronButton.addEventListener('click', event => {
        event.stopPropagation();
        options.onShowModels();
    });

    if (options.signInAction) {
        const signIn = document.createElement('button');
        signIn.type = 'button';
        signIn.className = 'theia-qaap-agent-sheet-inline-action theia-qaap-agent-sheet-connect';
        signIn.textContent = options.signInAction.label;
        signIn.setAttribute('aria-label', `${options.signInAction.label} ${options.agentLabel}`);
        signIn.addEventListener('click', event => {
            event.preventDefault();
            event.stopPropagation();
            options.signInAction?.onAction();
        });
        row.append(main, signIn, chevronButton);
        return row;
    }

    row.append(main, chevronButton);
    return row;
}

/** Dimmed picker row for a known harness that is not connected or detected on the workspace. */
export function createUnavailableAgentSheetOption(options: {
    readonly agentId: string;
    readonly label: string;
    readonly description: string;
    readonly actionLabel: string;
    readonly onAction: () => void;
}): HTMLElement {
    const row = document.createElement('div');
    row.className = 'theia-qaap-agent-sheet-row theia-qaap-agent-sheet-unavailable';
    row.dataset.agentId = options.agentId;

    const content = document.createElement('span');
    content.className = 'theia-qaap-agent-sheet-unavailable-content';
    appendAgentBrandIcon(content, options.agentId, 'sm');
    const text = document.createElement('span');
    text.className = 'theia-qaap-agent-sheet-unavailable-text';
    const label = document.createElement('span');
    label.className = 'theia-qaap-agent-sheet-option-label';
    label.textContent = options.label;
    const description = document.createElement('span');
    description.className = 'theia-qaap-agent-sheet-unavailable-description';
    description.textContent = options.description;
    text.append(label, description);
    content.append(text);

    const action = document.createElement('button');
    action.type = 'button';
    action.className = 'theia-qaap-agent-sheet-inline-action theia-qaap-agent-sheet-connect';
    action.textContent = options.actionLabel;
    action.setAttribute('aria-label', `${options.actionLabel} ${options.label}`);
    action.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        options.onAction();
    });

    row.append(content, action);
    return row;
}

/**
 * Agent approval policy row (icon + title + description + optional check). A `disabledReason` makes the
 * row unavailable and replaces its description with the reason.
 */
export function createApprovalPolicySheetOptionButton(options: {
    readonly policy: QaapAgentApprovalPolicyOption;
    readonly selected?: boolean;
    readonly disabledReason?: string;
    readonly onSelect: () => void;
}): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'theia-mobile-sticky-composer-sheet-option theia-qaap-approval-policy-sheet-option';
    if (options.selected) {
        btn.classList.add('theia-mod-selected');
    }
    if (options.disabledReason !== undefined) {
        btn.disabled = true;
        btn.setAttribute('aria-disabled', 'true');
        btn.classList.add('theia-qaap-approval-policy-sheet-option-disabled');
    }
    const content = document.createElement('span');
    content.className = 'theia-mobile-sticky-composer-sheet-option-content theia-qaap-approval-policy-sheet-option-content';

    const iconHost = document.createElement('span');
    iconHost.className = 'theia-qaap-approval-policy-sheet-icon';
    const icon = document.createElement('span');
    icon.className = `codicon ${options.policy.sheetIconClass}`;
    icon.setAttribute('aria-hidden', 'true');
    iconHost.append(icon);
    content.append(iconHost);

    const text = document.createElement('span');
    text.className = 'theia-qaap-approval-policy-sheet-text';
    const labelEl = document.createElement('span');
    labelEl.className = 'theia-qaap-approval-policy-sheet-label';
    labelEl.textContent = options.policy.label;
    const descriptionEl = document.createElement('span');
    descriptionEl.className = 'theia-qaap-approval-policy-sheet-description';
    descriptionEl.textContent = options.disabledReason ?? options.policy.description;
    text.append(labelEl, descriptionEl);
    content.append(text);

    if (options.selected) {
        const check = document.createElement('span');
        check.className = 'codicon codicon-check theia-mobile-sticky-composer-sheet-option-check';
        check.setAttribute('aria-hidden', 'true');
        content.append(check);
    }

    btn.append(content);
    btn.addEventListener('click', options.onSelect);
    return btn;
}

/** Sticky composer approval trigger — icon + label + chevron. */
export function populateApprovalPolicyToolbarButton(
    button: HTMLButtonElement,
    policy: QaapAgentApprovalPolicyOption,
): void {
    button.replaceChildren();
    const icon = document.createElement('span');
    icon.className = `codicon ${policy.toolbarIconClass} theia-qaap-approval-policy-toolbar-icon`;
    icon.setAttribute('aria-hidden', 'true');
    const label = document.createElement('span');
    label.className = 'theia-mobile-projects-sticky-composer-approval-policy-label';
    label.textContent = policy.label;
    const chevron = document.createElement('span');
    chevron.className = 'codicon codicon-chevron-down';
    chevron.setAttribute('aria-hidden', 'true');
    button.append(icon, label, chevron);
}

/** Picker row for model lists (optional LLM provider icon). */
export function createPickerSheetOptionButton(options: {
    readonly label: string;
    readonly selected?: boolean;
    readonly llmVendor?: string;
    readonly llmModelId?: string;
    /** Muted observed-latency chip, e.g. `~2m 10s` (see `qaap-model-latency-stats.ts`). */
    readonly statsLabel?: string;
    /** Renders {@link statsLabel} in the warning color to flag models with a slow observed median. */
    readonly statsSlow?: boolean;
    /** Capability pill after the label, e.g. `No tools` for models without function calling. */
    readonly badgeLabel?: string;
    /** Renders {@link badgeLabel} in the warning treatment. */
    readonly badgeWarning?: boolean;
    readonly available?: boolean;
    readonly unavailableTitle?: string;
    /**
     * Locked rows stay tappable when set and run this instead of {@link onSelect} (e.g. to open
     * sign-in). Without it a locked row is disabled.
     */
    readonly onLockedSelect?: () => void;
    readonly menuItem?: boolean;
    readonly onSelect: () => void;
}): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'theia-mobile-sticky-composer-sheet-option theia-qaap-picker-sheet-option';
    if (options.menuItem) {
        btn.setAttribute('role', 'menuitem');
    }
    if (options.selected) {
        btn.classList.add('theia-mod-selected');
    }
    const lockedSelectable = options.available === false && !!options.onLockedSelect;
    if (options.available === false) {
        btn.classList.add('theia-mod-disabled');
        btn.disabled = !lockedSelectable;
        btn.setAttribute('aria-disabled', 'true');
        if (options.unavailableTitle) {
            btn.title = options.unavailableTitle;
        }
    }
    const content = document.createElement('span');
    content.className = 'theia-mobile-sticky-composer-sheet-option-content';
    if (options.llmVendor) {
        appendLlmProviderIcon(content, options.llmVendor, options.llmModelId, 'sm');
    }
    const labelEl = document.createElement('span');
    labelEl.className = 'theia-mobile-sticky-composer-sheet-option-label';
    labelEl.textContent = options.label;
    content.append(labelEl);
    if (options.badgeLabel) {
        const badge = document.createElement('span');
        badge.className = 'theia-qaap-picker-sheet-option-badge';
        if (options.badgeWarning) {
            badge.classList.add('theia-mod-warning');
        }
        badge.textContent = options.badgeLabel;
        content.append(badge);
    }
    if (options.statsLabel) {
        const stats = document.createElement('span');
        stats.className = 'theia-qaap-picker-sheet-option-stats';
        if (options.statsSlow) {
            stats.classList.add('theia-mod-slow');
        }
        stats.textContent = options.statsLabel;
        content.append(stats);
    }
    if (options.selected) {
        const check = document.createElement('span');
        check.className = 'codicon codicon-check theia-mobile-sticky-composer-sheet-option-check';
        check.setAttribute('aria-hidden', 'true');
        content.append(check);
    }
    btn.append(content);
    if (options.available !== false) {
        btn.addEventListener('click', options.onSelect);
    } else if (options.onLockedSelect) {
        btn.addEventListener('click', options.onLockedSelect);
    }
    return btn;
}

const STICKY_COMPOSER_MODE_ICON_PATHS: Readonly<Record<QaapComposerInteractionModeId, readonly string[]>> = {
    agent: [
        'm15 12-8.373 8.373a1 1 0 1 1-3-3L12 9',
        'm18 15 4-4',
        'm21.5 11.5-1.914-1.914A2 2 0 0 1 19 8.172V7l-2.26-2.26a6 6 0 0 0-4.202-1.756L9 2.96l.92.82A6.18 6.18 0 0 1 12 8.4V10l2 2h1.172a2 2 0 0 1 1.414.586L18.5 14.5',
    ],
    plan: [
        'M13.4 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-7.4',
        'M2 6h4',
        'M2 10h4',
        'M2 14h4',
        'M2 18h4',
        'M21.378 5.626a1 1 0 1 0-3.004-3.004l-5.01 5.012a2 2 0 0 0-.506.854l-.837 2.87a.5.5 0 0 0 .62.62l2.87-.837a2 2 0 0 0 .854-.506z',
    ],
};

function isQaapComposerInteractionModeId(modeId: string): modeId is QaapComposerInteractionModeId {
    return modeId === 'agent' || modeId === 'plan';
}

function appendStickyComposerModeIconSvg(host: HTMLElement, paths: readonly string[]): void {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '16');
    svg.setAttribute('height', '16');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('focusable', 'false');
    for (const d of paths) {
        const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        path.setAttribute('d', d);
        svg.append(path);
    }
    host.append(svg);
}

/** Lucide mode glyphs for Build / Plan (`currentColor`, 16×16). */
export function createStickyComposerModeIcon(modeId: string): HTMLElement | undefined {
    if (!isQaapComposerInteractionModeId(modeId)) {
        return undefined;
    }
    const host = document.createElement('span');
    host.className = 'theia-qaap-mode-sheet-icon';
    host.setAttribute('aria-hidden', 'true');
    appendStickyComposerModeIconSvg(host, STICKY_COMPOSER_MODE_ICON_PATHS[modeId]);
    return host;
}

/** Bottom-sheet row for interaction mode pickers (icon + label + optional check). */
export function createModeSheetOptionButton(options: {
    readonly modeId: string;
    readonly label: string;
    readonly selected?: boolean;
    readonly onSelect: () => void;
}): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'theia-mobile-sticky-composer-sheet-option theia-qaap-mode-sheet-option';
    if (options.selected) {
        btn.classList.add('theia-mod-selected');
    }
    const content = document.createElement('span');
    content.className = 'theia-mobile-sticky-composer-sheet-option-content';
    const icon = createStickyComposerModeIcon(options.modeId);
    if (icon) {
        content.append(icon);
    }
    const labelEl = document.createElement('span');
    labelEl.className = 'theia-mobile-sticky-composer-sheet-option-label';
    labelEl.textContent = options.label;
    content.append(labelEl);
    if (options.selected) {
        const check = document.createElement('span');
        check.className = 'codicon codicon-check theia-mobile-sticky-composer-sheet-option-check';
        check.setAttribute('aria-hidden', 'true');
        content.append(check);
    }
    btn.append(content);
    btn.addEventListener('click', event => {
        event.stopPropagation();
        options.onSelect();
    });
    return btn;
}

/** Sticky composer toolbar mode button — Lucide icon + label + chevron. */
export function populateModeToolbarButton(
    button: HTMLButtonElement,
    options: {
        readonly modeId: string;
        readonly label: string;
    },
): void {
    button.replaceChildren();
    const icon = createStickyComposerModeIcon(options.modeId);
    if (icon) {
        button.append(icon);
    }
    const label = document.createElement('span');
    label.className = 'theia-mobile-projects-sticky-composer-mode-label';
    label.textContent = options.label;
    const chevron = document.createElement('span');
    chevron.className = 'codicon codicon-chevron-down';
    chevron.setAttribute('aria-hidden', 'true');
    button.append(label, chevron);
}

/**
 * Extra classes layered onto {@link createAgentIdentityElement}'s parts, so a caller can
 *  apply its own surface-specific styling (narrow-viewport rules, container tweaks) on top
 *  of the shared identity classes without forking the DOM structure.
 */
export interface QaapAgentIdentityExtraClasses {
    readonly root?: string;
    readonly avatar?: string;
    readonly providerBadge?: string;
    readonly label?: string;
}

export interface QaapAgentIdentityOptions {
    readonly agentId: string;
    /**
     * The LLM pick that drove this identity, if known. Omit (or leave `modelId` empty) to
     *  render the avatar WITHOUT a provider sub-icon -- never invent a model that wasn't
     *  actually reported.
     */
    readonly agentModel?: { readonly vendor: string; readonly modelId: string };
    /**
     * Visible text next to the avatar. Omit entirely to render the avatar alone, with no
     *  label element at all (the composer's logo-only button state).
     */
    readonly label?: string;
    readonly iconSize?: QaapAgentUiSize;
    readonly extraClasses?: QaapAgentIdentityExtraClasses;
}

/**
 * Builds the "identity" visual shared by every surface that needs to show which agent --
 * and, when an LLM pick is known, which provider -- is behind something: the agent's brand
 * avatar with the provider's icon overlaid in the corner, plus a short text label. Extracted
 * from the composer's agent-picker button ({@link populateAgentToolbarButton}) so other
 * surfaces (the transcript's turn-provenance badge, see `qaap-execution-event-timeline.ts`)
 * render the exact same visual language instead of inventing their own text-only rendering --
 * a single shared DOM/CSS contract that can't diverge between the two surfaces.
 *
 * Deliberately does NOT include a chevron: that is composer-specific UI (a picker affordance),
 * appended by the caller when needed.
 *
 * Never shows a provider sub-icon without a model, and never invents one when
 * {@link appendLlmProviderIcon} can't resolve an icon for the reported vendor.
 */
export function createAgentIdentityElement(options: QaapAgentIdentityOptions): HTMLElement {
    const identity = document.createElement('span');
    identity.className = 'theia-qaap-agent-identity';
    if (options.extraClasses?.root) {
        identity.classList.add(options.extraClasses.root);
    }

    const iconSize = options.iconSize ?? 'sm';
    const avatar = document.createElement('span');
    avatar.className = 'theia-qaap-agent-identity-avatar';
    if (options.extraClasses?.avatar) {
        avatar.classList.add(options.extraClasses.avatar);
    }
    appendAgentBrandIcon(avatar, options.agentId, iconSize);

    const modelId = options.agentModel?.modelId?.trim();
    if (modelId) {
        const providerBadge = document.createElement('span');
        providerBadge.className = 'theia-qaap-agent-identity-provider-badge';
        if (options.extraClasses?.providerBadge) {
            providerBadge.classList.add(options.extraClasses.providerBadge);
        }
        if (appendLlmProviderIcon(providerBadge, options.agentModel!.vendor, modelId, iconSize)) {
            avatar.append(providerBadge);
        }
    }
    identity.append(avatar);

    if (options.label !== undefined) {
        const labelEl = document.createElement('span');
        labelEl.className = 'theia-qaap-agent-identity-label';
        if (options.extraClasses?.label) {
            labelEl.classList.add(options.extraClasses.label);
        }
        // Surfaces that only persisted the model id (sidebar rows) pass the raw slug as the label.
        labelEl.textContent = modelId && options.label.trim() === modelId
            ? formatQaiqModelDisplayLabel({ modelId })
            : options.label;
        identity.append(labelEl);
    }
    return identity;
}

/** Sticky composer toolbar agent button — brand icon + provider badge + short model name (agent name is aria/title only). */
export function populateAgentToolbarButton(
    button: HTMLButtonElement,
    options: {
        readonly agentId: string;
        readonly label: string;
        readonly agentModel?: { readonly vendor: string; readonly modelId: string; readonly label?: string };
        /** `disconnected` adds a warning dot and a "Connect" affordance: the first send would fail. */
        readonly connectionState?: 'connected' | 'disconnected' | 'unknown';
        /** Optional compact intent label, e.g. `Next run`, shown before the model label. */
        readonly intentLabel?: string;
    },
): void {
    button.replaceChildren();
    const chevron = document.createElement('span');
    chevron.className = 'codicon codicon-chevron-down';
    chevron.setAttribute('aria-hidden', 'true');
    const modelId = options.agentModel?.modelId?.trim();
    const displayLabel = modelId
        ? formatQaiqModelDisplayLabel({ modelId, label: options.agentModel?.label })
        : options.label?.trim();
    if (displayLabel) {
        const identity = createAgentIdentityElement({
            agentId: options.agentId,
            agentModel: options.agentModel,
            label: displayLabel,
            extraClasses: {
                root: 'theia-mobile-projects-sticky-composer-agent-identity',
                avatar: 'theia-mobile-projects-sticky-composer-agent-avatar',
                providerBadge: 'theia-mobile-projects-sticky-composer-agent-provider-badge',
                label: 'theia-mobile-projects-sticky-composer-agent-label',
            },
        });
        const intentLabel = options.intentLabel?.trim();
        if (intentLabel) {
            const intent = document.createElement('span');
            intent.className = 'theia-mobile-projects-sticky-composer-agent-intent';
            intent.textContent = intentLabel;
            identity.insertBefore(intent, identity.querySelector('.theia-qaap-agent-identity-label'));
        }
        identity.append(chevron);
        button.append(identity);
        button.classList.remove('theia-mod-logo-only');
    } else {
        appendAgentBrandIcon(button, options.agentId, 'sm');
        button.append(chevron);
        button.classList.add('theia-mod-logo-only');
    }
    button.classList.toggle('theia-mod-disconnected', options.connectionState === 'disconnected');
    if (options.connectionState === 'disconnected') {
        const warning = document.createElement('span');
        warning.className = 'theia-qaap-agent-disconnected-dot';
        warning.setAttribute('aria-hidden', 'true');
        const connect = document.createElement('span');
        connect.className = 'theia-qaap-agent-connect-chip';
        connect.textContent = nls.localize('qaap/agentPicker/connect', 'Connect');
        (button.querySelector('.theia-qaap-agent-identity-avatar') ?? button).prepend(warning);
        chevron.before(connect);
    }
}

/** Task foot / inbox agent badge. */
export function createAgentTaskBadge(options: {
    readonly agentId: string;
    readonly label: string;
    readonly labelColor?: string;
}): HTMLElement {
    const badge = document.createElement('span');
    badge.className = 'theia-mobile-projects-task-agent theia-qaap-agent-task-badge';
    appendAgentBrandIcon(badge, options.agentId, 'sm');
    const text = document.createElement('span');
    text.className = 'theia-mobile-projects-task-agent-label';
    if (options.labelColor) {
        text.style.color = options.labelColor;
    }
    text.textContent = options.label;
    badge.append(text);
    return badge;
}

/**
 * Task-foot badge for the backend self-verification result. Renders a green "Checks passed" or red
 * "Checks failed" chip; returns `undefined` for skipped/absent verification so callers can omit it.
 * The failed chip's tooltip carries the failing command + summary.
 */
export function createAgentTaskVerificationBadge(verification?: MobileProjectTaskVerification): HTMLElement | undefined {
    if (!verification || verification.status === 'skipped') {
        return undefined;
    }
    if (verification.status === 'preexisting') {
        // Red only in files the task did not touch: informative, not this task's failure.
        const neutral = document.createElement('span');
        neutral.className = 'theia-qaap-agent-task-verify-badge theia-mod-preexisting';
        const neutralIcon = document.createElement('span');
        neutralIcon.className = 'codicon codicon-info';
        neutralIcon.setAttribute('aria-hidden', 'true');
        const neutralText = document.createElement('span');
        neutralText.className = 'theia-qaap-agent-task-verify-badge-label';
        neutralText.textContent = nls.localize('qaap/mobileProjects/verifyChecksPreexisting', 'Checks already failing');
        neutral.append(neutralIcon, neutralText);
        neutral.title = nls.localize('qaap/mobileProjects/verifyChecksPreexistingTip',
            '{0} fails only in files this task did not edit, so it was left alone: {1}', verification.command, verification.summary);
        return neutral;
    }
    const passed = verification.status === 'passed';
    const badge = document.createElement('span');
    badge.className = `theia-qaap-agent-task-verify-badge ${passed ? 'theia-mod-passed' : 'theia-mod-failed'}`;
    const icon = document.createElement('span');
    icon.className = `codicon ${passed ? 'codicon-pass' : 'codicon-error'}`;
    icon.setAttribute('aria-hidden', 'true');
    const text = document.createElement('span');
    text.className = 'theia-qaap-agent-task-verify-badge-label';
    text.textContent = passed
        ? nls.localize('qaap/mobileProjects/verifyChecksPassed', 'Checks passed')
        : nls.localize('qaap/mobileProjects/verifyChecksFailed', 'Checks failed');
    badge.append(icon, text);
    badge.title = passed
        ? nls.localize('qaap/mobileProjects/verifyChecksPassedTip', 'Backend self-verification passed: {0}', verification.command)
        : nls.localize('qaap/mobileProjects/verifyChecksFailedTip', 'Backend self-verification failed ({0}): {1}',
            verification.command, verification.summary);
    return badge;
}

/** Inline meta badge (team hub subtitle, routine cards). */
export function createAgentMetaBadge(agentId: string, label?: string): HTMLElement {
    const badge = document.createElement('span');
    badge.className = 'theia-qaap-agent-meta-badge';
    appendAgentBrandIcon(badge, agentId, 'sm');
    const text = document.createElement('span');
    text.className = 'theia-qaap-agent-meta-badge-label';
    text.textContent = label ?? resolveAgentDisplayLabel(agentId);
    badge.append(text);
    return badge;
}

/** Team hub row avatar — brand icon with optional activity ring. */
export function createAgentRowAvatar(options: {
    readonly agentId: string;
    readonly state: 'running' | 'streaming' | 'failed' | 'idle';
    readonly nested?: boolean;
}): HTMLElement {
    const wrap = document.createElement('span');
    wrap.className = `theia-qaap-agent-row-avatar theia-mod-${options.state}`;
    if (options.nested) {
        wrap.classList.add('theia-mod-nested');
    }
    const icon = createAgentBrandIcon(options.agentId, options.nested ? 'sm' : 'md');
    if (icon) {
        wrap.append(icon);
    }
    if (options.state === 'running' || options.state === 'streaming') {
        const ring = document.createElement('span');
        ring.className = 'theia-qaap-agent-row-avatar-ring';
        ring.setAttribute('aria-hidden', 'true');
        wrap.append(ring);
    }
    return wrap;
}

/** Compact select + leading icon (mini composer). */
export function createAgentSelectField(options: {
    readonly className?: string;
    readonly ariaLabel: string;
    readonly onChange?: (agentId: string) => void;
}): QaapAgentSelectFieldController {
    const root = document.createElement('div');
    root.className = 'theia-qaap-agent-select-field';

    const iconHost = document.createElement('span');
    iconHost.className = 'theia-qaap-agent-select-icon';

    const select = document.createElement('select');
    select.className = options.className ?? 'theia-qaap-agent-select';
    select.setAttribute('aria-label', options.ariaLabel);

    const syncIcon = (agentId: string): void => {
        iconHost.replaceChildren();
        const icon = createAgentBrandIcon(agentId, 'sm');
        if (icon) {
            iconHost.append(icon);
        }
    };

    select.addEventListener('change', () => {
        syncIcon(select.value);
        options.onChange?.(select.value);
    });

    root.append(iconHost, select);

    return {
        root,
        select,
        getSelectedId: () => select.value,
        setAgents: (agents, selectedId) => {
            select.replaceChildren();
            for (const agent of agents) {
                const option = document.createElement('option');
                option.value = agent.id;
                option.textContent = agent.label;
                select.append(option);
            }
            const resolved = selectedId && agents.some(a => a.id === selectedId)
                ? selectedId
                : (agents[0]?.id ?? '');
            select.value = resolved;
            select.hidden = agents.length <= 1;
            select.disabled = agents.length <= 1;
            iconHost.hidden = agents.length <= 1;
            syncIcon(resolved);
        },
    };
}

export function appendSubtitleMetaPart(parent: HTMLElement, part: HTMLElement | string): void {
    if (parent.childElementCount > 0) {
        const sep = document.createElement('span');
        sep.className = 'theia-qaap-agent-meta-sep';
        sep.textContent = '·';
        sep.setAttribute('aria-hidden', 'true');
        parent.append(sep);
    }
    if (typeof part === 'string') {
        const text = document.createElement('span');
        text.className = 'theia-qaap-agent-meta-text';
        text.textContent = part;
        parent.append(text);
    } else {
        parent.append(part);
    }
}

/** Mockup-style diff stats (+128 −18). */
export function createDiffStatsLine(options: {
    readonly added?: number;
    readonly removed?: number;
    readonly fileCount?: number;
}): HTMLElement {
    const line = document.createElement('span');
    line.className = 'theia-qaap-diff-stats';
    const parts: HTMLElement[] = [];
    if ((options.added ?? 0) > 0 || (options.removed ?? 0) > 0) {
        const added = document.createElement('span');
        added.className = 'theia-qaap-diff-stats-added';
        added.textContent = `+${options.added ?? 0}`;
        parts.push(added);
        const removed = document.createElement('span');
        removed.className = 'theia-qaap-diff-stats-removed';
        removed.textContent = `−${options.removed ?? 0}`;
        parts.push(removed);
    }
    if ((options.fileCount ?? 0) > 0) {
        const files = document.createElement('span');
        files.className = 'theia-qaap-diff-stats-files';
        files.textContent = `${options.fileCount} files`;
        parts.push(files);
    }
    if (parts.length === 0) {
        line.textContent = '—';
        return line;
    }
    for (let i = 0; i < parts.length; i++) {
        if (i > 0) {
            const sep = document.createElement('span');
            sep.className = 'theia-qaap-diff-stats-sep';
            sep.textContent = ' ';
            line.append(sep);
        }
        line.append(parts[i]);
    }
    return line;
}
