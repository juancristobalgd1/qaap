// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import { Disposable, DisposableCollection } from '@theia/core/lib/common/disposable';
import { qaapHostKeyHostLabel, qaapTrustsHostKey, QaapHostKeyRefusal } from '../common/qaap-remote-ssh-prompts';
import { QaapRemoteSshProgress } from '../common/qaap-remote-ssh-progress';
import { QaapSshConfigHost, qaapSshConfigHostDetail } from '../common/qaap-ssh-config-hosts';
import { QaapRemoteSshDialogModel, QaapRemoteSshDialogView, QaapRemoteSshFormProblem } from './qaap-remote-ssh-dialog-model';

type QaapRemoteSshViewOf<K extends QaapRemoteSshDialogView['kind']> = Extract<QaapRemoteSshDialogView, { kind: K }>;

const FOCUSABLE = 'button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Centered "Open SSH server" dialog of the desktop app: the hosts of `~/.ssh/config` with search, an "Other host"
 * form, and the whole connection inside the same dialog (connecting, errors with Retry, the host-key question and
 * key passphrases). It only draws {@link QaapRemoteSshDialogModel}, which holds the rules.
 */
export class QaapRemoteSshDialog implements Disposable {

    protected readonly root: HTMLElement;
    protected readonly sheet: HTMLElement;
    protected readonly title: HTMLElement;
    protected readonly body: HTMLElement;
    protected readonly toDispose = new DisposableCollection();
    protected previousFocus: HTMLElement | undefined;
    protected closePromise: Promise<void> | undefined;
    protected resolveClose: (() => void) | undefined;
    protected opened = false;

    /** Filter text and highlighted row of the host list; they survive re-renders of the list. */
    protected query = '';
    protected activeIndex = 0;
    protected listElement: HTMLElement | undefined;
    /** The pieces of the "connecting" view that progress updates change in place (see {@link updateConnecting}). */
    protected connecting: {
        readonly target: string;
        readonly status: HTMLElement;
        readonly label: HTMLElement;
        readonly detail: HTMLElement;
        readonly targetLine: HTMLElement;
        readonly bar: HTMLElement;
    } | undefined;

    constructor(protected readonly model: QaapRemoteSshDialogModel, protected readonly doc: Document = document) {
        const root = this.root = this.doc.createElement('div');
        root.className = 'qaap-ssh-dialog';
        root.setAttribute('role', 'dialog');
        root.setAttribute('aria-modal', 'true');

        const backdrop = this.element('div', 'qaap-ssh-dialog-backdrop');
        backdrop.addEventListener('click', () => this.onBackdropClick());

        const sheet = this.sheet = this.element('section', 'qaap-ssh-dialog-sheet');
        const header = this.element('header', 'qaap-ssh-dialog-header');
        this.title = this.element('h2', 'qaap-ssh-dialog-title');
        this.title.id = 'qaap-ssh-dialog-title';
        root.setAttribute('aria-labelledby', this.title.id);
        const close = this.element('button', 'qaap-ssh-dialog-close');
        close.setAttribute('type', 'button');
        close.setAttribute('aria-label', nls.localizeByDefault('Close'));
        close.append(this.icon('codicon-close'));
        close.addEventListener('click', () => this.close());
        header.append(this.title, close);
        this.body = this.element('div', 'qaap-ssh-dialog-body');
        sheet.append(header, this.body);
        root.append(backdrop, sheet);
        root.addEventListener('keydown', event => this.onKeyDown(event));

        this.toDispose.push(this.model.onDidChangeView(() => this.render()));
        this.toDispose.push(this.model.onDidConnect(() => this.close()));
    }

    /** Shows the dialog; resolves once it is closed (connected, or closed by the user). */
    open(): Promise<void> {
        if (this.closePromise) {
            return this.closePromise;
        }
        this.opened = true;
        const active = this.doc.activeElement;
        this.previousFocus = active instanceof HTMLElement ? active : undefined;
        this.doc.body.append(this.root);
        this.render();
        this.closePromise = new Promise(resolve => { this.resolveClose = resolve; });
        return this.closePromise;
    }

    get isOpen(): boolean {
        return this.opened;
    }

    /** Closes the dialog; a connection still running is abandoned (see {@link QaapRemoteSshDialogModel.cancel}). */
    close(): void {
        if (!this.opened) {
            return;
        }
        this.opened = false;
        this.model.cancel();
        this.root.remove();
        this.previousFocus?.focus?.();
        this.previousFocus = undefined;
        this.resolveClose?.();
        this.resolveClose = undefined;
    }

    dispose(): void {
        this.close();
        this.toDispose.dispose();
    }

    protected render(): void {
        if (!this.opened) {
            return;
        }
        const view = this.model.view;
        if (view.kind === 'connecting' && this.connecting?.target === view.target && this.connecting.status.isConnected && this.root.dataset.view === 'connecting') {
            // Progress arrives several times a second: update the text and the bar, so focus and what the screen reader announced stay.
            this.updateConnecting(view);
            return;
        }
        this.listElement = undefined;
        this.connecting = undefined;
        this.body.replaceChildren();
        this.root.dataset.view = view.kind;
        switch (view.kind) {
            case 'hosts':
                this.renderHosts();
                break;
            case 'form':
                this.renderForm(view);
                break;
            case 'connecting':
                this.renderConnecting(view);
                break;
            case 'hostKey':
                this.renderHostKey(view);
                break;
            case 'secret':
                this.renderSecret(view);
                break;
            case 'refused':
                this.renderRefused(view);
                break;
            case 'error':
                this.renderError(view);
                break;
        }
    }

    // --- hosts ---------------------------------------------------------------------------------------------------

    protected renderHosts(): void {
        this.title.textContent = nls.localize('qaap/remote/ssh/pickerTitle', 'Open SSH server');
        const description = this.element('p', 'qaap-ssh-dialog-description',
            nls.localize('qaap/remote/ssh/dialog/hostsDescription',
                'Pick a server from your SSH config, or connect to another host. Keys and ssh-agent work as they do with ssh.'));

        const filter = this.element('div', 'qaap-ssh-dialog-filter');
        filter.append(this.icon('codicon-search'));
        const input = this.element('input', 'qaap-ssh-dialog-filter-input') as HTMLInputElement;
        input.type = 'text';
        input.value = this.query;
        input.placeholder = nls.localize('qaap/remote/ssh/pickerPlaceholder', 'Select a host from your SSH config');
        input.setAttribute('role', 'combobox');
        input.setAttribute('aria-expanded', 'true');
        input.setAttribute('aria-controls', 'qaap-ssh-dialog-list');
        input.setAttribute('aria-label', nls.localize('qaap/remote/ssh/dialog/filterLabel', 'Search hosts'));
        input.setAttribute('autocomplete', 'off');
        input.spellcheck = false;
        filter.append(input);

        const list = this.listElement = this.element('div', 'qaap-ssh-dialog-list');
        list.id = 'qaap-ssh-dialog-list';
        list.setAttribute('role', 'listbox');
        list.setAttribute('aria-label', nls.localize('qaap/remote/ssh/dialog/hostsLabel', 'SSH hosts'));
        this.body.append(description, filter, list);

        input.addEventListener('input', () => {
            this.query = input.value;
            this.activeIndex = 0;
            this.renderList(input);
        });
        input.addEventListener('keydown', event => this.onListKeyDown(event, input));
        this.renderList(input);
        input.focus();
    }

    protected renderList(input: HTMLInputElement): void {
        const list = this.listElement;
        if (!list) {
            return;
        }
        const hosts = this.model.filterHosts(this.query);
        const rowCount = hosts.length + 1;
        this.activeIndex = Math.min(Math.max(this.activeIndex, 0), rowCount - 1);
        list.replaceChildren();
        hosts.forEach((host, index) => list.append(this.hostRow(host, index, () => this.model.chooseHost(host))));
        if (this.model.hosts.length === 0) {
            list.prepend(this.emptyNote(nls.localize('qaap/remote/ssh/dialog/noConfigHosts', 'No hosts in your SSH config yet. Use "Other host" to connect to a server.')));
        } else if (hosts.length === 0) {
            list.prepend(this.emptyNote(nls.localize('qaap/remote/ssh/dialog/noMatches', 'No host matches your search.')));
        }
        list.append(this.otherRow(hosts.length, () => this.showFormFromList()));
        const active = list.querySelector<HTMLElement>(`[data-index="${this.activeIndex}"]`);
        active?.setAttribute('aria-selected', 'true');
        active?.classList.add('qaap-ssh-dialog-row-active');
        if (active) {
            input.setAttribute('aria-activedescendant', active.id);
            active.scrollIntoView?.({ block: 'nearest' });
        }
    }

    protected hostRow(host: QaapSshConfigHost, index: number, onChoose: () => void): HTMLElement {
        const row = this.rowElement(index, 'codicon-remote', host.alias, qaapSshConfigHostDetail(host));
        row.addEventListener('click', onChoose);
        return row;
    }

    protected otherRow(index: number, onChoose: () => void): HTMLElement {
        const row = this.rowElement(index, 'codicon-add',
            nls.localize('qaap/remote/ssh/otherHost', 'Other host…'),
            nls.localize('qaap/remote/ssh/otherHostDescription', 'Enter a host name'));
        row.classList.add('qaap-ssh-dialog-row-other');
        row.addEventListener('click', onChoose);
        return row;
    }

    protected rowElement(index: number, iconClass: string, label: string, detail: string): HTMLElement {
        const row = this.element('div', 'qaap-ssh-dialog-row');
        row.id = `qaap-ssh-dialog-row-${index}`;
        row.dataset.index = String(index);
        row.setAttribute('role', 'option');
        row.setAttribute('aria-selected', 'false');
        row.append(this.icon(iconClass));
        const text = this.element('span', 'qaap-ssh-dialog-row-text');
        text.append(this.element('span', 'qaap-ssh-dialog-row-label', label), this.element('span', 'qaap-ssh-dialog-row-detail', detail));
        row.append(text);
        row.addEventListener('mousemove', () => {
            if (this.activeIndex !== index) {
                this.activeIndex = index;
                this.markActive(row);
            }
        });
        return row;
    }

    protected markActive(row: HTMLElement): void {
        const list = this.listElement;
        list?.querySelectorAll('.qaap-ssh-dialog-row-active').forEach(other => {
            other.classList.remove('qaap-ssh-dialog-row-active');
            other.setAttribute('aria-selected', 'false');
        });
        row.classList.add('qaap-ssh-dialog-row-active');
        row.setAttribute('aria-selected', 'true');
    }

    protected onListKeyDown(event: KeyboardEvent, input: HTMLInputElement): void {
        const hosts = this.model.filterHosts(this.query);
        const rowCount = hosts.length + 1;
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            this.activeIndex = (this.activeIndex + (event.key === 'ArrowDown' ? 1 : rowCount - 1)) % rowCount;
            this.renderList(input);
        } else if (event.key === 'Enter') {
            event.preventDefault();
            if (this.activeIndex < hosts.length) {
                this.model.chooseHost(hosts[this.activeIndex]);
            } else {
                this.showFormFromList();
            }
        }
    }

    /** "Other host": what was typed in the search box (when no host matched it) becomes the host to connect to. */
    protected showFormFromList(): void {
        const typed = this.query.trim();
        const matches = this.model.filterHosts(this.query).length > 0;
        this.model.showForm(typed && !matches ? typed : '');
    }

    // --- form ----------------------------------------------------------------------------------------------------

    protected renderForm(view: QaapRemoteSshViewOf<'form'>): void {
        this.title.textContent = nls.localize('qaap/remote/ssh/dialog/otherHostTitle', 'Connect to another host');
        const form = this.element('form', 'qaap-ssh-dialog-form') as HTMLFormElement;
        form.noValidate = true;
        if (view.userNeeded) {
            form.append(this.element('p', 'qaap-ssh-dialog-description',
                nls.localize('qaap/remote/ssh/dialog/userNeeded', 'Your SSH config has no user for {0}. Enter the user to sign in as.', view.host)));
        } else {
            form.append(this.element('p', 'qaap-ssh-dialog-description',
                nls.localize('qaap/remote/ssh/dialog/formDescription', 'Enter the server as host or host:port. The user can go in front, as user@host.')));
        }
        const host = this.field(form, 'qaap-ssh-dialog-host', nls.localizeByDefault('Host'),
            nls.localize('qaap/remote/ssh/dialog/hostPlaceholder', 'example.com or example.com:2222'), view.host,
            view.error?.field === 'host' ? view.error.problem : undefined);
        const user = this.field(form, 'qaap-ssh-dialog-user', nls.localizeByDefault('User'),
            nls.localize('qaap/remote/ssh/dialog/userPlaceholder', 'E.g. root (optional if your SSH config has one)'), view.user,
            view.error?.field === 'user' ? view.error.problem : undefined);
        if (view.userNeeded) {
            host.readOnly = true;
        }
        const actions = this.element('div', 'qaap-ssh-dialog-actions');
        const back = this.button(nls.localizeByDefault('Back'), () => this.model.showHosts());
        const connect = this.button(nls.localize('qaap/remote/ssh/dialog/connect', 'Connect'), undefined, true);
        connect.type = 'submit';
        actions.append(back, connect);
        form.append(actions);
        form.addEventListener('submit', event => {
            event.preventDefault();
            void this.model.submitForm(host.value, user.value);
        });
        this.body.append(form);
        (view.error?.field === 'user' || view.userNeeded ? user : host).focus();
    }

    protected field(form: HTMLElement, id: string, label: string, placeholder: string, value: string, problem: QaapRemoteSshFormProblem | undefined): HTMLInputElement {
        const wrapper = this.element('div', 'qaap-ssh-dialog-field');
        const labelElement = this.element('label', 'qaap-ssh-dialog-label', label) as HTMLLabelElement;
        labelElement.htmlFor = id;
        const input = this.element('input', 'qaap-ssh-dialog-input') as HTMLInputElement;
        input.id = id;
        input.type = 'text';
        input.value = value;
        input.placeholder = placeholder;
        input.setAttribute('autocomplete', 'off');
        input.setAttribute('autocapitalize', 'off');
        input.spellcheck = false;
        wrapper.append(labelElement, input);
        if (problem) {
            const error = this.element('p', 'qaap-ssh-dialog-field-error', this.problemText(problem));
            error.id = `${id}-error`;
            error.setAttribute('role', 'alert');
            input.setAttribute('aria-invalid', 'true');
            input.setAttribute('aria-describedby', error.id);
            wrapper.append(error);
        }
        form.append(wrapper);
        return input;
    }

    protected problemText(problem: QaapRemoteSshFormProblem): string {
        switch (problem) {
            case 'host-required': return nls.localize('qaap/remote/ssh/dialog/hostRequired', 'Enter a host name or address.');
            case 'host-invalid': return nls.localize('qaap/remote/ssh/dialog/hostInvalid', 'This is not a valid host name or address.');
            case 'port-invalid': return nls.localize('qaap/remote/ssh/dialog/portInvalid', 'The port must be a number from 1 to 65535.');
            case 'user-invalid': return nls.localize('qaap/remote/ssh/dialog/userInvalid', 'This is not a valid user name.');
            case 'user-conflict': return nls.localize('qaap/remote/ssh/dialog/userConflict', 'The host already names a different user.');
            case 'user-required': return nls.localize('qaap/remote/ssh/dialog/userRequired', 'Enter the user to sign in as; your SSH config has none for this host.');
        }
    }

    // --- connection states -----------------------------------------------------------------------------------------

    protected renderConnecting(view: QaapRemoteSshViewOf<'connecting'>): void {
        this.title.textContent = nls.localizeByDefault('Connecting');
        // The live region announces the stage (it changes a few times), never the percentage (it changes many times).
        const status = this.element('div', 'qaap-ssh-dialog-status');
        status.setAttribute('role', 'status');
        status.setAttribute('aria-live', 'polite');
        const spinner = this.icon('codicon-loading');
        spinner.classList.add('codicon-modifier-spin', 'qaap-ssh-dialog-spinner');
        const label = this.element('span', 'qaap-ssh-dialog-status-text');
        const detail = this.element('span', 'qaap-ssh-dialog-status-detail');
        detail.setAttribute('aria-hidden', 'true');
        status.append(spinner, label, detail);

        const bar = this.element('div', 'qaap-ssh-dialog-progress');
        bar.setAttribute('role', 'progressbar');
        bar.setAttribute('aria-valuemin', '0');
        bar.setAttribute('aria-valuemax', '100');
        bar.append(this.element('div', 'qaap-ssh-dialog-progress-fill'));
        const targetLine = this.element('p', 'qaap-ssh-dialog-target', view.target);

        const hint = this.element('p', 'qaap-ssh-dialog-description',
            nls.localize('qaap/remote/ssh/dialog/connectingFirstTimeHint',
                'Qaap installs itself on the server the first time each version connects. This can take a few minutes; the next connections are quick.'));
        const actions = this.element('div', 'qaap-ssh-dialog-actions');
        const cancel = this.button(nls.localizeByDefault('Cancel'), () => {
            this.model.cancel();
            this.model.showHosts();
        });
        actions.append(cancel);
        this.body.append(status, bar, targetLine, hint, actions);
        this.connecting = { target: view.target, status, label, detail, targetLine, bar };
        this.updateConnecting(view);
        cancel.focus();
    }

    /** Shows the stage and progress of `view` in the elements {@link renderConnecting} made. */
    protected updateConnecting(view: QaapRemoteSshViewOf<'connecting'>): void {
        const parts = this.connecting;
        if (!parts) {
            return;
        }
        const progress = view.progress;
        const label = this.progressLabel(view.target, progress);
        if (parts.label.textContent !== label) {
            parts.label.textContent = label;
            parts.bar.setAttribute('aria-label', label);
        }
        parts.targetLine.hidden = !progress || progress.step === 'connecting';
        const detail = this.progressDetail(progress);
        parts.detail.textContent = detail;
        const percent = progress?.percent;
        if (percent === undefined) {
            parts.bar.classList.add('qaap-ssh-dialog-progress-indeterminate');
            parts.bar.removeAttribute('aria-valuenow');
            parts.bar.removeAttribute('aria-valuetext');
            parts.bar.style.removeProperty('--qaap-ssh-dialog-progress');
        } else {
            parts.bar.classList.remove('qaap-ssh-dialog-progress-indeterminate');
            parts.bar.setAttribute('aria-valuenow', String(percent));
            parts.bar.setAttribute('aria-valuetext', detail);
            parts.bar.style.setProperty('--qaap-ssh-dialog-progress', `${percent}%`);
        }
    }

    /** The localized name of the stage the connection is in. */
    protected progressLabel(target: string, progress: QaapRemoteSshProgress | undefined): string {
        switch (progress?.step) {
            case 'identifying': return nls.localize('qaap/remote/ssh/dialog/stepIdentifying', 'Checking the server…');
            case 'node': return nls.localize('qaap/remote/ssh/dialog/stepNode', 'Installing Node.js on the server…');
            case 'packaging': return nls.localize('qaap/remote/ssh/dialog/stepPackaging', 'Packaging Qaap…');
            case 'uploading': return nls.localize('qaap/remote/ssh/dialog/stepUploading', 'Uploading Qaap to the server…');
            case 'starting': return nls.localize('qaap/remote/ssh/dialog/stepStarting', 'Starting Qaap on the server…');
            default: return nls.localize('qaap/remote/ssh/connectingTo', 'Connecting to {0}…', target);
        }
    }

    /** `63 % (51 / 81 MB)` for an upload, `42 %` for other measured stages, nothing when the stage has no measure. */
    protected progressDetail(progress: QaapRemoteSshProgress | undefined): string {
        if (progress?.percent === undefined) {
            return '';
        }
        if (progress.step === 'uploading' && progress.transferredBytes !== undefined && progress.totalBytes) {
            return nls.localize('qaap/remote/ssh/dialog/progressBytes', '{0} % ({1} / {2} MB)',
                progress.percent, this.megabytes(progress.transferredBytes), this.megabytes(progress.totalBytes));
        }
        return nls.localize('qaap/remote/ssh/dialog/progressPercent', '{0} %', progress.percent);
    }

    protected megabytes(bytes: number): string {
        const megabytes = bytes / (1024 * 1024);
        return megabytes >= 10 ? String(Math.round(megabytes)) : megabytes.toFixed(1);
    }

    protected renderError(view: QaapRemoteSshViewOf<'error'>): void {
        this.title.textContent = nls.localize('qaap/remote/ssh/dialog/errorTitle', 'Could not connect');
        const message = this.element('p', 'qaap-ssh-dialog-error', view.message);
        message.setAttribute('role', 'alert');
        const actions = this.element('div', 'qaap-ssh-dialog-actions');
        const back = this.button(nls.localizeByDefault('Back'), () => this.model.showHosts());
        const retry = this.button(nls.localizeByDefault('Retry'), () => this.model.retry(), true);
        actions.append(back, retry);
        this.body.append(this.statusIcon('codicon-error'), message, actions);
        retry.focus();
    }

    protected renderHostKey(view: QaapRemoteSshViewOf<'hostKey'>): void {
        const request = view.request;
        const known = !!request.knownKeyTypes?.length;
        const hostLabel = qaapHostKeyHostLabel(request.host, request.port);
        this.title.textContent = nls.localize('qaap/remote/ssh/dialog/hostKeyTitle', 'Trust this server?');
        const form = this.element('form', 'qaap-ssh-dialog-form') as HTMLFormElement;
        form.noValidate = true;
        if (known) {
            const warning = this.element('p', 'qaap-ssh-dialog-warning',
                nls.localize('qaap/remote/ssh/dialog/hostKeyNewType',
                    'WARNING: {0} is already known with a different key type ({1}) but now presents a {2} key. '
                    + 'This can be a legitimate new key, but it is also what a man-in-the-middle attack looks like: '
                    + 'do not continue unless you can verify the fingerprint with the server\'s administrator.',
                    hostLabel, request.knownKeyTypes!.join(', '), request.keyType));
            warning.setAttribute('role', 'alert');
            form.append(warning);
        } else {
            form.append(this.element('p', 'qaap-ssh-dialog-description',
                nls.localize('qaap/remote/ssh/dialog/hostKeyUnknown', 'The authenticity of {0} can\'t be established. Its {1} key fingerprint is:', hostLabel, request.keyType)));
        }
        form.append(this.element('code', 'qaap-ssh-dialog-fingerprint', request.fingerprint));
        form.append(this.element('p', 'qaap-ssh-dialog-description',
            nls.localize('qaap/remote/ssh/dialog/hostKeyCompare',
                'Compare it with `ssh-keygen -lf /etc/ssh/ssh_host_*_key.pub` on the server. Trusting saves the key to ~/.ssh/known_hosts.')));

        const wrapper = this.element('div', 'qaap-ssh-dialog-field');
        const label = this.element('label', 'qaap-ssh-dialog-label',
            nls.localize('qaap/remote/ssh/dialog/hostKeyAnswerLabel', 'Type "yes" to trust this server, or paste the fingerprint')) as HTMLLabelElement;
        label.htmlFor = 'qaap-ssh-dialog-hostkey-answer';
        const answer = this.element('input', 'qaap-ssh-dialog-input') as HTMLInputElement;
        answer.id = 'qaap-ssh-dialog-hostkey-answer';
        answer.type = 'text';
        answer.placeholder = nls.localize('qaap/remote/ssh/hostKeyPlaceholder', 'Type yes, or paste the fingerprint');
        answer.setAttribute('autocomplete', 'off');
        answer.spellcheck = false;
        const hint = this.element('p', 'qaap-ssh-dialog-field-error');
        hint.setAttribute('role', 'alert');
        hint.hidden = true;
        wrapper.append(label, answer, hint);
        form.append(wrapper);

        const actions = this.element('div', 'qaap-ssh-dialog-actions');
        const cancel = this.button(nls.localizeByDefault('Cancel'), () => this.model.declineHostKey());
        const trust = this.button(nls.localize('qaap/remote/ssh/dialog/trust', 'Trust and connect'), undefined, true);
        trust.type = 'submit';
        trust.disabled = true;
        actions.append(cancel, trust);
        form.append(actions);
        // Nothing but a typed "yes" or the fingerprint enables the button; Enter on anything else only explains.
        answer.addEventListener('input', () => {
            trust.disabled = !qaapTrustsHostKey(answer.value, request.fingerprint);
            hint.hidden = true;
        });
        form.addEventListener('submit', event => {
            event.preventDefault();
            if (!this.model.answerHostKey(answer.value)) {
                hint.textContent = nls.localize('qaap/remote/ssh/hostKeyAnswerHint', 'Type "yes" to continue, "no" to cancel, or paste the fingerprint.');
                hint.hidden = false;
            }
        });
        this.body.append(form);
        answer.focus();
    }

    protected renderSecret(view: QaapRemoteSshViewOf<'secret'>): void {
        this.title.textContent = nls.localizeByDefault('Authentication');
        const form = this.element('form', 'qaap-ssh-dialog-form') as HTMLFormElement;
        form.noValidate = true;
        const wrapper = this.element('div', 'qaap-ssh-dialog-field');
        const label = this.element('label', 'qaap-ssh-dialog-label', view.request.title) as HTMLLabelElement;
        label.htmlFor = 'qaap-ssh-dialog-secret';
        const input = this.element('input', 'qaap-ssh-dialog-input') as HTMLInputElement;
        input.id = 'qaap-ssh-dialog-secret';
        input.type = view.request.secret ? 'password' : 'text';
        input.setAttribute('autocomplete', view.request.secret ? 'off' : 'on');
        wrapper.append(label, input);
        form.append(wrapper);
        const actions = this.element('div', 'qaap-ssh-dialog-actions');
        const cancel = this.button(nls.localizeByDefault('Cancel'), () => this.model.answerSecret(undefined));
        const ok = this.button(nls.localizeByDefault('OK'), undefined, true);
        ok.type = 'submit';
        actions.append(cancel, ok);
        form.append(actions);
        form.addEventListener('submit', event => {
            event.preventDefault();
            this.model.answerSecret(input.value);
        });
        this.body.append(form);
        input.focus();
    }

    protected renderRefused(view: QaapRemoteSshViewOf<'refused'>): void {
        const refusal: QaapHostKeyRefusal = view.refusal;
        const hostLabel = qaapHostKeyHostLabel(refusal.host, refusal.port);
        const changed = refusal.kind === 'changed';
        this.title.textContent = changed
            ? nls.localize('qaap/remote/ssh/dialog/changedTitle', 'Host key changed')
            : nls.localize('qaap/remote/ssh/dialog/revokedTitle', 'Host key revoked');
        const warning = this.element('p', 'qaap-ssh-dialog-warning', changed
            ? nls.localize('qaap/remote/ssh/dialog/changedWarning',
                'WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED for {0}! '
                + 'Someone could be eavesdropping on you right now (man-in-the-middle attack), or the host key was just changed. '
                + 'The connection was refused.', hostLabel)
            : nls.localize('qaap/remote/ssh/dialog/revokedWarning',
                'The {0} host key of {1} is revoked in known_hosts. The connection was refused.', refusal.keyType, hostLabel));
        warning.setAttribute('role', 'alert');
        this.body.append(this.statusIcon('codicon-shield'), warning);
        this.body.append(this.keyLine(nls.localize('qaap/remote/ssh/dialog/presentedKey', 'Key the server presented ({0})', refusal.keyType), [refusal.fingerprint]));
        if (changed && refusal.knownFingerprints?.length) {
            this.body.append(this.keyLine(nls.localize('qaap/remote/ssh/dialog/recordedKey', 'Key recorded in known_hosts'), refusal.knownFingerprints));
        }
        if (changed) {
            this.body.append(this.element('p', 'qaap-ssh-dialog-description',
                nls.localize('qaap/remote/ssh/dialog/changedHelp',
                    'If the change is expected (the server was reinstalled), remove the old entry with `ssh-keygen -R <host>` and connect again.')));
        }
        // No accept, no retry: a changed or revoked key is never accepted from here.
        const actions = this.element('div', 'qaap-ssh-dialog-actions');
        const back = this.button(nls.localizeByDefault('Back'), () => this.model.showHosts(), true);
        actions.append(back);
        this.body.append(actions);
        back.focus();
    }

    protected keyLine(label: string, fingerprints: readonly string[]): HTMLElement {
        const wrapper = this.element('div', 'qaap-ssh-dialog-key');
        wrapper.append(this.element('span', 'qaap-ssh-dialog-label', label));
        fingerprints.forEach(fingerprint => wrapper.append(this.element('code', 'qaap-ssh-dialog-fingerprint', fingerprint)));
        return wrapper;
    }

    // --- keyboard and focus ----------------------------------------------------------------------------------------

    protected onKeyDown(event: KeyboardEvent): void {
        if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            this.escape();
        } else if (event.key === 'Tab') {
            this.trapFocus(event);
        }
    }

    protected escape(): void {
        switch (this.model.view.kind) {
            case 'hosts':
                this.close();
                break;
            case 'form':
            case 'error':
            case 'refused':
                this.model.showHosts();
                break;
            case 'connecting':
                this.model.cancel();
                this.model.showHosts();
                break;
            case 'hostKey':
                this.model.declineHostKey();
                break;
            case 'secret':
                this.model.answerSecret(undefined);
                break;
        }
    }

    protected onBackdropClick(): void {
        // The questions about trust and credentials are only answered or dismissed on purpose, not by a stray click.
        const kind = this.model.view.kind;
        if (kind !== 'hostKey' && kind !== 'secret') {
            this.close();
        }
    }

    protected trapFocus(event: KeyboardEvent): void {
        const focusable = Array.from(this.sheet.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(candidate => !candidate.hidden);
        if (focusable.length === 0) {
            event.preventDefault();
            return;
        }
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        const active = this.doc.activeElement;
        if (event.shiftKey && (active === first || !this.sheet.contains(active))) {
            event.preventDefault();
            last.focus();
        } else if (!event.shiftKey && (active === last || !this.sheet.contains(active))) {
            event.preventDefault();
            first.focus();
        }
    }

    // --- elements --------------------------------------------------------------------------------------------------

    protected element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
        const element = this.doc.createElement(tag);
        element.className = className;
        if (text !== undefined) {
            element.textContent = text;
        }
        return element;
    }

    protected icon(codiconClass: string): HTMLElement {
        const icon = this.element('span', `codicon ${codiconClass}`);
        icon.setAttribute('aria-hidden', 'true');
        return icon;
    }

    protected statusIcon(codiconClass: string): HTMLElement {
        const wrapper = this.element('div', 'qaap-ssh-dialog-status-icon');
        wrapper.append(this.icon(codiconClass));
        return wrapper;
    }

    protected emptyNote(text: string): HTMLElement {
        return this.element('p', 'qaap-ssh-dialog-empty', text);
    }

    protected button(label: string, onClick?: () => void, primary: boolean = false): HTMLButtonElement {
        const button = this.element('button', primary ? 'qaap-ssh-dialog-button qaap-ssh-dialog-button-primary' : 'qaap-ssh-dialog-button', label);
        button.type = 'button';
        if (onClick) {
            button.addEventListener('click', onClick);
        }
        return button;
    }
}
