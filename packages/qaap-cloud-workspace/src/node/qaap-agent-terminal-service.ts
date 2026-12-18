// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as fs from 'fs/promises';
import * as path from 'path';
import { inject, injectable, optional } from '@theia/core/shared/inversify';
import { FileUri } from '@theia/core/lib/common/file-uri';
import type { ManagedProcess } from '@theia/process/lib/common/process-manager-types';
import { TerminalProcess } from '@theia/process/lib/node';
import type { IShellTerminalServer, IShellTerminalServerOptions } from '@theia/terminal/lib/common/shell-terminal-protocol';
import {
    QAAP_AGENT_TERMINAL_UNTRUSTED_NOTE,
    QAAP_TERMINAL_READ_DEFAULT_LINES,
    QAAP_TERMINAL_WAIT_MAX_MS,
    QaapAgentTerminalError,
    type QaapAgentTerminalCloseResult,
    type QaapAgentTerminalCreateResult,
    type QaapAgentTerminalListResult,
    type QaapAgentTerminalReadResult,
    type QaapAgentTerminalSummary,
    type QaapAgentTerminalWriteResult,
    type QaapTerminalCloseRequest,
    type QaapTerminalCreateRequest,
    type QaapTerminalReadRequest,
    type QaapTerminalSignal,
    type QaapTerminalWriteRequest,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-terminal-protocol';
import { isQaapHostedRuntime } from './qaap-docker-control-plane';
import { QaapAgentPreviewLiveBroker } from './qaap-agent-preview-live-broker';
import { QaapWebsocketAuthRegistry } from './qaap-websocket-auth-registry';

const MAX_BUFFER_CHARS = 256 * 1024;
const MAX_STORED_LINES = 2000;
const MAX_EXITED_ENTRIES = 24;
const DEFAULT_CREATE_WAIT_MS = 1500;
const DEFAULT_WRITE_WAIT_MS = 1200;
const QUIET_SETTLE_MS = 350;
const PREVIEW_LINE_COUNT = 4;

/** Caller identity derived from the per-task MCP token on the backend. */
export interface QaapAgentTerminalCaller {
    readonly ownerLogin: string;
    readonly cwd: string;
    readonly conversationId?: string;
    readonly canControl: boolean;
    readonly controlRefusal?: string;
}

/** Minimal process interface needed for tracking and driving a PTY (also easy to mock in tests). */
export interface QaapTrackableTerminalProcess {
    readonly id: number;
    readonly pid?: number;
    readonly killed?: boolean;
    write(data: string): void;
    kill(signal?: string): void;
    createOutputStream(): NodeJS.ReadableStream;
    onStart?(listener: () => void): { dispose(): void };
    onExit(listener: (event: { code?: number; signal?: string }) => void): { dispose(): void };
    onError(listener: (error: Error) => void): { dispose(): void };
}

export interface QaapShellTerminalDriver {
    create(options: IShellTerminalServerOptions): Promise<number>;
    close(id: number): Promise<void>;
    getCwdURI?(id: number): Promise<string>;
}

interface TrackedTerminal {
    readonly id: number;
    readonly process: QaapTrackableTerminalProcess;
    ownerLogin: string | undefined;
    title: string;
    cwd: string | undefined;
    readonly createdAt: string;
    alive: boolean;
    exitCode: number | undefined;
    exitedAt: number | undefined;
    rawChunks: string;
    rawOffset: number;
    droppedLines: number;
    readonly waiters: Set<() => void>;
    outputStream: NodeJS.ReadableStream | undefined;
    /** The conversation whose agent opened this terminal (an agent-opened terminal only); see {@link QaapAgentTerminalService.closeConversationTerminals}. */
    openedByConversationId?: string;
}

const SIGNAL_BYTES: Readonly<Record<QaapTerminalSignal, string>> = {
    ctrl_c: '\x03',
    ctrl_d: '\x04',
    ctrl_z: '\x1a',
};

/** Strip ANSI CSI/OSC/single-char escapes and collapse carriage-return line rewrites for clean LLM reading. */
export function stripTerminalAnsi(raw: string): string {
    // OSC sequences (BEL or ST terminated), CSI sequences, 2-byte ESC sequences.
    const withoutAnsi = raw
        // eslint-disable-next-line no-control-regex
        .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
        // eslint-disable-next-line no-control-regex
        .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
        // eslint-disable-next-line no-control-regex
        .replace(/\x1b[@-Z\\-_]/g, '')
        // eslint-disable-next-line no-control-regex
        .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
    // Normalize CRLF -> LF, then resolve bare \r (progress bars / prompt redraws) to the last segment on each line.
    return withoutAnsi
        .replace(/\r\n/g, '\n')
        .split('\n')
        .map(line => {
            const lastCr = line.lastIndexOf('\r');
            return lastCr >= 0 ? line.slice(lastCr + 1) : line;
        })
        .join('\n');
}

function splitOutputLines(text: string, raw: boolean): string[] {
    const normalized = raw ? text.replace(/\r\n/g, '\n') : stripTerminalAnsi(text);
    if (!normalized) {
        return [];
    }
    const lines = normalized.split('\n');
    if (lines.length > 0 && lines[lines.length - 1] === '') {
        lines.pop();
    }
    return lines;
}

function normalizeOwner(owner: string | undefined): string | undefined {
    const trimmed = owner?.trim().toLowerCase();
    return trimmed || undefined;
}

function isPathInside(candidate: string | undefined, workspaceCwd: string): boolean {
    if (!candidate) {
        return false;
    }
    const rel = path.relative(path.resolve(workspaceCwd), path.resolve(candidate));
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Bridges agent MCP terminal tools to the live Theia integrated terminal PTYs (`IShellTerminalServer` + `TerminalProcess`).
 *
 * Every user-opened and agent-opened terminal registered on the backend is tracked with an independent
 * `MultiRingBuffer` output listener, so agents can inspect and interact with the exact same integrated
 * terminals visible in the Work Hub's Terminal tab without interfering with browser xterm streams.
 */
@injectable()
export class QaapAgentTerminalService {

    @inject(QaapWebsocketAuthRegistry) @optional()
    protected readonly authRegistry: QaapWebsocketAuthRegistry | undefined;

    @inject(QaapAgentPreviewLiveBroker) @optional()
    protected readonly liveBroker: QaapAgentPreviewLiveBroker | undefined;

    protected readonly terminals = new Map<number, TrackedTerminal>();
    protected shellServer: QaapShellTerminalDriver | undefined;
    protected shellServerResolver: (() => QaapShellTerminalDriver | undefined) | undefined;

    attachShellServer(server: IShellTerminalServer | QaapShellTerminalDriver): void {
        this.shellServer = server;
    }

    setShellServerResolver(resolver: () => QaapShellTerminalDriver | undefined): void {
        this.shellServerResolver = resolver;
    }

    protected getShellServer(): QaapShellTerminalDriver | undefined {
        if (!this.shellServer && this.shellServerResolver) {
            this.shellServer = this.shellServerResolver();
        }
        return this.shellServer;
    }

    /** Called from the ProcessManager seam whenever a ManagedProcess is registered. */
    trackManagedProcess(process: ManagedProcess, ownerLogin: string | undefined, processId = process.id): void {
        if (!(process instanceof TerminalProcess)) {
            return;
        }
        this.trackProcess(process as unknown as QaapTrackableTerminalProcess, ownerLogin, processId);
    }

    /** Tracks a terminal process (also directly callable from unit tests with fake PTYs). */
    trackProcess(
        process: QaapTrackableTerminalProcess,
        ownerLogin: string | undefined,
        processId = process.id,
        meta?: { readonly cwd?: string; readonly title?: string },
    ): void {
        const existing = this.terminals.get(processId);
        if (existing) {
            if (ownerLogin && !existing.ownerLogin) {
                existing.ownerLogin = normalizeOwner(ownerLogin);
            }
            if (meta?.cwd) {
                existing.cwd = meta.cwd;
            }
            if (meta?.title) {
                existing.title = meta.title;
            }
            return;
        }
        const entry: TrackedTerminal = {
            id: processId,
            process,
            ownerLogin: normalizeOwner(ownerLogin),
            title: meta?.title || (meta?.cwd ? path.basename(meta.cwd) : `Terminal #${processId}`),
            cwd: meta?.cwd,
            createdAt: new Date().toISOString(),
            alive: !process.killed,
            exitCode: undefined,
            exitedAt: undefined,
            rawChunks: '',
            rawOffset: 0,
            droppedLines: 0,
            waiters: new Set(),
            outputStream: undefined,
        };
        this.terminals.set(processId, entry);
        this.attachOutputListener(entry);
        // Real Theia TerminalProcess calls ProcessManager.register() from its base Process
        // constructor before assigning `this.ringBuffer`. Retry on nextTick and onStart so
        // the output stream attaches as soon as construction completes.
        if (!entry.outputStream) {
            process.onStart?.(() => this.attachOutputListener(entry));
            globalThis.process.nextTick(() => this.attachOutputListener(entry));
        }

        const markExited = (code?: number): void => {
            if (!entry.alive) {
                return;
            }
            entry.alive = false;
            entry.exitCode = code;
            entry.exitedAt = Date.now();
            this.notifyWaiters(entry);
            this.pruneExitedEntries();
        };
        process.onExit(event => markExited(event?.code));
        process.onError(() => markExited(undefined));
    }

    /** Attaches cwd/title/owner metadata discovered at `IShellTerminalServer.create`. */
    recordMetadata(terminalId: number, meta: { readonly ownerLogin?: string; readonly cwd?: string; readonly title?: string }): void {
        const entry = this.terminals.get(terminalId);
        if (!entry) {
            return;
        }
        this.attachOutputListener(entry);
        if (meta.ownerLogin && !entry.ownerLogin) {
            entry.ownerLogin = normalizeOwner(meta.ownerLogin);
        }
        if (meta.cwd) {
            entry.cwd = meta.cwd;
            if (entry.title === `Terminal #${terminalId}`) {
                entry.title = path.basename(meta.cwd) || entry.title;
            }
        }
        if (meta.title) {
            entry.title = meta.title;
        }
    }

    /**
     * True when `ownerLogin` can see a live integrated terminal whose known cwd is inside `cwd` (or not known yet).
     * Synchronous and side-effect free: a turn-start relevance signal for on-demand tools, never an access check.
     */
    hasLiveTerminal(ownerLogin: string | undefined, cwd: string): boolean {
        const caller: QaapAgentTerminalCaller = { ownerLogin: ownerLogin ?? '', cwd, canControl: false };
        for (const entry of this.terminals.values()) {
            if (entry.alive && this.canAccess(entry, caller) && (!entry.cwd || isPathInside(entry.cwd, cwd))) {
                return true;
            }
        }
        return false;
    }

    async list(caller: QaapAgentTerminalCaller): Promise<QaapAgentTerminalListResult> {
        const summaries: QaapAgentTerminalSummary[] = [];
        for (const entry of this.terminals.values()) {
            if (!this.canAccess(entry, caller)) {
                continue;
            }
            this.attachOutputListener(entry);
            // Best-effort refresh cwd for live terminals if not recorded yet.
            const shellServer = this.getShellServer();
            if (entry.alive && !entry.cwd && shellServer?.getCwdURI) {
                try {
                    const uri = await this.runAsOwner(caller.ownerLogin, () => shellServer.getCwdURI!(entry.id));
                    if (uri) {
                        entry.cwd = FileUri.fsPath(uri);
                    }
                } catch {
                    // Best-effort; some platforms or already-exited PTYs do not support cwd lookup.
                }
            }
            const lines = splitOutputLines(entry.rawChunks, false).filter(line => line.trim().length > 0);
            summaries.push({
                terminalId: entry.id,
                title: entry.title,
                ...(entry.cwd ? { cwd: entry.cwd } : {}),
                ...(this.safePid(entry) !== undefined ? { pid: this.safePid(entry) } : {}),
                alive: entry.alive,
                ...(entry.exitCode !== undefined ? { exitCode: entry.exitCode } : {}),
                inWorkspace: isPathInside(entry.cwd, caller.cwd),
                createdAt: entry.createdAt,
                previewLines: lines.slice(-PREVIEW_LINE_COUNT),
            });
        }
        // Sort live workspace terminals first, then newest id first.
        summaries.sort((a, b) => {
            if (a.alive !== b.alive) {
                return a.alive ? -1 : 1;
            }
            if (a.inWorkspace !== b.inWorkspace) {
                return a.inWorkspace ? -1 : 1;
            }
            return b.terminalId - a.terminalId;
        });
        return {
            terminals: summaries,
            note: QAAP_AGENT_TERMINAL_UNTRUSTED_NOTE,
        };
    }

    async create(caller: QaapAgentTerminalCaller, req: QaapTerminalCreateRequest): Promise<QaapAgentTerminalCreateResult> {
        const shellServer = this.getShellServer();
        if (!shellServer) {
            throw new QaapAgentTerminalError('internal', 'Integrated terminal server is not available on this backend.');
        }
        const targetCwd = await this.resolveWorkspaceCwd(caller.cwd, req.cwd);
        const terminalId = await this.runAsOwner(caller.ownerLogin, () =>
            shellServer.create({
                rootURI: FileUri.create(targetCwd).toString(true),
                cols: 120,
                rows: 36,
            }),
        );
        if (terminalId < 0) {
            throw new QaapAgentTerminalError('internal', 'Failed to create an integrated terminal.');
        }
        const title = req.title || path.basename(targetCwd) || `Terminal #${terminalId}`;
        this.recordMetadata(terminalId, {
            ownerLogin: caller.ownerLogin,
            cwd: targetCwd,
            title,
        });
        const entry = this.terminals.get(terminalId);
        if (!entry) {
            throw new QaapAgentTerminalError('internal', `Integrated terminal #${terminalId} could not be tracked.`);
        }
        this.attachOutputListener(entry);
        if (caller.conversationId) {
            entry.openedByConversationId = caller.conversationId;
            this.liveBroker?.notifyTerminalOpen(caller.ownerLogin, {
                conversationId: caller.conversationId,
                terminalId: entry.id,
                title: entry.title,
                cwd: entry.cwd,
                operation: 'create',
            });
        }

        const waitMs = req.waitMs ?? DEFAULT_CREATE_WAIT_MS;
        if (req.command !== undefined && req.command.length > 0) {
            // Brief settle for shell startup before sending the first command.
            await this.waitForOutput(entry, entry.rawOffset, Math.min(250, Math.max(50, waitMs)), 80);
            const beforeOffset = entry.rawOffset;
            const payload = /[\r\n]$/.test(req.command) ? req.command : `${req.command}\n`;
            this.writeToProcess(entry, payload);
            if (waitMs > 0) {
                await this.waitForOutput(entry, beforeOffset, waitMs, QUIET_SETTLE_MS);
            }
            return {
                terminalId,
                title: entry.title,
                cwd: targetCwd,
                ...(this.safePid(entry) !== undefined ? { pid: this.safePid(entry) } : {}),
                alive: entry.alive,
                output: this.sliceLinesSince(entry, beforeOffset, false),
                note: QAAP_AGENT_TERMINAL_UNTRUSTED_NOTE,
            };
        }

        if (waitMs > 0) {
            await this.waitForOutput(entry, 0, Math.min(waitMs, 800), 150);
        }
        return {
            terminalId,
            title: entry.title,
            cwd: targetCwd,
            ...(this.safePid(entry) !== undefined ? { pid: this.safePid(entry) } : {}),
            alive: entry.alive,
            output: splitOutputLines(entry.rawChunks, false).slice(-QAAP_TERMINAL_READ_DEFAULT_LINES),
            note: QAAP_AGENT_TERMINAL_UNTRUSTED_NOTE,
        };
    }

    async write(caller: QaapAgentTerminalCaller, req: QaapTerminalWriteRequest): Promise<QaapAgentTerminalWriteResult> {
        const entry = this.requireEntry(caller, req.terminalId);
        if (!entry.alive) {
            throw new QaapAgentTerminalError('invalid-request', `Terminal #${req.terminalId} has already exited.`);
        }
        const beforeOffset = entry.rawOffset;
        let payload = '';
        if (req.signal) {
            payload += SIGNAL_BYTES[req.signal];
        }
        if (req.input !== undefined) {
            const shouldAppendNewline = req.appendNewline !== false && !/[\r\n]$/.test(req.input);
            payload += shouldAppendNewline ? `${req.input}\n` : req.input;
        }
        if (caller.conversationId) {
            this.liveBroker?.notifyTerminalOpen(caller.ownerLogin, {
                conversationId: caller.conversationId,
                terminalId: entry.id,
                title: entry.title,
                cwd: entry.cwd,
                operation: 'write',
            });
        }
        this.writeToProcess(entry, payload);
        const waitMs = req.waitMs ?? DEFAULT_WRITE_WAIT_MS;
        if (waitMs > 0) {
            await this.waitForOutput(entry, beforeOffset, waitMs, QUIET_SETTLE_MS);
        }
        return {
            terminalId: entry.id,
            alive: entry.alive,
            output: this.sliceLinesSince(entry, beforeOffset, false),
            note: QAAP_AGENT_TERMINAL_UNTRUSTED_NOTE,
        };
    }

    read(caller: QaapAgentTerminalCaller, req: QaapTerminalReadRequest): QaapAgentTerminalReadResult {
        const entry = this.requireEntry(caller, req.terminalId);
        const raw = req.raw === true;
        let lines = splitOutputLines(entry.rawChunks, raw);
        if (req.grep) {
            const needle = req.grep.toLowerCase();
            lines = lines.filter(line => line.toLowerCase().includes(needle));
        }
        const limit = req.lines ?? QAAP_TERMINAL_READ_DEFAULT_LINES;
        return {
            terminalId: entry.id,
            title: entry.title,
            alive: entry.alive,
            ...(entry.exitCode !== undefined ? { exitCode: entry.exitCode } : {}),
            lines: lines.slice(-limit),
            droppedLines: entry.droppedLines,
            note: QAAP_AGENT_TERMINAL_UNTRUSTED_NOTE,
        };
    }

    async close(caller: QaapAgentTerminalCaller, req: QaapTerminalCloseRequest): Promise<QaapAgentTerminalCloseResult> {
        const entry = this.requireEntry(caller, req.terminalId);
        if (entry.alive) {
            const shellServer = this.getShellServer();
            if (shellServer) {
                await this.runAsOwner(caller.ownerLogin, () => shellServer.close(entry.id));
            } else {
                entry.process.kill();
            }
            entry.alive = false;
            entry.exitedAt = Date.now();
            this.notifyWaiters(entry);
        }
        return {
            terminalId: entry.id,
            closed: true,
        };
    }

    /**
     * Closes every live terminal that an agent of `conversationId` opened (its MCP terminal tool), and only those: user
     * terminals and terminals of other conversations are never touched. Used when a delegated child is stopped, discarded
     * or retired, so a process it started does not outlive it. Returns how many were closed; a terminal whose close
     * fails is logged and left as it is.
     */
    async closeConversationTerminals(conversationId: string): Promise<number> {
        const shellServer = this.getShellServer();
        let closed = 0;
        for (const entry of Array.from(this.terminals.values())) {
            if (!entry.alive || entry.openedByConversationId !== conversationId) {
                continue;
            }
            try {
                if (shellServer) {
                    const id = entry.id;
                    const run = (): Promise<void> => shellServer.close(id);
                    await (entry.ownerLogin ? this.runAsOwner(entry.ownerLogin, run) : run());
                } else {
                    entry.process.kill();
                }
            } catch (error) {
                console.warn(`[qaap-agent-terminal] could not close terminal #${entry.id} of ${conversationId}:`, error instanceof Error ? error.message : String(error));
                continue;
            }
            entry.alive = false;
            entry.exitedAt = Date.now();
            this.notifyWaiters(entry);
            closed++;
        }
        return closed;
    }

    protected requireEntry(caller: QaapAgentTerminalCaller, terminalId: number): TrackedTerminal {
        const entry = this.terminals.get(terminalId);
        if (!entry || !this.canAccess(entry, caller)) {
            throw new QaapAgentTerminalError('not-found', `No integrated terminal with id ${terminalId} is accessible.`);
        }
        this.attachOutputListener(entry);
        return entry;
    }

    protected canAccess(entry: TrackedTerminal, caller: QaapAgentTerminalCaller): boolean {
        const requested = normalizeOwner(caller.ownerLogin);
        if (isQaapHostedRuntime(process.env)) {
            return !!requested && !!entry.ownerLogin && entry.ownerLogin === requested;
        }
        if (entry.ownerLogin && requested && entry.ownerLogin !== requested) {
            return false;
        }
        return true;
    }

    protected attachOutputListener(entry: TrackedTerminal): void {
        if (entry.outputStream) {
            return;
        }
        try {
            const stream = entry.process.createOutputStream();
            if (!stream) {
                return;
            }
            entry.outputStream = stream;
            stream.on('data', (chunk: Buffer | string) => {
                const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
                if (!text) {
                    return;
                }
                entry.rawChunks += text;
                entry.rawOffset += text.length;
                this.trimBuffer(entry);
                this.notifyWaiters(entry);
            });
            stream.on('error', () => {
                // Output stream closes when PTY exits; ignore spurious stream errors.
            });
        } catch {
            // Some pseudo PTYs may not have an output stream ready.
        }
    }

    protected trimBuffer(entry: TrackedTerminal): void {
        if (entry.rawChunks.length > MAX_BUFFER_CHARS) {
            const cutIndex = entry.rawChunks.length - MAX_BUFFER_CHARS;
            const newline = entry.rawChunks.indexOf('\n', cutIndex);
            const sliceAt = newline >= 0 ? newline + 1 : cutIndex;
            const dropped = entry.rawChunks.slice(0, sliceAt);
            entry.droppedLines += (dropped.match(/\n/g)?.length ?? 0) || 1;
            entry.rawChunks = entry.rawChunks.slice(sliceAt);
        }
        const lineCount = entry.rawChunks.match(/\n/g)?.length ?? 0;
        if (lineCount > MAX_STORED_LINES) {
            const lines = entry.rawChunks.split('\n');
            const excess = lines.length - MAX_STORED_LINES;
            entry.droppedLines += excess;
            entry.rawChunks = lines.slice(excess).join('\n');
        }
    }

    protected sliceLinesSince(entry: TrackedTerminal, beforeOffset: number, raw: boolean): string[] {
        const delta = Math.max(0, entry.rawOffset - beforeOffset);
        if (delta === 0) {
            return [];
        }
        const text = delta >= entry.rawChunks.length
            ? entry.rawChunks
            : entry.rawChunks.slice(entry.rawChunks.length - delta);
        return splitOutputLines(text, raw).slice(-QAAP_TERMINAL_READ_DEFAULT_LINES);
    }

    protected writeToProcess(entry: TrackedTerminal, data: string): void {
        try {
            entry.process.write(data);
        } catch (error) {
            throw new QaapAgentTerminalError('invalid-request', `Could not write to terminal #${entry.id}: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    protected waitForOutput(entry: TrackedTerminal, startOffset: number, maxWaitMs: number, quietMs: number): Promise<void> {
        const clampedMax = Math.max(0, Math.min(maxWaitMs, QAAP_TERMINAL_WAIT_MAX_MS));
        if (clampedMax === 0 || !entry.alive) {
            return Promise.resolve();
        }
        return new Promise<void>(resolve => {
            let done = false;
            let quietTimer: ReturnType<typeof setTimeout> | undefined;
            const finish = (): void => {
                if (done) {
                    return;
                }
                done = true;
                clearTimeout(maxTimer);
                if (quietTimer) {
                    clearTimeout(quietTimer);
                }
                entry.waiters.delete(onActivity);
                resolve();
            };
            const onActivity = (): void => {
                if (!entry.alive) {
                    finish();
                    return;
                }
                if (entry.rawOffset > startOffset) {
                    if (quietTimer) {
                        clearTimeout(quietTimer);
                    }
                    quietTimer = setTimeout(finish, quietMs);
                }
            };
            const maxTimer = setTimeout(finish, clampedMax);
            entry.waiters.add(onActivity);
            if (entry.rawOffset > startOffset) {
                onActivity();
            }
        });
    }

    protected notifyWaiters(entry: TrackedTerminal): void {
        for (const waiter of Array.from(entry.waiters)) {
            waiter();
        }
    }

    protected pruneExitedEntries(): void {
        const exited = Array.from(this.terminals.values())
            .filter(entry => !entry.alive)
            .sort((a, b) => (a.exitedAt ?? 0) - (b.exitedAt ?? 0));
        while (exited.length > MAX_EXITED_ENTRIES) {
            const oldest = exited.shift();
            if (oldest) {
                this.terminals.delete(oldest.id);
            }
        }
    }

    protected safePid(entry: TrackedTerminal): number | undefined {
        if (!entry.alive) {
            return undefined;
        }
        try {
            return entry.process.pid;
        } catch {
            return undefined;
        }
    }

    protected async resolveWorkspaceCwd(workspaceCwd: string, requestedCwd: string | undefined): Promise<string> {
        const baseReal = await fs.realpath(workspaceCwd).catch(() => path.resolve(workspaceCwd));
        if (!requestedCwd || requestedCwd.trim() === '' || requestedCwd.trim() === '.') {
            return baseReal;
        }
        const trimmed = requestedCwd.trim();
        if (path.isAbsolute(trimmed)) {
            throw new QaapAgentTerminalError('invalid-request', 'cwd must be a path relative to your working directory.');
        }
        const candidate = path.resolve(baseReal, trimmed);
        let candidateReal: string;
        try {
            candidateReal = await fs.realpath(candidate);
        } catch {
            throw new QaapAgentTerminalError('invalid-request', `cwd "${trimmed}" does not exist.`);
        }
        const stat = await fs.stat(candidateReal).catch(() => undefined);
        if (!stat?.isDirectory()) {
            throw new QaapAgentTerminalError('invalid-request', `cwd "${trimmed}" is not a directory.`);
        }
        const rel = path.relative(baseReal, candidateReal);
        if (rel.startsWith('..') || path.isAbsolute(rel)) {
            throw new QaapAgentTerminalError('forbidden', 'cwd must stay inside your working directory.');
        }
        return candidateReal;
    }

    protected runAsOwner<T>(ownerLogin: string, fn: () => T): T {
        if (this.authRegistry) {
            return this.authRegistry.runWithLogin(ownerLogin, fn);
        }
        return fn();
    }
}
