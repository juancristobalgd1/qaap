// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Whether a second-instance argv is a Node helper started with the app binary by mistake: `-e`/`--eval`/`-p`/`--print`
 * or a `.js`/`.cjs`/`.mjs` script as the first argument after the binary.
 */
export function isQaapMisdirectedNodeLaunch(originalArgv: readonly string[]): boolean {
    const args = originalArgv.slice(1).filter(arg => !arg.startsWith('--inspect') && !arg.startsWith('-psn_'));
    if (args.some(arg => arg === '-e' || arg === '--eval' || arg === '-p' || arg === '--print')) {
        return true;
    }
    const first = args.find(arg => !arg.startsWith('-'));
    return first !== undefined && /\.(c|m)?js$/i.test(first);
}
