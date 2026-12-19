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

import { injectable } from '@theia/core/shared/inversify';
import { execFile, spawn } from 'child_process';

export interface QaapDeviceCommandOptions {
    readonly timeoutMs?: number;
    readonly maxBuffer?: number;
    readonly cwd?: string;
    /** Merged over `process.env`, unless `replaceEnv` is set. */
    readonly env?: Readonly<Record<string, string>>;
    /** Use `env` as the whole environment (no `process.env`): for agent-device, which gets a minimal environment. */
    readonly replaceEnv?: boolean;
    /** Return stdout as a Buffer (screenshots) instead of UTF-8 text. */
    readonly binary?: boolean;
}

export interface QaapDeviceCommandResult {
    readonly exitCode: number;
    readonly stdout: Buffer | string;
    readonly stderr: string;
}

export interface QaapDeviceSpawnOptions {
    readonly cwd?: string;
    readonly env?: Readonly<Record<string, string>>;
}

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_BUFFER = 16 * 1024 * 1024;

function environmentFor(options: { readonly env?: Readonly<Record<string, string>>; readonly replaceEnv?: boolean }): NodeJS.ProcessEnv {
    if (options.replaceEnv === true) {
        return { ...options.env };
    }
    return options.env ? { ...process.env, ...options.env } : process.env;
}

/**
 * Runs device tools (xcrun, sips, adb, emulator, the agent-device CLI) with `execFile`. Never a shell: arguments
 * are passed as an array. Never rejects for a non-zero exit: the caller decides what a failure means.
 */
@injectable()
export class QaapDeviceCommandRunner {

    run(command: string, args: readonly string[], options: QaapDeviceCommandOptions = {}): Promise<QaapDeviceCommandResult> {
        const binary = options.binary === true;
        return new Promise<QaapDeviceCommandResult>(resolve => {
            execFile(command, [...args], {
                encoding: 'buffer',
                timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
                maxBuffer: options.maxBuffer ?? DEFAULT_MAX_BUFFER,
                cwd: options.cwd,
                env: environmentFor(options),
                windowsHide: true
            }, (error, stdout, stderr) => {
                const out: Buffer = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout ?? '');
                const err = Buffer.isBuffer(stderr) ? stderr.toString('utf8') : String(stderr ?? '');
                if (!error) {
                    resolve({ exitCode: 0, stdout: binary ? out : out.toString('utf8'), stderr: err });
                    return;
                }
                const code = (error as NodeJS.ErrnoException).code;
                const exitCode = typeof code === 'number' ? code : (error as { killed?: boolean }).killed ? -1 : 127;
                const message = typeof code === 'string' || (error as { killed?: boolean }).killed
                    ? `${err}${err && !err.endsWith('\n') ? '\n' : ''}${error.message}`
                    : err;
                resolve({ exitCode, stdout: binary ? out : out.toString('utf8'), stderr: message });
            });
        });
    }

    /**
     * Starts a detached process that outlives the call (an emulator). Resolves with its pid once it has spawned.
     * stdio is ignored: nothing here reads the child's output.
     */
    spawnDetached(command: string, args: readonly string[], options: QaapDeviceSpawnOptions = {}): Promise<number> {
        return new Promise<number>((resolve, reject) => {
            const child = spawn(command, [...args], {
                cwd: options.cwd,
                env: options.env ? { ...process.env, ...options.env } : process.env,
                detached: true,
                stdio: 'ignore',
                windowsHide: true
            });
            child.once('error', reject);
            child.once('spawn', () => {
                child.unref();
                if (child.pid === undefined) {
                    reject(new Error(`Could not start ${command}`));
                    return;
                }
                resolve(child.pid);
            });
        });
    }
}
