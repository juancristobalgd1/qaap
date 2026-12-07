// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';

export interface QaapWorkHubInputDialogOptions {
    readonly title: string;
    readonly prompt?: string;
    readonly value?: string;
    readonly placeholder?: string;
    readonly confirmLabel?: string;
    readonly cancelLabel?: string;
    readonly allowEmpty?: boolean;
    readonly validate?: (value: string) => string | undefined;
}

export interface QaapWorkHubConfirmDialogOptions {
    readonly title: string;
    readonly message: string;
    readonly confirmLabel?: string;
    readonly cancelLabel?: string;
    readonly destructive?: boolean;
}

/**
 * Shows a Work Hub-styled centered modal input dialog with explicit Cancel and Confirm buttons,
 * replacing the top-anchored IDE QuickInput bar on mobile and desktop Work Hub surfaces.
 * Resolves to the confirmed string value (trimmed when `allowEmpty` is false) or `undefined` if cancelled.
 */
export function showWorkHubInputDialog(options: QaapWorkHubInputDialogOptions): Promise<string | undefined> {
    if (typeof document === 'undefined' || !document.body) {
        return Promise.resolve(options.value);
    }
    return new Promise(resolve => {
        const previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
        let settled = false;

        const backdrop = document.createElement('div');
        backdrop.className = 'qaap-work-hub-dialog-backdrop';
        backdrop.setAttribute('role', 'presentation');

        const card = document.createElement('div');
        card.className = 'qaap-work-hub-dialog-card';
        card.setAttribute('role', 'dialog');
        card.setAttribute('aria-modal', 'true');
        card.setAttribute('aria-label', options.title);

        const head = document.createElement('div');
        head.className = 'qaap-work-hub-dialog-head';
        const titleEl = document.createElement('h2');
        titleEl.className = 'qaap-work-hub-dialog-title';
        titleEl.textContent = options.title;
        const closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.className = 'qaap-work-hub-dialog-close codicon codicon-close';
        closeBtn.title = nls.localizeByDefault('Close');
        closeBtn.setAttribute('aria-label', closeBtn.title);
        head.append(titleEl, closeBtn);

        const body = document.createElement('div');
        body.className = 'qaap-work-hub-dialog-body';

        if (options.prompt) {
            const promptEl = document.createElement('p');
            promptEl.className = 'qaap-work-hub-dialog-prompt';
            promptEl.textContent = options.prompt;
            body.append(promptEl);
        }

        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'qaap-work-hub-dialog-input';
        input.value = options.value ?? '';
        if (options.placeholder) {
            input.placeholder = options.placeholder;
        }
        input.setAttribute('aria-label', options.prompt || options.title);
        input.autocomplete = 'off';
        input.spellcheck = false;

        const errorEl = document.createElement('p');
        errorEl.className = 'qaap-work-hub-dialog-error';
        errorEl.hidden = true;
        body.append(input, errorEl);

        const actions = document.createElement('div');
        actions.className = 'qaap-work-hub-dialog-actions';

        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'qaap-work-hub-dialog-btn theia-mod-secondary';
        cancelBtn.textContent = options.cancelLabel ?? nls.localizeByDefault('Cancel');

        const confirmBtn = document.createElement('button');
        confirmBtn.type = 'button';
        confirmBtn.className = 'qaap-work-hub-dialog-btn theia-mod-primary';
        confirmBtn.textContent = options.confirmLabel ?? nls.localizeByDefault('Confirm');

        actions.append(cancelBtn, confirmBtn);
        card.append(head, body, actions);
        backdrop.append(card);

        const updateValidation = (showMessage: boolean): boolean => {
            const trimmed = input.value.trim();
            let message: string | undefined;
            if (!options.allowEmpty && !trimmed) {
                message = nls.localize('qaap/workHubDialog/requiredValue', 'Please enter a value.');
            } else if (options.validate) {
                message = options.validate(trimmed);
            }
            confirmBtn.disabled = Boolean(message);
            if (showMessage && message) {
                errorEl.textContent = message;
                errorEl.hidden = false;
            } else {
                errorEl.textContent = '';
                errorEl.hidden = true;
            }
            return !message;
        };

        const cleanup = (result: string | undefined): void => {
            if (settled) {
                return;
            }
            settled = true;
            document.removeEventListener('keydown', onKeyDown, true);
            backdrop.remove();
            previouslyFocused?.focus?.();
            resolve(result);
        };

        const trySubmit = (): void => {
            if (!updateValidation(true)) {
                input.focus();
                return;
            }
            cleanup(options.allowEmpty ? input.value : input.value.trim());
        };

        const onKeyDown = (event: KeyboardEvent): void => {
            if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                cleanup(undefined);
            } else if (event.key === 'Enter' && event.target === input) {
                event.preventDefault();
                event.stopPropagation();
                trySubmit();
            }
        };

        input.addEventListener('input', () => {
            updateValidation(false);
        });
        closeBtn.addEventListener('click', () => cleanup(undefined));
        cancelBtn.addEventListener('click', () => cleanup(undefined));
        confirmBtn.addEventListener('click', () => trySubmit());
        backdrop.addEventListener('click', event => {
            if (event.target === backdrop) {
                cleanup(undefined);
            }
        });

        updateValidation(false);
        document.body.append(backdrop);
        document.addEventListener('keydown', onKeyDown, true);
        input.focus();
        input.select();
    });
}

/**
 * Shows a Work Hub-styled centered modal confirmation dialog with explicit Cancel and Confirm buttons.
 */
export function showWorkHubConfirmDialog(options: QaapWorkHubConfirmDialogOptions): Promise<boolean> {
    if (typeof document === 'undefined' || !document.body) {
        return Promise.resolve(false);
    }
    return new Promise(resolve => {
        const previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
        let settled = false;

        const backdrop = document.createElement('div');
        backdrop.className = 'qaap-work-hub-dialog-backdrop';
        backdrop.setAttribute('role', 'presentation');

        const card = document.createElement('div');
        card.className = 'qaap-work-hub-dialog-card';
        card.setAttribute('role', 'alertdialog');
        card.setAttribute('aria-modal', 'true');
        card.setAttribute('aria-label', options.title);

        const head = document.createElement('div');
        head.className = 'qaap-work-hub-dialog-head';
        const titleEl = document.createElement('h2');
        titleEl.className = 'qaap-work-hub-dialog-title';
        titleEl.textContent = options.title;
        const closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.className = 'qaap-work-hub-dialog-close codicon codicon-close';
        closeBtn.title = nls.localizeByDefault('Close');
        closeBtn.setAttribute('aria-label', closeBtn.title);
        head.append(titleEl, closeBtn);

        const body = document.createElement('div');
        body.className = 'qaap-work-hub-dialog-body';
        const messageEl = document.createElement('p');
        messageEl.className = 'qaap-work-hub-dialog-message';
        messageEl.textContent = options.message;
        body.append(messageEl);

        const actions = document.createElement('div');
        actions.className = 'qaap-work-hub-dialog-actions';

        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'qaap-work-hub-dialog-btn theia-mod-secondary';
        cancelBtn.textContent = options.cancelLabel ?? nls.localizeByDefault('Cancel');

        const confirmBtn = document.createElement('button');
        confirmBtn.type = 'button';
        confirmBtn.className = `qaap-work-hub-dialog-btn ${options.destructive ? 'theia-mod-danger' : 'theia-mod-primary'}`;
        confirmBtn.textContent = options.confirmLabel ?? nls.localizeByDefault('Confirm');

        actions.append(cancelBtn, confirmBtn);
        card.append(head, body, actions);
        backdrop.append(card);

        const cleanup = (accepted: boolean): void => {
            if (settled) {
                return;
            }
            settled = true;
            document.removeEventListener('keydown', onKeyDown, true);
            backdrop.remove();
            previouslyFocused?.focus?.();
            resolve(accepted);
        };

        const onKeyDown = (event: KeyboardEvent): void => {
            if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                cleanup(false);
            }
        };

        closeBtn.addEventListener('click', () => cleanup(false));
        cancelBtn.addEventListener('click', () => cleanup(false));
        confirmBtn.addEventListener('click', () => cleanup(true));
        backdrop.addEventListener('click', event => {
            if (event.target === backdrop) {
                cleanup(false);
            }
        });

        document.body.append(backdrop);
        document.addEventListener('keydown', onKeyDown, true);
        confirmBtn.focus();
    });
}
