// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { AIVariable } from '@theia/ai-core';
import { nls } from '@theia/core/lib/common/nls';
import { appendAgentBrandIcon } from '@theia/qaap-shared-core/lib/common/qaap-agent-branding';
import { type QaapQaiqModelOption, THEIA_CODER_AGENT_ID } from '@theia/qaap-shared-core/lib/common/qaap-agent-task-client';
import {
    filterStickyComposerSlashSections,
    type StickyComposerSlashActionId,
    type StickyComposerSlashEntry,
    type StickyComposerSlashSection,
    removeActiveSlashToken,
    renderStickyComposerSlashMenu,
} from './qaap-sticky-composer-slash-menu';
import {
    filterMcpMarketplacePlugins,
    QAAP_MCP_MARKETPLACE_PLUGINS,
} from './qaap-mcp-plugin-marketplace-catalog';
import {
    renderStickyComposerAddPluginPicker,
    renderStickyComposerRemovePluginPicker,
    type StickyComposerPluginPickerMode,
} from './qaap-sticky-composer-plugin-picker';
import { bindStickyComposerControlClick } from './qaap-sticky-composer-control-click';
import { QaapComposerInlineTokens, type QaapComposerMentionPick } from './qaap-composer-inline-tokens';

export type StickyComposerTriggerChar = '@' | '#' | '/';

export interface StickyComposerTokenOption {
    readonly id: string;
    readonly label: string;
    readonly trigger: StickyComposerTriggerChar;
    /** Payload after the trigger character (e.g. `qaiq `, `fileContext:`). */
    readonly insertBody: string;
    readonly description?: string;
    /** A row that only informs (loading, signed out, empty): shown, never inserted. */
    readonly disabled?: boolean;
    /** Extra text the query matches anywhere in (a pull request title), beyond the label prefix. */
    readonly searchText?: string;
    /** `#` pull request rows: colours the pull request icon by state. */
    readonly pullRequestState?: 'open' | 'closed' | 'merged';
    /** `#` pull request rows: the pull request the row's side button opens. */
    readonly pullRequest?: StickyComposerPullRequestTarget;
    /** What a pick writes instead of the trigger and {@link insertBody}, ending in the space that closes it. */
    readonly insertText?: string;
    /** `@` rows: the harness (and model) the mention stands for. */
    readonly mention?: QaapComposerMentionPick;
    /** `@` model rows: listed under their harness, once it is unfolded or a search finds them. */
    readonly model?: boolean;
}

/** The pull request a `#` row points at. */
export interface StickyComposerPullRequestTarget {
    readonly owner: string;
    readonly repo: string;
    readonly number: number;
    readonly url: string;
}

/** Rows a search shows at most: a harness such as OpenCode can list hundreds of models. */
const MAX_FILTERED_ROWS = 60;

/** A harness of the `@` menu with the models it can run. */
export interface StickyComposerMentionAgent {
    readonly id: string;
    readonly label: string;
    readonly models?: readonly QaapQaiqModelOption[];
}

/** Agents and models mentioned last, offered first. */
const RECENT_MENTIONS = 3;

function mentionOption(id: string, mention: QaapComposerMentionPick, extra: Partial<StickyComposerTokenOption> = {}): StickyComposerTokenOption {
    return {
        id,
        label: mention.label,
        trigger: '@',
        insertBody: `${mention.agentId} `,
        insertText: `${QaapComposerInlineTokens.mentionText(mention.label)} `,
        mention,
        ...extra,
    };
}

/** The `@` menu: each harness, then the models it can run now. */
export function buildStickyComposerMentionOptions(
    backendAgents: readonly StickyComposerMentionAgent[],
    coderAgent: { readonly name: string } | undefined,
): StickyComposerTokenOption[] {
    const options: StickyComposerTokenOption[] = [];
    if (coderAgent) {
        options.push(mentionOption(THEIA_CODER_AGENT_ID, { label: coderAgent.name, agentId: THEIA_CODER_AGENT_ID }));
    }
    for (const agent of backendAgents) {
        const models = (agent.models ?? []).filter(model => model.available !== false);
        const [first] = models;
        options.push(mentionOption(agent.id, {
            label: agent.label, agentId: agent.id,
            ...(first ? { firstModel: { provider: first.provider, vendor: first.vendor, modelId: first.modelId } } : {}),
        }));
        for (const model of models) {
            const label = (model.label?.trim() || model.modelId).replace(/(^|\/)~+/g, '$1');
            options.push(mentionOption(`${agent.id}::${model.modelId}`, {
                label,
                agentId: agent.id,
                model: { provider: model.provider, vendor: model.vendor, modelId: model.modelId },
            }, {
                description: agent.label,
                searchText: `${agent.label} ${label} ${model.modelId}`,
                model: true,
            }));
        }
    }
    return options;
}

export function buildStickyComposerSkillOptions(
    skills: readonly { readonly name: string; readonly description?: string }[],
): StickyComposerTokenOption[] {
    return skills.map(skill => ({
        id: skill.name,
        label: skill.name,
        trigger: '/',
        insertBody: `${skill.name} `,
        insertText: `${QaapComposerInlineTokens.skillText(skill.name)} `,
        description: skill.description,
    }));
}

export function buildStickyComposerVariableOptions(
    variables: readonly AIVariable[],
): StickyComposerTokenOption[] {
    return variables.map(variable => ({
        id: variable.name,
        label: variable.label ?? variable.name,
        trigger: '#',
        insertBody: formatVariableInsertBody(variable),
        description: variable.description,
    }));
}

export function formatVariableInsertBody(variable: AIVariable): string {
    const hasRequiredArg = variable.args?.some(arg => !arg.isOptional);
    if (hasRequiredArg) {
        return `${variable.name}:`;
    }
    return `${variable.name} `;
}

/** Trigger fragment (`@agent` / `#var`) ending at `caret`, if the caret is inside one. */
export function findActiveTokenQuery(
    value: string,
    caret: number,
    trigger: StickyComposerTriggerChar,
): { readonly start: number; readonly query: string } | undefined {
    const safeCaret = Math.max(0, Math.min(caret, value.length));
    // Model names carry dots (`@gpt-5.6`).
    const queryChar = trigger === '@' ? /[\w.-]/ : /[\w-]/;
    let wordStart = safeCaret;
    while (wordStart > 0 && queryChar.test(value.charAt(wordStart - 1))) {
        wordStart--;
    }
    const triggerIndex = wordStart - 1;
    if (triggerIndex < 0 || value.charAt(triggerIndex) !== trigger) {
        return undefined;
    }
    if (triggerIndex > 0 && !/\s/.test(value.charAt(triggerIndex - 1))) {
        return undefined;
    }
    return { start: triggerIndex, query: value.slice(wordStart, safeCaret) };
}

export function findActiveComposerToken(
    value: string,
    caret: number,
): { readonly start: number; readonly query: string; readonly trigger: StickyComposerTriggerChar } | undefined {
    const safeCaret = Math.max(0, Math.min(caret, value.length));
    let best: { readonly start: number; readonly query: string; readonly trigger: StickyComposerTriggerChar } | undefined;
    for (const trigger of ['@', '#', '/'] as const) {
        const active = findActiveTokenQuery(value, safeCaret, trigger);
        if (active && (!best || active.start > best.start)) {
            best = { ...active, trigger };
        }
    }
    return best;
}

/** `GPT-6.3-Astra` and `gpt 6.3 astra` are the same words. */
function words(text: string): string {
    return text.toLowerCase().replace(/[^\p{L}\p{N}.]+/gu, ' ').trim();
}

/** The agents and models that have every word of `query`, the ones that start with it first, a harness before its models. */
export function searchMentionOptions(options: readonly StickyComposerTokenOption[], query: string): StickyComposerTokenOption[] {
    const needle = words(query);
    const parts = needle.split(' ').filter(Boolean);
    const rank = (option: StickyComposerTokenOption): number => {
        const label = words(option.label);
        return label.startsWith(needle) || words(option.id).startsWith(needle) && !option.model ? 0 : ` ${label}`.includes(` ${needle}`) ? 1 : 2;
    };
    return options
        .filter(option => {
            const text = words(`${option.label} ${option.id} ${option.searchText ?? ''}`);
            return option.disabled || parts.every(part => text.includes(part));
        })
        .map((option, index) => ({ option, index, rank: rank(option) }))
        .sort((left, right) => left.rank - right.rank || Number(!!left.option.model) - Number(!!right.option.model) || left.index - right.index)
        .map(({ option }) => option);
}

/** The `@` being written with a name of several words (`@Big Pic`), as long as one of `options` starts like that. */
export function findActiveMentionPhrase(
    value: string, caret: number, options: () => readonly StickyComposerTokenOption[],
): { readonly start: number; readonly query: string; readonly trigger: '@' } | undefined {
    const match = /(?:^|\s)@([\w.()-]+(?: [\w.()-]*){1,4})$/.exec(value.slice(Math.max(0, caret - 60), caret));
    const query = match && words(match[1]);
    return match && query && options().some(option => words(option.label).startsWith(query))
        ? { start: caret - match[1].length - 1, query: match[1], trigger: '@' } : undefined;
}

export function filterTokenOptions(
    options: readonly StickyComposerTokenOption[],
    query: string,
): StickyComposerTokenOption[] {
    const needle = query.trim().toLowerCase();
    if (!needle) {
        return [...options];
    }
    return options.filter(option => {
        if (option.disabled) {
            return true;
        }
        const body = option.insertBody.trim().toLowerCase();
        const label = option.label.toLowerCase();
        return body.startsWith(needle) || label.startsWith(needle) || option.id.toLowerCase().startsWith(needle)
            || (option.searchText?.toLowerCase().includes(needle) ?? false);
    });
}

export function applyStickyComposerToken(
    value: string,
    caret: number,
    option: StickyComposerTokenOption,
    active: { readonly start: number } | undefined = findActiveTokenQuery(value, caret, option.trigger),
): { readonly value: string; readonly caret: number } {
    if (option.insertText) {
        const start = active?.start ?? Math.max(0, Math.min(caret, value.length));
        return {
            value: value.slice(0, start) + option.insertText + value.slice(active ? caret : start),
            caret: start + option.insertText.length,
        };
    }
    if (active) {
        // Mirror ChatView language completion: keep trigger and replace only the query.
        const replaceStart = active.start + 1;
        const next = value.slice(0, replaceStart) + option.insertBody + value.slice(caret);
        return { value: next, caret: replaceStart + option.insertBody.length };
    }
    const safeCaret = Math.max(0, Math.min(caret, value.length));
    const next = value.slice(0, safeCaret) + `${option.trigger}${option.insertBody}` + value.slice(safeCaret);
    return { value: next, caret: safeCaret + option.insertBody.length + 1 };
}

export interface StickyComposerTokenUi {
    readonly mentionBtn: HTMLButtonElement;
    readonly variableBtn?: HTMLButtonElement;
    refresh(): void;
    show(): void;
    hide(): void;
    dispose(): void;
}

export type StickyComposerTextField = HTMLInputElement | HTMLTextAreaElement;

/** Attaches the edge fades to a scrolling popover; returns the disposable that detaches them. */
export type StickyComposerScrollFadesAttach = (scroller: HTMLElement) => { dispose(): void };

export function attachStickyComposerMentionUi(options: {
    inputWrap: HTMLElement;
    input: StickyComposerTextField;
    getMentionOptions: () => readonly StickyComposerTokenOption[];
    getVariableOptions?: () => readonly StickyComposerTokenOption[];
    getSkillOptions?: () => readonly StickyComposerTokenOption[];
    getSlashMenuSections?: () => readonly StickyComposerSlashSection[];
    onSlashAction?: (actionId: StickyComposerSlashActionId, prompt: string) => void | Promise<void>;
    getInstalledMcpServerSlugs?: () => readonly string[];
    onInstallMcpPlugin?: (pluginId: string) => void | Promise<void>;
    onRemoveMcpServer?: (slug: string) => void | Promise<void>;
    onBrowseMcpMarketplace?: () => void | Promise<void>;
    onDraftChange: (value: string) => void;
    afterInputChange?: () => void;
    mentionButtonTitle: string;
    variableButtonTitle?: string;
    /** Injected by the browser caller so the popover shows edge fades only while it is open. */
    attachScrollFades?: StickyComposerScrollFadesAttach;
    /** The side button of a `#` row: opens exactly that pull request next to the chat, without mentioning it. */
    onOpenPullRequest?: (pullRequest: StickyComposerPullRequestTarget) => void;
    /** Options that load later (the `#` pull requests) call back here; the open menu repaints with them. */
    subscribeOptionsChanged?: (listener: () => void) => { dispose(): void };
    /** The harnesses are still being asked for their models: a name that is not in the `@` menu can still come. */
    isMentionLoading?: () => boolean;
}): StickyComposerTokenUi {
    const {
        inputWrap,
        input,
        getMentionOptions,
        getVariableOptions,
        getSkillOptions,
        getSlashMenuSections,
        onSlashAction,
        getInstalledMcpServerSlugs,
        onInstallMcpPlugin,
        onRemoveMcpServer,
        onBrowseMcpMarketplace,
        onDraftChange,
        afterInputChange,
        mentionButtonTitle,
        variableButtonTitle,
        attachScrollFades,
        onOpenPullRequest,
        subscribeOptionsChanged,
        isMentionLoading,
    } = options;
    /** The user closed the menu of this token: options that load later do not bring it back. */
    let dismissed = false;
    inputWrap.classList.add('theia-mod-mention-host');

    const mentionBtn = document.createElement('button');
    mentionBtn.type = 'button';
    mentionBtn.className = 'theia-mobile-projects-sticky-composer-mention';
    mentionBtn.title = mentionButtonTitle;
    mentionBtn.setAttribute('aria-label', mentionButtonTitle);
    mentionBtn.setAttribute('aria-haspopup', 'listbox');
    mentionBtn.setAttribute('aria-expanded', 'false');
    mentionBtn.innerHTML = '<span class="codicon codicon-mention" aria-hidden="true"></span>';

    let variableBtn: HTMLButtonElement | undefined;
    if (getVariableOptions) {
        variableBtn = document.createElement('button');
        variableBtn.type = 'button';
        variableBtn.className = 'theia-mobile-projects-sticky-composer-variable';
        const title = variableButtonTitle ?? mentionButtonTitle;
        variableBtn.title = title;
        variableBtn.setAttribute('aria-label', title);
        variableBtn.setAttribute('aria-haspopup', 'listbox');
        variableBtn.setAttribute('aria-expanded', 'false');
        variableBtn.innerHTML = '<span class="codicon codicon-git-pull-request" aria-hidden="true"></span>';
    }

    const popover = document.createElement('div');
    popover.className = 'theia-mobile-projects-sticky-composer-mention-popover theia-mod-floating';
    popover.hidden = true;
    popover.setAttribute('role', 'listbox');

    const list = document.createElement('div');
    list.className = 'theia-mobile-projects-sticky-composer-mention-list';
    // The rows scroll inside the popover, so the edge fades never let the page show through its background.
    const scroller = document.createElement('div');
    scroller.className = 'theia-mobile-projects-sticky-composer-mention-scroll';
    scroller.append(list);
    popover.append(scroller);
    document.body.append(popover);

    let dismissTimer: ReturnType<typeof setTimeout> | undefined;
    let pickingFromPopover = false;
    let forcedTrigger: StickyComposerTriggerChar | undefined;
    const expandedSlashSections = new Set<string>();
    /** Harnesses whose models are shown while the menu is open. */
    const expandedModelAgents = new Set<string>();
    let slashPluginPanel: StickyComposerPluginPickerMode | undefined;
    let scrollFades: { dispose(): void } | undefined;

    /** Fades are attached on open and detached on close, so a hidden popover carries no fade classes. */
    const openScrollFades = (): void => {
        if (!scrollFades && attachScrollFades) {
            scrollFades = attachScrollFades(scroller);
        }
    };
    const closeScrollFades = (): void => {
        scrollFades?.dispose();
        scrollFades = undefined;
    };

    const positionPopover = (): void => {
        const wrapRect = inputWrap.getBoundingClientRect();
        const rect = (wrapRect.width > 0 && wrapRect.height > 0) ? wrapRect : input.getBoundingClientRect();
        const gap = 8;
        const horizontalInset = 8;
        const maxWidth = Math.max(0, window.innerWidth - horizontalInset * 2);
        const width = Math.min(rect.width, maxWidth);
        const left = Math.min(
            Math.max(horizontalInset, rect.left),
            window.innerWidth - width - horizontalInset,
        );
        popover.style.left = `${left}px`;
        popover.style.width = `${width}px`;
        popover.style.right = 'auto';
        popover.style.top = 'auto';
        popover.style.bottom = `${Math.max(gap, window.innerHeight - rect.top + gap)}px`;
    };

    const onViewportChange = (): void => {
        if (!popover.hidden) {
            positionPopover();
        }
    };

    const clearDismissTimer = (): void => {
        if (dismissTimer !== undefined) {
            clearTimeout(dismissTimer);
            dismissTimer = undefined;
        }
    };

    const setExpanded = (expanded: boolean): void => {
        mentionBtn.setAttribute('aria-expanded', expanded ? 'true' : 'false');
        variableBtn?.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    };

    const hide = (): void => {
        clearDismissTimer();
        popover.hidden = true;
        closeScrollFades();
        popover.classList.remove('theia-mod-slash-menu', 'theia-mod-plugin-picker');
        inputWrap.classList.remove('theia-mod-mention-popover-open');
        forcedTrigger = undefined;
        expandedSlashSections.clear();
        expandedModelAgents.clear();
        slashPluginPanel = undefined;
        list.className = 'theia-mobile-projects-sticky-composer-mention-list';
        setExpanded(false);
    };

    const findActive = (caret: number): ReturnType<typeof findActiveComposerToken> =>
        findActiveComposerToken(input.value, caret) ?? findActiveMentionPhrase(input.value, caret, getMentionOptions);

    const optionsForTrigger = (trigger: StickyComposerTriggerChar): readonly StickyComposerTokenOption[] => {
        if (trigger === '@') {
            return getMentionOptions();
        }
        if (trigger === '/') {
            return getSkillOptions?.() ?? [];
        }
        return getVariableOptions?.() ?? [];
    };

    const commitSlashEntry = (entry: StickyComposerSlashEntry): void => {
        const caret = input.selectionStart ?? input.value.length;
        const stripped = removeActiveSlashToken(input.value, caret);
        if (entry.kind === 'skill') {
            const token: StickyComposerTokenOption = {
                id: entry.label,
                label: entry.label,
                trigger: '/',
                insertBody: entry.insertBody ?? `${entry.label} `,
                insertText: `${QaapComposerInlineTokens.skillText(entry.label)} `,
                description: entry.description,
            };
            commitToken(token);
            return;
        }
        if (entry.kind === 'action' && entry.insertBody) {
            // A command of the message: always its first word, wherever the menu was opened.
            const value = `/${entry.insertBody}${stripped.value.trimStart()}`;
            input.value = value;
            onDraftChange(value);
            input.setSelectionRange(value.length, value.length);
            afterInputChange?.();
            hide();
            input.focus();
            return;
        }
        if (entry.actionId === 'add-plugin' || entry.actionId === 'remove-plugin') {
            slashPluginPanel = entry.actionId;
            renderList();
            positionPopover();
            popover.hidden = false;
            openScrollFades();
            inputWrap.classList.add('theia-mod-mention-popover-open');
            setExpanded(true);
            input.focus();
            return;
        }
        if (entry.actionId) {
            input.value = stripped.value;
            onDraftChange(stripped.value);
            input.setSelectionRange(stripped.caret, stripped.caret);
            afterInputChange?.();
            hide();
            void onSlashAction?.(entry.actionId, stripped.value.trim());
            input.focus();
            return;
        }
        hide();
        input.focus();
    };

    const finishPluginPicker = (): void => {
        const caret = input.selectionStart ?? input.value.length;
        const stripped = removeActiveSlashToken(input.value, caret);
        input.value = stripped.value;
        onDraftChange(stripped.value);
        input.setSelectionRange(stripped.caret, stripped.caret);
        afterInputChange?.();
        hide();
        input.focus();
    };

    const renderPluginPicker = (query: string): number => {
        popover.classList.add('theia-mod-slash-menu', 'theia-mod-plugin-picker');
        if (slashPluginPanel === 'add-plugin') {
            const installed = new Set(getInstalledMcpServerSlugs?.() ?? []);
            const plugins = filterMcpMarketplacePlugins(QAAP_MCP_MARKETPLACE_PLUGINS, query, installed);
            return renderStickyComposerAddPluginPicker({
                list,
                plugins,
                onBack: () => {
                    slashPluginPanel = undefined;
                    renderList();
                    positionPopover();
                },
                onSelectPlugin: plugin => {
                    pickingFromPopover = true;
                    void Promise.resolve(onInstallMcpPlugin?.(plugin.id)).finally(() => {
                        pickingFromPopover = false;
                        finishPluginPicker();
                    });
                },
                onBrowseMarketplace: () => {
                    pickingFromPopover = true;
                    void Promise.resolve(onBrowseMcpMarketplace?.()).finally(() => {
                        pickingFromPopover = false;
                        finishPluginPicker();
                    });
                },
                onPickStart: () => { pickingFromPopover = true; },
            });
        }
        if (slashPluginPanel === 'remove-plugin') {
            const installed = [...(getInstalledMcpServerSlugs?.() ?? [])].sort();
            return renderStickyComposerRemovePluginPicker({
                list,
                installedSlugs: installed,
                onBack: () => {
                    slashPluginPanel = undefined;
                    renderList();
                    positionPopover();
                },
                onRemoveSlug: slug => {
                    pickingFromPopover = true;
                    void Promise.resolve(onRemoveMcpServer?.(slug)).finally(() => {
                        pickingFromPopover = false;
                        finishPluginPicker();
                    });
                },
                onPickStart: () => { pickingFromPopover = true; },
            });
        }
        return 0;
    };

    const renderSlashMenu = (query: string): number => {
        popover.classList.remove('theia-mod-plugin-picker');
        popover.classList.add('theia-mod-slash-menu');
        const sections = filterStickyComposerSlashSections(getSlashMenuSections?.() ?? [], query);
        return renderStickyComposerSlashMenu({
            list,
            sections,
            expandedSections: expandedSlashSections,
            onToggleSection: sectionId => {
                expandedSlashSections.add(sectionId);
                renderList();
            },
            onSelectEntry: commitSlashEntry,
            onPickStart: () => { pickingFromPopover = true; },
        });
    };

    const renderList = (): void => {
        list.replaceChildren();
        if (slashPluginPanel) {
            const caret = input.selectionStart ?? input.value.length;
            const active = findActiveComposerToken(input.value, caret);
            const query = active?.trigger === '/' ? active.query : '';
            renderPluginPicker(query);
            return;
        }
        const caret = input.selectionStart ?? input.value.length;
        let active = findActive(caret);
        if (forcedTrigger) {
            const forced = findActiveTokenQuery(input.value, caret, forcedTrigger);
            active = {
                start: forced?.start ?? Math.max(0, caret - 1),
                query: forced?.query ?? '',
                trigger: forcedTrigger,
            };
        }
        if (!active) {
            return;
        }
        if (active.trigger === '/' && getSlashMenuSections) {
            if (renderSlashMenu(active.query) === 0) {
                return;
            }
            return;
        }
        popover.classList.remove('theia-mod-slash-menu');
        list.className = 'theia-mobile-projects-sticky-composer-mention-list';
        const all = optionsForTrigger(active.trigger);
        const searching = active.query.trim().length > 0;
        if (active.trigger === '@' && !searching) {
            renderAgents(all);
            return;
        }
        const found = active.trigger === '@' ? searchMentionOptions(all, active.query) : searching ? filterTokenOptions(all, active.query) : all;
        for (const token of found.slice(0, searching ? MAX_FILTERED_ROWS : undefined)) {
            list.append(createOption(token, searching));
        }
        if (found.length === 0 && isWaitingForModels(active)) {
            const loading = createHeading(nls.localize('qaap/composer/mentionLoading', 'Loading models…'));
            loading.classList.add('theia-mod-loading');
            loading.setAttribute('role', 'status');
            list.append(loading);
        }
    };

    /** Only the word being typed waits: with a space after it, it is text. */
    const isWaitingForModels = (active: ReturnType<typeof findActiveComposerToken>): boolean =>
        active?.trigger === '@' && !/\s/.test(active.query) && (isMentionLoading?.() ?? false);

    const createHeading = (text: string): HTMLElement => {
        const heading = document.createElement('div');
        heading.className = 'theia-mobile-projects-sticky-composer-mention-heading';
        heading.textContent = text;
        return heading;
    };

    /** The `@` menu before a search: who was mentioned last, then every agent, each with its models folded. */
    const renderAgents = (all: readonly StickyComposerTokenOption[]): void => {
        const recent = QaapComposerInlineTokens.recentPicks()
            .map(pick => all.find(option => option.mention?.agentId === pick.agentId && option.mention.model?.modelId === pick.model?.modelId))
            .filter((option, index, found): option is StickyComposerTokenOption => !!option && found.indexOf(option) === index)
            .slice(0, RECENT_MENTIONS);
        if (recent.length > 0) {
            list.append(createHeading(nls.localize('qaap/composer/mention/recent', 'Recent')), ...recent.map(option => createOption(option, true)),
                createHeading(nls.localize('qaap/composer/mention/agents', 'Agents')));
        }
        const agents = all.filter(option => !option.model);
        for (const agent of agents) {
            const agentId = agent.mention?.agentId ?? agent.id;
            const models = all.filter(option => option.model && option.mention?.agentId === agentId);
            const open = models.length > 0 && (agents.length === 1 || expandedModelAgents.has(agentId));
            const row = createOption(agent, false);
            list.append(models.length > 0 ? createAgentRow(row as HTMLButtonElement, agent.label, agentId, models.length, open) : row);
            if (open) {
                list.append(...models.map(model => createOption(model, false)));
            }
        }
    };

    /** An agent and the button with how many models it has, which shows or folds them under it. */
    const createAgentRow = (option: HTMLButtonElement, label: string, agentId: string, count: number, open: boolean): HTMLElement => {
        const row = document.createElement('div');
        row.className = 'theia-mobile-projects-sticky-composer-mention-row';
        row.setAttribute('role', 'presentation');
        option.dataset.modelsOf = agentId;
        const models = document.createElement('button');
        models.type = 'button';
        models.className = 'theia-mobile-projects-sticky-composer-mention-models';
        models.tabIndex = -1;
        models.setAttribute('aria-expanded', String(open));
        models.setAttribute('aria-label', nls.localize('qaap/composer/mention/modelsOf', 'Models of {0}', label));
        const text = document.createElement('span');
        text.textContent = count === 1 ? nls.localize('qaap/composer/mention/oneModel', '1 model') : nls.localize('qaap/composer/mention/models', '{0} models', String(count));
        const chevron = document.createElement('span');
        chevron.className = `codicon ${open ? 'codicon-chevron-up' : 'codicon-chevron-down'}`;
        chevron.setAttribute('aria-hidden', 'true');
        models.append(text, chevron);
        bindStickyComposerControlClick(models, ev => {
            ev.preventDefault();
            ev.stopPropagation();
            toggleModels(agentId, !open);
        }, { onPressStart: () => { pickingFromPopover = true; } });
        row.append(option, models);
        return row;
    };

    const toggleModels = (agentId: string, open: boolean): void => {
        const { scrollTop } = scroller;
        if (open) {
            expandedModelAgents.add(agentId);
        } else {
            expandedModelAgents.delete(agentId);
        }
        focusedToken = agentId;
        renderList();
        markFocused();
        scroller.scrollTop = scrollTop;
        const row = list.querySelector<HTMLElement>(`[data-models-of="${CSS.escape(agentId)}"]`);
        // Its models are what was asked for: they must not open below the edge.
        (open ? row?.parentElement?.nextElementSibling?.nextElementSibling ?? row : row)?.scrollIntoView?.({ block: 'nearest' });
        pickingFromPopover = false;
        input.focus();
    };

    /** `named`: also says which harness a model runs with. */
    const createOption = (token: StickyComposerTokenOption, named: boolean): HTMLElement => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'theia-mobile-projects-sticky-composer-mention-option';
        btn.setAttribute('role', 'option');
        btn.dataset.tokenId = token.id;
        btn.dataset.tokenTrigger = token.trigger;
        const main = document.createElement('span');
        main.className = 'theia-mobile-projects-sticky-composer-mention-option-main';
        if (token.trigger === '@') {
            appendAgentBrandIcon(main, token.mention?.agentId ?? token.id, 'sm');
            btn.classList.toggle('theia-mod-model', token.model === true);
        } else if (token.trigger === '/') {
            const icon = document.createElement('span');
            icon.className = 'codicon codicon-book theia-mobile-projects-sticky-composer-mention-option-icon';
            icon.setAttribute('aria-hidden', 'true');
            main.prepend(icon);
        } else if (token.trigger === '#' && !token.disabled) {
            const state = token.pullRequestState ?? 'open';
            const icon = document.createElement('span');
            icon.className = `codicon ${state === 'merged' ? 'codicon-git-merge' : state === 'closed' ? 'codicon-git-pull-request-closed' : 'codicon-git-pull-request'} `
                + `theia-mobile-projects-sticky-composer-mention-option-icon theia-mod-pr-${state}`;
            icon.setAttribute('aria-hidden', 'true');
            main.prepend(icon);
        }
        const label = document.createElement('span');
        label.className = 'theia-mobile-projects-sticky-composer-mention-option-label';
        label.textContent = token.label;
        main.append(label);
        if (token.disabled) {
            btn.disabled = true;
            btn.classList.add('theia-mod-placeholder');
            btn.setAttribute('aria-disabled', 'true');
            btn.append(main);
            return btn;
        }
        const hint = document.createElement('span');
        // Under its harness a model needs no harness name; among others it does. A harness needs no hint at all.
        hint.hidden = token.trigger === '@' && (token.model !== true || !named);
        btn.classList.toggle('theia-mod-nested', token.model === true && !named);
        hint.className = 'theia-mobile-projects-sticky-composer-mention-option-hint';
        hint.textContent = token.description?.trim() || `${token.trigger}${token.insertBody.trimEnd()}`;
        btn.title = token.description?.trim() ? `${token.label} ${token.description.trim()}` : token.label;
        btn.append(main, hint);
        bindStickyComposerControlClick(btn, ev => {
            ev.preventDefault();
            ev.stopPropagation();
            commitToken(token);
            pickingFromPopover = false;
        }, {
            onPressStart: () => {
                pickingFromPopover = true;
            },
        });
        const pullRequest = token.pullRequest;
        return pullRequest && onOpenPullRequest ? createPullRequestRow(btn, token.label, pullRequest) : btn;
    };

    /** A `#` row with its side button: the row mentions the pull request, the button opens it next to the chat. */
    const createPullRequestRow = (option: HTMLElement, label: string, pullRequest: StickyComposerPullRequestTarget): HTMLElement => {
        const row = document.createElement('div');
        row.className = 'theia-mobile-projects-sticky-composer-mention-row';
        row.setAttribute('role', 'presentation');
        const open = document.createElement('button');
        open.type = 'button';
        open.className = 'theia-mobile-projects-sticky-composer-mention-aside';
        open.tabIndex = -1;
        const title = nls.localize('qaap/composer/pullRequests/openAside', 'Open {0} in the side panel', label);
        open.title = title;
        open.setAttribute('aria-label', title);
        const icon = document.createElement('span');
        icon.className = 'codicon codicon-layout-sidebar-right-off';
        icon.setAttribute('aria-hidden', 'true');
        open.append(icon);
        bindStickyComposerControlClick(open, ev => {
            ev.preventDefault();
            ev.stopPropagation();
            pickingFromPopover = false;
            hide();
            onOpenPullRequest?.(pullRequest);
        }, { onPressStart: () => { pickingFromPopover = true; } });
        row.append(option, open);
        return row;
    };

    /** The row Enter picks is marked from the start: the first one, or the one the user was on. */
    let focusedToken: string | undefined;
    const markFocused = (): void => {
        const buttons = [...list.querySelectorAll<HTMLButtonElement>('.theia-mobile-projects-sticky-composer-mention-option:not(:disabled)')];
        const kept = focusedToken === undefined ? undefined : buttons.find(btn => btn.dataset.modelsOf === focusedToken) ?? buttons.find(btn => btn.dataset.tokenId === focusedToken);
        const target = kept ?? buttons[0];
        for (const btn of buttons) {
            btn.classList.toggle('theia-mod-focused', btn === target);
        }
        focusedToken = undefined;
    };

    const show = (): void => {
        clearDismissTimer();
        renderList();
        if (!list.childElementCount) {
            hide();
            return;
        }
        markFocused();
        positionPopover();
        popover.hidden = false;
        openScrollFades();
        inputWrap.classList.add('theia-mod-mention-popover-open');
        setExpanded(true);
    };

    const commitToken = (token: StickyComposerTokenOption): void => {
        if (token.disabled) {
            return;
        }
        const pick = token.mention && QaapComposerInlineTokens.rememberPick(token.mention, token.model ? token.description : undefined);
        const written = pick ? { ...token, insertText: `${QaapComposerInlineTokens.mentionText(pick.label)} ` } : token;
        const caret = input.selectionStart ?? input.value.length;
        const applied = applyStickyComposerToken(input.value, caret, written, token.trigger === '@' ? findActiveTokenQuery(input.value, caret, '@') ?? findActiveMentionPhrase(input.value, caret, getMentionOptions) : undefined);
        input.value = applied.value;
        onDraftChange(applied.value);
        input.setSelectionRange(applied.caret, applied.caret);
        afterInputChange?.();
        dismissed = true;
        hide();
        input.focus();
    };

    const refresh = (): void => {
        if (popover.hidden) {
            // A name typed before its harness answered found nothing and closed the menu.
            if (!dismissed && input.ownerDocument.activeElement === input && findActive(input.selectionStart ?? input.value.length)?.trigger === '@') {
                show();
            }
            return;
        }
        const focused = list.querySelector<HTMLElement>('.theia-mobile-projects-sticky-composer-mention-option.theia-mod-focused');
        focusedToken = focused?.dataset.modelsOf ?? focused?.dataset.tokenId;
        renderList();
        markFocused();
        if (!list.childElementCount) {
            hide();
            return;
        }
        positionPopover();
    };

    const insertTrigger = (trigger: StickyComposerTriggerChar): void => {
        const caret = input.selectionStart ?? input.value.length;
        const active = findActiveTokenQuery(input.value, caret, trigger);
        if (!active) {
            const next = input.value.slice(0, caret) + trigger + input.value.slice(caret);
            input.value = next;
            onDraftChange(next);
            input.setSelectionRange(caret + 1, caret + 1);
            afterInputChange?.();
        }
        forcedTrigger = trigger;
        show();
        input.focus();
    };

    const openTrigger = (trigger: StickyComposerTriggerChar): void => {
        if (popover.hidden) {
            insertTrigger(trigger);
        } else if (forcedTrigger === trigger) {
            hide();
        } else {
            forcedTrigger = trigger;
            show();
        }
    };

    bindStickyComposerControlClick(mentionBtn, ev => {
        ev.stopPropagation();
        openTrigger('@');
    });

    if (variableBtn) {
        bindStickyComposerControlClick(variableBtn, ev => {
            ev.stopPropagation();
            openTrigger('#');
        });
    }

    const onInput = (): void => {
        forcedTrigger = undefined;
        dismissed = false;
        const caret = input.selectionStart ?? input.value.length;
        const active = findActive(caret);
        if (active || slashPluginPanel) {
            show();
        } else {
            slashPluginPanel = undefined;
            hide();
        }
    };

    const onBlur = (): void => {
        dismissTimer = setTimeout(() => {
            if (!pickingFromPopover) {
                hide();
            }
            pickingFromPopover = false;
        }, 120);
    };

    const focusOption = (buttons: readonly HTMLButtonElement[], next: number): void => {
        buttons.forEach((btn, i) => btn.classList.toggle('theia-mod-focused', i === next));
        // The list is taller than the popover once it holds models: the focused row must stay in view.
        buttons[next]?.scrollIntoView?.({ block: 'nearest' });
    };

    const onKeyDown = (ev: KeyboardEvent): void => {
        if (ev.key === 'Escape' && !popover.hidden) {
            ev.preventDefault();
            ev.stopPropagation();
            if (slashPluginPanel) {
                slashPluginPanel = undefined;
                renderList();
                positionPopover();
                return;
            }
            dismissed = true;
            hide();
            return;
        }
        if (popover.hidden) {
            return;
        }
        const buttons = [
            ...list.querySelectorAll<HTMLButtonElement>(
                // Informative rows (loading, signed out) are not choices: arrows skip them and Enter still sends.
                '.theia-mobile-projects-sticky-composer-mention-option:not(:disabled), '
                + '.theia-mobile-projects-sticky-composer-slash-option, '
                + '.theia-mobile-projects-sticky-composer-plugin-picker-option',
            ),
        ];
        if (!buttons.length) {
            if (ev.key === 'Enter' && isWaitingForModels(findActive(input.selectionStart ?? input.value.length))) {
                // Sent now, the message would go out in the middle of a name.
                ev.preventDefault();
            }
            return;
        }
        const current = buttons.findIndex(btn => btn.classList.contains('theia-mod-focused'));
        if (ev.key === 'ArrowDown') {
            ev.preventDefault();
            focusOption(buttons, current < 0 ? 0 : Math.min(current + 1, buttons.length - 1));
        } else if (ev.key === 'ArrowUp') {
            ev.preventDefault();
            focusOption(buttons, current < 0 ? buttons.length - 1 : Math.max(current - 1, 0));
        } else if ((ev.key === 'ArrowRight' || ev.key === 'ArrowLeft') && buttons[current]?.dataset.modelsOf
            && expandedModelAgents.has(buttons[current].dataset.modelsOf!) === (ev.key === 'ArrowLeft')) {
            ev.preventDefault();
            toggleModels(buttons[current].dataset.modelsOf!, ev.key === 'ArrowRight');
        } else if (ev.key === 'Enter' || ev.key === 'Tab') {
            const focused = buttons.find(btn => btn.classList.contains('theia-mod-focused')) ?? buttons[0];
            if (focused) {
                ev.preventDefault();
                ev.stopPropagation();
                const pluginId = focused.dataset.pluginId;
                if (pluginId) {
                    focused.click();
                    return;
                }
                const pluginSlug = focused.dataset.pluginSlug;
                if (pluginSlug) {
                    focused.click();
                    return;
                }
                const slashEntryId = focused.dataset.slashEntryId;
                if (slashEntryId && getSlashMenuSections) {
                    const entry = getSlashMenuSections()
                        .flatMap(section => section.entries)
                        .find(candidate => candidate.id === slashEntryId);
                    if (entry) {
                        commitSlashEntry(entry);
                    }
                    return;
                }
                const id = focused.dataset.tokenId;
                const trigger = focused.dataset.tokenTrigger as StickyComposerTriggerChar | undefined;
                const pool = trigger
                    ? optionsForTrigger(trigger)
                    : [...getMentionOptions(), ...(getVariableOptions?.() ?? []), ...(getSkillOptions?.() ?? [])];
                const token = pool.find(entry => entry.id === id && entry.trigger === trigger);
                if (token) {
                    commitToken(token);
                }
            }
        }
    };

    input.addEventListener('input', onInput);
    input.addEventListener('blur', onBlur);
    input.addEventListener('keydown', onKeyDown);
    const optionsSubscription = subscribeOptionsChanged?.(() => refresh());
    window.addEventListener('resize', onViewportChange);
    window.addEventListener('scroll', onViewportChange, true);
    window.visualViewport?.addEventListener('resize', onViewportChange);
    window.visualViewport?.addEventListener('scroll', onViewportChange);

    return {
        mentionBtn,
        variableBtn,
        refresh,
        show,
        hide,
        dispose: () => {
            optionsSubscription?.dispose();
            clearDismissTimer();
            input.removeEventListener('input', onInput);
            input.removeEventListener('blur', onBlur);
            input.removeEventListener('keydown', onKeyDown);
            window.removeEventListener('resize', onViewportChange);
            window.removeEventListener('scroll', onViewportChange, true);
            window.visualViewport?.removeEventListener('resize', onViewportChange);
            window.visualViewport?.removeEventListener('scroll', onViewportChange);
            closeScrollFades();
            popover.remove();
        },
    };
}
