// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { createHash, createHmac } from 'node:crypto';
import { QAAP_REMOTE_SSH_PROXY_USER } from '../common/qaap-remote-ssh-protocol';

export interface QaapRemoteSshProxyCredentialValue {
    readonly username: string;
    readonly password: string;
}

const MIN_SECRET_LENGTH = 32;

/**
 * The credential a tenant backend presents to the SSH listener of its own Squid proxy.
 *
 * It is DERIVED, not stored: `HMAC-SHA256(tenant secret, label)`. The tenant secret (`QAAP_TENANT_BACKEND_SECRET`)
 * already lives only in the environment of the tenant backend's root process (unreadable by the agent uid, and
 * stripped from every child process by `QAAP_BACKEND_ONLY_ENV`), and the control plane can recompute it from its
 * master secret. Deriving means there is no new file, no new delivery channel and nothing on disk on the tenant side;
 * the control plane writes only the hash (`htpasswd` line) into the proxy's read-only mount.
 *
 * The password is 256 bits of HMAC output, so an unsalted hash of it is not attackable by guessing. The hash is the
 * plain MD5 hex digest: `basic_ncsa_auth` (Squid 5.7, the proxy image) accepts only `crypt()` strings, MD5-crypt and
 * that digest. It does NOT understand Apache's `{SHA}`: a `{SHA}` line silently refuses every login (407), which the
 * egress CI smoke test caught. A salted `crypt()` hash would add nothing for a 256-bit random secret.
 */
export namespace QaapRemoteSshProxyCredential {

    const LABEL = 'qaap-remote-ssh-proxy-auth-v1';

    export function derive(tenantSecret: string | undefined): QaapRemoteSshProxyCredentialValue {
        if (!tenantSecret || tenantSecret.trim().length < MIN_SECRET_LENGTH) {
            throw new Error('The SSH proxy credential needs a tenant secret of at least 32 characters.');
        }
        return {
            username: QAAP_REMOTE_SSH_PROXY_USER,
            password: createHmac('sha256', tenantSecret).update(LABEL).digest('hex'),
        };
    }

    /** One `basic_ncsa_auth` line (`user:hex(md5(password))`) for the proxy's `ssh.htpasswd`. */
    export function htpasswdLine(credential: QaapRemoteSshProxyCredentialValue): string {
        return `${credential.username}:${createHash('md5').update(credential.password).digest('hex')}`;
    }

    /** `Proxy-Authorization` header value. */
    export function basicAuthorization(credential: QaapRemoteSshProxyCredentialValue): string {
        return `Basic ${Buffer.from(`${credential.username}:${credential.password}`, 'utf8').toString('base64')}`;
    }
}
