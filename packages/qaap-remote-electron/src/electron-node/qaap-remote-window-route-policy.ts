// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable } from '@theia/core/shared/inversify';
import { QAAP_REMOTE_WINDOW_ALLOWED_SERVICE_PATHS } from '../common/qaap-remote-window-allowed-services';

export { QAAP_REMOTE_WINDOW_ALLOWED_SERVICE_PATHS };

@injectable()
export class QaapRemoteWindowRoutePolicy {

    /** `true` when a window of an SSH server may open the service `path` on the local backend. */
    isAllowed(path: string): boolean {
        return QAAP_REMOTE_WINDOW_ALLOWED_SERVICE_PATHS.has(path);
    }

    /** `path` as it is written to a log: it comes from the window, so it is cut, quoted and free of control characters. */
    describe(path: unknown): string {
        const text = typeof path === 'string' ? path : typeof path;
        return JSON.stringify(text.length > 120 ? `${text.slice(0, 120)}…` : text);
    }
}
