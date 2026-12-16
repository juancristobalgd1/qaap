// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as crypto from 'crypto';
import type { ChildProcess } from 'child_process';
import { quoteShellArg } from './qaap-agent-task-runner-utils';

/** Default idle lifetime before an unused warm `codex app-server` is terminated. */
export const QAAP_CODEX_APP_SERVER_IDLE_TTL_MS = 3 * 60 * 1000;
/** Default cap on idle warm `codex app-server` workers kept in memory per backend. */
export const QAAP_CODEX_APP_SERVER_MAX_IDLE_WORKERS = 2;
/** Upper bound on waiting for `initialize` on a newly spawned worker. */
export const QAAP_CODEX_APP_SERVER_INIT_TIMEOUT_MS = 10_000;

export interface QaapCodexAppServerSpawnOptions {
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv;
    readonly codexBin?: string;
    readonly poolKey?: string;
    readonly spawnAppServer: (command: string, options: {
        cwd: string;
        env: NodeJS.ProcessEnv;
        stdio: ('pipe' | 'ignore')[];
        detached?: boolean;
    }) => ChildProcess;
    readonly killProcessTree: (child: ChildProcess) => unknown;
    readonly initTimeoutMs?: number;
}

export interface QaapCodexAppServerWorker {
    readonly key: string;
    readonly reused: boolean;
    isAlive(): boolean;
    call(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown>;
    notify(method: string, params?: Record<string, unknown>): void;
}

export interface QaapCodexAppServerLease {
    readonly worker: QaapCodexAppServerWorker;
    /** Return a healthy worker to the idle pool for reuse. */
    release(): void;
    /** Terminate and evict the worker immediately (use after timeout, error, or protocol failure). */
    discard(): void;
}

class ManagedCodexAppServerWorker implements QaapCodexAppServerWorker {
    protected readonly pending = new Map<number, {
        resolve: (value: unknown) => void;
        reject: (reason: unknown) => void;
        timer?: ReturnType<typeof setTimeout>;
    }>();
    protected nextId = 1;
    protected buffer = '';
    protected closed = false;
    public idleTimer: ReturnType<typeof setTimeout> | undefined;
    public reused = false;

    constructor(
        public readonly key: string,
        public readonly child: ChildProcess,
        protected readonly killProcessTree: (child: ChildProcess) => unknown,
        protected readonly onUnexpectedClose: (worker: ManagedCodexAppServerWorker) => void,
    ) {
        child.stdout?.on('data', (chunk: Buffer | string) => this.handleStdout(chunk));
        child.on('error', err => this.failAll(err));
        child.on('exit', () => this.failAll(new Error('app-server exited')));
        child.on('close', () => this.failAll(new Error('app-server closed')));
    }

    isAlive(): boolean {
        return !this.closed && !this.child.killed && this.child.exitCode === null && !!this.child.stdin && !this.child.stdin.destroyed;
    }

    clearIdleTimer(): void {
        if (this.idleTimer !== undefined) {
            clearTimeout(this.idleTimer);
            this.idleTimer = undefined;
        }
    }

    call(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
        if (!this.isAlive()) {
            return Promise.reject(new Error('app-server closed'));
        }
        const id = this.nextId++;
        return new Promise((resolve, reject) => {
            const boundedTimeout = Math.max(50, timeoutMs);
            const timer = setTimeout(() => {
                const entry = this.pending.get(id);
                if (!entry) {
                    return;
                }
                this.pending.delete(id);
                reject(new Error(`app-server ${method} timed out`));
            }, boundedTimeout);
            timer.unref?.();
            this.pending.set(id, { resolve, reject, timer });
            try {
                this.child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
            } catch (error) {
                clearTimeout(timer);
                this.pending.delete(id);
                reject(error);
            }
        });
    }

    notify(method: string, params?: Record<string, unknown>): void {
        if (!this.isAlive()) {
            return;
        }
        try {
            const payload = params ? { jsonrpc: '2.0', method, params } : { jsonrpc: '2.0', method };
            this.child.stdin!.write(`${JSON.stringify(payload)}\n`);
        } catch {
            // Closed stream surfaces on the next RPC call.
        }
    }

    terminate(): void {
        this.clearIdleTimer();
        this.failAll(new Error('app-server terminated'));
        try {
            this.child.stdin?.end();
        } catch {
            // ignore
        }
        try {
            this.killProcessTree(this.child);
        } catch {
            // ignore
        }
    }

    protected handleStdout(chunk: Buffer | string): void {
        this.buffer += String(chunk);
        let idx: number;
        while ((idx = this.buffer.indexOf('\n')) >= 0) {
            const line = this.buffer.slice(0, idx).trim();
            this.buffer = this.buffer.slice(idx + 1);
            if (!line) {
                continue;
            }
            let msg: { id?: unknown; result?: unknown; error?: unknown };
            try {
                msg = JSON.parse(line);
            } catch {
                continue;
            }
            if (typeof msg.id === 'number') {
                const waiter = this.pending.get(msg.id);
                if (waiter) {
                    this.pending.delete(msg.id);
                    if (waiter.timer !== undefined) {
                        clearTimeout(waiter.timer);
                    }
                    if (msg.error !== undefined) {
                        waiter.reject(msg.error);
                    } else {
                        waiter.resolve(msg.result);
                    }
                }
            }
        }
    }

    protected failAll(reason: unknown): void {
        if (this.closed) {
            return;
        }
        this.closed = true;
        this.clearIdleTimer();
        for (const entry of this.pending.values()) {
            if (entry.timer !== undefined) {
                clearTimeout(entry.timer);
            }
            entry.reject(reason);
        }
        this.pending.clear();
        this.onUnexpectedClose(this);
    }
}

/**
 * Bounded pool of warm, already-initialized read-only `codex app-server` workers.
 * Eliminates repeated process spawn + JSON-RPC `initialize` handshakes for post-turn `thread/sample`
 * calls while keeping workers strictly isolated per `(codexBin, CODEX_HOME, cwd, poolKey)`.
 */
export class QaapCodexAppServerPool {
    static readonly shared = new QaapCodexAppServerPool();

    protected readonly idleWorkers: ManagedCodexAppServerWorker[] = [];
    protected readonly activeWorkers = new Set<ManagedCodexAppServerWorker>();

    constructor(
        protected readonly options: {
            readonly maxIdleWorkers?: number;
            readonly idleTtlMs?: number;
        } = {},
    ) { }

    protected get maxIdleWorkers(): number {
        return Math.max(0, this.options.maxIdleWorkers ?? QAAP_CODEX_APP_SERVER_MAX_IDLE_WORKERS);
    }

    protected get idleTtlMs(): number {
        return Math.max(100, this.options.idleTtlMs ?? QAAP_CODEX_APP_SERVER_IDLE_TTL_MS);
    }

    /** Computes the tenant-, workspace-, and effective-environment-scoped pool key (hashed so secrets stay out of keys). */
    static buildKey(options: Pick<QaapCodexAppServerSpawnOptions, 'codexBin' | 'cwd' | 'env' | 'poolKey'>): string {
        const codexBin = options.codexBin?.trim() || 'codex';
        const scope = options.poolKey ?? '';
        const envHash = crypto.createHash('sha256');
        const keys = Object.keys(options.env).sort();
        for (const key of keys) {
            const value = options.env[key];
            if (value === undefined) {
                continue;
            }
            envHash.update(key);
            envHash.update('=');
            envHash.update(value);
            envHash.update('\0');
        }
        return `${codexBin}\0${options.cwd}\0${scope}\0${envHash.digest('hex')}`;
    }

    /** Current number of warm idle workers held in the pool (for diagnostics/tests). */
    idleCount(): number {
        return this.idleWorkers.length;
    }

    /** Leases a warm initialized worker matching `options`, or spawns and initializes one on miss. */
    async lease(options: QaapCodexAppServerSpawnOptions): Promise<QaapCodexAppServerLease> {
        const key = QaapCodexAppServerPool.buildKey(options);
        const existingIndex = this.idleWorkers.findIndex(entry => entry.key === key && entry.isAlive());
        let worker: ManagedCodexAppServerWorker;
        if (existingIndex >= 0) {
            worker = this.idleWorkers.splice(existingIndex, 1)[0];
            worker.clearIdleTimer();
            worker.reused = true;
            this.activeWorkers.add(worker);
        } else {
            worker = await this.spawnAndInitialize(key, options);
            worker.reused = false;
            this.activeWorkers.add(worker);
        }
        let settled = false;
        return {
            worker,
            release: (): void => {
                if (settled) {
                    return;
                }
                settled = true;
                this.releaseWorker(worker);
            },
            discard: (): void => {
                if (settled) {
                    return;
                }
                settled = true;
                this.discardWorker(worker);
            },
        };
    }

    /** Terminates and removes every idle and active worker from the pool. */
    disposeAll(): void {
        const all = [...this.idleWorkers, ...this.activeWorkers];
        this.idleWorkers.length = 0;
        this.activeWorkers.clear();
        for (const worker of all) {
            worker.terminate();
        }
    }

    protected async spawnAndInitialize(key: string, options: QaapCodexAppServerSpawnOptions): Promise<ManagedCodexAppServerWorker> {
        const codexBin = options.codexBin?.trim() || 'codex';
        const command = codexBin === 'codex'
            ? 'codex app-server'
            : `${quoteShellArg(codexBin)} app-server`;
        const child = options.spawnAppServer(command, {
            cwd: options.cwd,
            env: options.env,
            stdio: ['pipe', 'pipe', 'ignore'],
            detached: globalThis.process.platform === 'win32' ? undefined : true,
        });
        const worker = new ManagedCodexAppServerWorker(
            key,
            child,
            options.killProcessTree,
            closed => this.removeFromIdle(closed),
        );
        const initTimeoutMs = options.initTimeoutMs ?? QAAP_CODEX_APP_SERVER_INIT_TIMEOUT_MS;
        try {
            await worker.call('initialize', {
                clientInfo: { name: 'qaap-prompt-suggestions', version: '1.0.0' },
                capabilities: { experimentalApi: true },
            }, initTimeoutMs);
            worker.notify('initialized');
            return worker;
        } catch (error) {
            worker.terminate();
            throw error;
        }
    }

    protected releaseWorker(worker: ManagedCodexAppServerWorker): void {
        this.activeWorkers.delete(worker);
        if (!worker.isAlive() || this.maxIdleWorkers === 0) {
            worker.terminate();
            return;
        }
        while (this.idleWorkers.length >= this.maxIdleWorkers) {
            const oldest = this.idleWorkers.shift();
            oldest?.terminate();
        }
        worker.clearIdleTimer();
        worker.idleTimer = setTimeout(() => {
            this.removeFromIdle(worker);
            worker.terminate();
        }, this.idleTtlMs);
        worker.idleTimer.unref?.();
        this.idleWorkers.push(worker);
    }

    protected discardWorker(worker: ManagedCodexAppServerWorker): void {
        this.activeWorkers.delete(worker);
        this.removeFromIdle(worker);
        worker.terminate();
    }

    protected removeFromIdle(worker: ManagedCodexAppServerWorker): void {
        const index = this.idleWorkers.indexOf(worker);
        if (index >= 0) {
            this.idleWorkers.splice(index, 1);
        }
    }
}
