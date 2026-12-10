// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0

import { QAAP_OFFICE_CONTEXT, QAAP_OFFICE_CONTEXT_RESULT, QaapOfficeContextRequest } from '../common/qaap-office-apps';
import { officeButton, officeLabels } from './viewer';

let contextRequestId = 0;

export function createOfficeSelection(viewport: HTMLElement, scroller: HTMLElement): {
    show(anchor: HTMLElement, selection: string, context: string): void;
    hide(): void;
    dispose(): void;
} {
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
    let anchor: HTMLElement | undefined;
    let context = '';
    let pending: number | undefined;
    let timeout: ReturnType<typeof setTimeout>;
    let asking = false;

    const place = (): void => {
        if (!anchor || !anchor.isConnected) {
            actions.hidden = true;
            return;
        }
        const cell = anchor.getBoundingClientRect();
        const bounds = viewport.getBoundingClientRect();
        const visible = scroller.getBoundingClientRect();
        actions.hidden = cell.bottom <= visible.top || cell.top >= visible.bottom || cell.right <= visible.left || cell.left >= visible.right;
        if (!actions.hidden) {
            const left = (cell.left + cell.right - actions.offsetWidth) / 2 - bounds.left;
            const top = cell.top - bounds.top - actions.offsetHeight - 6;
            actions.style.left = `${Math.max(6, Math.min(viewport.clientWidth - actions.offsetWidth - 6, left))}px`;
            actions.style.top = `${top >= 6 ? top : cell.bottom - bounds.top + 6}px`;
        }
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
    const submit = (value?: string): void => {
        if (pending !== undefined) {
            return;
        }
        const file = document.getElementById('office-filename')?.textContent;
        if (!file) {
            return;
        }
        const id = ++contextRequestId;
        pending = id;
        add.disabled = send.disabled = true;
        const request: QaapOfficeContextRequest = {
            type: QAAP_OFFICE_CONTEXT,
            id,
            file: file.slice(0, 512),
            selection: (label.textContent ?? '').slice(0, 256),
            text: context.slice(0, 12000),
            question: value,
        };
        window.parent.postMessage(request, '*');
        timeout = setTimeout(() => complete(false), 30000);
    };
    const add = officeButton(labels.add ?? '', () => submit());
    const askButton = officeButton(labels.ask ?? '', () => mode(true));
    const send = officeButton(labels.send ?? '', () => {
        const value = question.value.trim();
        if (value) {
            submit(value);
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
        add.disabled = send.disabled = false;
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
    scroller.addEventListener('scroll', place, { passive: true });
    window.addEventListener('message', receive);

    const hide = (): void => {
        clearTimeout(timeout);
        pending = undefined;
        add.disabled = send.disabled = false;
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
