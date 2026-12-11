// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import { QaapUserFacingErrors } from '@theia/qaap-adapters/lib/common/qaap-user-facing-error';
import {
    canSubmitAddMarketplace,
    checkAddMarketplaceSource,
    firstDroppedLine,
} from './qaap-plugins-add-marketplace-logic';

/** What the dialog needs from its host. Replaceable in tests; the page supplies the real ones. */
export interface QaapAddMarketplaceDialogOptions {
    /** `true` on a local backend: shows the directory chooser and the drop hint, and accepts local paths. */
    readonly localSources: boolean;
    /** Opens the directory chooser; resolves to the chosen path, or `undefined` when cancelled. */
    readonly chooseDirectory: () => Promise<string | undefined>;
    /** Adds the marketplace. Rejects with the error to show under the input. */
    readonly submit: (source: string) => Promise<void>;
}

/**
 * The "Add marketplace" modal (plain DOM, like the rest of the plugins page): a warning, one source input, a risk
 * acknowledgement and two actions. Esc and the close button dismiss it; Tab stays inside it; the body accepts drops.
 */
export class QaapPluginsAddMarketplaceDialog {

    protected overlay: HTMLElement | undefined;
    protected input: HTMLInputElement | undefined;
    protected acknowledgement: HTMLInputElement | undefined;
    protected submitButton: HTMLButtonElement | undefined;
    protected chooseButton: HTMLButtonElement | undefined;
    protected errorLine: HTMLElement | undefined;
    protected options: QaapAddMarketplaceDialogOptions | undefined;
    protected busy = false;
    protected serverError: string | undefined;
    protected returnFocus: HTMLElement | undefined;

    isOpen(): boolean {
        return this.overlay !== undefined;
    }

    open(options: QaapAddMarketplaceDialogOptions): void {
        if (this.overlay) {
            return;
        }
        this.options = options;
        this.busy = false;
        this.serverError = undefined;
        this.returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
        this.overlay = this.build(options.localSources);
        document.body.append(this.overlay);
        document.addEventListener('keydown', this.onKeyDown, true);
        this.update();
        this.input?.focus();
    }

    /** Removes the dialog and gives focus back to what opened it. */
    close(): void {
        if (!this.overlay) {
            return;
        }
        document.removeEventListener('keydown', this.onKeyDown, true);
        this.overlay.remove();
        this.overlay = undefined;
        this.input = undefined;
        this.acknowledgement = undefined;
        this.submitButton = undefined;
        this.chooseButton = undefined;
        this.errorLine = undefined;
        this.options = undefined;
        if (this.returnFocus?.isConnected) {
            this.returnFocus.focus();
        }
        this.returnFocus = undefined;
    }

    /** The source text as typed, for tests and the host. */
    get source(): string {
        return this.input?.value ?? '';
    }

    protected build(localSources: boolean): HTMLElement {
        const overlay = document.createElement('div');
        overlay.className = 'qaap-plugins-add-dialog-backdrop';

        const dialog = document.createElement('div');
        dialog.className = 'qaap-plugins-add-dialog';
        dialog.setAttribute('role', 'dialog');
        dialog.setAttribute('aria-modal', 'true');
        dialog.setAttribute('aria-labelledby', 'qaap-plugins-add-dialog-title');

        const header = document.createElement('div');
        header.className = 'qaap-plugins-add-dialog-header';
        const title = document.createElement('h2');
        title.id = 'qaap-plugins-add-dialog-title';
        title.className = 'qaap-plugins-add-dialog-title';
        title.textContent = nls.localize('qaap/plugins/addDialogTitle', 'Add marketplace');
        const close = document.createElement('button');
        close.type = 'button';
        close.className = 'qaap-plugins-add-dialog-close codicon codicon-close';
        close.setAttribute('aria-label', nls.localize('qaap/plugins/addDialogClose', 'Close'));
        close.addEventListener('click', () => this.close());
        header.append(title, close);

        // The body is the drop target: dropping a path or text fills the source input.
        const body = document.createElement('div');
        body.className = 'qaap-plugins-add-dialog-body';
        body.addEventListener('dragover', event => {
            event.preventDefault();
        });
        body.addEventListener('drop', event => this.onDrop(event, localSources));

        const warning = document.createElement('div');
        warning.className = 'qaap-plugins-add-warning';
        warning.setAttribute('role', 'note');
        warning.textContent = nls.localize(
            'qaap/plugins/addWarning',
            'Unofficial plugin marketplaces can contain malicious plugins that can harm your device. Verify the source and take precautions before adding it.',
        );

        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'qaap-plugins-add-source';
        input.placeholder = nls.localize('qaap/plugins/addSourcePlaceholder2', 'GitHub repository, Git URL, file or directory');
        input.setAttribute('aria-label', input.placeholder);
        input.setAttribute('aria-describedby', 'qaap-plugins-add-error');
        input.spellcheck = false;
        input.addEventListener('input', () => {
            this.serverError = undefined;
            this.update();
        });
        input.addEventListener('keydown', event => {
            if (event.key === 'Enter') {
                event.preventDefault();
                void this.submit();
            }
        });
        this.input = input;

        const hint = document.createElement('p');
        hint.className = 'qaap-plugins-add-drop-hint';
        hint.textContent = nls.localize('qaap/plugins/addDropHint', 'Drag a file or folder here, or choose a directory.');
        hint.hidden = !localSources;

        const acknowledgementLabel = document.createElement('label');
        acknowledgementLabel.className = 'qaap-plugins-add-ack';
        const acknowledgement = document.createElement('input');
        acknowledgement.type = 'checkbox';
        acknowledgement.addEventListener('change', () => this.update());
        this.acknowledgement = acknowledgement;
        const ackText = document.createElement('span');
        ackText.textContent = nls.localize(
            'qaap/plugins/addAcknowledge',
            'I understand the risks, have verified the source and taken precautions.',
        );
        acknowledgementLabel.append(acknowledgement, ackText);

        const errorLine = document.createElement('div');
        errorLine.id = 'qaap-plugins-add-error';
        errorLine.className = 'qaap-plugins-add-error';
        errorLine.setAttribute('role', 'alert');
        this.errorLine = errorLine;

        const actions = document.createElement('div');
        actions.className = 'qaap-plugins-add-dialog-actions';
        if (localSources) {
            const choose = document.createElement('button');
            choose.type = 'button';
            choose.className = 'qaap-plugins-button qaap-plugins-add-choose';
            choose.innerHTML = '<span class="codicon codicon-folder-opened" aria-hidden="true"></span>';
            choose.append(nls.localize('qaap/plugins/addChooseDirectory', 'Choose directory'));
            choose.addEventListener('click', () => { void this.chooseDirectory(); });
            this.chooseButton = choose;
            actions.append(choose);
        }
        const submit = document.createElement('button');
        submit.type = 'button';
        submit.className = 'qaap-plugins-button qaap-plugins-primary qaap-plugins-add-submit';
        submit.textContent = nls.localize('qaap/plugins/addSubmit2', '+ Add marketplace');
        submit.addEventListener('click', () => { void this.submit(); });
        this.submitButton = submit;
        actions.append(submit);

        body.append(warning, input, hint, acknowledgementLabel, errorLine, actions);
        dialog.append(header, body);
        overlay.append(dialog);
        return overlay;
    }

    protected onDrop(event: DragEvent, localSources: boolean): void {
        event.preventDefault();
        const transfer = event.dataTransfer;
        if (!transfer) {
            return;
        }
        const file = localSources ? transfer.files.item(0) : null;
        const electron = (window as unknown as { electronTheiaCore?: { getPathForFile(file: File): string } }).electronTheiaCore;
        let value: string | undefined;
        if (file && electron) {
            value = electron.getPathForFile(file);
        } else {
            value = firstDroppedLine(transfer.getData('text/uri-list') || transfer.getData('text/plain'));
        }
        if (value && this.input) {
            this.input.value = value;
            this.serverError = undefined;
            this.update();
            this.input.focus();
        }
    }

    protected async chooseDirectory(): Promise<void> {
        const chosen = await this.options?.chooseDirectory();
        if (chosen && this.input) {
            this.input.value = chosen;
            this.serverError = undefined;
            this.update();
        }
    }

    protected async submit(): Promise<void> {
        if (!this.options || !this.input || !this.acknowledgement) {
            return;
        }
        const source = this.input.value.trim();
        const draft = { source, acknowledged: this.acknowledgement.checked, busy: this.busy };
        if (!canSubmitAddMarketplace(draft)) {
            return;
        }
        const check = checkAddMarketplaceSource(source, this.options.localSources);
        if (!check.ok) {
            this.serverError = check.message;
            this.update();
            return;
        }
        this.busy = true;
        this.serverError = undefined;
        this.update();
        try {
            await this.options.submit(source);
            this.busy = false;
            this.close();
        } catch (error) {
            this.busy = false;
            this.serverError = QaapUserFacingErrors.toMessage(error);
            this.update();
        }
    }

    /** Recomputes the enabled actions and the one error line (a server error wins over the live source check). */
    protected update(): void {
        if (!this.input || !this.acknowledgement || !this.submitButton || !this.errorLine || !this.options) {
            return;
        }
        const source = this.input.value;
        const live = source.trim() === '' ? undefined : checkAddMarketplaceSource(source, this.options.localSources);
        const message = this.serverError ?? (live && !live.ok ? live.message : undefined);
        this.errorLine.textContent = message ?? '';
        this.errorLine.hidden = !message;
        this.input.setAttribute('aria-invalid', String(message !== undefined));
        this.submitButton.disabled = !canSubmitAddMarketplace({
            source,
            acknowledged: this.acknowledgement.checked,
            busy: this.busy,
        });
        this.submitButton.textContent = this.busy
            ? nls.localize('qaap/plugins/addBusy', 'Adding…')
            : nls.localize('qaap/plugins/addSubmit2', '+ Add marketplace');
        this.submitButton.setAttribute('aria-busy', String(this.busy));
        if (this.chooseButton) {
            this.chooseButton.disabled = this.busy;
        }
    }

    /** Esc closes; Tab and Shift+Tab stay inside the dialog. */
    protected readonly onKeyDown = (event: KeyboardEvent): void => {
        if (!this.overlay) {
            return;
        }
        if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            this.close();
            return;
        }
        if (event.key !== 'Tab') {
            return;
        }
        const focusable = Array.from(this.overlay.querySelectorAll<HTMLElement>(
            'button:not([disabled]), input:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
        )).filter(element => !element.hidden);
        if (focusable.length === 0) {
            return;
        }
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        const active = document.activeElement;
        const outside = !this.overlay.contains(active);
        if (event.shiftKey && (active === first || outside)) {
            event.preventDefault();
            last.focus();
        } else if (!event.shiftKey && (active === last || outside)) {
            event.preventDefault();
            first.focus();
        }
    };
}
