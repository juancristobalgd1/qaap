// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { QaapRemoteSshHostKeyPin } from '../common/qaap-remote-ssh-protocol';
import { QaapRemoteHostKeyDecision, QaapRemoteHostKeyPolicy, QaapRemoteHostKeyTarget, QaapRemoteHostKeyVerifier } from './qaap-remote-host-key';

/**
 * {@link QaapRemoteHostKeyVerifier} for ONE connection, built from the confirmed host key the control plane sent along
 * with the request (`undefined`: nothing confirmed yet, so the first key seen stops the connection for confirmation).
 *
 * A tenant backend has no registry (and must not have one): the control plane owns the pins and passes the relevant
 * one per connection.
 */
export class QaapRemotePinnedHostKeyVerifier implements QaapRemoteHostKeyVerifier {

    constructor(
        protected readonly policy: QaapRemoteHostKeyPolicy,
        protected readonly pin: QaapRemoteSshHostKeyPin | undefined,
    ) { }

    async verify(_target: QaapRemoteHostKeyTarget, rawKey: Buffer): Promise<QaapRemoteHostKeyDecision> {
        return this.policy.decide(this.pin, rawKey);
    }
}
