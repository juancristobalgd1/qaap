// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

// electron-builder `afterPack` hook: ad-hoc signs the unsigned macOS app before the DMG is built.
//
// With `mac.identity: null` electron-builder signs nothing, and packaging leaves only the linker's
// ad-hoc signature on the main executable, with no sealed resources ("code has no resources but
// signature indicates they must be present"). On Apple Silicon a quarantined download with an
// invalid signature is reported as "Qaap is damaged and can't be opened", with no way to open it
// anyway. A complete ad-hoc signature turns that into the usual unidentified-developer prompt
// (right-click > Open). Real signing and notarization stay pending (doc/qaap-desktop-release.md).

'use strict';

const { execFileSync } = require('child_process');
const path = require('path');

/** @param {{ electronPlatformName: string, appOutDir: string, packager: { appInfo: { productFilename: string } } }} context */
exports.default = async function qaapMacAdhocSign(context) {
    if (context.electronPlatformName !== 'darwin') {
        return;
    }
    const appPath = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
    console.log(`[qaap-mac-adhoc-sign] ad-hoc signing ${appPath}`);
    execFileSync('codesign', ['--force', '--deep', '--sign', '-', appPath], { stdio: 'inherit' });
    // Fail the release instead of shipping an app macOS reports as damaged.
    execFileSync('codesign', ['--verify', '--deep', '--strict', '--verbose=2', appPath], { stdio: 'inherit' });
};
