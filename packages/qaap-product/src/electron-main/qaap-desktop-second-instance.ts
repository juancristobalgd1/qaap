// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Whether a second-instance argv is a Node helper started with the app binary by mistake: `-e`/`--eval`/`-p`/`--print`,
 * or a `.js`/`.cjs`/`.mjs` script that ships with Qaap itself (inside the app bundle or a `@theia/qaap-*` package).
 * A user's own `.js` file or folder passed to the app is a real relaunch and still opens a window.
 */
export function isQaapMisdirectedNodeLaunch(originalArgv: readonly string[]): boolean {
    const args = originalArgv.slice(1).filter(arg => !arg.startsWith('--inspect') && !arg.startsWith('-psn_'));
    if (args.some(arg => arg === '-e' || arg === '--eval' || arg === '-p' || arg === '--print')) {
        return true;
    }
    const first = args.find(arg => !arg.startsWith('-'));
    if (first === undefined || !/\.(c|m)?js$/i.test(first)) {
        return false;
    }
    const normalized = first.replace(/\\/g, '/');
    return /\/Contents\/Resources\/app\//.test(normalized)
        || /\/resources\/app(\.asar)?\//i.test(normalized)
        || /\/node_modules\/@theia\/qaap-[^/]+\//.test(normalized)
        || /\/packages\/qaap-[^/]+\/lib\//.test(normalized);
}
