// *****************************************************************************
// Copyright (C) 2026 Qaap and others.
//
// This program and the accompanying materials are made available under the
// terms of the Eclipse Public License v. 2.0 which is available at
// http://www.eclipse.org/legal/epl-2.0.
//
// This Source Code may also be made available under the following Secondary
// Licenses when the conditions for such availability set forth in the Eclipse
// Public License v. 2.0 are satisfied: GNU General Public License, version 2
// with the GNU Classpath Exception which is available at
// https://www.gnu.org/software/classpath/license.html.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { execFileSync } from 'child_process';

/** Longest a `ps` probe may take. Probes run on a path that must stay short (shutdown has a few seconds). */
const PS_TIMEOUT_MS = 2_000;

/**
 * Command line of a live process (`ps -o command= -p <pid>`), or `undefined` when it is gone or `ps` fails.
 * Synchronous on purpose: it is used while the process is exiting.
 */
export function commandLineOfPid(pid: number): string | undefined {
    try {
        const text = execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8', timeout: PS_TIMEOUT_MS }).trim();
        return text.length > 0 ? text : undefined;
    } catch {
        return undefined;
    }
}

/**
 * Start time of a live process (`ps -o lstart= -p <pid>`, second precision), epoch ms, or `undefined` when unknown.
 * An unknown start time never proves that a process is dead.
 */
export function processStartedAt(pid: number): number | undefined {
    try {
        const text = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: PS_TIMEOUT_MS }).trim();
        const started = Date.parse(text);
        return Number.isNaN(started) ? undefined : started;
    } catch {
        return undefined;
    }
}

/**
 * SIGTERMs `pid` only when it is alive and its command line contains `emulator`, so a recycled pid is never signalled.
 * Returns true when a signal was sent.
 */
export function terminateVerifiedEmulatorSync(pid: number): boolean {
    const commandLine = commandLineOfPid(pid);
    if (commandLine === undefined || !commandLine.includes('emulator')) {
        return false;
    }
    try {
        process.kill(pid, 'SIGTERM');
        return true;
    } catch {
        return false;
    }
}

/** Rejects with `message` when `operation` does not settle within `ms`. The timer never keeps the process alive. */
export function withTimeout<T>(operation: Promise<T>, ms: number, message: string): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
        timer.unref();
    });
    return Promise.race([operation, timeout]).finally(() => {
        if (timer !== undefined) {
            clearTimeout(timer);
        }
    });
}
