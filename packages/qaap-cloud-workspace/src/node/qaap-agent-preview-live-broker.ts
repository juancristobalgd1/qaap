// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as crypto from 'crypto';
import { injectable } from '@theia/core/shared/inversify';
import type { Request, Response } from '@theia/core/shared/express';
import { BackendApplicationContribution } from '@theia/core/lib/node';
import type {
    QaapAgentPreviewLiveCommandEvent,
    QaapAgentPreviewLiveEnsureOpenEvent,
    QaapAgentPreviewLiveEvent,
    QaapAgentPreviewLiveResultPayload,
    QaapAgentPreviewLiveTerminalOpenEvent,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-preview-protocol';
import type { QaapAgentOfficeLiveCommandEvent } from '@theia/qaap-shared-core/lib/common/qaap-agent-office-protocol';
import { canonicalQaapTenantLogin } from './qaap-tenant-runtime-store';

const MAX_CLIENTS_PER_OWNER = 16;
const HEARTBEAT_INTERVAL_MS = 25_000;
const DEFAULT_COMMAND_TIMEOUT_MS = 18_000;

/** Any command the broker relays to a client: the preview browser commands and the office viewer commands. */
export type QaapAgentLiveCommandEvent = QaapAgentPreviewLiveCommandEvent | QaapAgentOfficeLiveCommandEvent;

/** A command as the caller states it: the broker adds `requestId` and `timestamp` (distributes over the union). */
type QaapAgentLiveCommandInput<T extends QaapAgentLiveCommandEvent> = T extends unknown ? Omit<T, 'requestId' | 'timestamp'> : never;

interface LiveStreamClient {
    readonly id: string;
    readonly ownerKey: string;
    readonly res: Response;
    readonly heartbeat: ReturnType<typeof setInterval>;
    closed: boolean;
}

interface PendingLiveCommand {
    readonly requestId: string;
    readonly ownerKey: string;
    readonly payload: QaapAgentLiveCommandEvent;
    /** Whether a timeout tells the running client to stop. */
    readonly cancelOnTimeout: boolean;
    /** Ordered remaining candidate clients to try sequentially (only ONE client executes a command at a time). */
    readonly queue: LiveStreamClient[];
    activeClient?: LiveStreamClient;
    readonly timer: ReturnType<typeof setTimeout>;
    readonly resolve: (outcome: QaapAgentPreviewLiveCommandOutcome | undefined) => void;
}

export type QaapAgentPreviewLiveCommandOutcome =
    | { readonly ok: true; readonly result: unknown }
    | { readonly ok: false; readonly error: string };

/**
 * Coordinates real-time agent browser control between backend preview tools (`QaapAgentPreviewService`)
 * and the user's open Work Hub integrated Browser (`WebContentsView` on Desktop, `<iframe>` on Web).
 *
 * - Streams `ensure-open` notifications so the right-side Browser panel opens automatically as soon as
 *   an agent starts or interacts with a preview.
 * - Relays interactive browser commands (`snapshot`, `navigate`, `interact`, `evaluate`, `console`) to
 *   the user's live Browser view so every click, form fill, scroll and navigation happens visibly in real time.
 * - Falls back cleanly and immediately (`undefined`) whenever no live browser client is connected or
 *   all connected clients decline (`handled: false`), letting `QaapPreviewPageInspector` (Playwright) take over.
 */
@injectable()
export class QaapAgentPreviewLiveBroker implements BackendApplicationContribution {

    protected readonly clientsByOwner = new Map<string, Set<LiveStreamClient>>();
    protected readonly pending = new Map<string, PendingLiveCommand>();

    onStop(): void {
        this.dispose();
    }

    dispose(): void {
        for (const pending of [...this.pending.values()]) {
            this.settlePending(pending, this.uncertainCommandOutcome(pending));
            this.cancelActive(pending);
        }
        for (const set of [...this.clientsByOwner.values()]) {
            for (const client of [...set]) {
                this.closeClient(client);
            }
        }
        this.clientsByOwner.clear();
    }

    hasClients(ownerLogin: string): boolean {
        const set = this.clientsByOwner.get(canonicalQaapTenantLogin(ownerLogin));
        return Boolean(set && set.size > 0);
    }

    attachStream(ownerLogin: string, req: Request, res: Response): void {
        const ownerKey = canonicalQaapTenantLogin(ownerLogin);
        let set = this.clientsByOwner.get(ownerKey);
        if (!set) {
            set = new Set();
            this.clientsByOwner.set(ownerKey, set);
        }
        while (set.size >= MAX_CLIENTS_PER_OWNER) {
            const oldest = set.values().next().value;
            if (!oldest) {
                break;
            }
            this.closeClient(oldest);
        }

        res.status(200);
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        res.flushHeaders?.();
        res.write('event: ready\ndata: {}\n\n');

        const client: LiveStreamClient = {
            id: crypto.randomUUID(),
            ownerKey,
            res,
            heartbeat: setInterval(() => {
                if (client.closed) {
                    return;
                }
                try {
                    client.res.write('event: heartbeat\ndata: {}\n\n');
                } catch {
                    this.closeClient(client);
                }
            }, HEARTBEAT_INTERVAL_MS),
            closed: false,
        };
        client.heartbeat.unref?.();
        set.add(client);

        const cleanup = (): void => this.closeClient(client);
        req.on('close', cleanup);
        res.on('close', cleanup);
        res.on('error', cleanup);
    }

    notifyEnsureOpen(ownerLogin: string, event: Omit<QaapAgentPreviewLiveEnsureOpenEvent, 'kind' | 'timestamp'>): number {
        const payload: QaapAgentPreviewLiveEnsureOpenEvent = {
            kind: 'ensure-open',
            ...event,
            timestamp: Date.now(),
        };
        return this.broadcast(canonicalQaapTenantLogin(ownerLogin), payload);
    }

    notifyTerminalOpen(ownerLogin: string, event: Omit<QaapAgentPreviewLiveTerminalOpenEvent, 'kind' | 'timestamp'>): number {
        const payload: QaapAgentPreviewLiveTerminalOpenEvent = {
            kind: 'terminal-open',
            ...event,
            timestamp: Date.now(),
        };
        return this.broadcast(canonicalQaapTenantLogin(ownerLogin), payload);
    }

    /** Browser command of the user's integrated preview (`command` kind). */
    dispatchCommand(
        ownerLogin: string,
        command: Omit<QaapAgentPreviewLiveCommandEvent, 'kind' | 'requestId' | 'timestamp'>,
        timeoutMs: number = DEFAULT_COMMAND_TIMEOUT_MS,
        signal?: AbortSignal,
    ): Promise<QaapAgentPreviewLiveCommandOutcome | undefined> {
        return this.dispatchLiveCommand(ownerLogin, { ...command, kind: 'command' }, timeoutMs, command.operation === 'flow' || !!signal, signal);
    }

    /**
     * Office viewer command (`office-command` kind). On timeout the running client gets a `cancel` frame, so it stops
     * instead of finishing a command nobody waits for any more.
     */
    dispatchOfficeCommand(
        ownerLogin: string,
        command: Omit<QaapAgentOfficeLiveCommandEvent, 'kind' | 'requestId' | 'timestamp'>,
        timeoutMs: number = DEFAULT_COMMAND_TIMEOUT_MS,
    ): Promise<QaapAgentPreviewLiveCommandOutcome | undefined> {
        return this.dispatchLiveCommand(ownerLogin, { ...command, kind: 'office-command' }, timeoutMs, true);
    }

    /**
     * Sends one command to ONE connected client of `ownerLogin` (newest first; the next one only when the previous
     * declines with `handled: false`) and resolves with its outcome, or `undefined` when nobody handles it or the
     * timeout passes.
     */
    protected dispatchLiveCommand(
        ownerLogin: string,
        command: QaapAgentLiveCommandInput<QaapAgentLiveCommandEvent>,
        timeoutMs: number,
        cancelOnTimeout: boolean,
        signal?: AbortSignal,
    ): Promise<QaapAgentPreviewLiveCommandOutcome | undefined> {
        if (signal?.aborted) {
            return Promise.resolve({ ok: false, error: 'Preview command cancelled.' });
        }
        const ownerKey = canonicalQaapTenantLogin(ownerLogin);
        const set = this.clientsByOwner.get(ownerKey);
        if (!set || set.size === 0) {
            return Promise.resolve(undefined);
        }
        // Prefer the most recently connected client first, and dispatch sequentially to ONE client
        // at a time so two open windows on the same conversation never execute duplicate clicks.
        const candidates = [...set].filter(client => !client.closed).reverse();
        if (candidates.length === 0) {
            return Promise.resolve(undefined);
        }
        const requestId = crypto.randomUUID();
        const payload = {
            requestId,
            ...command,
            timestamp: Date.now(),
        } as QaapAgentLiveCommandEvent;
        return new Promise<QaapAgentPreviewLiveCommandOutcome | undefined>(resolve => {
            const entry: PendingLiveCommand = {
                requestId,
                ownerKey,
                payload,
                cancelOnTimeout,
                queue: candidates,
                timer: setTimeout(() => {
                    const outcome = this.uncertainCommandOutcome(entry);
                    this.settlePending(entry, outcome);
                    if (entry.cancelOnTimeout) {
                        this.cancelActive(entry);
                    }
                }, Math.max(1000, timeoutMs)),
                resolve: outcome => {
                    signal?.removeEventListener('abort', abort);
                    resolve(outcome);
                },
            };
            const abort = (): void => {
                // Remove first: a broken SSE write must not redispatch to another tab.
                this.settlePending(entry, { ok: false, error: 'Preview command cancelled.' });
                this.cancelActive(entry);
            };
            signal?.addEventListener('abort', abort, { once: true });
            entry.timer.unref?.();
            this.pending.set(requestId, entry);
            this.dispatchToNextClient(entry);
        });
    }

    submitResult(ownerLogin: string, payload: QaapAgentPreviewLiveResultPayload): boolean {
        const ownerKey = canonicalQaapTenantLogin(ownerLogin);
        const entry = this.pending.get(payload.requestId);
        if (!entry || entry.ownerKey !== ownerKey) {
            return false;
        }
        if (!payload.handled) {
            entry.activeClient = undefined;
            this.dispatchToNextClient(entry);
            return true;
        }
        if (payload.ok) {
            this.settlePending(entry, { ok: true, result: payload.result });
        } else {
            this.settlePending(entry, {
                ok: false,
                error: typeof payload.error === 'string' && payload.error.trim()
                    ? payload.error.trim()
                    : 'The live integrated browser could not complete the action.',
            });
        }
        return true;
    }

    protected dispatchToNextClient(entry: PendingLiveCommand): void {
        if (this.pending.get(entry.requestId) !== entry) {
            return;
        }
        const frame = `event: preview-live\ndata: ${JSON.stringify(entry.payload)}\n\n`;
        while (entry.queue.length > 0) {
            const next = entry.queue.shift()!;
            if (next.closed) {
                continue;
            }
            try {
                next.res.write(frame);
                entry.activeClient = next;
                return;
            } catch {
                this.closeClient(next);
            }
        }
        this.settlePending(entry, undefined);
    }

    protected broadcast(ownerKey: string, event: QaapAgentPreviewLiveEvent): number {
        const set = this.clientsByOwner.get(ownerKey);
        if (!set || set.size === 0) {
            return 0;
        }
        const frame = `event: preview-live\ndata: ${JSON.stringify(event)}\n\n`;
        let delivered = 0;
        for (const client of [...set]) {
            if (client.closed) {
                set.delete(client);
                continue;
            }
            try {
                client.res.write(frame);
                delivered += 1;
            } catch {
                this.closeClient(client);
            }
        }
        if (set.size === 0) {
            this.clientsByOwner.delete(ownerKey);
        }
        return delivered;
    }

    /** Tells the client that is running `entry` to stop, when the command asked for it. Best effort. */
    protected cancelActive(entry: PendingLiveCommand): void {
        const client = entry.activeClient;
        if (!client || client.closed) {
            return;
        }
        const cancel: QaapAgentPreviewLiveEvent = { kind: 'cancel', requestId: entry.requestId, timestamp: Date.now() };
        try {
            client.res.write(`event: preview-live\ndata: ${JSON.stringify(cancel)}\n\n`);
        } catch {
            this.closeClient(client);
        }
    }

    protected settlePending(entry: PendingLiveCommand, outcome: QaapAgentPreviewLiveCommandOutcome | undefined): void {
        if (this.pending.get(entry.requestId) !== entry) {
            return;
        }
        this.pending.delete(entry.requestId);
        clearTimeout(entry.timer);
        entry.resolve(outcome);
    }

    // A dispatched flow can already have mutated the page. Only an explicit decline is safe to replay.
    protected uncertainCommandOutcome(entry: PendingLiveCommand): QaapAgentPreviewLiveCommandOutcome | undefined {
        if (entry.activeClient && entry.payload.kind === 'command' && entry.payload.operation === 'flow') {
            return { ok: false, error: 'Preview flow lost contact with the browser. Check the page before retrying. Some steps may have run.' };
        }
        if (entry.activeClient && entry.cancelOnTimeout && entry.payload.kind === 'command'
            && ['interact', 'evaluate', 'navigate'].includes(entry.payload.operation)) {
            return { ok: false, error: 'Preview command interrupted. Check the page before retrying.' };
        }
        return undefined;
    }

    protected closeClient(client: LiveStreamClient): void {
        if (client.closed) {
            return;
        }
        client.closed = true;
        clearInterval(client.heartbeat);
        const set = this.clientsByOwner.get(client.ownerKey);
        if (set) {
            set.delete(client);
            if (set.size === 0) {
                this.clientsByOwner.delete(client.ownerKey);
            }
        }
        for (const entry of [...this.pending.values()]) {
            if (entry.ownerKey === client.ownerKey && entry.activeClient === client) {
                const uncertain = this.uncertainCommandOutcome(entry);
                if (uncertain) {
                    this.settlePending(entry, uncertain);
                    continue;
                }
                entry.activeClient = undefined;
                this.dispatchToNextClient(entry);
            }
        }
        try {
            if (!client.res.writableEnded) {
                client.res.end();
            }
        } catch {
            // Connection already closed.
        }
    }
}
