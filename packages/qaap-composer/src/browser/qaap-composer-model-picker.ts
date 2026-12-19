// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import { attachQaapScrollEdgeFades } from '@theia/qaap-mobile-shell/lib/browser/qaap-scroll-edge-fades';
import { appendAgentBrandIcon } from '@theia/qaap-shared-core/lib/common/qaap-agent-branding';
import {
    QaapAgentEffort,
    type QaapAgentEffortLevel,
    type QaapAgentEffortSupport,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-effort';
import {
    QAAP_AGENT_APPROVAL_POLICIES,
    type QaapAgentApprovalPolicyId,
    type QaapAgentApprovalPolicyOption,
} from '@theia/qaap-shared-core/lib/common/qaap-sticky-composer-approval-policy';
import {
    QaapComposerModelPickerModel,
    type QaapPickerState,
} from '../common/qaap-composer-model-picker-model';

/** Connection state of a harness as the picker shows it; `unknown` (probe pending) shows nothing new. */
export type QaapComposerHarnessConnection = 'connected' | 'disconnected' | 'not-installed' | 'unknown';

export interface QaapComposerModelPickerProps {
    readonly state: QaapPickerState;
    /**
     * Connection state per harness id. A `disconnected` harness is marked on the rail and its sign-in-locked rows
     * get a trailing "Sign in" hint; a `not-installed` harness is marked on the rail and its rows get a trailing
     * "Install" hint, so the user sees it is not usable before picking it. Other states look as before.
     */
    readonly harnessConnection?: Readonly<Record<string, QaapComposerHarnessConnection | undefined>>;
    readonly effort: { readonly support?: QaapAgentEffortSupport; readonly current?: QaapAgentEffortLevel };
    /** Access block of the footer. Omitted where no approval policy applies (a side chat): no access menu is drawn. */
    readonly approval?: {
        readonly current: QaapAgentApprovalPolicyId;
        readonly options?: readonly QaapAgentApprovalPolicyOption[];
    };
    /** Narrow viewport: the number shortcuts are desktop-only. */
    readonly isMobile?: boolean;
    readonly onSelectModel: (agentId: string, modelId: string) => void;
    /**
     * Picking a model whose only blocker is the missing harness session: opens the sign-in dialog, which selects the
     * model once the sign-in is confirmed. Such a row looks like any other; there is no separate Sign in button.
     */
    readonly onSignIn?: (agentId: string, modelId: string) => void;
    readonly onSelectEffort: (level: QaapAgentEffortLevel) => void;
    readonly onSelectApproval: (policyId: QaapAgentApprovalPolicyId) => void;
    readonly onToggleFavorite: (key: string) => void;
    readonly onQuery: (query: string) => void;
    readonly onRail: (selection: 'favorites' | string) => void;
    readonly onClose: () => void;
    /** Connection strip above the list when the selected harness needs a sign-in or an API key. */
    readonly connect?: { readonly message: string; readonly actionLabel: string; readonly onAction: () => void };
    /** Secondary action under the list: adds another provider to a harness that is already connected. */
    readonly connectAnother?: { readonly label: string; readonly onAction: () => void };
}

interface PickerHostState {
    props: QaapComposerModelPickerProps;
    /** Footer menu currently open: the access presets or the effort levels. */
    openMenu: FooterMenuKey | undefined;
    /** Tears down the harness rail listeners of the previous paint. */
    disposeRail?: () => void;
    /** Edge fades on the model list of the current paint. */
    disposeRowFades?: () => void;
    /** Rail selection last scrolled into view, so searches and effort changes do not fight the user's scroll. */
    revealedRailSelection?: string;
    /**
     * Document listener that picks a model by Cmd/Ctrl+1..9 while the picker is open, wherever focus is (the picker
     * opens from a pill click, so focus is often on the page). Installed on open, removed by the dispose.
     */
    disposeDocumentKeys?: () => void;
}

/** Latest props per picker root, so one keydown listener serves every re-render. */
const hostStates = new WeakMap<HTMLElement, PickerHostState>();

const SHORTCUT_LIMIT = 9;

/**
 * Paints the model picker (harness rail, model list, effort column and access footer) into `host`.
 * Re-rendering replaces the content; the search input is rebuilt, so callers keep the query in state.
 */
export function renderQaapComposerModelPicker(host: HTMLElement, props: QaapComposerModelPickerProps): void {
    const previous = hostStates.get(host);
    const openMenu = previous?.openMenu;
    previous?.disposeRail?.();
    previous?.disposeRowFades?.();
    // The search field is the node the user types into: it is kept across repaints, focus included.
    const previousInput = host.querySelector<HTMLInputElement>('.qaap-model-picker-search input') ?? undefined;
    const hadFocus = previousInput !== undefined && document.activeElement === previousInput;
    const selection: [number | null, number | null] = hadFocus
        ? [previousInput.selectionStart, previousInput.selectionEnd]
        : [null, null];
    if (!previous) {
        host.addEventListener('keydown', event => handlePickerKeydown(host, event));
    }
    const railSelection = props.state.railSelection;
    const reveal = previous?.revealedRailSelection !== railSelection;
    const rail = renderRail(props);
    const opening = !previous?.disposeDocumentKeys;
    hostStates.set(host, {
        props,
        openMenu,
        disposeRail: attachRailScroll(rail.frame, rail.nav),
        revealedRailSelection: railSelection,
        disposeDocumentKeys: previous?.disposeDocumentKeys ?? attachDocumentShortcutKeys(host),
    });

    const root = document.createElement('div');
    root.className = 'qaap-model-picker';
    const body = document.createElement('div');
    body.className = 'qaap-model-picker-body';
    body.append(rail.frame, renderList(host, props));
    root.append(body, renderFooter(host, props));
    host.replaceChildren(root);
    const input = root.querySelector<HTMLInputElement>('.qaap-model-picker-search input');
    if (input && previousInput && input !== previousInput) {
        input.replaceWith(previousInput);
    }
    const kept = root.querySelector<HTMLInputElement>('.qaap-model-picker-search input');
    if (kept && props.state.query && !hadFocus) {
        kept.value = props.state.query;
    }
    const focusInPicker = document.activeElement instanceof Node && host.contains(document.activeElement);
    if (kept && hadFocus) {
        kept.focus({ preventScroll: true });
        kept.setSelectionRange(selection[0], selection[1]);
    } else if (kept && !props.isMobile && (!focusInPicker || opening)) {
        // Desktop: the picker takes focus when it opens (search field), so typing filters and its keys reach it.
        // Mobile keeps focus where it is so the on-screen keyboard does not pop up.
        kept.focus({ preventScroll: true });
    }
    if (reveal) {
        rail.nav.querySelector<HTMLElement>('.qaap-model-picker-rail-item.theia-mod-selected')
            ?.scrollIntoView?.({ inline: 'nearest', block: 'nearest' });
    }
}

/** Picker popover height: the same for every harness, 440px or 70vh, and never past the space above the pill. */
export function pickerPopoverHeight(pillTop: number, viewportHeight: number): number {
    const gap = 8;
    const margin = 16;
    return Math.max(0, Math.min(440, viewportHeight * 0.7, pillTop - gap - margin));
}

/** Removes the harness rail listeners once the picker is gone; the host is no longer painted. */
export function disposeQaapComposerModelPicker(host: HTMLElement): void {
    const state = hostStates.get(host);
    state?.disposeRail?.();
    state?.disposeRowFades?.();
    state?.disposeDocumentKeys?.();
    if (state) {
        state.disposeRail = undefined;
        state.disposeRowFades = undefined;
        state.disposeDocumentKeys = undefined;
    }
}

/**
 * Cmd/Ctrl+1..9 picks the Nth listed model while the picker is open, even when focus is outside it. Keys typed
 * inside the picker are left to its own keydown handler, so nothing is handled twice.
 */
function attachDocumentShortcutKeys(host: HTMLElement): () => void {
    const doc = host.ownerDocument;
    const listener = (event: KeyboardEvent): void => {
        if (event.defaultPrevented || !host.isConnected || (event.target instanceof Node && host.contains(event.target))) {
            return;
        }
        if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && /^[1-9]$/.test(event.key)) {
            handlePickerKeydown(host, event);
            return;
        }
        // Focus fell outside the picker (button that opened it, page, etc.): typing still filters on desktop.
        const isExternalInput = event.target instanceof HTMLElement
            && (event.target.tagName === 'INPUT' || event.target.tagName === 'TEXTAREA' || event.target.isContentEditable);
        if (!isExternalInput && !hostStates.get(host)?.props.isMobile) {
            typeIntoSearch(host, event);
        }
    };
    doc.addEventListener('keydown', listener);
    return () => doc.removeEventListener('keydown', listener);
}

function renderRail(props: QaapComposerModelPickerProps): { frame: HTMLElement; nav: HTMLElement } {
    const frame = document.createElement('div');
    frame.className = 'qaap-model-picker-rail-frame';
    const nav = document.createElement('nav');
    nav.className = 'qaap-model-picker-rail';
    nav.setAttribute('aria-label', nls.localize('qaap/composer/picker/rail', 'Harnesses'));
    const favoritesLabel = nls.localize('qaap/composer/picker/favorites', 'Favorites');
    nav.append(railButton({
        title: favoritesLabel,
        selected: props.state.railSelection === 'favorites',
        onClick: () => props.onRail('favorites'),
        icon: 'codicon-star-full',
    }));
    for (const harness of props.state.harnesses) {
        const notInstalled = isHarnessNotInstalled(props, harness.id);
        const disconnected = !notInstalled && isHarnessDisconnected(props, harness.id);
        const button = railButton({
            title: harness.label,
            selected: props.state.railSelection === harness.id,
            onClick: () => props.onRail(harness.id),
        });
        const brand = appendAgentBrandIcon(button, harness.id, 'sm');
        if (!brand) {
            button.textContent = harness.label.slice(0, 1);
        }
        if (notInstalled) {
            // The accessible name stays the harness label; the state goes in the tooltip and the description.
            const installMessage = nls.localize('qaap/composer/picker/harnessNotInstalled', '{0} is not installed — install it to use it', harness.label);
            button.title = installMessage;
            button.setAttribute('aria-description', installMessage);
            button.classList.add('is-not-installed');
            const marker = document.createElement('span');
            marker.className = 'codicon codicon-cloud-download qaap-model-picker-rail-not-installed';
            marker.setAttribute('aria-hidden', 'true');
            button.append(marker);
        } else if (disconnected) {
            // The accessible name stays the harness label; the state goes in the tooltip and the description.
            const notConnected = nls.localize('qaap/composer/picker/harnessNotConnected', '{0} is not connected — sign in to use it', harness.label);
            button.title = notConnected;
            button.setAttribute('aria-description', notConnected);
            button.classList.add('is-disconnected');
            const marker = document.createElement('span');
            marker.className = 'codicon codicon-plug qaap-model-picker-rail-disconnected';
            marker.setAttribute('aria-hidden', 'true');
            button.append(marker);
        }
        nav.append(button);
    }
    frame.append(nav, railArrow('start', nls.localize('qaap/composer/picker/railScrollStart', 'Show earlier harnesses')));
    frame.append(railArrow('end', nls.localize('qaap/composer/picker/railScrollEnd', 'Show more harnesses')));
    return { frame, nav };
}

function railArrow(side: 'start' | 'end', title: string): HTMLButtonElement {
    const arrow = document.createElement('button');
    arrow.type = 'button';
    arrow.className = `qaap-model-picker-rail-arrow is-${side}`;
    arrow.title = title;
    arrow.setAttribute('aria-label', title);
    arrow.tabIndex = -1;
    const glyph = document.createElement('span');
    glyph.className = `codicon codicon-chevron-${side === 'start' ? 'left' : 'right'}`;
    glyph.setAttribute('aria-hidden', 'true');
    arrow.append(glyph);
    return arrow;
}

/** Steps the rail by roughly three items; reduced motion jumps instead of animating. */
const RAIL_ARROW_ITEMS = 3;
const RAIL_ITEM_STEP_FALLBACK = 42;

function prefersReducedMotion(): boolean {
    return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/**
 * Keeps the rail's edge fades on the axis it scrolls (Y on desktop, X in the narrow layout), translates
 * a vertical wheel into horizontal travel on the horizontal rail, and wires the discrete arrows.
 * Returns the teardown.
 */
function attachRailScroll(frame: HTMLElement, nav: HTMLElement): () => void {
    const disposables: Array<() => void> = [];
    const listen = <K extends keyof HTMLElementEventMap>(
        target: HTMLElement,
        type: K,
        handler: (event: HTMLElementEventMap[K]) => void,
        options?: AddEventListenerOptions
    ): void => {
        target.addEventListener(type, handler, options);
        disposables.push(() => target.removeEventListener(type, handler, options));
    };
    const isHorizontal = (): boolean => getComputedStyle(nav).flexDirection === 'row';
    // The fades follow the rail's orientation; a layout change re-attaches them on the other axis.
    let fades: { dispose(): void } | undefined;
    let fadeAxis: 'x' | 'y' | undefined;
    const syncFades = (horizontal: boolean): void => {
        const axis = horizontal ? 'x' : 'y';
        if (fadeAxis === axis) {
            return;
        }
        fades?.dispose();
        fades = attachQaapScrollEdgeFades(nav, { axis });
        fadeAxis = axis;
    };
    const update = (): void => {
        const horizontal = isHorizontal();
        nav.classList.toggle('theia-mod-horizontal', horizontal);
        syncFades(horizontal);
    };
    const step = (): number => {
        const item = nav.querySelector<HTMLElement>('.qaap-model-picker-rail-item');
        const gap = parseFloat(getComputedStyle(nav).columnGap) || 0;
        return item ? (item.offsetWidth + gap) * RAIL_ARROW_ITEMS : RAIL_ITEM_STEP_FALLBACK * RAIL_ARROW_ITEMS;
    };
    listen(nav, 'wheel', event => {
        if (!isHorizontal() || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) {
            return;
        }
        const max = nav.scrollWidth - nav.clientWidth;
        const canMove = event.deltaY > 0 ? nav.scrollLeft < max - 1 : nav.scrollLeft > 1;
        if (canMove) {
            event.preventDefault();
            nav.scrollLeft += event.deltaY;
        }
    }, { passive: false });
    frame.querySelectorAll<HTMLButtonElement>('.qaap-model-picker-rail-arrow').forEach(arrow => {
        const direction = arrow.classList.contains('is-start') ? -1 : 1;
        listen(arrow, 'click', event => {
            event.preventDefault();
            nav.scrollBy({ left: direction * step(), behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
        });
    });
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver === 'function') {
        observer = new ResizeObserver(update);
        observer.observe(nav);
        disposables.push(() => observer?.disconnect());
    }
    disposables.push(() => {
        fades?.dispose();
        fades = undefined;
        fadeAxis = undefined;
    });
    update();
    return () => disposables.forEach(dispose => dispose());
}

/** True when the props say the harness is signed out; `connected`, `not-installed` and `unknown` never count. */
function isHarnessDisconnected(props: QaapComposerModelPickerProps, agentId: string): boolean {
    return props.harnessConnection?.[agentId] === 'disconnected';
}

/** True when the props say the harness CLI is not installed on this workspace. */
function isHarnessNotInstalled(props: QaapComposerModelPickerProps, agentId: string): boolean {
    return props.harnessConnection?.[agentId] === 'not-installed';
}

function railButton(options: { title: string; selected: boolean; onClick: () => void; icon?: string }): HTMLButtonElement {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'qaap-model-picker-rail-item';
    button.classList.toggle('theia-mod-selected', options.selected);
    button.title = options.title;
    button.setAttribute('aria-label', options.title);
    button.setAttribute('aria-pressed', String(options.selected));
    if (options.icon) {
        const glyph = document.createElement('span');
        glyph.className = `codicon ${options.icon}`;
        glyph.setAttribute('aria-hidden', 'true');
        button.append(glyph);
    }
    button.addEventListener('click', ev => {
        ev.preventDefault();
        options.onClick();
    });
    return button;
}

function renderList(host: HTMLElement, props: QaapComposerModelPickerProps): HTMLElement {
    const section = document.createElement('section');
    section.className = 'qaap-model-picker-list';

    const search = document.createElement('label');
    search.className = 'qaap-model-picker-search';
    const glass = document.createElement('span');
    glass.className = 'codicon codicon-search';
    glass.setAttribute('aria-hidden', 'true');
    const input = document.createElement('input');
    input.type = 'search';
    input.placeholder = nls.localize('qaap/composer/picker/searchModels', 'Search models…');
    input.setAttribute('aria-label', input.placeholder);
    input.autocomplete = 'off';
    input.addEventListener('input', () => (hostStates.get(host)?.props ?? props).onQuery(input.value));
    input.addEventListener('keydown', ev => {
        if (ev.key === 'Enter') {
            ev.preventDefault();
            // Enter picks the first row that is not locked; a sign-in row counts (it opens the sign-in).
            const first = visibleRows(host).find(row => !row.disabled && row.getAttribute('aria-disabled') !== 'true');
            first?.click();
        } else if (ev.key === 'ArrowDown') {
            ev.preventDefault();
            visibleRows(host)[0]?.focus();
        }
    });
    search.append(glass, input);

    // A harness that needs a sign-in gets a compact action at the end of the search row instead of
    // a warning strip; the explanation stays as its tooltip and accessible name.
    if (props.connect) {
        const action = document.createElement('button');
        action.type = 'button';
        action.className = 'qaap-model-picker-connect-action';
        action.textContent = props.connect.actionLabel;
        action.title = props.connect.message;
        action.setAttribute('aria-label', `${props.connect.actionLabel}: ${props.connect.message}`);
        action.addEventListener('click', ev => {
            // Inside the search <label>: keep the click from also focusing the input.
            ev.preventDefault();
            ev.stopPropagation();
            props.connect?.onAction();
        });
        search.append(action);
    }
    const rows = document.createElement('div');
    rows.className = 'qaap-model-picker-rows';
    rows.setAttribute('role', 'listbox');
    // Fades only on the edge where models sit below or above the fold.
    const rowFades = attachQaapScrollEdgeFades(rows);
    const state = hostStates.get(host);
    if (state) {
        state.disposeRowFades = () => rowFades.dispose();
    }
    const models = QaapComposerModelPickerModel.visibleModels(props.state);
    const favorites = new Set(props.state.favorites);
    const compact = !props.isMobile;
    // Pi lists the models of every provider connected in Pi: the provider is named on each row only when they mix.
    const piVendors = new Set(props.state.models.filter(model => model.agentId === 'pi' && model.vendor).map(model => model.vendor));
    const showPiProvider = piVendors.size > 1;
    models.forEach((model, index) => {
        const key = QaapComposerModelPickerModel.favoriteKey(model.agentId, model.modelId);
        const isCurrent = model.agentId === props.state.currentAgentId && model.modelId === props.state.currentModelId;
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'qaap-model-picker-row';
        row.setAttribute('role', 'option');
        row.setAttribute('aria-selected', String(isCurrent));
        row.dataset.agentId = model.agentId;
        row.dataset.modelId = model.modelId;
        // A sign-in-locked row is not selectable, but stays clickable (not natively disabled) so the click can
        // open the harness sign-in. Any other locked row is natively disabled and does nothing.
        // A row locked only by the missing session is shown and picked like any other: picking it opens the
        // sign-in, the same for every harness whether or not it can report its session. Any other lock disables it.
        const signInLocked = !model.available && model.signInRequired === true && !!props.onSignIn;
        const locked = !model.available && !signInLocked;
        row.disabled = locked;
        row.setAttribute('aria-disabled', String(locked));
        row.classList.toggle('theia-mod-disabled', locked);
        row.classList.toggle('theia-mod-current', isCurrent);
        // The row shows the name only; the full model id is the tooltip.
        row.title = locked ? (model.unavailableReason ?? model.modelId) : model.modelId;
        row.addEventListener('click', ev => {
            ev.preventDefault();
            if (signInLocked) {
                props.onSignIn?.(model.agentId, model.modelId);
                return;
            }
            if (!model.available) {
                return;
            }
            props.onSelectModel(model.agentId, model.modelId);
        });
        row.addEventListener('keydown', ev => moveRowFocus(host, ev));
        appendAgentBrandIcon(row, model.agentId, 'sm');
        const label = document.createElement('span');
        label.className = 'qaap-model-picker-row-label';
        label.textContent = model.label;
        row.append(label);
        if (showPiProvider && model.agentId === 'pi' && model.providerLabel) {
            const provider = document.createElement('span');
            provider.className = 'qaap-model-picker-row-provider';
            provider.textContent = model.providerLabel;
            row.append(provider);
        }
        // A row of an uninstalled harness says "Install" up front (even for Free models, which still need the CLI);
        // otherwise a row that opens the sign-in says "Sign in" (a Free model of a signed-out harness still runs: no hint).
        const notInstalled = isHarnessNotInstalled(props, model.agentId);
        if (notInstalled) {
            const install = document.createElement('span');
            install.className = 'qaap-model-picker-row-signin qaap-model-picker-row-install';
            install.textContent = nls.localize('qaap/composer/picker/rowInstall', 'Install');
            row.append(install);
        } else if (signInLocked) {
            const signIn = document.createElement('span');
            signIn.className = 'qaap-model-picker-row-signin';
            signIn.textContent = nls.localize('qaap/composer/picker/rowSignIn', 'Sign in');
            row.append(signIn);
        }
        if (model.tier) {
            const tier = document.createElement('span');
            tier.className = 'qaap-model-picker-row-paid';
            tier.textContent = model.tier === 'free'
                ? nls.localize('qaap/composer/picker/free', 'Free')
                : nls.localize('qaap/composer/picker/pro', 'Pro');
            row.append(tier);
        } else if (model.paid) {
            const paid = document.createElement('span');
            paid.className = 'qaap-model-picker-row-paid';
            paid.textContent = nls.localize('qaap/composer/picker/paid', 'Paid');
            row.append(paid);
        }
        if (isCurrent) {
            const check = document.createElement('span');
            check.className = 'codicon codicon-check qaap-model-picker-check';
            check.setAttribute('aria-hidden', 'true');
            row.append(check);
        }
        const star = document.createElement('span');
        star.className = 'qaap-model-picker-star';
        star.classList.toggle('theia-mod-favorite', favorites.has(key));
        star.setAttribute('role', 'button');
        star.setAttribute('aria-label', nls.localize('qaap/composer/picker/toggleFavorite', 'Favorite'));
        star.title = nls.localize('qaap/composer/picker/toggleFavorite', 'Favorite');
        star.innerHTML = `<span class="codicon ${favorites.has(key) ? 'codicon-star-full' : 'codicon-star-empty'}" aria-hidden="true"></span>`;
        star.addEventListener('click', ev => {
            ev.preventDefault();
            ev.stopPropagation();
            props.onToggleFavorite(key);
        });
        row.append(star);
        if (compact && index < SHORTCUT_LIMIT) {
            const shortcut = document.createElement('kbd');
            shortcut.className = 'qaap-model-picker-shortcut';
            shortcut.textContent = `⌘${index + 1}`;
            row.append(shortcut);
        }
        rows.append(row);
    });
    if (models.length === 0) {
        const empty = document.createElement('p');
        empty.className = 'qaap-model-picker-empty';
        if (props.state.loading) {
            // Still loading: say so, and keep "No models match." for a list that has actually answered.
            rows.setAttribute('aria-busy', 'true');
            empty.setAttribute('role', 'status');
            empty.textContent = nls.localize('qaap/composer/picker/loadingModels', 'Loading models…');
        } else {
            empty.textContent = nls.localize('qaap/composer/picker/noModels', 'No models match.');
        }
        rows.append(empty);
    }
    section.append(search, rows);
    if (props.connectAnother) {
        const another = document.createElement('button');
        another.type = 'button';
        another.className = 'qaap-model-picker-connect-another';
        another.textContent = props.connectAnother.label;
        another.addEventListener('click', ev => {
            ev.preventDefault();
            props.connectAnother?.onAction();
        });
        section.append(another);
    }
    return section;
}

type FooterMenuKey = 'access' | 'effort';

interface FooterMenuItem {
    readonly label: string;
    readonly iconClass?: string;
    readonly checked: boolean;
    readonly onSelect: () => void;
}

/**
 * One footer control with its menu: the effort and the access controls share this markup and CSS.
 * The menu opens above the control; `openMenu` in the host state keeps it open across repaints.
 */
function createFooterMenu(
    host: HTMLElement,
    key: FooterMenuKey,
    trigger: { readonly iconClass: string; readonly label: string; readonly title: string },
    items: readonly FooterMenuItem[],
): HTMLElement {
    const wrap = document.createElement('div');
    wrap.className = `qaap-model-picker-menu-wrap qaap-model-picker-${key}-wrap`;
    const open = hostStates.get(host)?.openMenu === key;

    const menu = document.createElement('ul');
    menu.className = 'qaap-model-picker-access-menu';
    menu.setAttribute('role', 'menu');
    menu.hidden = !open;
    for (const item of items) {
        const li = document.createElement('li');
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'qaap-model-picker-access-option';
        button.setAttribute('role', 'menuitemradio');
        button.setAttribute('aria-checked', String(item.checked));
        button.classList.toggle('theia-mod-current', item.checked);
        if (item.iconClass) {
            const glyph = document.createElement('span');
            glyph.className = `codicon ${item.iconClass}`;
            glyph.setAttribute('aria-hidden', 'true');
            button.append(glyph);
        }
        const text = document.createElement('span');
        text.textContent = item.label;
        button.append(text);
        if (item.checked) {
            const check = document.createElement('span');
            check.className = 'codicon codicon-check qaap-model-picker-menu-check';
            check.setAttribute('aria-hidden', 'true');
            button.append(check);
        }
        button.addEventListener('click', ev => {
            ev.preventDefault();
            setOpenMenu(host, undefined);
            item.onSelect();
        });
        li.append(button);
        menu.append(li);
    }

    const control = document.createElement('button');
    control.type = 'button';
    control.className = `qaap-model-picker-access qaap-model-picker-${key}`;
    control.title = trigger.title;
    control.setAttribute('aria-label', trigger.title);
    control.setAttribute('aria-haspopup', 'menu');
    control.setAttribute('aria-expanded', String(open));
    const glyph = document.createElement('span');
    glyph.className = `codicon ${trigger.iconClass}`;
    glyph.setAttribute('aria-hidden', 'true');
    const text = document.createElement('span');
    text.textContent = trigger.label;
    const chevron = document.createElement('span');
    chevron.className = 'codicon codicon-chevron-down';
    chevron.setAttribute('aria-hidden', 'true');
    control.append(glyph, text, chevron);
    control.addEventListener('click', ev => {
        ev.preventDefault();
        setOpenMenu(host, hostStates.get(host)?.openMenu === key ? undefined : key);
    });
    wrap.append(control, menu);
    return wrap;
}

function renderFooter(host: HTMLElement, props: QaapComposerModelPickerProps): HTMLElement {
    const footer = document.createElement('footer');
    footer.className = 'qaap-model-picker-footer';
    const approval = props.approval;

    const left = document.createElement('div');
    left.className = 'qaap-model-picker-footer-left';
    const effortCurrent = props.effort.current;
    if (props.effort.support && effortCurrent) {
        const levelLabel = QaapAgentEffort.label(effortCurrent);
        left.append(createFooterMenu(host, 'effort', {
            iconClass: 'codicon-zap',
            label: levelLabel,
            title: nls.localize('qaap/composer/picker/effortTitle', 'Effort: {0}', levelLabel),
        }, props.effort.support.levels.map(level => ({
            label: QaapAgentEffort.label(level),
            checked: level === effortCurrent,
            onSelect: () => props.onSelectEffort(level),
        }))));
    }

    const right = document.createElement('div');
    right.className = 'qaap-model-picker-footer-right';
    if (approval) {
        const options = approval.options ?? QAAP_AGENT_APPROVAL_POLICIES;
        const current = options.find(option => option.id === approval.current) ?? options[0];
        right.append(createFooterMenu(host, 'access', {
            iconClass: current.toolbarIconClass,
            label: current.label,
            title: nls.localize('qaap/composer/picker/accessTitle', 'Access: {0}', current.label),
        }, options.map(option => ({
            label: option.label,
            iconClass: option.sheetIconClass,
            checked: option.id === approval.current,
            onSelect: () => props.onSelectApproval(option.id),
        }))));
    }

    footer.append(left, right);
    // Nothing to show (no effort, no access): no footer at all.
    footer.hidden = left.childElementCount === 0 && right.childElementCount === 0;
    return footer;
}

/** Opens one footer menu (closing the other) in place, without repainting the list. */
function setOpenMenu(host: HTMLElement, key: FooterMenuKey | undefined): void {
    const state = hostStates.get(host);
    if (!state) {
        return;
    }
    state.openMenu = key;
    for (const menuKey of ['access', 'effort'] as const) {
        const wrap = host.querySelector<HTMLElement>(`.qaap-model-picker-${menuKey}-wrap`);
        const menu = wrap?.querySelector<HTMLElement>('.qaap-model-picker-access-menu');
        const control = wrap?.querySelector<HTMLElement>(`.qaap-model-picker-${menuKey}`);
        if (menu) {
            menu.hidden = key !== menuKey;
        }
        control?.setAttribute('aria-expanded', String(key === menuKey));
    }
}

function visibleRows(host: HTMLElement): HTMLButtonElement[] {
    return Array.from(host.querySelectorAll<HTMLButtonElement>('.qaap-model-picker-row'));
}

/**
 * Typing while focus is on a row, a rail button or nowhere keeps filtering: the keystroke goes to the search field,
 * as in a combobox. Returns whether the key was taken.
 */
function typeIntoSearch(host: HTMLElement, event: KeyboardEvent): boolean {
    const typed = event.key.length === 1 && event.key !== ' ' && !event.ctrlKey && !event.metaKey && !event.altKey;
    if (!typed && event.key !== 'Backspace') {
        return false;
    }
    const input = host.querySelector<HTMLInputElement>('.qaap-model-picker-search input');
    if (!input || event.target === input) {
        return false;
    }
    event.preventDefault();
    event.stopPropagation();
    input.focus();
    input.value = typed ? input.value + event.key : input.value.slice(0, -1);
    const view = input.ownerDocument.defaultView ?? window;
    input.dispatchEvent(new view.Event('input', { bubbles: true }));
    return true;
}

function moveRowFocus(host: HTMLElement, event: KeyboardEvent): void {
    if (typeIntoSearch(host, event)) {
        return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') {
        return;
    }
    event.preventDefault();
    const rows = visibleRows(host);
    const index = rows.indexOf(event.currentTarget as HTMLButtonElement);
    const next = event.key === 'ArrowDown' ? rows[index + 1] : rows[index - 1];
    if (next) {
        next.focus();
    } else if (event.key === 'ArrowUp') {
        host.querySelector<HTMLInputElement>('.qaap-model-picker-search input')?.focus();
    }
}

/** Escape closes; Cmd/Ctrl+1..9 picks that row; the arrow keys and Enter work inside the list. */
function handlePickerKeydown(host: HTMLElement, event: KeyboardEvent): void {
    const state = hostStates.get(host);
    if (!state) {
        return;
    }
    if (event.target instanceof Element && event.target.closest('.qaap-model-picker-rail') && typeIntoSearch(host, event)) {
        return;
    }
    if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        if (state.openMenu) {
            setOpenMenu(host, undefined);
            return;
        }
        state.props.onClose();
        return;
    }
    if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && /^[1-9]$/.test(event.key) && !state.props.isMobile) {
        const index = Number(event.key) - 1;
        const models = QaapComposerModelPickerModel.visibleModels(state.props.state);
        const model = models[index];
        if (!model) {
            return;
        }
        event.preventDefault();
        if (model.available) {
            state.props.onSelectModel(model.agentId, model.modelId);
        } else if (model.signInRequired === true && state.props.onSignIn) {
            state.props.onSignIn(model.agentId, model.modelId);
        }
    }
}
