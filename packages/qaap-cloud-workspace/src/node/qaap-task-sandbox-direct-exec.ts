// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/* eslint-disable no-null/no-null */

import type { ChildProcess } from 'child_process';
import { EventEmitter } from 'events';
import * as net from 'net';
import * as os from 'os';
import { PassThrough, Writable } from 'stream';
import { encodeQaapSandboxFrame, QaapSandboxExecRequest, QaapSandboxFrame } from './qaap-task-sandbox-exec-protocol';

/** `0` makes short commands go through the local exec client process again (doc/qaap-task-sandbox.md). */
export const QAAP_SANDBOX_DIRECT_EXEC_ENV = 'QAAP_SANDBOX_DIRECT_EXEC';

export function isQaapSandboxDirectExecEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
    return !/^(0|false|off)$/i.test(env[QAAP_SANDBOX_DIRECT_EXEC_ENV]?.trim() ?? '');
}

/** After this long without a connection the caller uses the exec client process, which keeps trying. */
const CONNECT_TIMEOUT_MS = 1_000;
/** How long a killed command may take to report its end (the exec client waits the same). */
const KILL_REPORT_MS = 3_000;

// Commands in the sandbox run as the exec server's uid, so its answers are not trusted: these limits bound the memory
// and the event-loop time one command can take from the backend, whatever it sends.

/** The exec server sends what one pipe read returned (64 KB). */
const MAX_OUTPUT_FRAME_BYTES = 1024 * 1024;
/** `Exit` and `Error` carry a small JSON object. */
const MAX_CONTROL_FRAME_BYTES = 8 * 1024;
/** Frames of one command. The callers stop at 16 MB of output, which takes a few thousand full frames. */
const MAX_FRAMES = 250_000;
/** Frames read before the event loop gets a turn. */
const FRAMES_PER_TURN = 2_048;
/** Output is gathered up to this much per stream, so that tiny frames do not become tiny chunks. */
const OUTPUT_CHUNK_BYTES = 64 * 1024;
/** Input goes out in frames of this size, one at a time: the server gathers a frame before it uses it. */
const INPUT_FRAME_BYTES = 64 * 1024;
/** Output of a killed command that is read past (and dropped) to find its end. */
const MAX_DISCARDED_BYTES = 64 * 1024 * 1024;

export interface QaapSandboxDirectExecOptions {
    readonly host: string;
    readonly port: number;
    readonly request: QaapSandboxExecRequest;
    readonly stdio: readonly ('pipe' | 'ignore')[];
}

/** One output stream of the command. What the frames carry is gathered here and handed on in chunks. */
class DirectExecOutput {
    protected readonly gathered = Buffer.allocUnsafe(OUTPUT_CHUNK_BYTES);
    protected length = 0;
    /** The reader took less than it was given; `onRelieved` is called once when it takes more. */
    full = false;

    constructor(readonly stream: PassThrough, protected readonly onRelieved: () => void) {
        const relieved = (): void => {
            if (this.full) {
                this.full = false;
                this.onRelieved();
            }
        };
        stream.on('drain', relieved);
        stream.on('close', relieved);
    }

    write(bytes: Buffer): void {
        let offset = 0;
        while (offset < bytes.length) {
            const taken = bytes.copy(this.gathered, this.length, offset);
            offset += taken;
            this.length += taken;
            if (this.length === this.gathered.length) {
                this.flush();
            }
        }
    }

    flush(): void {
        if (this.length > 0 && !this.stream.destroyed) {
            this.full = !this.stream.write(Buffer.from(this.gathered.subarray(0, this.length)));
        }
        this.length = 0;
    }
}

interface ExitReport {
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
}

/** The end of a process as Node reports it: an exit code or a signal, never both, never neither. */
function parseExitReport(text: string): ExitReport {
    const report = JSON.parse(text) as Partial<Record<keyof ExitReport, unknown>> | null;
    const { code, signal } = report && typeof report === 'object' ? report : {} as Partial<ExitReport>;
    if (signal === null && typeof code === 'number' && Number.isInteger(code) && code >= 0 && code <= 255) {
        return { code, signal };
    }
    if (code === null && typeof signal === 'string' && Object.prototype.hasOwnProperty.call(os.constants.signals, signal)) {
        return { code, signal: signal as NodeJS.Signals };
    }
    throw new Error('unknown exit report');
}

function parseErrorReport(text: string): string {
    const report = JSON.parse(text) as { message?: unknown } | null;
    if (!report || typeof report.message !== 'string') {
        throw new Error('unknown error report');
    }
    return report.message;
}

/**
 * One command in a broker-mode sandbox, run by the backend's own connection to the exec server. It stands in for the
 * `qaap-task-sandbox-exec-client-main` process: same request, same frames, same exit codes and messages, without starting
 * a Node process to carry the bytes. It has no `pid`: signals go through {@link kill}, which reaches the remote tree.
 *
 * Frames are read as they come, without gathering them: only the bytes of the current socket read, one chunk per output
 * stream and the short report at the end are held here. While a reader is behind, the connection is paused.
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
    protected killSignal: NodeJS.Signals | undefined;
    protected killTimer: ReturnType<typeof setTimeout> | undefined;
    protected readonly outputs = new Map<QaapSandboxFrame, DirectExecOutput>();

    /** Bytes of the last socket read that are not decoded yet. The socket is paused while there are any. */
    protected input: Buffer | undefined;
    protected turn: ReturnType<typeof setImmediate> | undefined;
    protected disconnected = false;
    protected frames = 0;
    protected discarded = 0;
    /** The current frame: its header while incomplete, then its type and the payload bytes still to come. */
    protected readonly header = Buffer.alloc(5);
    protected headerLength = 0;
    protected type = QaapSandboxFrame.Stdout;
    protected remaining = 0;
    protected readonly report: Buffer = Buffer.alloc(MAX_CONTROL_FRAME_BYTES);
    protected reportLength = 0;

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
                candidate.on('error', () => undefined);
                resolve(candidate);
            });
        });
        return socket && new QaapSandboxDirectExec(socket, options) as unknown as ChildProcess;
    }

    protected constructor(protected readonly socket: net.Socket, options: QaapSandboxDirectExecOptions) {
        super();
        const [stdin, stdout, stderr] = options.stdio;
        this.stdout = this.createOutput(QaapSandboxFrame.Stdout, stdout);
        this.stderr = this.createOutput(QaapSandboxFrame.Stderr, stderr);
        socket.on('close', () => {
            this.disconnected = true;
            this.decode();
        });
        socket.on('data', chunk => {
            this.input = chunk;
            this.decode();
        });
        socket.setNoDelay(true);
        socket.write(`${JSON.stringify(options.request)}\n`);
        if (stdin === 'ignore') {
            this.stdin = null;
            this.send(QaapSandboxFrame.StdinEnd);
        } else {
            this.stdin = new Writable({
                write: (chunk: Buffer, _encoding, done) => this.sendInput(chunk, 0, done),
                final: done => this.send(QaapSandboxFrame.StdinEnd, undefined, done),
            });
        }
    }

    /**
     * Signals the remote process group and stops passing output and input on. A command that does not report its end in
     * time is given up, as the exec client does: closing the connection makes the server end the whole tree.
     */
    kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
        if (this.exited) {
            return false;
        }
        this.send(QaapSandboxFrame.Signal, JSON.stringify({ signal }));
        this.killed = true;
        this.killSignal = signal;
        this.killTimer ??= setTimeout(() => this.fail(255, 'the command did not report its end'), KILL_REPORT_MS);
        // A reader that is behind no longer holds the connection back.
        this.schedule();
        return true;
    }

    protected createOutput(type: QaapSandboxFrame, mode: 'pipe' | 'ignore' | undefined): PassThrough | null {
        if (mode === 'ignore') {
            return null;
        }
        const output = new DirectExecOutput(new PassThrough(), () => this.schedule());
        this.outputs.set(type, output);
        return output.stream;
    }

    /** One frame at a time, so a large input neither piles up here nor delays a signal. */
    protected sendInput(chunk: Buffer, offset: number, done: () => void): void {
        if (offset >= chunk.length || this.killed || this.exited || !this.socket.writable) {
            done();
            return;
        }
        const end = Math.min(offset + INPUT_FRAME_BYTES, chunk.length);
        this.send(QaapSandboxFrame.Stdin, chunk.subarray(offset, end), () => this.sendInput(chunk, end, done));
    }

    /** A command that ended meanwhile takes no more input: what is left is dropped, as a closed pipe would. */
    protected send(type: QaapSandboxFrame, payload?: Buffer | string, done?: () => void): void {
        if (this.exited || !this.socket.writable) {
            if (done) {
                setImmediate(done);
            }
            return;
        }
        this.socket.write(encodeQaapSandboxFrame(type, payload), () => done?.());
    }

    protected schedule(): void {
        if (!this.exited) {
            this.turn ??= setImmediate(() => {
                this.turn = undefined;
                this.decode();
            });
        }
    }

    /** Reads frames until the input is used up, a reader is behind, or it is the event loop's turn. */
    protected decode(): void {
        if (this.exited || this.turn) {
            this.socket.pause();
            return;
        }
        try {
            const { input } = this;
            if (input) {
                const used = this.decodeFrames(input);
                if (this.exited) {
                    return;
                }
                this.flushOutputs();
                this.input = used < input.length ? input.subarray(used) : undefined;
            }
        } catch (error) {
            this.fail(255, `invalid answer from the sandbox: ${(error as Error).message}`);
            return;
        }
        const blocked = !this.killed && [...this.outputs.values()].some(output => output.full);
        if (this.input || blocked) {
            this.socket.pause();
            if (!blocked) {
                this.schedule();
            }
        } else if (this.disconnected) {
            this.fail(255, 'connection to the sandbox was lost');
        } else if (this.socket.isPaused()) {
            this.socket.resume();
        }
    }

    /** @returns how much of `input` was read. */
    protected decodeFrames(input: Buffer): number {
        let offset = 0;
        for (let turnFrames = 0; offset < input.length && turnFrames < FRAMES_PER_TURN;) {
            if (this.headerLength < this.header.length) {
                const taken = input.copy(this.header, this.headerLength, offset);
                offset += taken;
                this.headerLength += taken;
                if (this.headerLength < this.header.length) {
                    break;
                }
                this.startFrame();
                turnFrames++;
            }
            if (this.remaining > 0) {
                const bytes = input.subarray(offset, offset + this.remaining);
                offset += bytes.length;
                this.remaining -= bytes.length;
                this.receive(bytes);
            }
            if (this.remaining === 0) {
                this.headerLength = 0;
                if (this.type === QaapSandboxFrame.Exit || this.type === QaapSandboxFrame.Error) {
                    this.receiveReport(this.report.toString('utf8', 0, this.reportLength));
                    break;
                }
            }
        }
        return offset;
    }

    protected startFrame(): void {
        this.type = this.header.readUInt8(0);
        this.remaining = this.header.readUInt32BE(1);
        this.reportLength = 0;
        const report = this.type === QaapSandboxFrame.Exit || this.type === QaapSandboxFrame.Error;
        if (!report && this.type !== QaapSandboxFrame.Stdout && this.type !== QaapSandboxFrame.Stderr) {
            throw new Error(`unexpected frame type ${this.type}`);
        }
        // The server forwards what it read: an empty frame never comes from it.
        if (this.remaining === 0 || this.remaining > (report ? MAX_CONTROL_FRAME_BYTES : MAX_OUTPUT_FRAME_BYTES)) {
            throw new Error(`frame of ${this.remaining} bytes`);
        }
        if (++this.frames > MAX_FRAMES) {
            throw new Error('too many frames');
        }
    }

    protected receive(bytes: Buffer): void {
        if (this.type === QaapSandboxFrame.Exit || this.type === QaapSandboxFrame.Error) {
            this.reportLength += bytes.copy(this.report, this.reportLength);
        } else if (!this.killed) {
            this.outputs.get(this.type)?.write(bytes);
        } else {
            this.discarded += bytes.length;
            if (this.discarded > MAX_DISCARDED_BYTES) {
                throw new Error('too much output after the command was stopped');
            }
        }
    }

    protected receiveReport(text: string): void {
        if (this.type === QaapSandboxFrame.Error) {
            this.fail(127, parseErrorReport(text));
        } else {
            const { code, signal } = parseExitReport(text);
            this.finish(code, signal);
        }
    }

    protected flushOutputs(): void {
        for (const output of this.outputs.values()) {
            output.flush();
        }
    }

    /** Ends the command without a report from the server; one that was being stopped ends by its signal. */
    protected fail(code: number, message: string): void {
        if (this.exited) {
            return;
        }
        if (this.killSignal) {
            this.finish(null, this.killSignal);
            return;
        }
        this.outputs.get(QaapSandboxFrame.Stderr)?.write(Buffer.from(`qaap-sandbox: ${message}\n`));
        this.finish(code, null);
    }

    /** `exit` now, `close` once the output has been read, like a child process. */
    protected finish(code: number | null, signal: NodeJS.Signals | null): void {
        if (this.exited) {
            return;
        }
        this.flushOutputs();
        this.exited = true;
        this.exitCode = code;
        this.signalCode = signal;
        this.input = undefined;
        clearTimeout(this.killTimer);
        clearImmediate(this.turn);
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
