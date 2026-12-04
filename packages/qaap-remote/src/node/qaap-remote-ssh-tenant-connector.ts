// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import { QaapAuthSessionUser } from '@theia/qaap-adapters/lib/common/qaap-github-api-types';
import {
    QAAP_REMOTE_SSH_DEFAULT_PORT,
    QAAP_REMOTE_SSH_MAX_USERNAME_LENGTH,
    QAAP_REMOTE_SSH_USERNAME_PATTERN,
    QaapRemoteSshConnectOutcome,
} from '../common/qaap-remote-ssh-protocol';
import { QaapRemoteHostKeyPolicy } from './qaap-remote-host-key';
import { QaapRemotePinnedHostKeyVerifier } from './qaap-remote-pinned-host-key-verifier';
import { QaapRemoteSshConnectionManagerProvider } from './qaap-remote-ssh-connection-manager-provider';
import { QaapRemoteSshHostValidator } from './qaap-remote-ssh-host-validator';
import { QaapRemoteSshTenantConnectRequest } from './qaap-remote-ssh-seams';

const HOST_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_PRIVATE_KEY_LENGTH = 16 * 1024;

/** The request was not well formed. Carries no part of the request. */
export class QaapRemoteSshConnectRequestError extends Error {
    constructor() {
        super('The connection request is not valid');
        this.name = 'QaapRemoteSshConnectRequestError';
    }
}

/**
 * The tenant side of "connect": validates what the control plane sent (a compromised or buggy sender must not turn
 * the tenant into a scanner), builds the per-connection host-key verifier and runs the connection test. Shared by the
 * signed tenant endpoint and the development in-process channel.
 */
@injectable()
export class QaapRemoteSshTenantConnector {

    @inject(QaapRemoteSshConnectionManagerProvider)
    protected readonly managers: QaapRemoteSshConnectionManagerProvider;

    @inject(QaapRemoteHostKeyPolicy)
    protected readonly policy: QaapRemoteHostKeyPolicy;

    @inject(QaapRemoteSshHostValidator)
    protected readonly validator: QaapRemoteSshHostValidator;

    /**
     * Throws {@link QaapRemoteSshConnectRequestError} for a malformed request; otherwise resolves with an outcome.
     *
     * The request must carry the owner's numeric GitHub id (`ownerGithubId`, inside the signed body, set from the registry
     * row), and when the caller knows which account the tenant belongs to (`tenantGithubId`, e.g. from the verified
     * assertion) the two must be equal: a row bound to another account is never connected from this tenant.
     */
    async connect(raw: unknown, tenantLogin: string | undefined, tenantGithubId?: number): Promise<QaapRemoteSshConnectOutcome> {
        const request = this.parse(raw, tenantLogin, tenantGithubId);
        const pin = request.hostKey ? this.policy.parsePin(request.hostKey.algorithm, request.hostKey.fingerprint) : undefined;
        if (request.hostKey && !pin) {
            throw new QaapRemoteSshConnectRequestError();
        }
        return this.managers.get().test({
            owner: request.owner.trim().toLowerCase(),
            ownerGithubId: request.ownerGithubId,
            hostId: request.hostId,
            host: request.host,
            port: request.port,
            username: request.username,
            privateKey: Buffer.from(request.privateKey, 'utf8'),
        }, new QaapRemotePinnedHostKeyVerifier(this.policy, pin), pin);
    }

    protected parse(raw: unknown, tenantLogin: string | undefined, tenantGithubId: number | undefined): QaapRemoteSshTenantConnectRequest {
        const body = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
        const owner = typeof body.owner === 'string' ? body.owner : '';
        const ownerGithubId = body.ownerGithubId;
        const hostId = typeof body.hostId === 'string' ? body.hostId : '';
        const username = typeof body.username === 'string' ? body.username : '';
        const privateKey = typeof body.privateKey === 'string' ? body.privateKey : '';
        const verdict = this.validator.validate(body.host);
        const hostKey = body.hostKey && typeof body.hostKey === 'object' ? body.hostKey as Record<string, unknown> : undefined;
        if (!owner.trim()
            // Fail closed: no account id (an older control plane, or a row that was never bound) means no connection.
            || !QaapAuthSessionUser.isValidGithubId(ownerGithubId)
            || (tenantGithubId !== undefined && ownerGithubId !== tenantGithubId)
            // A tenant only ever connects for its own owner.
            || (tenantLogin?.trim() && owner.trim().toLowerCase() !== tenantLogin.trim().toLowerCase())
            || !HOST_ID_PATTERN.test(hostId)
            || !verdict.ok
            || body.port !== QAAP_REMOTE_SSH_DEFAULT_PORT
            || username.length > QAAP_REMOTE_SSH_MAX_USERNAME_LENGTH
            || !QAAP_REMOTE_SSH_USERNAME_PATTERN.test(username)
            || !privateKey
            || privateKey.length > MAX_PRIVATE_KEY_LENGTH
            || (body.hostKey !== undefined && !hostKey)) {
            throw new QaapRemoteSshConnectRequestError();
        }
        return {
            owner, ownerGithubId, hostId, host: verdict.host, port: QAAP_REMOTE_SSH_DEFAULT_PORT, username, privateKey,
            ...(hostKey ? { hostKey: { algorithm: String(hostKey.algorithm), fingerprint: String(hostKey.fingerprint) } } : {}),
        };
    }
}
