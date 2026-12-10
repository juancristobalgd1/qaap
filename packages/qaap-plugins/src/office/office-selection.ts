// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0

import { QAAP_OFFICE_CONTEXT, QAAP_OFFICE_CONTEXT_RESULT, QaapOfficeContextRequest } from '../common/qaap-office-apps';
import { officeButton, officeLabels } from './viewer';

type SelectionText = string | (() => string | Promise<string>);
type SelectionAnchor = HTMLElement | Range;

interface OfficeSelection {
    show(anchor: SelectionAnchor, selection: string, context: SelectionText): void;
    hide(): void;
    dispose(): void;
}

let contextRequestId = 0;

export function createOfficeSelection(viewport: HTMLElement, scroller: HTMLElement, shortLabel = false): OfficeSelection {
    const labels = officeLabels();
    const actions = document.createElement('div');
    actions.className = 'office-selection';
    actions.hidden = true;
    const label = document.createElement('span');
    label.className = 'office-selection-label';
    const question = document.createElement('textarea');
    question.maxLength = 2000;
    question.rows = 2;
    question.setAttribute('aria-label', labels.question ?? '');
    question.placeholder = labels.question ?? '';
    const status = document.createElement('span');
    status.setAttribute('role', 'status');
    let anchor: SelectionAnchor | undefined;
    let context: SelectionText = '';
    let pending: number | undefined;
    let timeout: ReturnType<typeof setTimeout>;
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
        const inset = 8;
        actions.style.maxWidth = `${Math.max(1, rightEdge - leftEdge - 2 * inset)}px`;
        const center = (Math.max(target.left, leftEdge) + Math.min(target.right, rightEdge)) / 2;
        const left = Math.max(leftEdge + inset, Math.min(rightEdge - actions.offsetWidth - inset, center - actions.offsetWidth / 2));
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
        add.hidden = askButton.hidden = ask;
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
        const selection = label.textContent ?? '';
        try {
            const text = typeof context === 'string' ? context : await context();
            if (pending !== id) {
                return;
            }
            const request: QaapOfficeContextRequest = {
                type: QAAP_OFFICE_CONTEXT,
                id,
                file: file.slice(0, 512),
                selection: selection.slice(0, 256),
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
    const add = officeButton((shortLabel ? labels.add : labels.addToChat) ?? '', () => { void submit(); });
    add.title = labels.addToChat ?? '';
    const askButton = officeButton(labels.ask ?? '', () => mode(true));
    for (const [button, glyph] of [[add, '+'], [askButton, '?']] as const) {
        const icon = document.createElement('span');
        icon.className = 'office-selection-icon';
        icon.setAttribute('aria-hidden', 'true');
        icon.textContent = glyph;
        button.prepend(icon);
    }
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
    actions.append(label, add, askButton, question, send, cancel, status);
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
    scroller.addEventListener('scroll', place, { passive: true });
    window.addEventListener('message', receive);

    const hide = (): void => {
        clearTimeout(timeout);
        pending = undefined;
        add.disabled = send.disabled = cancel.disabled = false;
        anchor = undefined;
        actions.hidden = true;
    };
    return {
        show(next, selection, text) {
            hide();
            anchor = next;
            context = text;
            label.textContent = label.title = selection;
            question.value = '';
            mode(false);
        },
        hide,
        dispose() {
            hide();
            resize.disconnect();
            scroller.removeEventListener('scroll', place);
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

/** Report the selected text, or the page or slide when the user clicks its surface. */
export function bindOfficePageSelection(
    viewport: HTMLElement,
    surface: HTMLElement,
    unit: string,
    resolvePage: (element: Element) => OfficePageSelection | undefined,
): () => void {
    const selection = createOfficeSelection(viewport, viewport.parentElement!);
    const events = new AbortController();
    const options = { signal: events.signal };
    let selectedPage: HTMLElement | undefined;
    const clear = (): void => {
        selectedPage?.classList.remove('office-page-selected');
        selectedPage = undefined;
        selection.hide();
    };
    const pageOf = (node: Node): OfficePageSelection | undefined => {
        const element = node instanceof Element ? node : node.parentElement;
        return element && surface.contains(element) ? resolvePage(element) : undefined;
    };
    const pick = (target: EventTarget | null, wholePage: boolean): void => {
        const textSelection = document.getSelection();
        if (textSelection?.rangeCount && !textSelection.isCollapsed) {
            const range = textSelection.getRangeAt(0);
            const first = pageOf(range.startContainer);
            const last = pageOf(range.endContainer);
            if (first && last && textSelection.toString().trim()) {
                clear();
                const location = first.number === last.number ? String(first.number) : `${first.number}–${last.number}`;
                selection.show(range.cloneRange(), `${unit} ${location}`, textSelection.toString().trim());
                return;
            }
        }
        if (wholePage) {
            clear();
            const page = target instanceof Node ? pageOf(target) : undefined;
            if (page) {
                selectedPage = page.element;
                selectedPage.classList.add('office-page-selected');
                selection.show(page.element, `${unit} ${page.number}`, page.text);
            }
        }
    };
    surface.addEventListener('pointerup', event => {
        if (event.button === 0) {
            pick(event.target, true);
        }
    }, options);
    surface.addEventListener('keyup', event => {
        if ((event.shiftKey || event.key === 'Shift') && event.key !== 'Tab') {
            pick(event.target, false);
        }
    }, options);
    surface.addEventListener('keydown', event => {
        if ((event.key === 'Enter' || event.key === ' ') && event.target instanceof HTMLElement
            && pageOf(event.target)?.element === event.target) {
            event.preventDefault();
            pick(event.target, true);
        }
    }, options);
    document.addEventListener('pointerdown', event => {
        if (event.target instanceof Element && !surface.contains(event.target) && !event.target.closest('.office-selection')) {
            clear();
        }
    }, options);
    document.addEventListener('keydown', event => {
        if (event.key === 'Escape' && !event.defaultPrevented) {
            clear();
        }
    }, options);
    return () => {
        events.abort();
        clear();
        selection.dispose();
    };
}
