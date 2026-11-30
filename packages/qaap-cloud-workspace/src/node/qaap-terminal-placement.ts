// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Environment variable a browser caller sets on a terminal to ask for tenant placement. It is a
 * control input for the backend only: it is removed from the environment before the shell starts.
 */
export const QAAP_TERMINAL_PLACEMENT_ENV = 'QAAP_TERMINAL_PLACEMENT';

/**
 * Removes `QAAP_TERMINAL_PLACEMENT` from `env` (in place, so it never reaches the shell) and returns
 * the requested placement. Only the exact value `tenant` is honoured; any other value is ignored.
 */
export function takeQaapTerminalPlacement(env: { [key: string]: string | null | undefined } | undefined): 'tenant' | undefined {
    if (!env || !Object.prototype.hasOwnProperty.call(env, QAAP_TERMINAL_PLACEMENT_ENV)) {
        return undefined;
    }
    const value = env[QAAP_TERMINAL_PLACEMENT_ENV];
    delete env[QAAP_TERMINAL_PLACEMENT_ENV];
    return value === 'tenant' ? 'tenant' : undefined;
}
