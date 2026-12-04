// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable } from '@theia/core/shared/inversify';
import { ServiceConnectionProvider } from '@theia/core/lib/browser/messaging/service-connection-provider';
import { Event } from '@theia/core/lib/common/event';
import { RpcProxy } from '@theia/core/lib/common/messaging/proxy-factory';
import { QAAP_REMOTE_WINDOW_ALLOWED_SERVICE_PATHS } from '../common/qaap-remote-window-allowed-services';

/**
 * The connection of the window of an SSH server to the desktop's local backend. That backend serves such a window only the
 * services in `QAAP_REMOTE_WINDOW_ALLOWED_SERVICE_PATHS` and closes any other channel before a handler runs; Theia's proxy
 * would then wait for that channel forever, and so would whoever awaits a call on it (the dev-container contribution awaits
 * `/remote/container` in `onStart`, which kept the whole window at its splash).
 *
 * So the window does not ask: a proxy to any other path rejects each call at once, and a handler for one is never installed.
 */
@injectable()
export class QaapRemoteWindowLocalConnectionProvider extends ServiceConnectionProvider {

    override listen(path: string, handler: ServiceConnectionProvider.ConnectionHandler, reconnect: boolean): void {
        if (QAAP_REMOTE_WINDOW_ALLOWED_SERVICE_PATHS.has(path)) {
            super.listen(path, handler, reconnect);
        }
    }

    override createProxy<T extends object>(path: string, arg?: object): RpcProxy<T> {
        if (QAAP_REMOTE_WINDOW_ALLOWED_SERVICE_PATHS.has(path)) {
            return super.createProxy<T>(path, arg);
        }
        return this.createRefusingProxy<T>(path);
    }

    /** A proxy whose every method rejects with why; no connection is ever made, so neither of its events fires. */
    protected createRefusingProxy<T extends object>(path: string): RpcProxy<T> {
        const call = (): Promise<never> => {
            const refusal = Promise.reject(new Error(`The local service ${JSON.stringify(path)} is not available in the window of an SSH server.`));
            // Callers that await get the error; a call nobody awaits (a notification) is not an unhandled rejection.
            refusal.catch(() => undefined);
            return refusal;
        };
        return new Proxy({}, {
            get: (_target, property) => {
                if (typeof property === 'symbol' || property === 'then') {
                    // Not a thenable: `await proxy` must not call `then` as a remote method.
                    return undefined;
                }
                if (property === 'onDidOpenConnection' || property === 'onDidCloseConnection') {
                    return Event.None;
                }
                return call;
            }
        }) as RpcProxy<T>;
    }
}
