// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as crypto from 'crypto';
import { injectable } from '@theia/core/shared/inversify';

/**
 * Environment variable of the remote backend that holds the PATH (not the content) of the file with its connection
 * credentials. A path is not a secret, so it may sit in the start command; the token itself never does.
 */
export const QAAP_REMOTE_TOKEN_FILE_ENV = 'QAAP_REMOTE_TOKEN_FILE';

/** Folder (inside the remote application folder, mode 0700) the credentials file of a connection is written to. */
export const QAAP_REMOTE_TOKEN_FOLDER = '.qaap-connection';

const COOKIE_NAME_PATTERN = /^qaap-remote-[0-9a-f]{16}$/;
const TOKEN_PATTERN = /^[0-9a-f]{64}$/;

/**
 * What one SSH connection shares between the desktop and the backend it started on the server.
 *
 * The cookie name is unique per connection because browsers keep cookies per HOST, not per port: two SSH windows (and the
 * desktop's own window) all live on `localhost`, and one fixed name would make each window overwrite the others' cookie.
 */
export interface QaapRemoteConnectionCredentials {
    /** `qaap-remote-` and 16 hex characters. */
    readonly cookieName: string;
    /** 256 random bits as 64 hex characters. */
    readonly token: string;
}

export namespace QaapRemoteConnectionCredentials {

    export function create(): QaapRemoteConnectionCredentials {
        return {
            cookieName: `qaap-remote-${crypto.randomBytes(8).toString('hex')}`,
            token: crypto.randomBytes(32).toString('hex')
        };
    }

    export function serialize(credentials: QaapRemoteConnectionCredentials): string {
        return JSON.stringify({ cookieName: credentials.cookieName, token: credentials.token });
    }

    /** The credentials in `text`, or `undefined` when it is not exactly what {@link serialize} writes. */
    export function parse(text: string): QaapRemoteConnectionCredentials | undefined {
        try {
            const value = JSON.parse(text) as Partial<QaapRemoteConnectionCredentials> | undefined;
            if (typeof value?.cookieName === 'string' && COOKIE_NAME_PATTERN.test(value.cookieName)
                && typeof value.token === 'string' && TOKEN_PATTERN.test(value.token)) {
                return { cookieName: value.cookieName, token: value.token };
            }
        } catch {
            // Not JSON: not credentials.
        }
        return undefined;
    }

    /** Constant-time comparison; the lengths of a valid and an invalid token differ only by what the caller already knows. */
    export function tokenMatches(expected: string, received: unknown): boolean {
        if (typeof received !== 'string') {
            return false;
        }
        const left = Buffer.from(expected, 'utf8');
        const right = Buffer.from(received, 'utf8');
        return left.byteLength === right.byteLength && crypto.timingSafeEqual(left, right);
    }
}

/**
 * The desktop's record of the connections it started a backend for: the credentials of each live connection, by the port of
 * its tunnel. The window opened for a connection asks for its token here; nothing else reads it.
 */
@injectable()
export class QaapRemoteConnectionTokens {

    protected readonly byTunnelPort = new Map<number, QaapRemoteConnectionCredentials>();

    register(tunnelPort: number, credentials: QaapRemoteConnectionCredentials): void {
        this.byTunnelPort.set(tunnelPort, credentials);
    }

    forget(tunnelPort: number): void {
        this.byTunnelPort.delete(tunnelPort);
    }

    get(tunnelPort: number): QaapRemoteConnectionCredentials | undefined {
        return this.byTunnelPort.get(tunnelPort);
    }
}
