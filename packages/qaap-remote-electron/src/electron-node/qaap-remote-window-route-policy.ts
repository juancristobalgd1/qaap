// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable } from '@theia/core/shared/inversify';
import { keyboardPath } from '@theia/core/lib/common/keyboard/keyboard-layout-provider';
import { RemoteRemotePortForwardingProviderPath } from '@theia/remote/lib/electron-common/remote-port-forwarding-provider';
import { RemoteStatusServicePath } from '@theia/remote/lib/electron-common/remote-status-service';

/**
 * The ONLY services of the desktop's local backend an SSH window may open. The window's JavaScript comes from the server, so
 * everything else the local backend offers (its file system, terminals, processes, tasks, the SSH connection provider and
 * its host-key / passphrase prompts, the key store, the environment, the workspace history) is out of reach for it.
 * Paths are compared as exact strings.
 *
 * What the window needs, and why each is safe to give it:
 * - `/remote/status` (`RemoteStatusService`): "is my connection alive" and "close my connection", which is how the window
 *   notices that the tunnel dropped. Theia's service answers with the name and type of ANY connection and closes any connection, so
 *   the window gets `QaapRemoteWindowStatusService` instead, pinned to the tunnel of its own connection.
 * - `/remote/port-forwarding` (`RemotePortForwardingProvider`): the Ports view forwards a port of the server to the desktop.
 *   The connection-scoped provider (`QaapRemotePortForwardingProvider`) pins it to the window's own tunnel and to loopback.
 * - `/services/keyboard` (`KeyboardLayoutProvider`): the layout of the Mac's keyboard, so that shortcuts match what is typed.
 *   It returns a layout name and key map; nothing else.
 *
 * NOT in the list, on purpose, although Theia's own remote window opens them on the local backend:
 * - `/services/remote-filesystem` and `/services/envs` (user storage): the Mac's `settings.json` holds API keys, MCP server
 *   commands and terminal shells. Reading it hands the keys to the server; writing it is code execution on the Mac the next
 *   time the desktop starts. An SSH window keeps its settings in the server's own `~/.theia` instead.
 * - `/services/workspace`: the Mac's recent folders (and an existence check of any path through them).
 * - `/remote/ssh` (`RemoteSSHConnectionProvider`): opens SSH connections with the user's keys; only a desktop window may.
 * - `/services/qaap/remote-ssh-prompt` and `/services/qaap/remote-connection-token`: the consent prompts and the tokens.
 * - the frontend-service paths (`/services/commands`, `/services/messageService`, `/services/quickPick`, `/services/quickInput`)
 *   that every window announces to every backend: they let the backend drive a window, and the local backend has nothing to
 *   ask an SSH window.
 */
export const QAAP_REMOTE_WINDOW_ALLOWED_SERVICE_PATHS: ReadonlySet<string> = new Set([
    RemoteStatusServicePath,
    RemoteRemotePortForwardingProviderPath,
    keyboardPath,
]);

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
