// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { QaapUserFacingErrors } from '@theia/qaap-adapters/lib/common/qaap-user-facing-error';
import {
    QAAP_REMOTE_SSH_API_PATH,
    QaapRemoteSshHostInput,
    QaapRemoteSshHostList,
    QaapRemoteSshHostSummary,
    QaapRemoteSshKeyInput,
    QaapRemoteSshTestResult,
} from '../common/qaap-remote-ssh-protocol';

/**
 * Typed client for {@link QAAP_REMOTE_SSH_API_PATH}. Every method throws a `QaapUserFacingError` carrying the
 * server's message when the request is refused (blocked host, limit reached, signed out).
 *
 * The feature flag is the server's: while `QAAP_REMOTE_SSH` is off every route answers 404, which
 * {@link isAvailable} reads as "do not show Servers".
 */
/** Longest wait for the availability probe; a timeout reads as "not available". */
const QAAP_REMOTE_SSH_PROBE_TIMEOUT_MS = 5000;

export class QaapRemoteSshClient {

    /** `true` when the feature is on for the signed-in user. Never throws: any failure counts as "not available". */
    async isAvailable(): Promise<boolean> {
        try {
            // Bounded: a stalled control plane must not keep the probe (and whatever awaits it) pending forever.
            const signal = typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(QAAP_REMOTE_SSH_PROBE_TIMEOUT_MS) : undefined;
            const response = await fetch(QAAP_REMOTE_SSH_API_PATH, { credentials: 'include', headers: { Accept: 'application/json' }, signal });
            return response.ok;
        } catch {
            return false;
        }
    }

    async list(): Promise<QaapRemoteSshHostList> {
        const response = await fetch(QAAP_REMOTE_SSH_API_PATH, { credentials: 'include', headers: { Accept: 'application/json' } });
        return this.read<QaapRemoteSshHostList>(response);
    }

    async create(input: QaapRemoteSshHostInput): Promise<QaapRemoteSshHostSummary> {
        return this.send('POST', '', input);
    }

    async regenerateKey(id: string, input: QaapRemoteSshKeyInput = {}): Promise<QaapRemoteSshHostSummary> {
        return this.send('POST', `/${encodeURIComponent(id)}/key`, input);
    }

    /** "Test connection": connects through the egress proxy. A fingerprint nobody confirmed comes back with a one-use token. */
    async test(id: string): Promise<QaapRemoteSshTestResult> {
        return this.send('POST', `/${encodeURIComponent(id)}/test`, {});
    }

    /** "Confirm": pins the fingerprint that the test which issued `token` saw. The client sends nothing but the token. */
    async confirmHostKey(id: string, token: string): Promise<QaapRemoteSshHostSummary> {
        return this.send('POST', `/${encodeURIComponent(id)}/host-key`, { token });
    }

    async forgetHostKey(id: string): Promise<QaapRemoteSshHostSummary> {
        return this.send('DELETE', `/${encodeURIComponent(id)}/host-key`);
    }

    async remove(id: string): Promise<void> {
        await this.send('DELETE', `/${encodeURIComponent(id)}`);
    }

    protected async send<T>(method: 'POST' | 'DELETE', suffix: string, body?: unknown): Promise<T> {
        const response = await fetch(`${QAAP_REMOTE_SSH_API_PATH}${suffix}`, {
            method,
            credentials: 'include',
            headers: { Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        return this.read<T>(response);
    }

    protected async read<T>(response: Response): Promise<T> {
        if (!response.ok) {
            throw await QaapUserFacingErrors.fromResponse(response);
        }
        return await response.json() as T;
    }
}
