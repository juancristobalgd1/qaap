// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { QaapRemoteHostKeyDecision, QaapRemoteHostKeyPolicy, QaapRemoteHostKeyTarget, QaapRemoteHostKeyVerifier } from './qaap-remote-host-key';
import { QaapRemoteSshRegistry, QaapRemoteSshRegistryError } from './qaap-remote-ssh-registry';

/**
 * {@link QaapRemoteHostKeyVerifier} backed by the registry: the confirmed fingerprint of the server is the one the
 * owner confirmed after the first connection (F2b stores it with `QaapRemoteSshRegistry.confirmHostKey`). It only reads;
 * confirming is always an explicit action of the owner.
 */
export class QaapRemoteRegistryHostKeyVerifier implements QaapRemoteHostKeyVerifier {

    constructor(
        protected readonly registry: QaapRemoteSshRegistry,
        protected readonly policy: QaapRemoteHostKeyPolicy,
    ) { }

    async verify(target: QaapRemoteHostKeyTarget, rawKey: Buffer): Promise<QaapRemoteHostKeyDecision> {
        const record = this.registry.get({ login: target.owner, githubId: target.ownerGithubId }, target.hostId);
        if (!record) {
            // A server deleted while a connection was in flight must not be reachable any more.
            throw new QaapRemoteSshRegistryError('not-found', 'Remote server not found');
        }
        return this.policy.decide(record.hostKey, rawKey);
    }
}
