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

import { inject, injectable } from '@theia/core/shared/inversify';
import { ChildProcess, spawn } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { QaapDeviceCommandRunner } from './qaap-device-command-runner';
import { QAAP_DEVICE_NATIVE_BRIDGE_SOURCE } from './qaap-device-native-bridge-source';

const QAFR_MAGIC = 0x51414652;
const QAFR_HEADER_BYTES = 16;
const MAX_FRAME_BYTES = 16 * 1024 * 1024;
const COMPILE_TIMEOUT_MS = 30_000;
const TRANSCODE_TIMEOUT_MS = 5_000;
/** How much of the iOS helper's stderr is kept for diagnostics when it fails to produce frames. */
const STDERR_TAIL_CHARS = 2_000;

export interface QaapNativeFrame {
    readonly data: Buffer;
    readonly width: number;
    readonly height: number;
}

export interface QaapIosNativeSession {
    onFrame(listener: (frame: QaapNativeFrame) => void): void;
    onExit(listener: () => void): void;
    sendTap(x: number, y: number): boolean;
    sendTouch(phase: 'down' | 'move' | 'up', x: number, y: number): boolean;
    sendSwipe(x1: number, y1: number, x2: number, y2: number, durationMs?: number): boolean;
    sendHome(): boolean;
    requestFrame(): boolean;
    setPaused(paused: boolean): boolean;
    setOrientation?(landscape: boolean): boolean;
    isAlive(): boolean;
    /** Last stderr text of the helper process (bounded), for diagnostics when it gives no frames. */
    stderrTail(): string;
    close(): void;
}

export interface QaapAndroidNativeTranscoder {
    transcode(rawScreencap: Buffer): Promise<QaapNativeFrame | undefined>;
    isAlive(): boolean;
    close(): void;
}

export interface QaapAndroidH264Session {
    writeChunk(chunk: Buffer): boolean;
    onFrame(listener: (frame: QaapNativeFrame) => void): void;
    onExit(listener: () => void): void;
    isAlive(): boolean;
    stderrTail(): string;
    close(): void;
}

/**
 * Incremental parser for the native bridge's 16-byte big-endian framed stdout stream:
 *   [uint32 magic = 'QAFR'][uint32 jpegLen][uint32 width][uint32 height][jpegLen bytes]
 */
export class QaapNativeFrameDecoder {

    protected buffer: Buffer = Buffer.alloc(0);

    push(chunk: Buffer, onPacket: (packet: QaapNativeFrame | undefined) => void): void {
        this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
        while (this.buffer.length >= QAFR_HEADER_BYTES) {
            const magic = this.buffer.readUInt32BE(0);
            if (magic !== QAFR_MAGIC) {
                const syncOffset = this.buffer.indexOf(Buffer.from('QAFR', 'ascii'), 1);
                if (syncOffset < 0) {
                    this.buffer = Buffer.alloc(0);
                    return;
                }
                this.buffer = this.buffer.subarray(syncOffset);
                if (this.buffer.length < QAFR_HEADER_BYTES) {
                    return;
                }
            }
            const len = this.buffer.readUInt32BE(4);
            const width = this.buffer.readUInt32BE(8);
            const height = this.buffer.readUInt32BE(12);
            if (len > MAX_FRAME_BYTES) {
                this.buffer = Buffer.alloc(0);
                return;
            }
            if (this.buffer.length < QAFR_HEADER_BYTES + len) {
                return;
            }
            const data = len > 0
                ? Buffer.from(this.buffer.subarray(QAFR_HEADER_BYTES, QAFR_HEADER_BYTES + len))
                : undefined;
            this.buffer = this.buffer.subarray(QAFR_HEADER_BYTES + len);
            onPacket(data ? { data, width, height } : undefined);
        }
    }
}

/**
 * Lazily compiles (once, cached by SHA-256) and manages the macOS native bridge process for
 * 30 FPS iOS IOSurface streaming + sub-2ms IndigoHID input and fast Android raw-RGBA->JPEG encoding.
 * Returns `undefined` off macOS or if `clang` is unavailable so callers always fall back cleanly.
 */
@injectable()
export class QaapDeviceNativeBridge {

    @inject(QaapDeviceCommandRunner)
    protected readonly runner: QaapDeviceCommandRunner;

    protected compilePromise: Promise<string | undefined> | undefined;
    protected compiledBinaryPath: string | undefined;
    protected compileFailed = false;
    protected readonly activeChildren = new Set<ChildProcess>();

    protected platform(): NodeJS.Platform {
        return process.platform;
    }

    protected binDirectory(): string {
        return path.join(os.homedir(), '.qaap', 'devices', 'bin');
    }

    isSupported(): boolean {
        return this.platform() === 'darwin';
    }

    /** Non-blocking warmup so the first device open never pays the ~0.6 s one-time compile. */
    warmUp(): void {
        if (!this.isSupported() || this.compileFailed || this.compiledBinaryPath) {
            return;
        }
        void this.ensureBinary().catch(() => undefined);
    }

    async ensureBinary(): Promise<string | undefined> {
        if (!this.isSupported() || this.compileFailed) {
            return undefined;
        }
        if (this.compiledBinaryPath && fs.existsSync(this.compiledBinaryPath)) {
            return this.compiledBinaryPath;
        }
        if (!this.compilePromise) {
            this.compilePromise = this.compileOnce().finally(() => {
                this.compilePromise = undefined;
            });
        }
        return this.compilePromise;
    }

    async openIosSession(
        udid: string,
        options?: { readonly fps?: number; readonly maxEdge?: number; readonly quality?: number }
    ): Promise<QaapIosNativeSession | undefined> {
        const binary = await this.ensureBinary();
        if (!binary) {
            return undefined;
        }
        const fps = String(options?.fps ?? 30);
        const maxEdge = String(options?.maxEdge ?? 960);
        const quality = String(options?.quality ?? 75);
        const child = this.spawnBridge(binary, ['ios', udid, fps, maxEdge, quality]);
        if (!child) {
            return undefined;
        }
        return this.wrapIosChild(child);
    }

    async openAndroidTranscoder(
        options?: { readonly maxEdge?: number; readonly quality?: number }
    ): Promise<QaapAndroidNativeTranscoder | undefined> {
        const binary = await this.ensureBinary();
        if (!binary) {
            return undefined;
        }
        const maxEdge = String(options?.maxEdge ?? 960);
        const quality = String(options?.quality ?? 75);
        const child = this.spawnBridge(binary, ['android-jpeg', maxEdge, quality]);
        if (!child) {
            return undefined;
        }
        return this.wrapAndroidTranscoder(child);
    }

    async openAndroidH264Session(
        options?: { readonly maxEdge?: number; readonly quality?: number; readonly maxFps?: number }
    ): Promise<QaapAndroidH264Session | undefined> {
        const binary = await this.ensureBinary();
        if (!binary) {
            return undefined;
        }
        const maxEdge = String(options?.maxEdge ?? 960);
        const quality = String(options?.quality ?? 75);
        const maxFps = String(options?.maxFps ?? 30);
        const child = this.spawnBridge(binary, ['android-h264', maxEdge, quality, maxFps]);
        if (!child) {
            return undefined;
        }
        return this.wrapAndroidH264Child(child);
    }

    disposeAllSync(): void {
        for (const child of [...this.activeChildren]) {
            this.terminateChild(child);
        }
        this.activeChildren.clear();
    }

    protected async compileOnce(): Promise<string | undefined> {
        const hash = createHash('sha256').update(QAAP_DEVICE_NATIVE_BRIDGE_SOURCE).digest('hex').slice(0, 12);
        const dir = this.binDirectory();
        const target = path.join(dir, `qaap-device-native-bridge-${hash}`);
        if (fs.existsSync(target)) {
            this.compiledBinaryPath = target;
            return target;
        }
        try {
            await fs.promises.mkdir(dir, { recursive: true });
            const suffix = `${process.pid}-${Date.now()}`;
            const sourceFile = path.join(dir, `qaap-device-native-bridge-${suffix}.m`);
            const tmpOut = path.join(dir, `qaap-device-native-bridge-${suffix}.tmp`);
            await fs.promises.writeFile(sourceFile, QAAP_DEVICE_NATIVE_BRIDGE_SOURCE, 'utf8');
            try {
                const result = await this.runner.run('clang', [
                    '-O2',
                    '-fobjc-arc',
                    '-framework', 'Foundation',
                    '-framework', 'CoreGraphics',
                    '-framework', 'CoreImage',
                    '-framework', 'CoreMedia',
                    '-framework', 'CoreVideo',
                    '-framework', 'ImageIO',
                    '-framework', 'IOSurface',
                    '-framework', 'Metal',
                    '-framework', 'VideoToolbox',
                    sourceFile,
                    '-o', tmpOut
                ], { timeoutMs: COMPILE_TIMEOUT_MS });
                if (result.exitCode !== 0 || !fs.existsSync(tmpOut)) {
                    console.warn('[qaap] Native device bridge compile failed, falling back to simctl:', result.stderr.trim());
                    this.compileFailed = true;
                    return undefined;
                }
                await fs.promises.rename(tmpOut, target);
                this.compiledBinaryPath = target;
                // Best-effort cleanup of older bridge binaries.
                const entries = await fs.promises.readdir(dir).catch(() => [] as string[]);
                for (const entry of entries) {
                    if (entry.startsWith('qaap-device-native-bridge-') && path.join(dir, entry) !== target && !entry.endsWith('.tmp') && !entry.endsWith('.m')) {
                        await fs.promises.rm(path.join(dir, entry), { force: true }).catch(() => undefined);
                    }
                }
                return target;
            } finally {
                await fs.promises.rm(sourceFile, { force: true }).catch(() => undefined);
                await fs.promises.rm(tmpOut, { force: true }).catch(() => undefined);
            }
        } catch (error) {
            console.warn('[qaap] Native device bridge setup failed, falling back to simctl:', error);
            this.compileFailed = true;
            return undefined;
        }
    }

    protected spawnBridge(binary: string, args: readonly string[]): ChildProcess | undefined {
        try {
            const child = spawn(binary, [...args], {
                stdio: ['pipe', 'pipe', 'pipe'],
                windowsHide: true
            });
            this.activeChildren.add(child);
            child.once('exit', () => {
                this.activeChildren.delete(child);
            });
            child.once('error', () => {
                this.activeChildren.delete(child);
            });
            return child;
        } catch {
            return undefined;
        }
    }

    protected wrapIosChild(child: ChildProcess): QaapIosNativeSession {
        const decoder = new QaapNativeFrameDecoder();
        const frameListeners = new Set<(frame: QaapNativeFrame) => void>();
        const exitListeners = new Set<() => void>();
        let alive = true;

        const notifyExit = (): void => {
            if (!alive) {
                return;
            }
            alive = false;
            for (const listener of [...exitListeners]) {
                try {
                    listener();
                } catch {
                    // Ignore listener errors during teardown.
                }
            }
            exitListeners.clear();
            frameListeners.clear();
        };

        child.stdout?.on('data', (chunk: Buffer) => {
            decoder.push(chunk, packet => {
                if (!packet) {
                    return;
                }
                for (const listener of [...frameListeners]) {
                    try {
                        listener(packet);
                    } catch {
                        // Keep delivering frames to other listeners.
                    }
                }
            });
        });
        let stderrTail = '';
        child.stderr?.on('data', (chunk: Buffer) => {
            stderrTail = (stderrTail + chunk.toString('utf8')).slice(-STDERR_TAIL_CHARS);
        });
        child.once('exit', notifyExit);
        child.once('error', notifyExit);

        const sendCommand = (payload: Record<string, unknown>): boolean => {
            if (!alive || !child.stdin || child.stdin.destroyed || !child.stdin.writable) {
                return false;
            }
            try {
                child.stdin.write(`${JSON.stringify(payload)}\n`);
                return true;
            } catch {
                return false;
            }
        };

        return {
            onFrame: listener => { frameListeners.add(listener); },
            onExit: listener => {
                if (!alive) {
                    listener();
                } else {
                    exitListeners.add(listener);
                }
            },
            sendTap: (x, y) => sendCommand({ op: 'tap', x, y }),
            sendTouch: (phase, x, y) => sendCommand({ op: 'touch', phase, x, y }),
            sendSwipe: (x1, y1, x2, y2, durationMs) => sendCommand({ op: 'swipe', x1, y1, x2, y2, ...(durationMs !== undefined ? { durationMs } : {}) }),
            sendHome: () => sendCommand({ op: 'home' }),
            requestFrame: () => sendCommand({ op: 'frame' }),
            setPaused: paused => sendCommand({ op: paused ? 'pause' : 'resume' }),
            setOrientation: landscape => sendCommand({ op: 'orientation', landscape }),
            isAlive: () => alive,
            stderrTail: () => stderrTail.trim(),
            close: () => {
                notifyExit();
                this.terminateChild(child);
            }
        };
    }

    protected wrapAndroidTranscoder(child: ChildProcess): QaapAndroidNativeTranscoder {
        const decoder = new QaapNativeFrameDecoder();
        let alive = true;
        let pendingResolve: ((frame: QaapNativeFrame | undefined) => void) | undefined;
        let queue: Promise<unknown> = Promise.resolve();

        const failPending = (): void => {
            alive = false;
            const resolve = pendingResolve;
            pendingResolve = undefined;
            resolve?.(undefined);
        };

        child.stdout?.on('data', (chunk: Buffer) => {
            decoder.push(chunk, packet => {
                const resolve = pendingResolve;
                pendingResolve = undefined;
                resolve?.(packet);
            });
        });
        child.stderr?.on('data', () => undefined);
        child.once('exit', failPending);
        child.once('error', failPending);

        return {
            transcode: rawScreencap => {
                const task = queue.then(async (): Promise<QaapNativeFrame | undefined> => {
                    if (!alive || !child.stdin || child.stdin.destroyed || !child.stdin.writable) {
                        return undefined;
                    }
                    return new Promise<QaapNativeFrame | undefined>(resolve => {
                        const timer = setTimeout(() => {
                            if (pendingResolve === done) {
                                pendingResolve = undefined;
                                resolve(undefined);
                            }
                        }, TRANSCODE_TIMEOUT_MS);
                        const done = (frame: QaapNativeFrame | undefined): void => {
                            clearTimeout(timer);
                            resolve(frame);
                        };
                        pendingResolve = done;
                        const header = Buffer.allocUnsafe(4);
                        header.writeUInt32BE(rawScreencap.length, 0);
                        try {
                            child.stdin!.write(header);
                            child.stdin!.write(rawScreencap);
                        } catch {
                            if (pendingResolve === done) {
                                pendingResolve = undefined;
                            }
                            clearTimeout(timer);
                            resolve(undefined);
                        }
                    });
                });
                queue = task.then(() => undefined, () => undefined);
                return task;
            },
            isAlive: () => alive,
            close: () => {
                failPending();
                this.terminateChild(child);
            }
        };
    }

    protected wrapAndroidH264Child(child: ChildProcess): QaapAndroidH264Session {
        const decoder = new QaapNativeFrameDecoder();
        const frameListeners = new Set<(frame: QaapNativeFrame) => void>();
        const exitListeners = new Set<() => void>();
        let alive = true;
        let stderrTail = '';

        const notifyExit = (): void => {
            if (!alive) {
                return;
            }
            alive = false;
            for (const listener of [...exitListeners]) {
                try {
                    listener();
                } catch {
                    // Ignore listener errors during teardown.
                }
            }
            exitListeners.clear();
            frameListeners.clear();
        };

        child.stdout?.on('data', (chunk: Buffer) => {
            decoder.push(chunk, packet => {
                if (!packet) {
                    return;
                }
                for (const listener of [...frameListeners]) {
                    try {
                        listener(packet);
                    } catch {
                        // Ignore listener errors.
                    }
                }
            });
        });
        child.stderr?.on('data', (chunk: Buffer) => {
            stderrTail = (stderrTail + chunk.toString('utf8')).slice(-STDERR_TAIL_CHARS);
        });
        child.once('exit', notifyExit);
        child.once('error', notifyExit);

        return {
            writeChunk: chunk => {
                if (!alive || !child.stdin || child.stdin.destroyed || !child.stdin.writable) {
                    return false;
                }
                try {
                    child.stdin.write(chunk);
                    return true;
                } catch {
                    return false;
                }
            },
            onFrame: listener => { frameListeners.add(listener); },
            onExit: listener => {
                if (!alive) {
                    listener();
                } else {
                    exitListeners.add(listener);
                }
            },
            isAlive: () => alive,
            stderrTail: () => stderrTail.trim(),
            close: () => {
                notifyExit();
                this.terminateChild(child);
            }
        };
    }

    protected terminateChild(child: ChildProcess): void {
        try {
            child.stdin?.end();
        } catch {
            // Ignore already-closed stdin.
        }
        try {
            if (!child.killed && child.exitCode === null) {
                child.kill('SIGTERM');
            }
        } catch {
            // Ignore already-exited process.
        }
    }
}
