// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0

import { QAAP_OFFICE_CONTEXT, QAAP_OFFICE_CONTEXT_RESULT, QaapOfficeContextRequest } from '../common/qaap-office-apps';
import { officeButton, officeLabels } from './viewer';

type SelectionText = string | (() => string | Promise<string>);
type SelectionAnchor = HTMLElement | Range;

export interface OfficeSelection {
    /** Sends a question about a selection straight to the conversation. */
    ask(anchor: HTMLElement, label: string, text: string, question: string): void;
    show(anchor: SelectionAnchor, selection: string, context: SelectionText): void;
    hide(): void;
    /** True while the menu is shown, so a viewer can decide whether to bring it back after a scroll. */
    visible(): boolean;
    /** True when the target is part of the menu, so the document selection must not dismiss it. */
    contains(target: EventTarget | null): boolean;
    dispose(): void;
}

export interface OfficeSelectionOptions {
    /**
     * `page` (documents, slides, PDF) offers Add to chat, Ask and Copy. `grid` (spreadsheets) shows the sheet and
     * range as a muted label, then Add and Ask; the grid copies with Cmd/Ctrl+C instead.
     */
    readonly variant?: 'page' | 'grid';
}

type SelectionIcon = 'add' | 'ask' | 'copy' | 'check';

const ICON_PATHS: Readonly<Record<SelectionIcon, string>> = {
    add: '<rect x="2" y="2.5" width="12" height="9" rx="2.5"/><path d="M8 5v4M6 7h4"/><path d="M5.5 14.5l1.5-3"/>',
    ask: '<circle cx="8" cy="8" r="6"/><path d="M6.1 6.3a1.9 1.9 0 1 1 2.6 1.8c-.5.2-.7.6-.7 1.1"/><path d="M8 11.4h.01"/>',
    copy: '<rect x="5.5" y="5.5" width="8" height="8" rx="1.6"/><path d="M10.5 3.6v-.1A1.5 1.5 0 0 0 9 2H3.5A1.5 1.5 0 0 0 2 3.5V9a1.5 1.5 0 0 0 1.5 1.5h.1"/>',
    check: '<path d="M3 8.5l3.2 3.1L13 4.8"/>',
};

const COPIED_FEEDBACK_MS = 1200;
const SELECTION_DEBOUNCE_MS = 120;

let contextRequestId = 0;

function selectionIcon(name: SelectionIcon): HTMLSpanElement {
    const icon = document.createElement('span');
    icon.className = 'office-selection-icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.innerHTML = '<svg viewBox="0 0 16 16" width="16" height="16" focusable="false" fill="none" stroke="currentColor"'
        + ' stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">' + ICON_PATHS[name] + '</svg>';
    return icon;
}

/** The async Clipboard API may be unavailable in the sandboxed frame, so the legacy command is the fallback. */
export async function copyText(text: string): Promise<boolean> {
    try {
        await navigator.clipboard.writeText(text);
        return true;
    } catch {
        // Fall through to the legacy copy command, which still runs inside the click's user activation.
    }
    const field = document.createElement('textarea');
    field.className = 'office-copy-field';
    field.value = text;
    field.setAttribute('readonly', '');
    document.body.append(field);
    field.select();
    try {
        return document.execCommand('copy');
    } catch {
        return false;
    } finally {
        field.remove();
    }
}

/** Gap kept between the selection menu and the viewer's edges, in pixels. */
export const SELECTION_MENU_INSET = 8;

/**
 * Left edge of the selection menu: centred on its anchor, then clamped so the whole menu stays inside `edges` with `inset`
 * pixels to spare on each side. A menu wider than the viewer is pinned to the left inset.
 */
export function selectionMenuLeft(
    anchorCenter: number,
    menuWidth: number,
    edges: { readonly left: number; readonly right: number },
    inset: number = SELECTION_MENU_INSET,
): number {
    const centred = anchorCenter - menuWidth / 2;
    return Math.max(edges.left + inset, Math.min(edges.right - menuWidth - inset, centred));
}

export function createOfficeSelection(viewport: HTMLElement, scroller: HTMLElement, options: OfficeSelectionOptions = {}): OfficeSelection {
    const labels = officeLabels();
    const grid = options.variant === 'grid';
    const actions = document.createElement('div');
    // The grid menu sits above the sticky header bands and corner, which use z-index up to 60.
    actions.className = grid ? 'office-selection office-selection-grid' : 'office-selection';
    actions.hidden = true;
    const question = document.createElement('textarea');
    question.maxLength = 2000;
    question.rows = 2;
    question.setAttribute('aria-label', labels.question ?? '');
    question.placeholder = labels.question ?? '';
    const status = document.createElement('span');
    status.setAttribute('role', 'status');
    let anchor: SelectionAnchor | undefined;
    let context: SelectionText = '';
    let label = '';
    let pending: number | undefined;
    let timeout: ReturnType<typeof setTimeout>;
    let copyTimer: ReturnType<typeof setTimeout> | undefined;
    let asking = false;

    const place = (): void => {
        if (!anchor || !(anchor instanceof Range ? anchor.commonAncestorContainer.isConnected : anchor.isConnected)) {
            actions.hidden = true;
            return;
        }
        const target = anchor.getBoundingClientRect();
        const bounds = viewport.getBoundingClientRect();
        const scroll = scroller.getBoundingClientRect();
        const leftEdge = Math.max(bounds.left, scroll.left);
        const rightEdge = Math.min(bounds.right, scroll.left + scroller.clientWidth);
        const bottomEdge = scroll.top + scroller.clientHeight;
        actions.hidden = target.bottom <= scroll.top || target.top >= bottomEdge || target.right <= leftEdge || target.left >= rightEdge;
        if (actions.hidden) {
            return;
        }
        const inset = SELECTION_MENU_INSET;
        actions.style.maxWidth = `${Math.max(1, rightEdge - leftEdge - 2 * inset)}px`;
        const center = (Math.max(target.left, leftEdge) + Math.min(target.right, rightEdge)) / 2;
        const left = selectionMenuLeft(center, actions.offsetWidth, { left: leftEdge, right: rightEdge }, inset);
        const above = target.top - actions.offsetHeight - inset;
        const below = target.bottom + inset;
        const topLimit = scroll.top + inset;
        const footer = document.getElementById('office-floating-controls')?.firstElementChild;
        const usableBottom = footer ? Math.min(bottomEdge, footer.getBoundingClientRect().top) : bottomEdge;
        const bottomLimit = Math.max(topLimit, usableBottom - actions.offsetHeight - inset);
        const top = above >= topLimit && above <= bottomLimit ? above
            : below >= topLimit && below <= bottomLimit ? below
                : Math.max(topLimit, Math.min(bottomLimit, target.top + inset));
        actions.dataset.side = top === above ? 'above' : top === below ? 'below' : 'inside';
        actions.style.setProperty('--office-selection-arrow', `${Math.max(13, Math.min(actions.offsetWidth - 13, center - left))}px`);
        actions.style.left = `${left - bounds.left}px`;
        actions.style.top = `${top - bounds.top}px`;
    };
    const mode = (ask: boolean): void => {
        asking = ask;
        question.hidden = send.hidden = cancel.hidden = !ask;
        add.hidden = askButton.hidden = divider.hidden = copy.hidden = ask;
        locationLabel.hidden = !grid || ask;
        status.hidden = true;
        if (ask) {
            question.focus();
        }
        place();
    };
    const submit = async (value?: string): Promise<void> => {
        if (pending !== undefined) {
            return;
        }
        const file = document.getElementById('office-filename')?.textContent;
        if (!file) {
            return;
        }
        const id = ++contextRequestId;
        pending = id;
        add.disabled = send.disabled = cancel.disabled = true;
        timeout = setTimeout(() => complete(false), 30000);
        try {
            const text = typeof context === 'string' ? context : await context();
            if (pending !== id) {
                return;
            }
            const request: QaapOfficeContextRequest = {
                type: QAAP_OFFICE_CONTEXT,
                id,
                file: file.slice(0, 512),
                selection: label.slice(0, 256),
                text: text.slice(0, 12000),
                excerpt: anchor instanceof Range || undefined,
                question: value,
            };
            window.parent.postMessage(request, '*');
        } catch {
            if (pending === id) {
                complete(false);
            }
        }
    };
    const copyCurrent = async (): Promise<void> => {
        if (typeof context !== 'string' || !context) {
            return;
        }
        if (!await copyText(context)) {
            return;
        }
        clearTimeout(copyTimer);
        copy.replaceChildren(selectionIcon('check'));
        copy.setAttribute('aria-label', labels.copied ?? '');
        copy.title = labels.copied ?? '';
        copyTimer = setTimeout(restoreCopy, COPIED_FEEDBACK_MS);
    };
    const restoreCopy = (): void => {
        copy.replaceChildren(selectionIcon('copy'));
        copy.setAttribute('aria-label', labels.copy ?? '');
        copy.title = labels.copy ?? '';
    };
    const add = officeButton(grid ? labels.add ?? '' : labels.addToChat ?? '', () => { void submit(); });
    add.className = 'office-selection-action';
    add.title = labels.addToChat ?? '';
    add.prepend(selectionIcon('add'));
    const askButton = officeButton(labels.ask ?? '', () => mode(true));
    askButton.className = 'office-selection-action';
    askButton.prepend(selectionIcon('ask'));
    const divider = document.createElement('span');
    divider.className = 'office-selection-divider';
    divider.setAttribute('aria-hidden', 'true');
    const copy = officeButton('', () => { void copyCurrent(); });
    copy.className = 'office-selection-copy';
    copy.setAttribute('aria-label', labels.copy ?? '');
    copy.title = labels.copy ?? '';
    copy.append(selectionIcon('copy'));
    const locationLabel = document.createElement('span');
    locationLabel.className = 'office-selection-location';
    locationLabel.hidden = !grid;
    const send = officeButton(labels.send ?? '', () => {
        const value = question.value.trim();
        if (value) {
            void submit(value);
        }
    });
    const cancel = officeButton(labels.cancel ?? '', () => {
        mode(false);
        askButton.focus();
    });
    if (grid) {
        actions.append(locationLabel, divider, add, askButton, question, send, cancel, status);
    } else {
        actions.append(add, askButton, divider, copy, question, send, cancel, status);
    }
    viewport.append(actions);

    const complete = (ok: boolean): void => {
        clearTimeout(timeout);
        pending = undefined;
        add.disabled = send.disabled = cancel.disabled = false;
        const sent = asking;
        if (ok && asking) {
            mode(false);
            question.value = '';
        }
        status.textContent = ok ? (sent ? labels.sent : labels.added) ?? '' : labels.noComposer ?? '';
        status.hidden = false;
        place();
    };
    const receive = (event: MessageEvent): void => {
        if (event.source === window.parent && event.data?.type === QAAP_OFFICE_CONTEXT_RESULT
            && pending !== undefined && event.data.id === pending) {
            complete(event.data.ok === true);
        }
    };
    question.addEventListener('keydown', event => {
        if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault();
            send.click();
        } else if (event.key === 'Escape') {
            event.stopPropagation();
            cancel.click();
        }
    });
    const resize = new ResizeObserver(place);
    resize.observe(viewport);
    if (viewport !== scroller) {
        resize.observe(scroller);
    }
    // Scrolling starts a new reading position, so the menu waits for a new selection.
    const onScroll = (): void => {
        if (!asking && pending === undefined) {
            hide();
        }
    };
    scroller.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('message', receive);

    const hide = (): void => {
        clearTimeout(timeout);
        pending = undefined;
        add.disabled = send.disabled = cancel.disabled = false;
        anchor = undefined;
        actions.hidden = true;
    };
    return {
        ask(next, selection, text, value) {
            this.show(next, selection, text);
            asking = true;
            void submit(value);
        },
        show(next, selection, text) {
            hide();
            anchor = next;
            context = text;
            label = selection;
            locationLabel.textContent = selection;
            question.value = '';
            mode(false);
        },
        hide,
        visible: () => !actions.hidden,
        contains: target => target instanceof Node && actions.contains(target),
        dispose() {
            hide();
            clearTimeout(copyTimer);
            resize.disconnect();
            scroller.removeEventListener('scroll', onScroll);
            window.removeEventListener('message', receive);
            actions.remove();
        },
    };
}

interface OfficePageSelection {
    readonly element: HTMLElement;
    readonly number: number;
    readonly text: SelectionText;
}

/** Offer Add to chat, Ask and Copy for the text the user selects inside a rendered page or slide. */
export function bindOfficePageSelection(
    viewport: HTMLElement,
    surface: HTMLElement,
    unit: string,
    resolvePage: (element: Element) => OfficePageSelection | undefined,
): () => void {
    const selection = createOfficeSelection(viewport, viewport.parentElement!);
    const events = new AbortController();
    const options = { signal: events.signal };
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pressing = false;
    const pageOf = (node: Node): OfficePageSelection | undefined => {
        const element = node instanceof Element ? node : node.parentElement;
        return element && surface.contains(element) ? resolvePage(element) : undefined;
    };
    const check = (): void => {
        timer = undefined;
        // Pressing or typing in the menu collapses the document selection; that must not dismiss the menu.
        if (pressing || selection.contains(document.activeElement)) {
            return;
        }
        const textSelection = document.getSelection();
        const range = textSelection?.rangeCount && !textSelection.isCollapsed ? textSelection.getRangeAt(0) : undefined;
        const text = range ? textSelection!.toString().trim() : '';
        const first = range && text ? pageOf(range.startContainer) : undefined;
        const last = range && text ? pageOf(range.endContainer) : undefined;
        if (!range || !first || !last) {
            selection.hide();
            return;
        }
        const location = first.number === last.number ? String(first.number) : `${first.number}–${last.number}`;
        selection.show(range.cloneRange(), `${unit} ${location}`, text);
    };
    const schedule = (): void => {
        clearTimeout(timer);
        timer = setTimeout(check, SELECTION_DEBOUNCE_MS);
    };
    document.addEventListener('selectionchange', schedule, options);
    surface.addEventListener('pointerup', schedule, options);
    surface.addEventListener('keyup', schedule, options);
    document.addEventListener('pointerdown', event => {
        pressing = selection.contains(event.target);
        if (event.target instanceof Element && !surface.contains(event.target) && !selection.contains(event.target)) {
            selection.hide();
        }
    }, options);
    document.addEventListener('pointerup', () => {
        // The click that follows a press inside the menu must still see it as pressed.
        setTimeout(() => { pressing = false; }, 0);
    }, options);
    document.addEventListener('keydown', event => {
        if (event.key === 'Escape' && !event.defaultPrevented) {
            selection.hide();
        }
    }, options);
    return () => {
        events.abort();
        clearTimeout(timer);
        selection.dispose();
    };
}
