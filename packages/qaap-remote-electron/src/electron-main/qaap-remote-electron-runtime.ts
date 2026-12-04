// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Electron is loaded when a dialog, a window lookup or a session is needed, not when the file that needs it is: outside the Electron main process
 * (a unit test, a tool that loads the compiled package) `require('electron')` is only the path of the binary, or throws when it was not downloaded.
 * The specs put a stand-in for the `electron` module in `Module._load`, and this is where it is picked up.
 */
export namespace QaapRemoteElectronRuntime {
    export function load(): typeof import('@theia/core/electron-shared/electron') {
        // eslint-disable-next-line @typescript-eslint/no-var-requires, import/no-extraneous-dependencies
        return require('@theia/core/electron-shared/electron');
    }
}
