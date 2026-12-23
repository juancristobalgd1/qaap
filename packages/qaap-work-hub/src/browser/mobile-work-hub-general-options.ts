// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { QaapDesktopSettingsSnapshot } from '@theia/qaap-adapters/lib/common/qaap-desktop-settings-protocol';

/** What the desktop-only rows of Settings → General look like for a given snapshot of the Electron main settings. */
export interface WorkHubDesktopGeneralRows {
    readonly caffeinate: { readonly checked: boolean };
    /** macOS only. */
    readonly keepRunning?: { readonly checked: boolean };
    /** The installed macOS app only. */
    readonly openAtLogin?: { readonly checked: boolean };
    readonly restartOnUpdate: {
        readonly checked: boolean;
        /** This build cannot install updates in place (unsigned macOS, Linux .deb, development run): the toggle is dimmed. */
        readonly disabled: boolean;
    };
}

/**
 * The desktop-only rows exist only in the Electron app (`serviceAvailable`: the renderer has the main-process
 * service) and only on desktop; the web build shows neither. Returns `undefined` when they must be hidden.
 */
export function resolveWorkHubDesktopGeneralRows(
    desktop: boolean,
    snapshot: QaapDesktopSettingsSnapshot | undefined,
): WorkHubDesktopGeneralRows | undefined {
    if (!desktop || !snapshot) {
        return undefined;
    }
    return {
        ...(snapshot.canRunInBackground ? { keepRunning: { checked: snapshot.keepRunningInBackground } } : {}),
        ...(snapshot.openAtLogin !== undefined ? { openAtLogin: { checked: snapshot.openAtLogin } } : {}),
        caffeinate: { checked: snapshot.caffeinateWhileAgentsRunning },
        restartOnUpdate: {
            checked: snapshot.restartAutomaticallyOnUpdate,
            disabled: !snapshot.canInstallUpdatesInPlace,
        },
    };
}
