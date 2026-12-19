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
/**
 * SIGTERMs every emulator process started for `avd` with this Qaaq instance's `qaap.owner=<token>` property. The
 * launcher runs qemu in its own session (`setsid`), so signalling the launcher's pid or group can miss it; matching
 * the command line on both the AVD and the owner token cannot hit another user's or another app's emulator.
 * Returns the pids signalled.
 */
export function terminateOwnedEmulatorsSync(avd: string, token: string, listing?: string): number[] {
    let table = listing;
    if (table === undefined) {
        try {
            table = execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8', timeout: 3_000 });
        } catch {
            return [];
        }
    }
    const signalled: number[] = [];
    for (const line of table.split('\n')) {
        const match = /^\s*(\d+)\s+(.*)$/.exec(line);
        if (!match) {
            continue;
        }
        const command = match[2];
        const argv = command.split(/\s+/);
        const avdIndex = argv.indexOf('-avd');
        if (avdIndex < 0 || argv[avdIndex + 1] !== avd || !argv.includes(`qaap.owner=${token}`) || !/emulator|qemu-system/.test(argv[0] ?? '')) {
            continue;
        }
        const pid = Number(match[1]);
        try {
            process.kill(pid, 'SIGTERM');
            signalled.push(pid);
        } catch {
            // Exited meanwhile.
        }
    }
    return signalled;
}

export function terminateVerifiedEmulatorSync(pid: number): boolean {
    const commandLine = commandLineOfPid(pid);
    if (commandLine === undefined || !commandLine.includes('emulator')) {
        return false;
    }
    // Qaaq spawns the `emulator` launcher detached (a process-group leader); it runs qemu as a child, which a signal
    // to the launcher alone leaves running. Signal the whole group first, then the pid itself.
    try {
        process.kill(-pid, 'SIGTERM');
        return true;
    } catch {
        // Not a group leader (e.g. a pid recorded by an older build): signal the process alone.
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
