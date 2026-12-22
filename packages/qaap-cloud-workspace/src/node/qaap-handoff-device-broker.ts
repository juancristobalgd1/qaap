// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { createHash } from 'crypto';
import { injectable } from '@theia/core/shared/inversify';
import { nls } from '@theia/core/lib/common/nls';
import {
    QAAP_HANDOFF_DEVICE_POLL_MAX_WAIT_SECONDS,
    QAAP_HANDOFF_DEVICE_REQUEST_TTL_MS,
    type QaapHandoffDeviceRequest,
} from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-transfer-protocol';
import {
    QAAP_REMOTE_COMMAND_LIFE_MS,
    QAAP_REMOTE_COMMAND_HOLD_MS,
    QAAP_REMOTE_COMMAND_REDELIVER_MS,
    QAAP_REMOTE_MAX_UNSETTLED,
    QAAP_REMOTE_SETTLED_ANSWER_MS,
    QAAP_REMOTE_WATCH_TTL_MS,
    type QaapRemoteCommand,
    type QaapRemoteDeviceResult,
    type QaapRemoteRefusalReason,
    type QaapRemoteWatch,
} from '@theia/qaap-adapters/lib/common/qaap-remote-control-protocol';
import { QaapHandoffError } from '@theia/qaap-shared-core/lib/node/qaap-handoff-snapshot';

interface Waiter {
    readonly login: string;
    readonly deviceId: string;
    /** The poll says it supports remote control: it also gets commands and watches. */
    readonly remote: boolean;
    readonly resolve: (poll: QaapHandoffDevicePoll) => void;
    timer: unknown;
    wakeTimer: unknown;
    detach: () => void;
}

/** What a computer's long poll is answered with. `commands` and `watch` are empty unless the poll said `remote=1`. */
export interface QaapHandoffDevicePoll {
    readonly requests: QaapHandoffDeviceRequest[];
    readonly commands: QaapRemoteCommand[];
    readonly watch: QaapRemoteWatch[];
}

export interface QaapHandoffTakeOptions {
    /** The poll said `remote=1` and remote control is on: commands and watches may be handed over. */
    readonly remote?: boolean;
    /** Ends the wait when the desktop hangs up (the waiting poll answers nothing). */
    readonly signal?: AbortSignal;
}

/** The command the control plane builds from the phone's request. The text is the phone's, never the tenant's. */
export interface QaapRemoteSubmission {
    /** The phone's `commandId`. */
    readonly id: string;
    readonly conversationId: string;
    /** The epoch the tenant authorised. */
    readonly epoch: number;
    readonly kind: 'message' | 'stop';
    readonly message?: string;
}

/** A computer's settlement of one command. */
export type QaapRemoteDeviceSettlement =
    | { readonly outcome: 'accepted' | 'stopped' }
    | { readonly outcome: 'refused'; readonly reason: QaapRemoteRefusalReason };

/**
 * What {@link QaapHandoffDeviceBroker.submit} resolves to: the computer's settlement, `undelivered` (withdrawn, the computer
 * never took it) or `unconfirmed` (taken, no answer in time).
 */
export type QaapRemoteSubmitResult = QaapRemoteDeviceSettlement | 'undelivered' | 'unconfirmed';

/** A command in flight: from `submit` until it is settled, withdrawn or expired. */
interface Pending {
    readonly key: string;
    readonly login: string;
    readonly deviceId: string;
    readonly command: QaapRemoteSubmission;
    readonly fingerprint: string;
    readonly seq: number;
    readonly expiresAt: number;
    deliveredAt: number | undefined;
    /** The hold ran out while the command was delivered, or nobody waits for it any more: a joiner is answered at once. */
    held: boolean;
    listeners: Listener[];
    holdTimer: unknown;
    lifeTimer: unknown;
}

interface Listener {
    readonly resolve: (result: QaapRemoteSubmitResult) => void;
    detach: () => void;
}

interface Answered {
    readonly fingerprint: string;
    readonly result: QaapRemoteSubmitResult;
    readonly at: number;
}

/** Settled answers kept for duplicates (a bounded map: the oldest go first). */
const ANSWERED_MAX = 5000;

/**
 * The control plane's mailbox per linked desktop (`doc/qaap-move-to-device-handoff.md`, `doc/qaap-remote-live-control.md` §2.3).
 *
 * - Requests (move to a device): the desktop is behind NAT, so it long-polls: {@link take} answers at once when something is
 *   queued, otherwise it holds the poll for up to 25 s. A request is delivered once; a lost delivery is the tenant's timeout.
 * - Commands (remote control): {@link submit} holds the phone's request until the computer settles it. A command is handed
 *   over at least once (again after 5 s without an answer), withdrawn if it was never taken within 20 s, and dropped after
 *   30 s. Duplicates of a command id are answered without running it again.
 * - Watches: the conversations the phone is looking at on that computer, for 75 s each.
 *
 * In memory only: a control-plane restart drops what was queued. Message text lives here while a command is in flight and
 * is dropped when it is settled; it is never logged or persisted.
 */
@injectable()
export class QaapHandoffDeviceBroker {

    protected readonly queues = new Map<string, QaapHandoffDeviceRequest[]>();
    protected readonly waiters = new Map<string, Waiter>();
    protected readonly pending = new Map<string, Pending>();
    protected readonly answered = new Map<string, Answered>();
    protected readonly watches = new Map<string, Map<string, { epoch: number; expiresAt: number; delivered: boolean }>>();
    protected readonly capable = new Map<string, boolean>();
    protected readonly lastSeq = new Map<string, number>();

    protected now(): number {
        return Date.now();
    }

    protected setTimer(job: () => void, ms: number): unknown {
        return setTimeout(job, ms);
    }

    protected clearTimer(timer: unknown): void {
        if (timer !== undefined) {
            clearTimeout(timer as ReturnType<typeof setTimeout>);
        }
    }

    /** Clears a timer that may never have been set. */
    protected stopTimer(timer: unknown): void {
        if (timer !== undefined) {
            this.clearTimer(timer);
        }
    }

    protected key(login: string, deviceId: string): string {
        return `${login.toLowerCase()}\u0000${deviceId}`;
    }

    protected commandKey(login: string, deviceId: string, commandId: string): string {
        return `${this.key(login, deviceId)}\u0000${commandId}`;
    }

    // -----------------------------------------------------------------------------------------------------------
    // Requests (move to a device)
    // -----------------------------------------------------------------------------------------------------------

    /** Queues requests for a device and wakes its waiting poll. */
    enqueue(login: string, deviceId: string, requests: readonly QaapHandoffDeviceRequest[]): void {
        this.purgeExpired();
        const key = this.key(login, deviceId);
        const queued = [...this.fresh(this.queues.get(key)), ...requests];
        this.queues.set(key, queued);
        const waiter = this.waiters.get(key);
        if (waiter) {
            this.finish(key, waiter);
        }
    }

    /**
     * The device's long poll: what is queued now, or what arrives within `waitSeconds` (at most 25), or nothing. A newer
     * poll of the same device answers the older one with nothing (the desktop reconnected).
     */
    take(login: string, deviceId: string, waitSeconds: number, options: QaapHandoffTakeOptions = {}): Promise<QaapHandoffDevicePoll> {
        const key = this.key(login, deviceId);
        const previous = this.waiters.get(key);
        if (previous) {
            this.finish(key, previous, true);
        }
        const remote = options.remote === true;
        const wait = Math.min(Math.max(Number.isFinite(waitSeconds) ? Math.floor(waitSeconds) : 0, 0), QAAP_HANDOFF_DEVICE_POLL_MAX_WAIT_SECONDS);
        if (this.isReady(login, deviceId, remote) || wait === 0 || options.signal?.aborted) {
            return Promise.resolve(options.signal?.aborted ? this.emptyPoll() : this.collect(login, deviceId, remote));
        }
        return new Promise(resolve => {
            const waiter: Waiter = { login, deviceId, remote, resolve, timer: undefined, wakeTimer: undefined, detach: () => undefined };
            waiter.timer = this.setTimer(() => this.finish(key, waiter), wait * 1000);
            this.armRedelivery(key, waiter);
            const signal = options.signal;
            if (signal) {
                const onAbort = (): void => this.finish(key, waiter, true);
                waiter.detach = (): void => signal.removeEventListener('abort', onAbort);
                signal.addEventListener('abort', onAbort, { once: true });
            }
            this.waiters.set(key, waiter);
        });
    }

    /** Drops what nobody collected in time, in every mailbox (a device that never polls again would keep it forever). */
    protected purgeExpired(): void {
        for (const [key, queued] of [...this.queues.entries()]) {
            const fresh = this.fresh(queued);
            if (fresh.length === 0) {
                this.queues.delete(key);
            } else if (fresh.length !== queued.length) {
                this.queues.set(key, fresh);
            }
        }
    }

    /**
     * Drops the queue, the watches, the capability and the waiting poll of a device (it was unlinked). Its commands in
     * flight are settled as `undelivered`.
     */
    forget(login: string, deviceId: string): void {
        const key = this.key(login, deviceId);
        this.queues.delete(key);
        this.watches.delete(key);
        this.capable.delete(key);
        const waiter = this.waiters.get(key);
        if (waiter) {
            this.finish(key, waiter, true);
        }
        for (const entry of this.devicePending(login, deviceId)) {
            this.finishEntry(entry, 'undelivered', false);
        }
    }

    /** Drops the queues and the waiting polls of every device of a login (all of them were unlinked). */
    forgetAll(login: string): void {
        const prefix = `${login.toLowerCase()}\u0000`;
        const devices = new Set<string>();
        for (const key of new Set([...this.queues.keys(), ...this.waiters.keys(), ...this.watches.keys(), ...this.capable.keys()])) {
            if (key.startsWith(prefix)) {
                devices.add(key.slice(prefix.length));
            }
        }
        for (const entry of [...this.pending.values()]) {
            if (entry.key.startsWith(prefix)) {
                devices.add(entry.deviceId);
            }
        }
        for (const deviceId of devices) {
            this.forget(login, deviceId);
        }
    }

    // -----------------------------------------------------------------------------------------------------------
    // Commands (remote control)
    // -----------------------------------------------------------------------------------------------------------

    /**
     * Queues a command for a device and resolves when the device settles it. The caller's `signal` ends its wait: a command
     * the device has not taken is withdrawn, one it has taken stays until it is settled or expires. A command id already in
     * flight or settled within the last five minutes answers the same way; the same id with other content is `bad_request`.
     * Refused with `busy` when the device already holds {@link QAAP_REMOTE_MAX_UNSETTLED} unsettled commands.
     */
    async submit(login: string, deviceId: string, command: QaapRemoteSubmission, signal?: AbortSignal): Promise<QaapRemoteSubmitResult> {
        const key = this.commandKey(login, deviceId, command.id);
        const fingerprint = this.fingerprint(command);
        this.pruneAnswered();
        const answer = this.answered.get(key);
        if (answer) {
            if (answer.fingerprint !== fingerprint) {
                throw this.conflict();
            }
            return answer.result;
        }
        const existing = this.pending.get(key);
        if (existing) {
            if (existing.fingerprint !== fingerprint) {
                throw this.conflict();
            }
            return existing.held ? 'unconfirmed' : this.attach(existing, signal);
        }
        if (this.devicePending(login, deviceId).length >= QAAP_REMOTE_MAX_UNSETTLED) {
            throw new QaapHandoffError('busy', nls.localize('theia/qaap/handoff/remoteBusy', 'Too many messages are waiting for this computer. Wait a few seconds.'));
        }
        const entry: Pending = {
            key, login, deviceId, command, fingerprint, seq: this.nextSeq(login, deviceId),
            expiresAt: this.now() + QAAP_REMOTE_COMMAND_LIFE_MS, deliveredAt: undefined, held: false, listeners: [],
            holdTimer: undefined, lifeTimer: undefined,
        };
        this.pending.set(key, entry);
        entry.holdTimer = this.setTimer(() => this.hold(entry), QAAP_REMOTE_COMMAND_HOLD_MS);
        entry.lifeTimer = this.setTimer(() => this.expire(entry), QAAP_REMOTE_COMMAND_LIFE_MS);
        this.wakeRemote(login, deviceId);
        return this.attach(entry, signal);
    }

    /**
     * The computer's answers to the commands it took. Only the device's own commands can be settled: the login and device come
     * from its link token. Unknown or already settled ids are ignored.
     */
    settle(login: string, deviceId: string, results: readonly QaapRemoteDeviceResult[]): void {
        for (const result of results) {
            const entry = this.pending.get(this.commandKey(login, deviceId, result.id));
            if (entry) {
                const settlement: QaapRemoteDeviceSettlement = result.outcome === 'refused'
                    ? { outcome: 'refused', reason: result.reason ?? 'failed' }
                    : { outcome: result.outcome };
                this.finishEntry(entry, settlement, true);
            }
        }
    }

    /** Whether the device's last poll said it supports remote control (false when it has not said so). */
    isCapable(login: string, deviceId: string): boolean {
        return this.capable.get(this.key(login, deviceId)) === true;
    }

    /** Records whether the device's poll supports remote control. */
    setCapable(login: string, deviceId: string, capable: boolean): void {
        this.capable.set(this.key(login, deviceId), capable);
    }

    /** The capability as the device's last poll reported it; `undefined` when it has never said. */
    capability(login: string, deviceId: string): boolean | undefined {
        return this.capable.get(this.key(login, deviceId));
    }

    /**
     * The phone is looking at a conversation of this device. Only a conversation that was not watched (or has a new epoch)
     * wakes the waiting poll, or ends the next one at once when none is waiting now; a renewal rides on the next answer.
     */
    setWatch(login: string, deviceId: string, watch: { readonly conversationId: string; readonly epoch: number }): void {
        const key = this.key(login, deviceId);
        const now = this.now();
        let map = this.watches.get(key);
        if (!map) {
            map = new Map();
            this.watches.set(key, map);
        }
        const current = map.get(watch.conversationId);
        const alreadyWatched = current !== undefined && current.expiresAt > now && current.epoch === watch.epoch;
        map.set(watch.conversationId, { epoch: watch.epoch, expiresAt: now + QAAP_REMOTE_WATCH_TTL_MS, delivered: alreadyWatched && current.delivered });
        if (!alreadyWatched) {
            const waiter = this.waiters.get(key);
            if (waiter?.remote) {
                this.finish(key, waiter);
            }
        }
    }

    /**
     * Shutdown: every waiting poll answers nothing, every command in flight is answered (`undelivered` if the device never took
     * it, `unconfirmed` otherwise), and every timer is cleared.
     */
    stop(): void {
        for (const [key, waiter] of [...this.waiters.entries()]) {
            this.finish(key, waiter, true);
        }
        for (const entry of [...this.pending.values()]) {
            this.finishEntry(entry, entry.deliveredAt === undefined ? 'undelivered' : 'unconfirmed', false);
        }
        this.answered.clear();
        this.watches.clear();
    }

    // -----------------------------------------------------------------------------------------------------------
    // Internals
    // -----------------------------------------------------------------------------------------------------------

    protected emptyPoll(): QaapHandoffDevicePoll {
        return { requests: [], commands: [], watch: [] };
    }

    /** What a poll is answered with now. Requests are taken off the queue; commands are marked delivered. */
    protected collect(login: string, deviceId: string, remote: boolean): QaapHandoffDevicePoll {
        const requests = this.drain(this.key(login, deviceId));
        if (!remote) {
            return { requests, commands: [], watch: [] };
        }
        return { requests, commands: this.takeDueCommands(login, deviceId), watch: this.activeWatches(login, deviceId) };
    }

    protected isReady(login: string, deviceId: string, remote: boolean): boolean {
        return this.fresh(this.queues.get(this.key(login, deviceId))).length > 0 || (remote && (this.dueEntries(login, deviceId).length > 0 || this.hasNewWatch(login, deviceId)));
    }

    /** A watch the computer has not been told about yet (it started between two polls). */
    protected hasNewWatch(login: string, deviceId: string): boolean {
        const now = this.now();
        return [...this.watches.get(this.key(login, deviceId))?.values() ?? []].some(watch => !watch.delivered && watch.expiresAt > now);
    }

    /** Commands a poll must hand over now: never taken, or taken more than 5 s ago without an answer. In `seq` order. */
    protected dueEntries(login: string, deviceId: string): Pending[] {
        const now = this.now();
        return this.devicePending(login, deviceId)
            .filter(entry => entry.expiresAt > now && (entry.deliveredAt === undefined || now - entry.deliveredAt >= QAAP_REMOTE_COMMAND_REDELIVER_MS))
            .sort((left, right) => left.seq - right.seq);
    }

    protected takeDueCommands(login: string, deviceId: string): QaapRemoteCommand[] {
        const now = this.now();
        return this.dueEntries(login, deviceId).map(entry => {
            entry.deliveredAt = now;
            const { command } = entry;
            return {
                id: command.id,
                seq: entry.seq,
                conversationId: command.conversationId,
                epoch: command.epoch,
                kind: command.kind,
                ...(command.message !== undefined ? { message: command.message } : {}),
                expiresInMs: entry.expiresAt - now,
            };
        });
    }

    protected activeWatches(login: string, deviceId: string): QaapRemoteWatch[] {
        const key = this.key(login, deviceId);
        const map = this.watches.get(key);
        if (!map) {
            return [];
        }
        const now = this.now();
        const active: QaapRemoteWatch[] = [];
        for (const [conversationId, watch] of [...map.entries()]) {
            if (watch.expiresAt <= now) {
                map.delete(conversationId);
            } else {
                watch.delivered = true;
                active.push({ conversationId, epoch: watch.epoch, ttlMs: watch.expiresAt - now });
            }
        }
        if (map.size === 0) {
            this.watches.delete(key);
        }
        return active;
    }

    protected devicePending(login: string, deviceId: string): Pending[] {
        const key = this.key(login, deviceId);
        return [...this.pending.values()].filter(entry => entry.key.startsWith(`${key}\u0000`));
    }

    protected nextSeq(login: string, deviceId: string): number {
        const key = this.key(login, deviceId);
        const seq = Math.max(this.now(), (this.lastSeq.get(key) ?? 0) + 1);
        this.lastSeq.set(key, seq);
        return seq;
    }

    /** Adds a caller to a command: it is resolved when the command is settled, withdrawn or held; hanging up leaves it (see {@link leave}). */
    protected attach(entry: Pending, signal: AbortSignal | undefined): Promise<QaapRemoteSubmitResult> {
        return new Promise<QaapRemoteSubmitResult>(resolve => {
            const listener: Listener = { resolve, detach: (): void => undefined };
            const onAbort = (): void => this.leave(entry, listener);
            listener.detach = (): void => signal?.removeEventListener('abort', onAbort);
            entry.listeners.push(listener);
            if (signal?.aborted) {
                onAbort();
            } else {
                signal?.addEventListener('abort', onAbort, { once: true });
            }
        });
    }

    /** A caller went away: a command nobody waits for and the device never took is withdrawn; a taken one stays. */
    protected leave(entry: Pending, listener: Listener): void {
        listener.detach();
        entry.listeners = entry.listeners.filter(item => item !== listener);
        if (entry.listeners.length > 0 || this.pending.get(entry.key) !== entry) {
            return;
        }
        if (entry.deliveredAt === undefined) {
            this.finishEntry(entry, 'undelivered', false);
        } else {
            this.stopTimer(entry.holdTimer);
            entry.holdTimer = undefined;
            entry.held = true;
        }
    }

    /** The hold ran out: a command never taken is withdrawn, a taken one is answered `unconfirmed` and stays until it expires. */
    protected hold(entry: Pending): void {
        entry.holdTimer = undefined;
        if (this.pending.get(entry.key) !== entry) {
            return;
        }
        if (entry.deliveredAt === undefined) {
            this.finishEntry(entry, 'undelivered', false);
            return;
        }
        entry.held = true;
        this.resolveListeners(entry, 'unconfirmed');
    }

    protected expire(entry: Pending): void {
        entry.lifeTimer = undefined;
        if (entry.deliveredAt === undefined) {
            this.finishEntry(entry, 'undelivered', false);
        } else {
            this.finishEntry(entry, 'unconfirmed', true);
        }
    }

    protected finishEntry(entry: Pending, result: QaapRemoteSubmitResult, remember: boolean): void {
        if (this.pending.get(entry.key) !== entry) {
            return;
        }
        this.pending.delete(entry.key);
        this.stopTimer(entry.holdTimer);
        this.stopTimer(entry.lifeTimer);
        entry.holdTimer = undefined;
        entry.lifeTimer = undefined;
        this.resolveListeners(entry, result);
        if (remember) {
            this.remember(entry.key, entry.fingerprint, result);
        }
    }

    protected resolveListeners(entry: Pending, result: QaapRemoteSubmitResult): void {
        const listeners = entry.listeners;
        entry.listeners = [];
        for (const listener of listeners) {
            listener.detach();
            listener.resolve(result);
        }
    }

    protected remember(key: string, fingerprint: string, result: QaapRemoteSubmitResult): void {
        this.answered.delete(key);
        this.answered.set(key, { fingerprint, result, at: this.now() });
        this.pruneAnswered();
    }

    protected pruneAnswered(): void {
        const now = this.now();
        for (const [key, answer] of [...this.answered.entries()]) {
            if (now - answer.at >= QAAP_REMOTE_SETTLED_ANSWER_MS) {
                this.answered.delete(key);
            }
        }
        for (const key of [...this.answered.keys()]) {
            if (this.answered.size <= ANSWERED_MAX) {
                break;
            }
            this.answered.delete(key);
        }
    }

    protected fingerprint(command: QaapRemoteSubmission): string {
        return createHash('sha256').update(JSON.stringify([command.conversationId, command.kind, command.message ?? ''])).digest('hex');
    }

    protected conflict(): QaapHandoffError {
        return new QaapHandoffError('bad_request', nls.localize('theia/qaap/handoff/remoteIdConflict', 'That message was already sent with other content.'));
    }

    /** A poll that waits while commands are delivered wakes when the first of them is due for redelivery. */
    protected armRedelivery(key: string, waiter: Waiter): void {
        if (!waiter.remote) {
            return;
        }
        const entries = this.devicePending(waiter.login, waiter.deviceId).filter(entry => entry.deliveredAt !== undefined);
        if (entries.length === 0) {
            return;
        }
        const due = Math.min(...entries.map(entry => (entry.deliveredAt ?? 0) + QAAP_REMOTE_COMMAND_REDELIVER_MS));
        waiter.wakeTimer = this.setTimer(() => this.wakeIfDue(key, waiter), Math.max(0, due - this.now()));
    }

    protected wakeIfDue(key: string, waiter: Waiter): void {
        waiter.wakeTimer = undefined;
        if (this.waiters.get(key) !== waiter) {
            return;
        }
        if (this.dueEntries(waiter.login, waiter.deviceId).length > 0) {
            this.finish(key, waiter);
        } else {
            this.armRedelivery(key, waiter);
        }
    }

    protected wakeRemote(login: string, deviceId: string): void {
        const key = this.key(login, deviceId);
        const waiter = this.waiters.get(key);
        if (waiter?.remote) {
            this.finish(key, waiter);
        }
    }

    protected finish(key: string, waiter: Waiter, empty = false): void {
        if (this.waiters.get(key) !== waiter) {
            return;
        }
        this.waiters.delete(key);
        this.stopTimer(waiter.timer);
        this.stopTimer(waiter.wakeTimer);
        waiter.wakeTimer = undefined;
        waiter.detach();
        waiter.resolve(empty ? this.emptyPoll() : this.collect(waiter.login, waiter.deviceId, waiter.remote));
    }

    /** Takes the requests queued for a device (fresh ones only); the queue is emptied. */
    protected drain(key: string): QaapHandoffDeviceRequest[] {
        const ready = this.fresh(this.queues.get(key));
        this.queues.delete(key);
        return ready;
    }

    protected fresh(requests: readonly QaapHandoffDeviceRequest[] | undefined): QaapHandoffDeviceRequest[] {
        const now = this.now();
        return (requests ?? []).filter(request => now - request.requestedAt < QAAP_HANDOFF_DEVICE_REQUEST_TTL_MS);
    }
}
