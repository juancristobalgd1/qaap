// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { ChildProcess } from 'child_process';

/** The `execFile` options the backend's own short commands use. */
export interface QaapShortCommandOptions {
    /** No limit when missing or 0. */
    readonly timeoutMs?: number;
    readonly killSignal?: NodeJS.Signals;
    /** Limit of each output, in bytes. */
    readonly maxBuffer: number;
    /** Written to stdin, which is then closed. */
    readonly input?: string | Buffer;
}

/** What `execFile` puts on the error of a command that failed. */
export interface QaapShortCommandError extends Error {
    code?: number | string;
    killed?: boolean;
    signal?: NodeJS.Signals;
    stdout?: string;
    stderr?: string;
}

export interface QaapShortCommandResult {
    /** As `execFile` reports it: unset only when the command ended with code 0. */
    readonly error?: QaapShortCommandError;
    readonly stdout: Buffer;
    readonly stderr: Buffer;
}

/**
 * Whether `execFile` stopped `child` (timeout, too much output). It then drops the rest of the output, but reports success when
 * the process had already ended well, which happens when the event loop was busy past the timeout.
 */
export function wasExecFileStopped(child: ChildProcess): boolean {
    return child.killed || child.stdout?.readableAborted === true;
}

/**
 * Collects a command that is already running (see `QaapTenantSpawnService.startInSandboxDirectly`) the way `execFile`
 * does: same limits and same error fields, so callers map both the same way; a stopped command is always an error. Resolves once the command has ended, also
 * after a timeout; never rejects.
 */
export function collectQaapShortCommand(child: ChildProcess, command: string, options: QaapShortCommandOptions): Promise<QaapShortCommandResult> {
    return new Promise(resolve => {
        const outputs = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
        let overflow: string | undefined;
        let stopped = false;
        const stop = (): void => {
            stopped = child.kill(options.killSignal ?? 'SIGTERM') || stopped;
        };
        for (const name of ['stdout', 'stderr'] as const) {
            let length = 0;
            child[name]?.on('data', (chunk: Buffer) => {
                const room = options.maxBuffer - length;
                length += chunk.length;
                if (room > 0) {
                    outputs[name].push(chunk.length > room ? chunk.subarray(0, room) : chunk);
                }
                if (chunk.length > room && !overflow) {
                    overflow = name;
                    stop();
                }
            });
        }
        const timer = options.timeoutMs ? setTimeout(stop, options.timeoutMs) : undefined;
        child.on('close', (exitCode: number | null, exitSignal: NodeJS.Signals | null) => {
            clearTimeout(timer);
            // The connection drops the output that arrives after kill(), while the command may still report that it ended well.
            // So one that was stopped never counts as finished, whatever it reports: its output can be cut or missing.
            const code = stopped ? null : exitCode; // eslint-disable-line no-null/no-null
            const signal = stopped ? options.killSignal ?? 'SIGTERM' : exitSignal;
            const stdout = Buffer.concat(outputs.stdout);
            const stderr = Buffer.concat(outputs.stderr);
            if (code === 0 && !signal && !overflow) {
                resolve({ stdout, stderr });
                return;
            }
            const error: QaapShortCommandError = overflow
                ? Object.assign(new RangeError(`${overflow} maxBuffer length exceeded`), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' })
                : new Error(`Command failed: ${command}\n${stderr.toString('utf8')}`);
            if (!overflow) {
                error.code = code ?? undefined;
                error.killed = stopped;
                error.signal = signal ?? undefined;
            }
            error.stdout = stdout.toString('utf8');
            error.stderr = stderr.toString('utf8');
            resolve({ error, stdout, stderr });
        });
        if (options.input !== undefined) {
            // A command that ends before it reads its input: its exit code already tells.
            child.stdin?.on('error', () => undefined);
            child.stdin?.end(options.input);
        }
    });
}
