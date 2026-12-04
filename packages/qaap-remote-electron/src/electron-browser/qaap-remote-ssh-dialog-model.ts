// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { CancellationToken } from '@theia/core/lib/common/cancellation';
import { Disposable } from '@theia/core/lib/common/disposable';
import { Emitter, Event } from '@theia/core/lib/common/event';
import {
    qaapTrustsHostKey,
    QaapHostKeyConfirmationRequest,
    QaapHostKeyRefusal,
    QaapSshInputRequest
} from '../common/qaap-remote-ssh-prompts';
import { QaapRemoteSshProgress } from '../common/qaap-remote-ssh-progress';
import { QaapSshConfigHost, qaapSshConfigHostDetail } from '../common/qaap-ssh-config-hosts';
import { qaapParseSshHostInput, QaapSshHostInputField, QaapSshHostInputProblem } from '../common/qaap-ssh-host-input';
import { QaapRemoteSshPromptHandler } from './qaap-remote-ssh-prompt-service';

/** What stops the "Other host" form from connecting; `user-required` is "the SSH config has no user for it either". */
export type QaapRemoteSshFormProblem = QaapSshHostInputProblem | 'user-required';

export type QaapRemoteSshDialogView =
    /** The hosts of the SSH config, plus "Other host". */
    | { readonly kind: 'hosts' }
    /** Host and user of a server that is not in the SSH config (or has no user there). */
    | {
        readonly kind: 'form';
        readonly host: string;
        readonly user: string;
        /** The host came from the SSH config without a user: only the user is missing. */
        readonly userNeeded: boolean;
        readonly error?: { readonly field: QaapSshHostInputField; readonly problem: QaapRemoteSshFormProblem };
    }
    | {
        readonly kind: 'connecting';
        readonly target: string;
        /** Where the connection stands, as the backend last reported it; none until it reports. */
        readonly progress?: QaapRemoteSshProgress;
    }
    /** First contact with a server: its fingerprint, and the user has to type `yes` (or the fingerprint) to trust it. */
    | { readonly kind: 'hostKey'; readonly request: QaapHostKeyConfirmationRequest }
    /** Key passphrase, password or keyboard-interactive answer. */
    | { readonly kind: 'secret'; readonly request: QaapSshInputRequest }
    /** The server's key changed or is revoked: refused for good, with nothing to accept. */
    | { readonly kind: 'refused'; readonly refusal: QaapHostKeyRefusal }
    | { readonly kind: 'error'; readonly message: string };

export interface QaapRemoteSshDialogOptions {
    readonly hosts: readonly QaapSshConfigHost[];
    /**
     * Connects and opens the server in a window, unless `shouldOpen()` is false by the time the connection is up (the
     * user cancelled meanwhile). Rejects with the reason when the connection fails.
     */
    connect(host: string, user: string, shouldOpen: () => boolean): Promise<void>;
    /** The user the SSH config gives for a host name, if any. */
    findConfigUser(host: string): Promise<string | undefined>;
}

interface PendingPrompt {
    readonly view: QaapRemoteSshDialogView;
    readonly resolve: (answer: string | undefined) => void;
    readonly subscription: Disposable;
}

/**
 * The state behind the "Open SSH server" dialog (no DOM, so it is testable on its own): which view is showing, the
 * connection attempt, and the questions the backend asks while it connects (host key, passphrase).
 *
 * It is the {@link QaapRemoteSshPromptHandler} of the attempt it started. Rules it enforces:
 * - only a typed `yes` or the fingerprint trusts an unknown host key ({@link answerHostKey}); nothing defaults to yes;
 * - a changed or revoked host key is a dead end ({@link QaapRemoteSshDialogView} `refused`): no view, method or
 *   answer exists that accepts it;
 * - once the user cancels an attempt, its questions are refused and its connection never opens a window.
 */
export class QaapRemoteSshDialogModel implements QaapRemoteSshPromptHandler {

    protected currentView: QaapRemoteSshDialogView;
    /** Id of the attempt the user still waits for; `undefined` when there is none (idle, finished or cancelled). */
    protected activeAttempt: number | undefined;
    protected attemptCount = 0;
    protected lastAttempt: { host: string; user: string } | undefined;
    protected pending: PendingPrompt | undefined;
    /** The last progress of the active attempt; kept while a question is open so "connecting" comes back with it. */
    protected progress: QaapRemoteSshProgress | undefined;
    protected inFlight = 0;
    protected idleWaiters: Array<() => void> = [];

    protected readonly onDidChangeViewEmitter = new Emitter<QaapRemoteSshDialogView>();
    protected readonly onDidConnectEmitter = new Emitter<void>();

    constructor(protected readonly options: QaapRemoteSshDialogOptions) {
        this.currentView = { kind: 'hosts' };
    }

    get view(): QaapRemoteSshDialogView {
        return this.currentView;
    }

    get hosts(): readonly QaapSshConfigHost[] {
        return this.options.hosts;
    }

    get onDidChangeView(): Event<QaapRemoteSshDialogView> {
        return this.onDidChangeViewEmitter.event;
    }

    /** The connection is up and the server opened in its window: the dialog has done its job. */
    get onDidConnect(): Event<void> {
        return this.onDidConnectEmitter.event;
    }

    /** The hosts whose alias, address or user contains every word of `query`. All of them for an empty query. */
    filterHosts(query: string): QaapSshConfigHost[] {
        const words = query.toLowerCase().split(/\s+/).filter(word => word.length > 0);
        return this.options.hosts.filter(host => {
            const haystack = `${host.alias} ${qaapSshConfigHostDetail(host)}`.toLowerCase();
            return words.every(word => haystack.includes(word));
        });
    }

    showHosts(): void {
        this.setView({ kind: 'hosts' });
    }

    showForm(host: string = '', user: string = ''): void {
        this.setView({ kind: 'form', host, user, userNeeded: false });
    }

    /** A host of the SSH config: connects right away, or asks for the user when the config has none. */
    chooseHost(host: QaapSshConfigHost): void {
        if (host.user) {
            void this.run(host.alias, host.user);
        } else {
            this.setView({ kind: 'form', host: host.alias, user: '', userNeeded: true });
        }
    }

    /** Validates the "Other host" form and starts connecting; a problem is shown on its field and nothing is attempted. */
    async submitForm(hostText: string, userText: string): Promise<void> {
        const parsed = qaapParseSshHostInput(hostText, userText);
        if (!parsed.ok) {
            this.setView({ kind: 'form', host: hostText, user: userText, userNeeded: false, error: { field: parsed.field, problem: parsed.problem } });
            return;
        }
        let user = parsed.user;
        if (!user) {
            user = await this.options.findConfigUser(parsed.host);
        }
        if (!user) {
            this.setView({ kind: 'form', host: hostText, user: userText, userNeeded: false, error: { field: 'user', problem: 'user-required' } });
            return;
        }
        // Resolves once the attempt has started; the dialog follows its progress through the views.
        void this.run(parsed.target, user);
    }

    /** "Retry" after a connection error: the same host and user again. */
    retry(): void {
        if (this.currentView.kind === 'error' && this.lastAttempt) {
            void this.run(this.lastAttempt.host, this.lastAttempt.user);
        }
    }

    /**
     * Gives up on the running attempt (the user went back or closed the dialog). Its open question is refused, and
     * whatever it still asks is refused too; if it connects anyway, no window is opened for it.
     */
    cancel(): void {
        this.activeAttempt = undefined;
        this.progress = undefined;
        this.settlePrompt(undefined);
    }

    /**
     * The answer typed at the host-key question. Only `yes` or the fingerprint trusts the key; anything else is
     * ignored (the view keeps asking) and `false` is returned so the dialog can say what is expected.
     */
    answerHostKey(answer: string): boolean {
        const view = this.currentView;
        if (view.kind !== 'hostKey' || !this.pending || this.pending.view !== view || !qaapTrustsHostKey(answer, view.request.fingerprint)) {
            return false;
        }
        this.settlePrompt(answer);
        return true;
    }

    /** "Cancel" at the host-key question: the host is not trusted and nothing is recorded. */
    declineHostKey(): void {
        if (this.currentView.kind === 'hostKey') {
            this.settlePrompt(undefined);
        }
    }

    /** The passphrase or password typed in the dialog; `undefined` dismisses the question. */
    answerSecret(answer: string | undefined): void {
        if (this.currentView.kind === 'secret') {
            this.settlePrompt(answer);
        }
    }

    /** Resolves when no connection attempt is in flight (immediately when there is none). */
    whenIdle(): Promise<void> {
        return this.inFlight === 0 ? Promise.resolve() : new Promise(resolve => this.idleWaiters.push(resolve));
    }

    // QaapRemoteSshPromptHandler

    askInput(request: QaapSshInputRequest, token?: CancellationToken): Promise<string | undefined> {
        return this.prompt({ kind: 'secret', request }, token);
    }

    askHostKeyConfirmation(request: QaapHostKeyConfirmationRequest, token?: CancellationToken): Promise<string | undefined> {
        return this.prompt({ kind: 'hostKey', request }, token);
    }

    async notifyHostKeyRefused(refusal: QaapHostKeyRefusal): Promise<void> {
        if (this.activeAttempt !== undefined) {
            this.setView({ kind: 'refused', refusal });
        }
    }

    /** Progress of the connection the user waits for; the report of a cancelled, finished or failed attempt is ignored. */
    async reportProgress(update: QaapRemoteSshProgress): Promise<void> {
        if (this.activeAttempt === undefined || !this.lastAttempt) {
            return;
        }
        this.progress = update;
        const view = this.currentView;
        if (view.kind === 'connecting') {
            this.setView({ kind: 'connecting', target: view.target, progress: update });
        }
    }

    dispose(): void {
        this.cancel();
        this.onDidChangeViewEmitter.dispose();
        this.onDidConnectEmitter.dispose();
    }

    protected async run(host: string, user: string): Promise<void> {
        const attempt = ++this.attemptCount;
        this.activeAttempt = attempt;
        this.lastAttempt = { host, user };
        this.progress = undefined;
        this.setView({ kind: 'connecting', target: `${user}@${host}` });
        this.inFlight++;
        try {
            await this.options.connect(host, user, () => this.activeAttempt === attempt);
            if (this.activeAttempt === attempt) {
                this.activeAttempt = undefined;
                this.onDidConnectEmitter.fire();
            }
        } catch (error) {
            if (this.activeAttempt === attempt) {
                this.activeAttempt = undefined;
                // A refused host key already has its own view, with the details; the connection error repeats it.
                if (this.currentView.kind !== 'refused') {
                    this.setView({ kind: 'error', message: error instanceof Error ? error.message : String(error) });
                }
            }
        } finally {
            this.inFlight--;
            if (this.inFlight === 0) {
                this.idleWaiters.splice(0).forEach(resolve => resolve());
            }
        }
    }

    protected prompt(view: QaapRemoteSshDialogView, token?: CancellationToken): Promise<string | undefined> {
        if (this.activeAttempt === undefined || token?.isCancellationRequested) {
            // Nobody waits for this connection any more (cancelled, or already gone): refuse.
            return Promise.resolve(undefined);
        }
        this.settlePrompt(undefined);
        return new Promise(resolve => {
            const subscription = token?.onCancellationRequested(() => {
                if (this.pending?.resolve === settle) {
                    this.settlePrompt(undefined);
                }
            }) ?? Disposable.NULL;
            const settle = (answer: string | undefined): void => resolve(answer);
            this.pending = { view, resolve: settle, subscription };
            this.setView(view);
        });
    }

    /** Answers the open question (or refuses it with `undefined`) and goes back to "connecting" while that attempt runs. */
    protected settlePrompt(answer: string | undefined): void {
        const pending = this.pending;
        if (!pending) {
            return;
        }
        this.pending = undefined;
        pending.subscription.dispose();
        if (this.currentView === pending.view && this.activeAttempt !== undefined && this.lastAttempt) {
            this.setView({ kind: 'connecting', target: `${this.lastAttempt.user}@${this.lastAttempt.host}`, ...(this.progress && { progress: this.progress }) });
        }
        pending.resolve(answer);
    }

    protected setView(view: QaapRemoteSshDialogView): void {
        this.currentView = view;
        this.onDidChangeViewEmitter.fire(view);
    }
}
