// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { CancellationToken } from '@theia/core/lib/common/cancellation';
import type { QaapRemoteSshProgress } from './qaap-remote-ssh-progress';

/** RPC path of the frontend service the backend asks (host key, passphrase, password) while it connects over SSH. */
export const QAAP_REMOTE_SSH_PROMPT_PATH = '/services/qaap/remote-ssh-prompt';

export const QaapRemoteSshPromptClient = Symbol('QaapRemoteSshPromptClient');

/** A free-form answer the SSH connection needs (key passphrase, account password, keyboard-interactive prompt). */
export interface QaapSshInputRequest {
    /** What is being asked, e.g. `Enter passphrase for /home/me/.ssh/id_ed25519`. */
    readonly title: string;
    /** The answer is a secret: it is typed masked and never echoed. */
    readonly secret: boolean;
}

/** The host key of a server that is not (yet) trusted, as the user has to see it. */
export interface QaapHostKeyConfirmationRequest {
    readonly host: string;
    readonly port: number;
    /** Key type, e.g. `ssh-ed25519`. */
    readonly keyType: string;
    /** `SHA256:…` fingerprint, as `ssh-keygen -lf` prints it. */
    readonly fingerprint: string;
    /** Set when the host is already known with other key types: the key type changed, which is also what a MITM looks like. */
    readonly knownKeyTypes?: readonly string[];
}

/** A host key the backend refused for good: there is nothing for the user to accept. */
export interface QaapHostKeyRefusal {
    /** `changed`: differs from the recorded key; `revoked`: marked `@revoked` in known_hosts. */
    readonly kind: 'changed' | 'revoked';
    readonly host: string;
    readonly port: number;
    readonly keyType: string;
    /** The fingerprint the server presented. */
    readonly fingerprint: string;
    /** The fingerprints known_hosts has for the host (`changed` only). */
    readonly knownFingerprints?: readonly string[];
}

/**
 * What the SSH connection (backend) asks the person at the frontend. The "Open SSH server" dialog answers it inside
 * the dialog; with no dialog open (Theia's own `SSH: Connect to Host…` command) the frontend falls back to quick
 * input boxes and notifications. The tokens are cancelled when the connection goes away, which closes the question.
 */
export interface QaapRemoteSshPromptClient {
    /** Resolves with what was typed, or `undefined` when the question was dismissed. */
    askInput(request: QaapSshInputRequest, token?: CancellationToken): Promise<string | undefined>;
    /**
     * Resolves with what was typed at the host-key question (`yes`, or the fingerprint), or `undefined` when it was
     * dismissed. The backend decides what counts as trust ({@link qaapTrustsHostKey}); the answer is not a verdict.
     */
    askHostKeyConfirmation(request: QaapHostKeyConfirmationRequest, token?: CancellationToken): Promise<string | undefined>;
    /** Tells the user that the connection was refused because of its host key. */
    notifyHostKeyRefused(refusal: QaapHostKeyRefusal): Promise<void>;
    /**
     * Where the connection stands (checking the server, uploading, starting). The dialog shows it; with no dialog
     * open it is dropped, because Theia's own progress notification already covers that case.
     */
    reportProgress(update: QaapRemoteSshProgress): Promise<void>;
}

/**
 * Like OpenSSH, the user has to type `yes` (or the fingerprint, with or without its `SHA256:` prefix): a default
 * button that Enter accepts would make trusting an unknown key the path of least resistance. Everything else
 * (`no`, empty, Escape, a typo) does not trust.
 */
export function qaapTrustsHostKey(answer: string | undefined, fingerprint: string): boolean {
    const value = answer?.trim();
    if (!value) {
        return false;
    }
    return value.toLowerCase() === 'yes' || value === fingerprint || `SHA256:${value}` === fingerprint;
}

/** Whether `answer` is something the host-key question understands as an answer (`yes`, `no` or the fingerprint). */
export function qaapIsHostKeyAnswer(answer: string, fingerprint: string): boolean {
    return answer.trim().toLowerCase() === 'no' || qaapTrustsHostKey(answer, fingerprint);
}

/** `host` or `host:port`, as the user knows the server. */
export function qaapHostKeyHostLabel(host: string, port: number): string {
    return port === 22 ? host : `${host}:${port}`;
}
