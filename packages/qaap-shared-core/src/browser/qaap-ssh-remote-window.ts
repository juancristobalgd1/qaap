// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Name of the URL parameter that marks the desktop window of an SSH server. The window is served by the Qaap
 * backend running ON the server (`?port=` is the tunnel to it) and `?localPort=` is the desktop app's own
 * backend, kept only for the local-only services (user storage, keymaps). Theia's `isRemote` and
 * `WorkspaceService.isRemoteSession()` read the same parameter.
 */
export const QAAP_SSH_REMOTE_WINDOW_QUERY_PARAMETER = 'localPort';

/**
 * `true` in the desktop window opened on an SSH server: there the file system, the terminals and the processes
 * belong to the server, because they belong to the backend that serves the window. Every remote-window behaviour
 * of the product (Open folder, the server terminal, no nested "Open SSH server…") keys off this one check.
 *
 * The URL is the signal because it is what the window was opened with, it is there before any service starts
 * (the boot guard in `qaap-login-gate.js` reads it too) and it cannot disagree with Theia's own remote checks.
 * `search` defaults to the current location; tests pass their own.
 */
export function isQaapSshRemoteWindow(search?: string): boolean {
    try {
        const query = search ?? (typeof window === 'undefined' ? '' : window.location.search);
        return new URLSearchParams(query).has(QAAP_SSH_REMOTE_WINDOW_QUERY_PARAMETER);
    } catch {
        return false;
    }
}
