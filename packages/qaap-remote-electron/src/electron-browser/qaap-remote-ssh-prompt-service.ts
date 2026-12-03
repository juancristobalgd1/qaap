// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { MessageService, nls, QuickInputService } from '@theia/core';
import { CancellationToken } from '@theia/core/lib/common/cancellation';
import { Disposable } from '@theia/core/lib/common/disposable';
import { inject, injectable } from '@theia/core/shared/inversify';
import {
    qaapHostKeyHostLabel,
    qaapIsHostKeyAnswer,
    QaapHostKeyConfirmationRequest,
    QaapHostKeyRefusal,
    QaapRemoteSshPromptClient,
    QaapSshInputRequest
} from '../common/qaap-remote-ssh-prompts';
import { QaapRemoteSshProgress } from '../common/qaap-remote-ssh-progress';

/** Receives the questions the SSH connection asks while the "Open SSH server" dialog is connecting. */
export type QaapRemoteSshPromptHandler = QaapRemoteSshPromptClient;

/**
 * The frontend end of {@link QaapRemoteSshPromptClient}: the backend asks here (over RPC) for host-key confirmations,
 * passphrases and passwords while it connects.
 *
 * The "Open SSH server" dialog attaches itself for the duration of its connection and shows the questions inside the
 * dialog. With no dialog attached, which is the case for Theia's own `SSH: Connect to Host…` command, the questions
 * keep using the quick input and notifications, exactly as upstream does.
 */
@injectable()
export class QaapRemoteSshPromptService {

    @inject(QuickInputService)
    protected readonly quickInputService: QuickInputService;

    @inject(MessageService)
    protected readonly messageService: MessageService;

    protected handler: QaapRemoteSshPromptHandler | undefined;

    /** What the backend sees: only the three questions, not `attach`. */
    readonly client: QaapRemoteSshPromptClient = {
        askInput: (request, token) => this.askInput(request, token),
        askHostKeyConfirmation: (request, token) => this.askHostKeyConfirmation(request, token),
        notifyHostKeyRefused: refusal => this.notifyHostKeyRefused(refusal),
        reportProgress: update => this.reportProgress(update)
    };

    /** Routes the questions to `handler` until the returned disposable is disposed. */
    attach(handler: QaapRemoteSshPromptHandler): Disposable {
        this.handler = handler;
        return Disposable.create(() => {
            if (this.handler === handler) {
                this.handler = undefined;
            }
        });
    }

    askInput(request: QaapSshInputRequest, token?: CancellationToken): Promise<string | undefined> {
        if (this.handler) {
            return this.handler.askInput(request, token);
        }
        return this.quickInputService.input({ title: request.title, password: request.secret }, token);
    }

    askHostKeyConfirmation(request: QaapHostKeyConfirmationRequest, token?: CancellationToken): Promise<string | undefined> {
        if (this.handler) {
            return this.handler.askHostKeyConfirmation(request, token);
        }
        return this.askHostKeyInQuickInput(request, token);
    }

    async notifyHostKeyRefused(refusal: QaapHostKeyRefusal): Promise<void> {
        if (this.handler) {
            return this.handler.notifyHostKeyRefused(refusal);
        }
        this.messageService.error(this.refusalMessage(refusal));
    }

    /** Only the dialog shows progress; without it Theia's own progress notification (the backend still shows it) is all there is. */
    async reportProgress(update: QaapRemoteSshProgress): Promise<void> {
        await this.handler?.reportProgress(update);
    }

    /** Like OpenSSH: nothing trusts by default, the user types `yes` or the fingerprint; anything else, Escape included, refuses. */
    protected askHostKeyInQuickInput(request: QaapHostKeyConfirmationRequest, token?: CancellationToken): Promise<string | undefined> {
        const hostLabel = qaapHostKeyHostLabel(request.host, request.port);
        const description = request.knownKeyTypes?.length
            ? nls.localize('qaap/remote/ssh/hostKeyNewTypeWarning',
                'WARNING: {0} is already known with a different key type ({1}) but now presents a {2} key. '
                + 'This can be a legitimate new key, but it is also what a man-in-the-middle attack looks like: '
                + 'do not continue unless you can verify the fingerprint with the server\'s administrator.',
                hostLabel, request.knownKeyTypes.join(', '), request.keyType)
            : nls.localize('qaap/remote/ssh/hostKeyUnknown', 'The authenticity of host {0} can\'t be established.', hostLabel);
        return this.quickInputService.input({
            title: nls.localize('qaap/remote/ssh/hostKeyTitle', 'Are you sure you want to continue connecting?'),
            prompt: `${description} ${nls.localize('qaap/remote/ssh/hostKeyFingerprint', 'The {0} key fingerprint is {1}.', request.keyType, request.fingerprint)} `
                + nls.localize('qaap/remote/ssh/hostKeyInstructions',
                    'Compare it with `ssh-keygen -lf /etc/ssh/ssh_host_*_key.pub` on the server. '
                    + 'Type "yes" to trust this host and save its key to ~/.ssh/known_hosts, or paste the fingerprint; anything else cancels.'),
            placeHolder: nls.localize('qaap/remote/ssh/hostKeyPlaceholder', 'Type yes, or paste the fingerprint'),
            ignoreFocusLost: true,
            validateInput: async value => qaapIsHostKeyAnswer(value, request.fingerprint)
                ? undefined
                : nls.localize('qaap/remote/ssh/hostKeyAnswerHint', 'Type "yes" to continue, "no" to cancel, or paste the fingerprint.')
        }, token);
    }

    protected refusalMessage(refusal: QaapHostKeyRefusal): string {
        const hostLabel = qaapHostKeyHostLabel(refusal.host, refusal.port);
        if (refusal.kind === 'revoked') {
            return nls.localize('qaap/remote/ssh/hostKeyRevoked',
                'The {0} host key of {1} ({2}) is revoked in known_hosts. The connection was refused.',
                refusal.keyType, hostLabel, refusal.fingerprint);
        }
        return nls.localize('qaap/remote/ssh/hostKeyChanged',
            'WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED for {0}! '
            + 'Someone could be eavesdropping on you right now (man-in-the-middle attack), or the host key was just changed. '
            + 'The {1} key presented is {2}; known_hosts has {3}. '
            + 'The connection was refused. If the change is expected, remove the old entry with `ssh-keygen -R <host>` and connect again.',
            hostLabel, refusal.keyType, refusal.fingerprint, (refusal.knownFingerprints ?? []).join(', '));
    }
}
