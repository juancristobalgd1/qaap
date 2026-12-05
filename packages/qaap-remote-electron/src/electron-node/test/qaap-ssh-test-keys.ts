// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as ssh2 from 'ssh2';

/** An SSH key pair for specs: the private PEM (for an ssh2 `Server`) and the public key blob a client sees as the host key. */
export interface QaapTestSshKey {
    readonly privatePem: string;
    /** The wire-format public key blob (what `hostVerifier` receives). */
    readonly blob: Buffer;
    readonly keyType: string;
}

export function generateQaapTestSshKey(type: 'ed25519' | 'rsa' = 'ed25519'): QaapTestSshKey {
    // ssh2 can strip a leading zero byte from an Ed25519 public key during generation.
    for (let attempt = 1; ; attempt++) {
        const pair = type === 'rsa'
            ? ssh2.utils.generateKeyPairSync('rsa', { bits: 2048 })
            : ssh2.utils.generateKeyPairSync('ed25519');
        const parsed = ssh2.utils.parseKey(pair.public);
        if (parsed instanceof Error) {
            if (type === 'ed25519' && parsed.message === 'Malformed OpenSSH public key' && attempt < 8) {
                continue;
            }
            throw parsed;
        }
        const key = Array.isArray(parsed) ? parsed[0] : parsed;
        return { privatePem: pair.private, blob: key.getPublicSSH(), keyType: key.type };
    }
}
