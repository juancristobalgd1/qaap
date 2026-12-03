// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { QaapRemoteSshConnectOutcome, QaapRemoteSshHostKeyPin } from '../common/qaap-remote-ssh-protocol';

/**
 * This package sits BELOW `qaap-cloud-workspace` (which owns the tenant containers and their Squid proxies), so it
 * only declares what it needs from it; `qaap-cloud-workspace` binds the implementations. Without a binding the
 * endpoint answers `connect-unavailable` instead of reaching for the network.
 */

/**
 * Puts a tenant's registered servers into the allow-lists of its Squid proxy. The control plane is the only caller
 * and the only writer.
 */
export const QaapRemoteSshEgress = Symbol('QaapRemoteSshEgress');
export interface QaapRemoteSshEgress {
    /**
     * Makes the proxy of `owner` allow exactly `hosts` (port 22), or nothing when empty: rewrites the list files
     * atomically (temporary file, `fsync`, rename), refreshes the proxy credential and tells a running proxy to read
     * them again. Rejects when the lists could not be written; resolves `reloaded: false` when the files are current
     * but a running proxy could not be signalled (it reads them at its next start).
     */
    apply(owner: string, hosts: readonly { readonly host: string }[]): Promise<{ readonly reloaded: boolean }>;
}

/** What the control plane sends a tenant backend to make it connect. Never logged, never persisted. */
export interface QaapRemoteSshTenantConnectRequest {
    readonly owner: string;
    /**
     * The numeric GitHub account id the server is bound to (the registry row's `owner_github_id`). It travels inside the
     * signed body, so only the control plane can set it; the tenant refuses a request without a valid one.
     */
    readonly ownerGithubId: number;
    readonly hostId: string;
    readonly host: string;
    readonly port: number;
    readonly username: string;
    /** The decrypted private key (OpenSSH or PEM), for this connection only. */
    readonly privateKey: string;
    /** The confirmed host key; absent while the server's fingerprint is still pending. */
    readonly hostKey?: QaapRemoteSshHostKeyPin;
}

/**
 * The authenticated channel from the control plane to the backend of a tenant. The implementation wakes the tenant
 * if needed and signs the request with the tenant-scoped secret.
 */
export const QaapRemoteSshTenantChannel = Symbol('QaapRemoteSshTenantChannel');
export interface QaapRemoteSshTenantChannel {
    /** Rejects when the tenant cannot be reached; resolves with the outcome the tenant reported. */
    connect(request: QaapRemoteSshTenantConnectRequest): Promise<QaapRemoteSshConnectOutcome>;
}
