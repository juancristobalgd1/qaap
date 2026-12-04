// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Service path of the desktop's local backend where the window that opened an SSH connection (a LOCAL window, never the
 * remote one: the remote window's channel to the local backend refuses this path) fetches the connection token.
 */
export const QAAP_REMOTE_CONNECTION_TOKEN_PATH = '/services/qaap/remote-connection-token';

/**
 * Query parameter that carries the token on the FIRST request of an SSH window. The remote backend turns it into an
 * `HttpOnly` cookie and redirects to the same URL without it, so the token is not left in the address of the window.
 */
export const QAAP_REMOTE_TOKEN_QUERY_PARAMETER = 'qaapRemoteToken';

export const QaapRemoteConnectionTokenService = Symbol('QaapRemoteConnectionTokenService');
export interface QaapRemoteConnectionTokenService {
    /**
     * The token of the live SSH connection whose tunnel listens on `localPort`, or `undefined` when there is none.
     * The window being opened for that connection adds it to its URL.
     */
    getToken(localPort: string): Promise<string | undefined>;
}
