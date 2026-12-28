// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/* eslint-disable no-null/no-null */

import type { ChildProcess } from 'child_process';
import { EventEmitter } from 'events';
import * as net from 'net';
import { PassThrough, Writable } from 'stream';
import { encodeQaapSandboxFrame, QaapSandboxExecRequest, QaapSandboxFrame, QaapSandboxFrameDecoder } from './qaap-task-sandbox-exec-protocol';

/** `0` makes short commands go through the local exec client process again (doc/qaap-task-sandbox.md). */
export const QAAP_SANDBOX_DIRECT_EXEC_ENV = 'QAAP_SANDBOX_DIRECT_EXEC';

export function isQaapSandboxDirectExecEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
    return !/^(0|false|off)$/i.test(env[QAAP_SANDBOX_DIRECT_EXEC_ENV]?.trim() ?? '');
}

/** After this long without a connection the caller uses the exec client process, which keeps trying. */
const CONNECT_TIMEOUT_MS = 1_000;
/** How long a killed command may take to report its end (the exec client waits the same). */
const KILL_REPORT_MS = 3_000;
/**
 * The exec server sends what one pipe read returned (64 KB). Commands in the sandbox run as the server's uid, so its
 * answers are not trusted: a longer frame ends the command instead of being collected in the backend's memory.
 */
const MAX_FRAME_BYTES = 1024 * 1024;

export interface QaapSandboxDirectExecOptions {
    readonly host: string;
    readonly port: number;
    readonly request: QaapSandboxExecRequest;
    readonly stdio: readonly ('pipe' | 'ignore')[];
}

/**
 * One command in a broker-mode sandbox, run by the backend's own connection to the exec server. It stands in for the
 * `qaap-task-sandbox-exec-client-main` process: same request, same frames, same exit codes and messages, without starting
 * a Node process to carry the bytes. It has no `pid`: signals go through {@link kill}, which reaches the remote tree.
 */
export class QaapSandboxDirectExec extends EventEmitter {

    readonly pid = undefined;
    readonly stdin: Writable | null;
    readonly stdout: PassThrough | null;
    readonly stderr: PassThrough | null;
    killed = false;
    exitCode: number | null = null;
    signalCode: NodeJS.Signals | null = null;

    protected exited = false;
    protected killTimer: ReturnType<typeof setTimeout> | undefined;
    protected readonly decoder = new QaapSandboxFrameDecoder(MAX_FRAME_BYTES);

    /** Resolves `undefined` when the exec server cannot be reached; nothing was sent then, so the command did not run. */
    static async start(options: QaapSandboxDirectExecOptions): Promise<ChildProcess | undefined> {
        const socket = await new Promise<net.Socket | undefined>(resolve => {
            const candidate = net.connect(options.port, options.host);
            const giveUp = (): void => {
                clearTimeout(timer);
                candidate.destroy();
                resolve(undefined);
            };
            const timer = setTimeout(giveUp, CONNECT_TIMEOUT_MS);
            candidate.once('error', giveUp);
            candidate.once('connect', () => {
                clearTimeout(timer);
                candidate.off('error', giveUp);
                resolve(candidate);
            });
        });
        return socket && new QaapSandboxDirectExec(socket, options) as unknown as ChildProcess;
    }

    protected constructor(protected readonly socket: net.Socket, options: QaapSandboxDirectExecOptions) {
        super();
        const [stdin, stdout, stderr] = options.stdio;
        this.stdout = stdout === 'ignore' ? null : new PassThrough();
        this.stderr = stderr === 'ignore' ? null : new PassThrough();
        socket.on('error', () => undefined);
        socket.on('close', () => this.fail(255, 'connection to the sandbox was lost'));
        socket.on('data', chunk => this.receive(chunk));
        socket.setNoDelay(true);
        socket.write(`${JSON.stringify(options.request)}\n`);
        if (stdin === 'ignore') {
            this.stdin = null;
            this.send(QaapSandboxFrame.StdinEnd);
        } else {
            this.stdin = new Writable({
                write: (chunk: Buffer, _encoding, done) => this.send(QaapSandboxFrame.Stdin, chunk, done),
                final: done => this.send(QaapSandboxFrame.StdinEnd, undefined, done),
            });
        }
    }

    /** Signals the remote process group. A command that does not report its end in time is given up, as the exec client does. */
    kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
        if (this.exited) {
            return false;
        }
        this.killed = true;
        this.send(QaapSandboxFrame.Signal, JSON.stringify({ signal }));
        this.killTimer ??= setTimeout(() => this.finish(null, signal), KILL_REPORT_MS);
        return true;
    }

    /** A command that ended meanwhile takes no more input: what is left is dropped, as a closed pipe would. */
    protected send(type: QaapSandboxFrame, payload?: Buffer | string, done?: () => void): void {
        if (this.exited || !this.socket.writable) {
            done?.();
            return;
        }
        this.socket.write(encodeQaapSandboxFrame(type, payload), () => done?.());
    }

    protected receive(chunk: Buffer): void {
        try {
            for (const { type, payload } of this.decoder.push(chunk)) {
                if (this.exited) {
                    return;
                }
                if (type === QaapSandboxFrame.Stdout) {
                    this.deliver(this.stdout, payload);
                } else if (type === QaapSandboxFrame.Stderr) {
                    this.deliver(this.stderr, payload);
                } else if (type === QaapSandboxFrame.Exit) {
                    const { code, signal } = JSON.parse(payload.toString('utf8')) as { code: number | null; signal: NodeJS.Signals | null };
                    this.finish(signal ? null : Number(code ?? 0), signal);
                } else if (type === QaapSandboxFrame.Error) {
                    this.fail(127, (JSON.parse(payload.toString('utf8')) as { message?: string }).message ?? 'exec failed');
                }
            }
        } catch (error) {
            this.fail(255, `invalid answer from the sandbox: ${(error as Error).message}`);
        }
    }

    protected deliver(stream: PassThrough | null, payload: Buffer): void {
        if (stream && !stream.destroyed && !stream.write(payload)) {
            this.socket.pause();
            const resume = (): void => {
                stream.off('drain', resume);
                stream.off('close', resume);
                this.socket.resume();
            };
            stream.on('drain', resume);
            stream.on('close', resume);
        }
    }

    protected fail(code: number, message: string): void {
        if (!this.exited) {
            if (this.stderr && !this.stderr.destroyed) {
                this.stderr.write(`qaap-sandbox: ${message}\n`);
            }
            this.finish(code, null);
        }
    }

    /** `exit` now, `close` once the output has been read, like a child process. */
    protected finish(code: number | null, signal: NodeJS.Signals | null): void {
        if (this.exited) {
            return;
        }
        this.exited = true;
        this.exitCode = code;
        this.signalCode = signal;
        clearTimeout(this.killTimer);
        this.socket.destroy();
        this.stdin?.destroy();
        this.emit('exit', code, signal);
        const open = [this.stdout, this.stderr].filter((stream): stream is PassThrough => !!stream && !stream.closed);
        let left = open.length;
        const close = (): void => {
            this.emit('close', code, signal);
        };
        if (left === 0) {
            setImmediate(close);
        }
        for (const stream of open) {
            stream.once('close', () => {
                if (--left === 0) {
                    close();
                }
            });
            stream.end();
            // Node does the same when a child exits: output nobody reads must not keep `close` from coming.
            stream.resume();
        }
    }
}
