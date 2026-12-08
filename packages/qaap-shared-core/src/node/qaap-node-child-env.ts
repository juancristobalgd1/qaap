// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * The environment of a child process started with `process.execPath` (a `node -e` helper or script).
 *
 * In the desktop app the backend runs inside Electron, so `process.execPath` is the Qaap app itself. Without
 * `ELECTRON_RUN_AS_NODE=1` the child starts as another app instance instead of Node: the running app answers that
 * second instance by opening a new window, and the helper never runs. Every spawn of `process.execPath` that sets
 * its own `env` must go through this.
 */
export function qaapNodeChildEnv(env: NodeJS.ProcessEnv, versions: NodeJS.ProcessVersions = process.versions): NodeJS.ProcessEnv {
    return typeof versions.electron === 'string' ? { ...env, ELECTRON_RUN_AS_NODE: '1' } : env;
}
