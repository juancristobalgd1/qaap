// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as os from 'os';

/** Display name of the skip-auth user outside the desktop app (web, mobile, tests). */
export const QAAP_SKIP_AUTH_WEB_DISPLAY_NAME = 'Dev User';

/** Display name of the skip-auth user when there is no usable OS account name. */
export const QAAP_SKIP_AUTH_DESKTOP_FALLBACK_NAME = 'You';

/**
 * Resolves the display name of the `QAAP_SKIP_AUTH` user returned by `/auth/session`.
 * On the desktop app the user is the local OS account, so the OS account name is shown
 * (initials in the Work Hub come from it). Elsewhere the placeholder name is kept.
 * The login is never affected: it stays `dev` because it is used as the owner login everywhere.
 * @param isDesktop whether the backend runs as the local desktop app
 * @param username the OS account name, e.g. `os.userInfo().username`
 * @returns the display name to show for the skip-auth user
 */
export function resolveQaapSkipAuthDisplayName(isDesktop: boolean, username: string | undefined): string {
    if (!isDesktop) {
        return QAAP_SKIP_AUTH_WEB_DISPLAY_NAME;
    }
    const trimmed = username?.trim();
    return trimmed ? trimmed : QAAP_SKIP_AUTH_DESKTOP_FALLBACK_NAME;
}

/**
 * Reads the OS account name for the skip-auth user. `os.userInfo()` can throw on some
 * platforms (no passwd entry in a container), so any failure yields `undefined`.
 * @returns the OS account name, or `undefined` when it cannot be read
 */
export function readQaapSkipAuthOsUsername(): string | undefined {
    try {
        return os.userInfo().username;
    } catch {
        return undefined;
    }
}
