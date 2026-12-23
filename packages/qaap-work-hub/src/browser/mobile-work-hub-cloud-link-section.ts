// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { Disposable } from '@theia/core/lib/common/disposable';
import { nls } from '@theia/core/lib/common/nls';
import type {
    QaapCloudLinkAccount,
    QaapCloudLinkPending,
    QaapCloudLinkService,
    QaapCloudLinkStatus,
} from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-protocol';

/** Where the "Qaaq cloud account" card stands. */
export type MobileWorkHubCloudLinkState =
    | { readonly kind: 'loading' }
    /** `QAAP_CLOUD_HANDOFF` off in the desktop app: the card is not shown at all. */
    | { readonly kind: 'hidden' }
    | { readonly kind: 'storage-unavailable' }
    /** A link is stored here but cannot be read yet (macOS keychain access not granted, or locked): not "not linked". */
    | { readonly kind: 'unreadable'; readonly reason: NonNullable<QaapCloudLinkStatus['unreadable']>; readonly notice?: string }
    | { readonly kind: 'not-linked'; readonly notice?: string }
    | { readonly kind: 'starting' }
    | { readonly kind: 'pending'; readonly pending: QaapCloudLinkPending }
    | { readonly kind: 'expired' }
    | { readonly kind: 'denied' }
    | { readonly kind: 'error'; readonly message: string }
    | { readonly kind: 'linked'; readonly account: QaapCloudLinkAccount; readonly notice?: string }
    | { readonly kind: 'unlinking'; readonly account: QaapCloudLinkAccount };

/** Timer seam so tests drive the polling loop by hand. */
export interface MobileWorkHubCloudLinkScheduler {
    setTimeout(callback: () => void, ms: number): unknown;
    clearTimeout(handle: unknown): void;
}

/** The opt-in for the automatic handoff (`QaapCloudHandoffService.getAutoSettings` / `setAutoSettings`). */
export interface MobileWorkHubAutoHandoffSettings {
    get(): Promise<{ readonly enabled: boolean; readonly acceptRemoteTasks?: boolean }>;
    set(enabled: boolean): Promise<{ readonly enabled: boolean; readonly acceptRemoteTasks?: boolean }>;
    /** "Accept tasks from my other devices": with it, the desktop shows that switch too. */
    setAcceptRemoteTasks?(acceptRemoteTasks: boolean): Promise<{ readonly enabled: boolean; readonly acceptRemoteTasks?: boolean }>;
}

export interface MobileWorkHubCloudLinkSectionOptions {
    readonly service: Pick<QaapCloudLinkService, 'getStatus' | 'startLink' | 'openVerificationPage' | 'pollLink' | 'cancelLink' | 'unlink'>;
    readonly scheduler?: MobileWorkHubCloudLinkScheduler;
    /** With it, a linked account shows the "Move running tasks to the cloud when this computer sleeps" switch. */
    readonly autoHandoff?: MobileWorkHubAutoHandoffSettings;
}

/**
 * Settings → Profile → "Qaaq cloud account" (desktop only, `QAAP_CLOUD_HANDOFF`): links this desktop app to the user's
 * qaaq.dev account with a device-code flow (`doc/qaap-cloud-handoff.md`).
 *
 * Not linked → "Link to qaaq.dev" opens the approval page in the system browser and shows the code while it polls at
 * the server's interval → "Linked as @login · device" with Unlink. An expired or denied code offers to start again.
 * The token never reaches this page: the Electron main process stores it and talks to the cloud.
 */
export class MobileWorkHubCloudLinkSection implements Disposable {

    readonly node: HTMLElement;

    protected readonly body: HTMLElement;
    protected state: MobileWorkHubCloudLinkState = { kind: 'loading' };
    protected pollHandle: unknown;
    protected disposed = false;
    /** Bumped on every flow start/cancel so a late poll answer of an earlier flow is ignored. */
    protected flow = 0;
    /** The automatic-handoff opt-in once read from the desktop backend (`undefined`: not read, the switch stays hidden). */
    protected autoEnabled: boolean | undefined;
    protected autoNotice: string | undefined;
    /** "Accept tasks from my other devices" (`undefined` until the backend answered). */
    protected acceptRemote: boolean | undefined;
    protected acceptRemoteBusy = false;
    /** The cloud this desktop is configured for (from the link status): a link to another cloud does not count. */
    protected cloudUrl: string | undefined;
    protected autoBusy = false;

    constructor(protected readonly options: MobileWorkHubCloudLinkSectionOptions) {
        this.node = document.createElement('section');
        this.node.className = 'qaap-user-mcp qaap-cloud-link';
        this.node.hidden = true;
        const header = document.createElement('div');
        header.className = 'qaap-user-mcp-header';
        const title = document.createElement('h3');
        title.className = 'qaap-user-mcp-title';
        title.textContent = nls.localize('qaap/handoff/title', 'Qaaq cloud account');
        header.append(title);
        this.body = document.createElement('div');
        this.body.className = 'qaap-cloud-link-body';
        this.body.setAttribute('aria-live', 'polite');
        this.node.append(header, this.body);
    }

    get currentState(): MobileWorkHubCloudLinkState {
        return this.state;
    }

    async show(): Promise<void> {
        this.setState({ kind: 'loading' });
        try {
            const status = await this.options.service.getStatus();
            if (this.disposed) {
                return;
            }
            this.cloudUrl = status.cloudUrl;
            if (!status.enabled) {
                this.setState({ kind: 'hidden' });
            } else if (status.linked) {
                this.setState({ kind: 'linked', account: status.linked });
                void this.loadAutoSettings();
            } else if (status.unreadable) {
                // A link may exist: offer to check again and to unlink, never the link button (that would link a second time).
                this.setState({ kind: 'unreadable', reason: status.unreadable });
            } else if (!status.storageAvailable) {
                this.setState({ kind: 'storage-unavailable' });
            } else {
                this.setState({
                    kind: 'not-linked',
                    notice: status.revokedRemotely
                        ? nls.localize('qaap/handoff/revokedRemotely', 'This computer was unlinked from your account on qaaq.dev.')
                        : undefined,
                });
                // The opt-in may be on while nothing is linked (for this cloud): the card says so below.
                void this.loadAutoSettings();
            }
        } catch {
            if (!this.disposed) {
                this.setState({ kind: 'hidden' });
            }
        }
    }

    async link(): Promise<void> {
        this.stopPolling();
        const flow = ++this.flow;
        this.setState({ kind: 'starting' });
        try {
            const pending = await this.options.service.startLink();
            if (this.disposed || flow !== this.flow) {
                return;
            }
            this.setState({ kind: 'pending', pending });
            this.schedulePoll(flow, pending.interval);
        } catch (error) {
            if (this.disposed || flow !== this.flow) {
                return;
            }
            if (error instanceof Error && /storage-unavailable/.test(error.message)) {
                this.setState({ kind: 'storage-unavailable' });
                return;
            }
            this.setState({ kind: 'error', message: nls.localize('qaap/handoff/startFailed', 'Could not reach qaaq.dev. Check your connection and try again.') });
        }
    }

    /** Reads the opt-in from the desktop backend; without an answer the switch simply is not shown. */
    async loadAutoSettings(): Promise<void> {
        if (!this.options.autoHandoff) {
            return;
        }
        try {
            const settings = await this.options.autoHandoff.get();
            if (!this.disposed) {
                this.autoEnabled = settings.enabled;
                this.acceptRemote = settings.acceptRemoteTasks !== false;
                this.autoNotice = undefined;
                this.render();
            }
        } catch {
            if (!this.disposed) {
                this.autoEnabled = undefined;
                this.render();
            }
        }
    }

    /** The switch: saves the opt-in, and puts the old value back (with a note) when the backend refuses. */
    async setAutoEnabled(enabled: boolean): Promise<void> {
        if (!this.options.autoHandoff || this.autoBusy) {
            return;
        }
        const previous = this.autoEnabled;
        this.autoBusy = true;
        this.autoEnabled = enabled;
        this.autoNotice = undefined;
        this.render();
        try {
            const saved = await this.options.autoHandoff.set(enabled);
            this.autoEnabled = saved.enabled;
        } catch {
            this.autoEnabled = previous;
            this.autoNotice = nls.localize('qaap/handoff/auto/saveFailed', 'Could not save this setting. Try again.');
        } finally {
            this.autoBusy = false;
            if (!this.disposed) {
                this.render();
            }
        }
    }

    async cancel(): Promise<void> {
        this.stopPolling();
        this.flow++;
        this.setState({ kind: 'not-linked' });
        await this.options.service.cancelLink().catch(() => undefined);
    }

    /** Unlink from the unreadable state: the link cannot be revoked from here, so the notice says so. */
    async unlinkUnreadable(): Promise<void> {
        if (this.state.kind !== 'unreadable') {
            return;
        }
        try {
            const result = await this.options.service.unlink();
            if (!this.disposed) {
                this.setState({ kind: 'not-linked', notice: this.unlinkedNotice(result.revokedRemotely) });
            }
        } catch {
            if (!this.disposed && this.state.kind === 'unreadable') {
                this.setState({ ...this.state, notice: nls.localize('qaap/handoff/unlinkFailed', 'Could not unlink. Try again.') });
            }
        }
    }

    async unlink(): Promise<void> {
        if (this.state.kind !== 'linked') {
            return;
        }
        const account = this.state.account;
        this.setState({ kind: 'unlinking', account });
        try {
            const result = await this.options.service.unlink();
            if (this.disposed) {
                return;
            }
            this.setState({ kind: 'not-linked', notice: this.unlinkedNotice(result.revokedRemotely) });
        } catch {
            if (!this.disposed) {
                this.setState({ kind: 'linked', account, notice: nls.localize('qaap/handoff/unlinkFailed', 'Could not unlink. Try again.') });
            }
        }
    }

    /** One poll; public so tests (and the scheduled loop) drive it. */
    async poll(flow = this.flow): Promise<void> {
        if (this.disposed || flow !== this.flow || this.state.kind !== 'pending') {
            return;
        }
        const pending = this.state.pending;
        let result;
        try {
            result = await this.options.service.pollLink();
        } catch {
            result = { state: 'error' as const };
        }
        if (this.disposed || flow !== this.flow) {
            return;
        }
        switch (result.state) {
            case 'pending':
                this.schedulePoll(flow, result.interval);
                return;
            case 'error':
                // A blip (offline for a moment): keep the code on screen and ask again.
                this.schedulePoll(flow, pending.interval);
                return;
            case 'linked':
                this.setState({ kind: 'linked', account: result.account });
                void this.loadAutoSettings();
                return;
            case 'expired':
                this.setState({ kind: 'expired' });
                return;
            case 'denied':
                this.setState({ kind: 'denied' });
                return;
            case 'storage-unavailable':
            default:
                this.setState({ kind: 'storage-unavailable' });
        }
    }

    dispose(): void {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        this.stopPolling();
        if (this.state.kind === 'pending' || this.state.kind === 'starting') {
            void this.options.service.cancelLink().catch(() => undefined);
        }
    }

    protected schedulePoll(flow: number, intervalSeconds: number): void {
        this.stopPolling();
        const scheduler = this.scheduler();
        const ms = Math.max(1, intervalSeconds) * 1000;
        this.pollHandle = scheduler.setTimeout(() => {
            this.pollHandle = undefined;
            void this.poll(flow);
        }, ms);
    }

    protected stopPolling(): void {
        if (this.pollHandle !== undefined) {
            this.scheduler().clearTimeout(this.pollHandle);
            this.pollHandle = undefined;
        }
    }

    protected scheduler(): MobileWorkHubCloudLinkScheduler {
        if (this.options.scheduler) {
            return this.options.scheduler;
        }
        const view = this.node.ownerDocument.defaultView ?? window;
        return {
            setTimeout: (callback, ms) => view.setTimeout(callback, ms),
            clearTimeout: handle => view.clearTimeout(handle as number),
        };
    }

    protected setState(state: MobileWorkHubCloudLinkState): void {
        this.state = state;
        this.render();
    }

    protected render(): void {
        const state = this.state;
        this.node.hidden = state.kind === 'hidden';
        this.node.dataset.state = state.kind;
        this.body.replaceChildren();
        switch (state.kind) {
            case 'loading':
                this.body.append(this.createSkeleton());
                return;
            case 'hidden':
                return;
            case 'unreadable': {
                this.body.append(this.createText(state.reason === 'macos-keychain'
                    ? nls.localize('qaap/handoff/unreadable/keychain',
                        'Waiting for keychain permission. In the macOS window, enter your password and choose Always Allow.')
                    : nls.localize('qaap/handoff/unreadable/other', 'The saved link cannot be read right now.'), 'qaap-cloud-link-notice'));
                if (state.notice) {
                    this.body.append(this.createText(state.notice, 'qaap-cloud-link-error'));
                }
                const checkAgain = this.createButton(nls.localize('qaap/handoff/unreadable/checkAgain', 'Check again'),
                    'qaap-cloud-link-check-again', () => this.show(), true);
                const unlink = this.createButton(nls.localize('qaap/handoff/unlink', 'Unlink'), 'qaap-cloud-link-unlink', () => this.unlinkUnreadable());
                this.body.append(this.createActions(checkAgain, unlink));
                return;
            }
            case 'storage-unavailable':
                this.body.append(this.createText(nls.localize('qaap/handoff/storageUnavailable',
                    'This computer cannot store the link securely (no system keychain is available), so Qaap will not link it.'), 'qaap-cloud-link-error'));
                return;
            case 'not-linked':
                this.body.append(this.createText(nls.localize('qaap/handoff/intro',
                    'Link this desktop app to your qaaq.dev account to move conversations between this computer and the cloud.')));
                if (state.notice) {
                    this.body.append(this.createText(state.notice, 'qaap-cloud-link-notice'));
                }
                if (this.autoEnabled === true) {
                    this.body.append(this.createText(nls.localize('qaap/handoff/auto/notLinked',
                        'Moving running tasks to the cloud when this computer sleeps is on, but this computer is not linked to {0}, so nothing will move. Link it to make it work.',
                        this.cloudHost()), 'qaap-cloud-link-error qaap-cloud-link-auto-not-linked'));
                }
                this.body.append(this.createActions(this.createButton(nls.localize('qaap/handoff/linkTo', 'Link to {0}', this.cloudHost()), 'qaap-cloud-link-start', () => this.link(), true)));
                return;
            case 'starting':
                this.body.append(this.createProgress(nls.localize('qaap/handoff/starting', 'Contacting qaaq.dev…')));
                return;
            case 'pending':
                this.renderPending(state.pending);
                return;
            case 'expired':
            case 'denied':
            case 'error':
                this.body.append(this.createText(state.kind === 'expired'
                    ? nls.localize('qaap/handoff/expired', 'The code expired before it was approved.')
                    : state.kind === 'denied'
                        ? nls.localize('qaap/handoff/denied', 'The link was denied on qaaq.dev.')
                        : state.message, 'qaap-cloud-link-error'));
                this.body.append(this.createActions(this.createButton(nls.localize('qaap/handoff/retry', 'Try again'), 'qaap-cloud-link-retry', () => this.link(), true)));
                return;
            case 'linked':
            case 'unlinking':
                this.renderLinked(state.account, state.kind === 'unlinking', state.kind === 'linked' ? state.notice : undefined);
                return;
        }
    }

    protected renderPending(pending: QaapCloudLinkPending): void {
        this.body.append(this.createText(nls.localize('qaap/handoff/pendingIntro',
            'Approve this computer in the browser window that opened. Check that it shows this code:')));
        const code = document.createElement('div');
        code.className = 'qaap-cloud-link-code';
        code.textContent = pending.userCode;
        this.body.append(code);
        this.body.append(this.createProgress(nls.localize('qaap/handoff/waiting', 'Waiting for approval…')));
        this.body.append(this.createActions(
            this.createButton(nls.localize('qaap/handoff/openAgain', 'Open qaaq.dev again'), 'qaap-cloud-link-open', () => this.options.service.openVerificationPage()),
            this.createButton(nls.localize('qaap/handoff/cancel', 'Cancel'), 'qaap-cloud-link-cancel', () => this.cancel()),
        ));
    }

    protected renderLinked(account: QaapCloudLinkAccount, busy: boolean, notice: string | undefined): void {
        const line = this.createText(account.deviceName
            ? nls.localize('qaap/handoff/linkedAsOn', 'Linked as @{0} · {1}', account.login, account.deviceName)
            : nls.localize('qaap/handoff/linkedAs', 'Linked as @{0}', account.login), 'qaap-cloud-link-account');
        this.body.append(line);
        if (notice) {
            this.body.append(this.createText(notice, 'qaap-cloud-link-error'));
        }
        // The two switches share one bordered card, each row with its label on the left and its switch on the right.
        const switches = document.createElement('div');
        switches.className = 'qaap-cloud-link-switches';
        if (this.autoEnabled !== undefined && !busy) {
            switches.append(this.createAutoHandoffRow());
        }
        if (this.acceptRemote !== undefined && !busy && this.options.autoHandoff?.setAcceptRemoteTasks) {
            switches.append(this.createAcceptRemoteRow());
        }
        if (switches.childElementCount > 0) {
            this.body.append(switches);
        }
        const unlink = this.createButton(nls.localize('qaap/handoff/unlink', 'Unlink'), 'qaap-cloud-link-unlink', () => this.unlink());
        unlink.disabled = busy;
        this.body.append(this.createActions(unlink));
    }

    /** What the user reads after an unlink; `revokedRemotely` false means the cloud may still list this computer. */
    protected unlinkedNotice(revokedRemotely: boolean): string {
        return revokedRemotely
            ? nls.localize('qaap/handoff/unlinked', 'This computer is no longer linked.')
            : nls.localize('qaap/handoff/unlinkedLocally',
                'Unlinked on this computer. qaaq.dev could not be reached: you can also remove this device from your account on qaaq.dev.');
    }

    /** The configured cloud's host for messages ("staging.qaaq.dev"). */
    protected cloudHost(): string {
        try {
            return new URL(this.cloudUrl ?? '').host || 'qaaq.dev';
        } catch {
            return 'qaaq.dev';
        }
    }

    /** "Move running tasks to the cloud when this computer sleeps", with what it does and does not carry. */
    protected createAutoHandoffRow(): HTMLElement {
        const label = nls.localize('qaap/handoff/auto/toggle', 'Move running tasks to the cloud when this computer sleeps');
        const row = document.createElement('div');
        row.className = 'theia-mobile-work-hub-settings-row qaap-cloud-link-auto';
        const copy = document.createElement('div');
        copy.className = 'theia-mobile-work-hub-settings-row-copy';
        const title = document.createElement('strong');
        title.textContent = label;
        const hint = document.createElement('span');
        hint.className = 'qaap-cloud-link-auto-hint';
        hint.textContent = nls.localize('qaap/handoff/auto/hint',
            'Only projects with a GitHub remote move. Secret files (such as .env and keys) are never copied, and files over 5 MB stay on this computer. '
            + 'The task comes back by itself when you return.');
        copy.append(title, hint);
        if (this.autoNotice) {
            const notice = document.createElement('span');
            notice.className = 'qaap-cloud-link-error qaap-cloud-link-auto-notice';
            notice.textContent = this.autoNotice;
            copy.append(notice);
        }
        const toggle = document.createElement('label');
        toggle.className = 'theia-mobile-work-hub-settings-toggle qaap-cloud-link-auto-toggle';
        toggle.title = label;
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.className = 'qaap-cloud-link-auto-input';
        input.checked = this.autoEnabled === true;
        input.disabled = this.autoBusy;
        input.setAttribute('aria-label', label);
        const track = document.createElement('span');
        track.className = 'theia-mobile-work-hub-settings-toggle-track';
        track.setAttribute('aria-hidden', 'true');
        input.addEventListener('change', () => { void this.setAutoEnabled(input.checked); });
        toggle.append(input, track);
        row.append(copy, toggle);
        return row;
    }

    /** The switch: saves "Accept tasks from my other devices", and puts the old value back when the backend refuses. */
    async setAcceptRemote(accept: boolean): Promise<void> {
        if (!this.options.autoHandoff?.setAcceptRemoteTasks || this.acceptRemoteBusy) {
            return;
        }
        const previous = this.acceptRemote;
        this.acceptRemoteBusy = true;
        this.acceptRemote = accept;
        this.autoNotice = undefined;
        this.render();
        try {
            const saved = await this.options.autoHandoff.setAcceptRemoteTasks(accept);
            this.acceptRemote = saved.acceptRemoteTasks !== false;
        } catch {
            this.acceptRemote = previous;
            this.autoNotice = nls.localize('qaap/handoff/auto/saveFailed', 'Could not save this setting. Try again.');
        } finally {
            this.acceptRemoteBusy = false;
            if (!this.disposed) {
                this.render();
            }
        }
    }

    /** "Accept tasks from my other devices", with what a refusal tells the phone. */
    protected createAcceptRemoteRow(): HTMLElement {
        const label = nls.localize('qaap/handoff/acceptRemote/toggleText',
            'Accept tasks from my other devices. They can start tasks here, follow what those tasks print, send them messages and stop them.');
        const row = document.createElement('div');
        row.className = 'theia-mobile-work-hub-settings-row qaap-cloud-link-accept-remote';
        const copy = document.createElement('div');
        copy.className = 'theia-mobile-work-hub-settings-row-copy';
        const title = document.createElement('strong');
        title.textContent = label;
        const hint = document.createElement('span');
        hint.className = 'qaap-cloud-link-auto-hint';
        hint.textContent = nls.localize('qaap/handoff/acceptRemote/hint',
            'Tasks you start on your phone or in the web app can run on this computer while Qaaq is open. '
            + 'When this is off, they are refused and the phone says this computer does not accept remote tasks.');
        copy.append(title, hint);
        const toggle = document.createElement('label');
        toggle.className = 'theia-mobile-work-hub-settings-toggle qaap-cloud-link-accept-remote-toggle';
        toggle.title = label;
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.className = 'qaap-cloud-link-accept-remote-input';
        input.checked = this.acceptRemote === true;
        input.disabled = this.acceptRemoteBusy;
        input.setAttribute('aria-label', label);
        const track = document.createElement('span');
        track.className = 'theia-mobile-work-hub-settings-toggle-track';
        track.setAttribute('aria-hidden', 'true');
        input.addEventListener('change', () => { void this.setAcceptRemote(input.checked); });
        toggle.append(input, track);
        row.append(copy, toggle);
        return row;
    }

    protected createText(text: string, extraClass?: string): HTMLElement {
        const paragraph = document.createElement('p');
        paragraph.className = extraClass ? `qaap-cloud-link-text ${extraClass}` : 'qaap-cloud-link-text';
        paragraph.textContent = text;
        return paragraph;
    }

    protected createProgress(text: string): HTMLElement {
        const row = document.createElement('div');
        row.className = 'qaap-cloud-link-progress';
        row.setAttribute('role', 'status');
        const spinner = document.createElement('span');
        spinner.className = 'codicon codicon-loading codicon-modifier-spin';
        spinner.setAttribute('aria-hidden', 'true');
        const label = document.createElement('span');
        label.textContent = text;
        row.append(spinner, label);
        return row;
    }

    protected createSkeleton(): HTMLElement {
        const skeleton = document.createElement('div');
        skeleton.className = 'q-skeleton qaap-cloud-link-skeleton';
        skeleton.setAttribute('aria-hidden', 'true');
        return skeleton;
    }

    protected createActions(...buttons: HTMLButtonElement[]): HTMLElement {
        const actions = document.createElement('div');
        actions.className = 'qaap-cloud-link-actions';
        actions.append(...buttons);
        return actions;
    }

    protected createButton(label: string, className: string, onClick: () => unknown, primary = false): HTMLButtonElement {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = `theia-button ${primary ? 'main' : 'secondary'} ${className}`;
        button.textContent = label;
        button.addEventListener('click', () => {
            void Promise.resolve(onClick()).catch(() => undefined);
        });
        return button;
    }
}
