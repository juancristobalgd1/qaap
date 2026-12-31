// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { Disposable } from '@theia/core/lib/common/disposable';
import { nls } from '@theia/core/lib/common/nls';
import type { QaapRemoteSshClient } from '@theia/qaap-remote/lib/browser/qaap-remote-ssh-client';
import {
    QAAP_REMOTE_SSH_MAX_LABEL_LENGTH,
    QAAP_REMOTE_SSH_MAX_USERNAME_LENGTH,
    QaapRemoteSshHostList,
    QaapRemoteSshHostKeyPin,
    QaapRemoteSshHostSummary,
    QaapRemoteSshTestResult,
    QaapRemoteSshUnreachableReason,
} from '@theia/qaap-remote/lib/common/qaap-remote-ssh-protocol';

export interface MobileWorkHubRemoteServersSectionOptions {
    readonly client: Pick<QaapRemoteSshClient, 'list' | 'create' | 'regenerateKey' | 'forgetHostKey' | 'remove' | 'test' | 'confirmHostKey'>;
    /** Puts text on the clipboard; replaced by tests. */
    readonly copyText?: (text: string) => Promise<void>;
}

/** What a row is asking the user about before it acts. */
type RowPrompt = 'remove' | 'regenerate' | 'forget';

/** Where "Test connection" stands for one server. Lives only in this section (a reload starts over, and tokens expire anyway). */
type RowTest =
    | { readonly kind: 'connecting' }
    /** A fingerprint nobody confirmed: shown with Confirm / Cancel. `token` binds Confirm to exactly this fingerprint. */
    | { readonly kind: 'confirm'; readonly hostKey: QaapRemoteSshHostKeyPin; readonly token: string }
    | { readonly kind: 'ok'; readonly hostKey: QaapRemoteSshHostKeyPin; readonly serverVersion?: string }
    | { readonly kind: 'changed'; readonly expected: QaapRemoteSshHostKeyPin; readonly presented?: QaapRemoteSshHostKeyPin }
    | { readonly kind: 'auth-rejected' }
    | { readonly kind: 'unreachable'; readonly reason: QaapRemoteSshUnreachableReason }
    | { readonly kind: 'error'; readonly message: string };

/**
 * Settings → Servers: the user's SSH servers (F2a, `doc/qaap-remote-ssh-design.md`).
 *
 * Adding a server only registers it and creates the key Qaaq will connect with: the section then shows the
 * `authorized_keys` line to paste on the server (`restrict,pty <key> qaaq:<login>`). Authentication is by key only.
 * Each row shows whether the server's host key fingerprint is confirmed, and can regenerate the key, forget the
 * confirmed fingerprint or remove the server. "Test connection" (F2b-1) connects through the platform's egress proxy:
 * the first time it shows the server's fingerprint and asks the user to confirm it (the confirmation carries only the
 * one-use token the test returned, never a fingerprint typed or sent by the page); afterwards it reports the server's
 * version; a fingerprint that changed is shown as a blocked connection, with no way to accept it from here.
 *
 * Nothing here can show a private key (the API never returns one). Every text that came from the server (labels,
 * hosts, errors) is inserted with `textContent`.
 */
export class MobileWorkHubRemoteServersSection implements Disposable {

    readonly node: HTMLElement;

    protected readonly list: HTMLElement;
    protected readonly form: HTMLFormElement;
    protected readonly formStatus: HTMLElement;
    protected readonly labelInput: HTMLInputElement;
    protected readonly hostInput: HTMLInputElement;
    protected readonly usernameInput: HTMLInputElement;
    protected readonly addButton: HTMLButtonElement;
    protected readonly submitButton: HTMLButtonElement;
    protected readonly limits: HTMLElement;
    protected readonly prompts = new Map<string, RowPrompt>();
    /** A line of feedback under a row (copied, a failed action), by server id. */
    protected readonly notices = new Map<string, string>();
    protected readonly busy = new Set<string>();
    /** Progress and result of "Test connection", by server id. */
    protected readonly tests = new Map<string, RowTest>();
    /** The server whose `authorized_keys` line is open: the one just added, or the one the user asked to see. */
    protected readonly expanded = new Set<string>();
    protected data: QaapRemoteSshHostList | undefined;
    protected loadFailed = false;
    protected adding = false;
    protected disposed = false;

    constructor(protected readonly options: MobileWorkHubRemoteServersSectionOptions) {
        this.node = document.createElement('section');
        this.node.className = 'qaap-user-mcp qaap-remote-servers';

        const header = document.createElement('div');
        header.className = 'qaap-user-mcp-header';
        const title = document.createElement('h3');
        title.className = 'qaap-user-mcp-title';
        title.textContent = nls.localize('qaap/remoteServers/title', 'Servers');
        this.addButton = document.createElement('button');
        this.addButton.type = 'button';
        this.addButton.className = 'theia-button secondary qaap-user-mcp-add';
        this.addButton.textContent = nls.localize('qaap/remoteServers/add', 'Add server');
        this.addButton.addEventListener('click', () => this.toggleForm(!!this.form.hidden));
        header.append(title, this.addButton);

        const intro = document.createElement('p');
        intro.className = 'qaap-remote-servers-intro';
        intro.textContent = nls.localize('qaap/remoteServers/intro',
            'Connect your own SSH servers. Qaaq signs in with a key it creates for each server; there are no passwords. Add the key to the server, then confirm its fingerprint on the first connection.');

        this.limits = document.createElement('div');
        this.limits.className = 'qaap-remote-servers-limits';

        this.list = document.createElement('div');
        this.list.className = 'qaap-user-mcp-list';

        this.form = document.createElement('form');
        this.form.className = 'qaap-user-mcp-form';
        this.form.hidden = true;
        this.form.noValidate = true;
        this.labelInput = this.createInput('text', nls.localize('qaap/remoteServers/form/label', 'Name'), 'qaap-remote-servers-label-input');
        this.labelInput.maxLength = QAAP_REMOTE_SSH_MAX_LABEL_LENGTH;
        this.labelInput.placeholder = nls.localize('qaap/remoteServers/form/labelPlaceholder', 'Build server');
        this.hostInput = this.createInput('text', nls.localize('qaap/remoteServers/form/host', 'Host or IP address'), 'qaap-remote-servers-host-input');
        this.hostInput.placeholder = 'server.example.com';
        this.hostInput.inputMode = 'url';
        this.usernameInput = this.createInput('text', nls.localize('qaap/remoteServers/form/username', 'User name'), 'qaap-remote-servers-username-input');
        this.usernameInput.maxLength = QAAP_REMOTE_SSH_MAX_USERNAME_LENGTH;
        this.usernameInput.placeholder = 'deploy';
        const portNote = document.createElement('div');
        portNote.className = 'qaap-remote-servers-note';
        portNote.textContent = nls.localize('qaap/remoteServers/form/portNote', 'Port 22 only. The server must be reachable from the internet.');
        this.formStatus = document.createElement('div');
        this.formStatus.className = 'qaap-user-mcp-form-status';
        this.formStatus.setAttribute('role', 'status');
        const actions = document.createElement('div');
        actions.className = 'qaap-user-mcp-form-actions';
        this.submitButton = document.createElement('button');
        this.submitButton.type = 'submit';
        this.submitButton.className = 'theia-button main';
        this.submitButton.textContent = nls.localize('qaap/remoteServers/form/submit', 'Add');
        const cancel = document.createElement('button');
        cancel.type = 'button';
        cancel.className = 'theia-button secondary';
        cancel.textContent = nls.localizeByDefault('Cancel');
        cancel.addEventListener('click', () => this.toggleForm(false));
        actions.append(this.submitButton, cancel);
        this.form.append(this.fieldOf(this.labelInput), this.fieldOf(this.hostInput), this.fieldOf(this.usernameInput), portNote, this.formStatus, actions);
        this.form.addEventListener('submit', event => {
            event.preventDefault();
            void this.submitAdd();
        });

        this.node.append(header, intro, this.limits, this.list, this.form);
    }

    /** Loads the list and renders it. */
    async show(): Promise<void> {
        this.render();
        await this.refresh();
    }

    async refresh(): Promise<void> {
        try {
            this.data = await this.options.client.list();
            this.loadFailed = false;
        } catch {
            this.loadFailed = true;
        }
        this.render();
    }

    dispose(): void {
        this.disposed = true;
        this.node.remove();
    }

    // ---- rendering -------------------------------------------------------------------------------------------

    render(): void {
        if (this.disposed) {
            return;
        }
        this.list.replaceChildren();
        if (!this.data) {
            if (this.loadFailed) {
                this.list.append(this.createEmpty(nls.localize('qaap/remoteServers/loadFailed', 'Servers are not available right now.')));
            } else {
                const skeleton = document.createElement('div');
                skeleton.className = 'q-skeleton qaap-user-mcp-skeleton';
                skeleton.setAttribute('aria-hidden', 'true');
                this.list.append(skeleton);
            }
            this.limits.textContent = '';
            return;
        }
        this.limits.textContent = nls.localize('qaap/remoteServers/limits', '{0} of {1} servers. {2} more can be added today.',
            this.data.hosts.length, this.data.max, this.data.creationsLeftToday);
        this.addButton.disabled = this.data.hosts.length >= this.data.max || this.data.creationsLeftToday <= 0;
        if (this.data.hosts.length === 0) {
            this.list.append(this.createEmpty(nls.localize('qaap/remoteServers/empty', 'No servers yet. Add one to work on your own machine.')));
            return;
        }
        for (const host of this.data.hosts) {
            this.list.append(this.createRow(host));
        }
    }

    protected createEmpty(text: string): HTMLElement {
        const empty = document.createElement('div');
        empty.className = 'q-empty qaap-user-mcp-empty';
        empty.textContent = text;
        return empty;
    }

    protected createRow(host: QaapRemoteSshHostSummary): HTMLElement {
        const row = document.createElement('article');
        row.className = 'qaap-user-mcp-row qaap-remote-servers-row';
        row.dataset.hostId = host.id;
        row.dataset.status = host.status;

        const top = document.createElement('div');
        top.className = 'qaap-user-mcp-row-top';
        const identity = document.createElement('div');
        identity.className = 'qaap-user-mcp-identity';
        const name = document.createElement('span');
        name.className = 'qaap-user-mcp-name';
        name.textContent = host.label;
        const address = document.createElement('span');
        address.className = 'qaap-user-mcp-host';
        address.textContent = `${host.username}@${host.host}`;
        identity.append(name, address);
        const badge = document.createElement('span');
        const confirmed = host.status === 'host-key-confirmed';
        badge.className = `qaap-user-mcp-badge theia-mod-${confirmed ? 'ok' : 'warning'}`;
        badge.textContent = confirmed
            ? nls.localize('qaap/remoteServers/status/confirmed', 'Host key confirmed')
            : nls.localize('qaap/remoteServers/status/pending', 'Host key pending');
        top.append(identity, badge);
        row.append(top);

        const detail = document.createElement('div');
        detail.className = 'qaap-user-mcp-detail';
        detail.textContent = host.hostKey
            ? nls.localize('qaap/remoteServers/detail/confirmed', '{0} {1}', host.hostKey.algorithm, host.hostKey.fingerprint)
            : nls.localize('qaap/remoteServers/detail/pending',
                'The first connection shows the server\'s fingerprint and asks you to confirm it. Compare it with: ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub');
        row.append(detail);

        if (this.expanded.has(host.id)) {
            row.append(this.createKeyBlock(host));
        }

        const test = this.tests.get(host.id);
        if (test) {
            row.append(this.createTestResult(host, test));
        }

        const prompt = this.prompts.get(host.id);
        row.append(prompt ? this.createPrompt(host, prompt) : this.createActions(host));
        const notice = this.notices.get(host.id);
        if (notice) {
            const line = document.createElement('div');
            line.className = 'qaap-user-mcp-notice';
            line.setAttribute('role', 'status');
            line.textContent = notice;
            row.append(line);
        }
        return row;
    }

    /** The line to append to `~/.ssh/authorized_keys`, with a copy button. */
    protected createKeyBlock(host: QaapRemoteSshHostSummary): HTMLElement {
        const block = document.createElement('div');
        block.className = 'qaap-remote-servers-key';
        const help = document.createElement('p');
        help.className = 'qaap-remote-servers-note';
        help.textContent = nls.localize('qaap/remoteServers/key/help',
            'Add this line to ~/.ssh/authorized_keys on the server. "restrict" switches off agent, X11 and port forwarding; "pty" keeps the terminal.');
        const line = document.createElement('code');
        line.className = 'qaap-remote-servers-key-line';
        line.dataset.role = 'authorized-keys-line';
        line.textContent = host.authorizedKeysLine;
        const fingerprint = document.createElement('div');
        fingerprint.className = 'qaap-remote-servers-note';
        fingerprint.textContent = nls.localize('qaap/remoteServers/key/fingerprint', 'Key fingerprint: {0}', host.keyFingerprint);
        const copy = document.createElement('button');
        copy.type = 'button';
        copy.className = 'theia-button secondary';
        copy.dataset.action = 'copy';
        copy.textContent = nls.localize('qaap/remoteServers/key/copy', 'Copy line');
        copy.addEventListener('click', () => void this.copy(host));
        block.append(help, line, fingerprint, copy);
        return block;
    }

    protected createActions(host: QaapRemoteSshHostSummary): HTMLElement {
        const bar = document.createElement('div');
        bar.className = 'qaap-user-mcp-actions';
        const busy = this.busy.has(host.id);
        const test = document.createElement('button');
        test.type = 'button';
        test.className = 'theia-button secondary';
        test.dataset.action = 'test';
        test.disabled = busy || this.tests.get(host.id)?.kind === 'connecting';
        test.textContent = nls.localize('qaap/remoteServers/action/test', 'Test connection');
        test.addEventListener('click', () => void this.runTest(host));
        bar.append(test);
        const add = (action: string, label: string, className = 'theia-button secondary', onClick?: () => void): void => {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = className;
            button.dataset.action = action;
            button.textContent = label;
            button.disabled = busy;
            button.addEventListener('click', onClick ?? (() => this.openPrompt(host.id, action as RowPrompt)));
            bar.append(button);
        };
        add('show-key', this.expanded.has(host.id)
            ? nls.localize('qaap/remoteServers/action/hideKey', 'Hide key')
            : nls.localize('qaap/remoteServers/action/showKey', 'Show key'), 'theia-button secondary', () => {
                if (!this.expanded.delete(host.id)) {
                    this.expanded.add(host.id);
                }
                this.render();
            });
        add('regenerate', nls.localize('qaap/remoteServers/action/regenerate', 'Regenerate key…'));
        if (host.status === 'host-key-confirmed') {
            add('forget', nls.localize('qaap/remoteServers/action/forget', 'Forget fingerprint…'));
        }
        add('remove', nls.localize('qaap/remoteServers/action/remove', 'Remove…'), 'theia-button secondary qaap-user-mcp-danger');
        return bar;
    }

    /** The line under a row that says how the last test went; for a new fingerprint it also holds Confirm / Cancel. */
    protected createTestResult(host: QaapRemoteSshHostSummary, test: RowTest): HTMLElement {
        const box = document.createElement('div');
        box.className = 'qaap-remote-servers-test';
        box.dataset.test = test.kind;
        box.setAttribute('role', 'status');
        const text = document.createElement('p');
        text.className = 'qaap-user-mcp-prompt-text';
        switch (test.kind) {
            case 'connecting':
                text.textContent = nls.localize('qaap/remoteServers/test/connecting', 'Connecting to {0}…', host.host);
                break;
            case 'confirm': {
                text.textContent = nls.localize('qaap/remoteServers/test/confirm',
                    '{0} presented this fingerprint. Compare it with the one on the server (ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub). Only confirm if they are identical.', host.host);
                const fingerprint = document.createElement('code');
                fingerprint.className = 'qaap-remote-servers-key-line';
                fingerprint.dataset.role = 'presented-fingerprint';
                fingerprint.textContent = `${test.hostKey.algorithm} ${test.hostKey.fingerprint}`;
                const actions = document.createElement('div');
                actions.className = 'qaap-user-mcp-actions';
                const confirm = document.createElement('button');
                confirm.type = 'button';
                confirm.className = 'theia-button main';
                confirm.dataset.action = 'confirm-fingerprint';
                confirm.textContent = nls.localize('qaap/remoteServers/test/confirmButton', 'Confirm fingerprint');
                confirm.disabled = this.busy.has(host.id);
                confirm.addEventListener('click', () => void this.confirmFingerprint(host, test.token));
                const cancel = document.createElement('button');
                cancel.type = 'button';
                cancel.className = 'theia-button secondary';
                cancel.dataset.action = 'cancel-fingerprint';
                cancel.textContent = nls.localizeByDefault('Cancel');
                cancel.addEventListener('click', () => {
                    this.tests.delete(host.id);
                    this.render();
                });
                actions.append(confirm, cancel);
                box.append(text, fingerprint, actions);
                return box;
            }
            case 'ok':
                text.textContent = test.serverVersion
                    ? nls.localize('qaap/remoteServers/test/okVersion', 'Connected. The server is running {0}.', test.serverVersion)
                    : nls.localize('qaap/remoteServers/test/ok', 'Connected.');
                box.classList.add('theia-mod-ok');
                break;
            case 'changed':
                text.textContent = nls.localize('qaap/remoteServers/test/changed',
                    'Connection blocked: {0} presented a different fingerprint than the one you confirmed. If you reinstalled the server, use "Forget fingerprint…" and test again; otherwise someone may be intercepting the connection.', host.host);
                box.classList.add('theia-mod-error');
                break;
            case 'auth-rejected':
                text.textContent = nls.localize('qaap/remoteServers/test/authRejected',
                    '{0} refused the key. Add the line from "Show key" to ~/.ssh/authorized_keys for {1} and test again.', host.host, host.username);
                box.classList.add('theia-mod-error');
                break;
            case 'unreachable':
                text.textContent = this.unreachableMessage(host, test.reason);
                box.classList.add('theia-mod-error');
                break;
            case 'error':
            default:
                text.textContent = test.message;
                box.classList.add('theia-mod-error');
                break;
        }
        box.append(text);
        return box;
    }

    protected unreachableMessage(host: QaapRemoteSshHostSummary, reason: QaapRemoteSshUnreachableReason): string {
        switch (reason) {
            case 'timeout':
                return nls.localize('qaap/remoteServers/test/timeout', '{0} did not answer in time. Check that it is on and reachable from the internet on port 22.', host.host);
            case 'refused':
                return nls.localize('qaap/remoteServers/test/refused', '{0} refused the connection. Check that the SSH server is running on port 22.', host.host);
            case 'blocked-address':
                return nls.localize('qaap/remoteServers/test/blockedAddress', '{0} points to an address Qaaq cannot connect to (private or internal). Use a server that is reachable from the internet.', host.host);
            case 'protocol':
                return nls.localize('qaap/remoteServers/test/protocol', '{0} answered, but not as an SSH server.', host.host);
            case 'proxy-denied':
                return nls.localize('qaap/remoteServers/test/proxyDenied', 'The platform did not allow the connection to {0}. Remove the server and add it again.', host.host);
            case 'proxy-auth':
                return nls.localize('qaap/remoteServers/test/proxyAuth', 'Connecting to servers is not working right now. Contact support.');
            case 'unreachable':
            default:
                return nls.localize('qaap/remoteServers/test/unreachable', 'Could not reach {0}. Check the host name and that the server is reachable from the internet.', host.host);
        }
    }

    protected createPrompt(host: QaapRemoteSshHostSummary, prompt: RowPrompt): HTMLElement {
        const box = document.createElement('div');
        box.className = 'qaap-user-mcp-prompt';
        box.setAttribute('role', 'alertdialog');
        const message = document.createElement('p');
        message.className = 'qaap-user-mcp-prompt-text';
        let confirmLabel: string;
        switch (prompt) {
            case 'regenerate':
                message.textContent = nls.localize('qaap/remoteServers/prompt/regenerate',
                    'Create a new key for {0}? The current key stops working at once; add the new line to the server.', host.label);
                confirmLabel = nls.localize('qaap/remoteServers/action/regenerateConfirm', 'Regenerate');
                break;
            case 'forget':
                message.textContent = nls.localize('qaap/remoteServers/prompt/forget',
                    'Forget the confirmed fingerprint of {0}? The next connection asks you to confirm it again. Only do this if you reinstalled the server.', host.label);
                confirmLabel = nls.localize('qaap/remoteServers/action/forgetConfirm', 'Forget');
                break;
            case 'remove':
            default:
                message.textContent = nls.localize('qaap/remoteServers/prompt/remove',
                    'Remove {0}? Its key and fingerprint are deleted. Remove the key line from the server too.', host.label);
                confirmLabel = nls.localize('qaap/remoteServers/action/removeConfirm', 'Remove');
                break;
        }
        const actions = document.createElement('div');
        actions.className = 'qaap-user-mcp-actions';
        const confirm = document.createElement('button');
        confirm.type = 'button';
        confirm.className = 'theia-button main qaap-user-mcp-danger';
        confirm.dataset.action = 'confirm';
        confirm.textContent = confirmLabel;
        confirm.addEventListener('click', () => void this.confirm(host, prompt));
        const cancel = document.createElement('button');
        cancel.type = 'button';
        cancel.className = 'theia-button secondary';
        cancel.dataset.action = 'cancel';
        cancel.textContent = nls.localizeByDefault('Cancel');
        cancel.addEventListener('click', () => {
            this.prompts.delete(host.id);
            this.render();
        });
        actions.append(confirm, cancel);
        box.append(message, actions);
        return box;
    }

    // ---- behaviour -------------------------------------------------------------------------------------------

    protected openPrompt(id: string, prompt: RowPrompt): void {
        this.prompts.set(id, prompt);
        this.notices.delete(id);
        this.render();
    }

    protected async confirm(host: QaapRemoteSshHostSummary, prompt: RowPrompt): Promise<void> {
        this.prompts.delete(host.id);
        this.busy.add(host.id);
        this.notices.delete(host.id);
        this.render();
        try {
            this.tests.delete(host.id);
            if (prompt === 'remove') {
                await this.options.client.remove(host.id);
                this.expanded.delete(host.id);
            } else if (prompt === 'regenerate') {
                await this.options.client.regenerateKey(host.id);
                // The new line is the whole point of regenerating: show it.
                this.expanded.add(host.id);
            } else {
                await this.options.client.forgetHostKey(host.id);
            }
            this.busy.delete(host.id);
            await this.refresh();
        } catch (error) {
            this.busy.delete(host.id);
            this.notices.set(host.id, this.messageOf(error));
            this.render();
        }
    }

    /** "Test connection": the answer is one of the states above; a refusal (rate limit, no tenant) is shown as its message. */
    protected async runTest(host: QaapRemoteSshHostSummary): Promise<void> {
        if (this.tests.get(host.id)?.kind === 'connecting') {
            return;
        }
        this.tests.set(host.id, { kind: 'connecting' });
        this.notices.delete(host.id);
        this.render();
        try {
            this.tests.set(host.id, this.toRowTest(await this.options.client.test(host.id)));
        } catch (error) {
            this.tests.set(host.id, { kind: 'error', message: this.messageOf(error) });
        }
        this.render();
    }

    protected toRowTest(result: QaapRemoteSshTestResult): RowTest {
        switch (result.status) {
            case 'ok':
                return { kind: 'ok', hostKey: result.hostKey, ...(result.serverVersion ? { serverVersion: result.serverVersion } : {}) };
            case 'host-key-unconfirmed':
                return { kind: 'confirm', hostKey: result.hostKey, token: result.confirmToken };
            case 'host-key-changed':
                return { kind: 'changed', expected: result.expected, ...(result.presented ? { presented: result.presented } : {}) };
            case 'auth-rejected':
                return { kind: 'auth-rejected' };
            case 'unreachable':
            default:
                return { kind: 'unreachable', reason: (result as { reason?: QaapRemoteSshUnreachableReason }).reason ?? 'unreachable' };
        }
    }

    /** Pins the fingerprint of the last test. On success the row shows it as confirmed and the list refreshes. */
    protected async confirmFingerprint(host: QaapRemoteSshHostSummary, token: string): Promise<void> {
        this.busy.add(host.id);
        this.render();
        try {
            await this.options.client.confirmHostKey(host.id, token);
            this.tests.delete(host.id);
            this.notices.set(host.id, nls.localize('qaap/remoteServers/test/confirmed', 'Fingerprint confirmed. Test the connection again to sign in.'));
            this.busy.delete(host.id);
            await this.refresh();
        } catch (error) {
            this.busy.delete(host.id);
            this.tests.set(host.id, { kind: 'error', message: this.messageOf(error) });
            this.render();
        }
    }

    protected async copy(host: QaapRemoteSshHostSummary): Promise<void> {
        const copyText = this.options.copyText ?? (text => navigator.clipboard.writeText(text));
        try {
            await copyText(host.authorizedKeysLine);
            this.notices.set(host.id, nls.localize('qaap/remoteServers/key/copied', 'Copied. Paste it into ~/.ssh/authorized_keys on the server.'));
        } catch {
            this.notices.set(host.id, nls.localize('qaap/remoteServers/key/copyFailed', 'Could not copy. Select the line and copy it by hand.'));
        }
        this.render();
    }

    protected toggleForm(open: boolean): void {
        this.form.hidden = !open;
        this.formStatus.textContent = '';
        this.formStatus.classList.remove('theia-mod-error');
        if (open) {
            this.labelInput.focus();
        } else {
            this.form.reset();
        }
    }

    protected async submitAdd(): Promise<void> {
        if (this.adding) {
            return;
        }
        const label = this.labelInput.value.trim();
        const host = this.hostInput.value.trim();
        const username = this.usernameInput.value.trim();
        if (!label || !host || !username) {
            this.setFormError(nls.localize('qaap/remoteServers/form/required', 'Enter a name, a host and a user name.'));
            return;
        }
        this.adding = true;
        this.submitButton.disabled = true;
        this.formStatus.classList.remove('theia-mod-error');
        this.formStatus.textContent = nls.localize('qaap/remoteServers/form/adding', 'Adding…');
        try {
            const created = await this.options.client.create({ label, host, username });
            // Show the line to paste right away: it is the next step.
            this.expanded.add(created.id);
            this.toggleForm(false);
            await this.refresh();
        } catch (error) {
            this.setFormError(this.messageOf(error));
        } finally {
            this.adding = false;
            this.submitButton.disabled = false;
        }
    }

    protected setFormError(text: string): void {
        this.formStatus.classList.add('theia-mod-error');
        this.formStatus.textContent = text;
    }

    protected messageOf(error: unknown): string {
        return error instanceof Error && error.message
            ? error.message
            : nls.localize('qaap/remoteServers/error', 'Something went wrong. Try again.');
    }

    protected createInput(type: string, label: string, className: string): HTMLInputElement {
        const input = document.createElement('input');
        input.type = type;
        input.className = `theia-input ${className}`;
        input.setAttribute('aria-label', label);
        input.autocomplete = 'off';
        input.spellcheck = false;
        input.autocapitalize = 'off';
        return input;
    }

    protected fieldOf(input: HTMLInputElement): HTMLElement {
        const field = document.createElement('label');
        field.className = 'qaap-user-mcp-field';
        const caption = document.createElement('span');
        caption.className = 'qaap-user-mcp-field-label';
        caption.textContent = input.getAttribute('aria-label') ?? '';
        field.append(caption, input);
        return field;
    }
}
