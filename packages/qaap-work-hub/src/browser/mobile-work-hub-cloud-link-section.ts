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
} from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-protocol';

/** Where the "Qaaq cloud account" card stands. */
export type MobileWorkHubCloudLinkState =
    | { readonly kind: 'loading' }
    /** `QAAP_CLOUD_HANDOFF` off in the desktop app: the card is not shown at all. */
    | { readonly kind: 'hidden' }
    | { readonly kind: 'storage-unavailable' }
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

export interface MobileWorkHubCloudLinkSectionOptions {
    readonly service: Pick<QaapCloudLinkService, 'getStatus' | 'startLink' | 'openVerificationPage' | 'pollLink' | 'cancelLink' | 'unlink'>;
    readonly scheduler?: MobileWorkHubCloudLinkScheduler;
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
            if (!status.enabled) {
                this.setState({ kind: 'hidden' });
            } else if (status.linked) {
                this.setState({ kind: 'linked', account: status.linked });
            } else if (!status.storageAvailable) {
                this.setState({ kind: 'storage-unavailable' });
            } else {
                this.setState({
                    kind: 'not-linked',
                    notice: status.revokedRemotely
                        ? nls.localize('qaap/handoff/revokedRemotely', 'This computer was unlinked from your account on qaaq.dev.')
                        : undefined,
                });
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

    async cancel(): Promise<void> {
        this.stopPolling();
        this.flow++;
        this.setState({ kind: 'not-linked' });
        await this.options.service.cancelLink().catch(() => undefined);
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
            this.setState({
                kind: 'not-linked',
                notice: result.revokedRemotely
                    ? nls.localize('qaap/handoff/unlinked', 'This computer is no longer linked.')
                    : nls.localize('qaap/handoff/unlinkedLocally', 'Unlinked on this computer. qaaq.dev could not be reached: you can also remove this device from your account on qaaq.dev.'),
            });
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
                this.body.append(this.createActions(this.createButton(nls.localize('qaap/handoff/link', 'Link to qaaq.dev'), 'qaap-cloud-link-start', () => this.link(), true)));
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
        const unlink = this.createButton(nls.localize('qaap/handoff/unlink', 'Unlink'), 'qaap-cloud-link-unlink', () => this.unlink());
        unlink.disabled = busy;
        this.body.append(this.createActions(unlink));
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
