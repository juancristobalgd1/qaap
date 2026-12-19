// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { randomBytes } from 'crypto';
import { injectable } from '@theia/core/shared/inversify';
import {
    QAAP_SECRET_MAX_PENDING_PER_TASK,
    QAAP_SECRET_REF_PATTERN,
    QAAP_SECRET_REF_TTL_MS,
    type QaapSecretNormalizedField,
    type QaapSecretRequestSpec,
    validateQaapSecretValues,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-secret-protocol';
import { canonicalQaapTenantLogin } from './qaap-tenant-runtime-store';

/**
 * Who parked a secret request: the agent task that asked, its owner and the conversation it runs in. A delegated helper
 * (child task) also names the conversation of the parent that asked for it, so the parent shows the card too.
 */
export interface QaapSecretRequestCaller {
    readonly taskId: string;
    readonly ownerLogin: string;
    readonly conversationId: string;
    /** Set when the caller is a delegated helper: the conversation of the parent that asked for it (shows the card there). */
    readonly parentConversationId?: string;
    /**
     * Set when the caller is a delegated helper whose parent task was started by a person: the parent task. Its
     * pending requests count against the same limit, and they end when that parent task is released.
     */
    readonly attendedViaTaskId?: string;
    /** Server-side labels of a helper's card (its conversation title, agent id and worktree branch). Never from a body. */
    readonly requester?: QaapSecretRequester;
}

/** Who a delegated helper is, as the card shows it. Filled by the endpoint from the helper's conversation, never by the agent. */
export interface QaapSecretRequester {
    readonly title?: string;
    readonly agent?: string;
    readonly branch?: string;
}

/** Outcome of a parked secret request: the refs of the submitted values, or why it ended without them. */
export type QaapSecretRequestOutcome =
    | { readonly ok: true; readonly refs: Record<string, string> }
    | { readonly ok: false; readonly code: 'too-many' | 'cancelled' | 'expired' | 'aborted' };

/** Answer of {@link QaapAgentSecretService.start}: the request is parked, or no more may be parked for the task. */
export type QaapSecretStartResult =
    | { readonly ok: true; readonly requestId: string; readonly expiresAt: number }
    | { readonly ok: false; readonly code: 'too-many' };

/**
 * Answer of {@link QaapAgentSecretService.wait}. `pending`: still waiting for the user (nothing delivered). A delivered
 * outcome is returned once; `used-or-expired`: unknown, belongs to another task or owner, or already delivered.
 */
export type QaapSecretWaitResult =
    | { readonly ok: true; readonly refs: Record<string, string>; readonly single: boolean }
    | { readonly ok: false; readonly code: 'pending' | 'cancelled' | 'expired' | 'aborted' | 'used-or-expired' };

/** How a request was parked: by the MCP tool (`request`) or by the CLI (`start`, shown with a command badge). */
export type QaapSecretRequestOrigin = 'mcp' | 'cli';

/** Card metadata of a pending request. Never carries a value. */
export interface QaapSecretPendingSummary {
    readonly id: string;
    readonly label: string;
    readonly reason: string;
    readonly fields: readonly QaapSecretNormalizedField[];
    readonly createdAt: number;
    readonly expiresAt: number;
    readonly origin: QaapSecretRequestOrigin;
    readonly requester?: QaapSecretRequester;
    /** True when a delegated helper asked (its card is framed as a helper's), even when its title is empty. */
    readonly fromHelper?: boolean;
}

/** A pending helper request (its parent conversation is known), for listing its card in the parent's transcript. */
export interface QaapSecretPendingHelperEntry {
    readonly taskId: string;
    readonly conversationId: string;
    readonly parentConversationId: string;
    readonly summary: QaapSecretPendingSummary;
}

/** Caps a helper's label (its conversation title) to one short line of text: no control characters, collapsed spaces. */
export const QAAP_SECRET_REQUESTER_LABEL_MAX = 60;

/** Whether two normalized field lists ask for the same things, in the same order (names, labels, masking, placeholders). */
function sameSecretFields(left: readonly QaapSecretNormalizedField[], right: readonly QaapSecretNormalizedField[]): boolean {
    return left.length === right.length && left.every((field, index) => {
        const other = right[index];
        return field.name === other.name && field.label === other.label && field.secret === other.secret && field.placeholder === other.placeholder;
    });
}

interface PendingRequest extends QaapSecretPendingSummary {
    readonly taskId: string;
    readonly ownerLogin: string;
    readonly conversationId: string;
    readonly parentConversationId: string | undefined;
    readonly attendedViaTaskId: string | undefined;
    readonly single: boolean;
    readonly signal: AbortSignal | undefined;
    /** Set for an HTTP-parked request (`request`); undefined for a `start`-parked one, whose outcome is kept in a slot. */
    readonly resolve: ((outcome: QaapSecretRequestOutcome) => void) | undefined;
    readonly timer: ReturnType<typeof setTimeout>;
    readonly onAbort: (() => void) | undefined;
}

/** The undelivered outcome of a `start`-parked request, kept until a `wait` takes it or the ref TTL passes. */
interface OutcomeSlot {
    readonly taskId: string;
    readonly ownerLogin: string;
    readonly attendedViaTaskId: string | undefined;
    readonly single: boolean;
    readonly outcome: QaapSecretRequestOutcome;
    readonly timer: ReturnType<typeof setTimeout>;
}

interface StoredValue {
    readonly taskId: string;
    readonly ownerLogin: string;
    readonly value: Buffer;
    readonly expiresAt: number;
}

/**
 * Holds private secret requests (`request_secret`) and the values the user submits for them. Everything lives in
 * memory only: nothing is persisted, logged or sent over SSE. A value leaves this service only through
 * {@link QaapAgentSecretService.consume}, which deletes it, so a ref works once. A backend restart drops both pending
 * requests and unused refs.
 *
 * Two ways to park a request share one pending map, one card, the same limits and the same TTL: `request` (the HTTP
 * call waits for the outcome, MCP path) and `start` + `wait` (the call returns at once and the outcome is collected
 * later, CLI path).
 */
@injectable()
export class QaapAgentSecretService {

    protected readonly pending = new Map<string, PendingRequest>();
    /** Outcomes of `start`-parked requests that nobody has taken yet. */
    protected readonly slots = new Map<string, OutcomeSlot>();
    /** Wakes the `wait` calls blocked on a request id. */
    protected readonly waiters = new Map<string, Set<() => void>>();
    protected readonly refs = new Map<string, StoredValue>();
    protected pendingListener: ((conversationIds: readonly string[]) => void) | undefined;

    /**
     * Parks a request until the user submits it, cancels it, it expires, the signal aborts or the task is released.
     * Resolves with the refs (one per field, by field name) or with the reason it ended.
     */
    async request(caller: QaapSecretRequestCaller, spec: QaapSecretRequestSpec, signal: AbortSignal): Promise<QaapSecretRequestOutcome> {
        this.sweep();
        if (this.pendingCount(this.treeOf(caller)) >= QAAP_SECRET_MAX_PENDING_PER_TASK) {
            return { ok: false, code: 'too-many' };
        }
        if (signal.aborted) {
            return { ok: false, code: 'aborted' };
        }
        return new Promise<QaapSecretRequestOutcome>(resolve => {
            this.park(caller, spec, 'mcp', signal, resolve);
        });
    }

    /**
     * Parks a request without holding a caller: the answer is the request id, and its outcome is collected with
     * {@link wait}. Same card, limits and TTL as {@link request}. A second start with the same label while the first
     * is still pending returns the first request's id (a harness that retries does not stack cards).
     */
    start(caller: QaapSecretRequestCaller, spec: QaapSecretRequestSpec): QaapSecretStartResult {
        this.sweep();
        // Only a CLI-origin request with the same label AND the same fields is a retry; anything else stacks its own card.
        const existing = [...this.pending.values()].find(entry => entry.taskId === caller.taskId
            && entry.origin === 'cli'
            && entry.label === spec.label
            && sameSecretFields(entry.fields, spec.fields));
        if (existing) {
            return { ok: true, requestId: existing.id, expiresAt: existing.expiresAt };
        }
        if (this.pendingCount(this.treeOf(caller)) >= QAAP_SECRET_MAX_PENDING_PER_TASK) {
            return { ok: false, code: 'too-many' };
        }
        const { id, expiresAt } = this.park(caller, spec, 'cli', undefined, undefined);
        return { ok: true, requestId: id, expiresAt };
    }

    /**
     * Waits up to `waitMs` for the outcome of a `start`-parked request. Resolves at once when the outcome is known. A
     * delivered outcome is forgotten by the call that returns it. The request must belong to `taskId` and `ownerLogin`;
     * otherwise the answer is `used-or-expired`. A `signal` abort only stops this call: the request stays parked.
     */
    async wait(taskId: string, ownerLogin: string, requestId: string, waitMs: number, signal?: AbortSignal): Promise<QaapSecretWaitResult> {
        this.sweep();
        const owner = canonicalQaapTenantLogin(ownerLogin);
        const known = this.slots.get(requestId) ?? this.pending.get(requestId);
        if (!known || known.taskId !== taskId || known.ownerLogin !== owner) {
            return { ok: false, code: 'used-or-expired' };
        }
        if (this.pending.has(requestId)) {
            await this.untilWoken(requestId, waitMs, signal);
            if (this.pending.has(requestId)) {
                return { ok: false, code: 'pending' };
            }
        }
        const slot = this.slots.get(requestId);
        if (!slot || slot.taskId !== taskId || slot.ownerLogin !== owner) {
            return { ok: false, code: 'used-or-expired' };
        }
        this.slots.delete(requestId);
        clearTimeout(slot.timer);
        if (!slot.outcome.ok) {
            // `too-many` is answered by start() only and never stored in a slot.
            return { ok: false, code: slot.outcome.code === 'too-many' ? 'used-or-expired' : slot.outcome.code };
        }
        return { ok: true, refs: slot.outcome.refs, single: slot.single };
    }

    /** The pending requests of a task, metadata only. */
    listPending(taskId: string): QaapSecretPendingSummary[] {
        this.sweep();
        return [...this.pending.values()]
            .filter(entry => entry.taskId === taskId)
            .map(entry => this.summaryOf(entry));
    }

    /**
     * The pending requests of delegated helpers (those with a known parent conversation), metadata only. Lets the approval
     * listing find the helper cards without walking every conversation.
     */
    listPendingHelperEntries(): QaapSecretPendingHelperEntry[] {
        this.sweep();
        const entries: QaapSecretPendingHelperEntry[] = [];
        for (const entry of this.pending.values()) {
            if (entry.parentConversationId !== undefined) {
                entries.push({
                    taskId: entry.taskId,
                    conversationId: entry.conversationId,
                    parentConversationId: entry.parentConversationId,
                    summary: this.summaryOf(entry),
                });
            }
        }
        return entries;
    }

    /** The card metadata of a pending request: never a value. */
    protected summaryOf(entry: PendingRequest): QaapSecretPendingSummary {
        return {
            id: entry.id,
            label: entry.label,
            reason: entry.reason,
            fields: [...entry.fields],
            createdAt: entry.createdAt,
            expiresAt: entry.expiresAt,
            origin: entry.origin,
            ...(entry.requester ? { requester: entry.requester } : {}),
            ...(entry.fromHelper ? { fromHelper: true } : {}),
        };
    }

    /**
     * Whether a request is pending for `conversationId`: its own, or one of a delegated helper whose parent it is.
     * Transient: derived from memory only, so nothing is pending after a restart.
     */
    hasPendingForConversation(conversationId: string): boolean {
        for (const entry of this.pending.values()) {
            if (entry.conversationId === conversationId || entry.parentConversationId === conversationId) {
                return true;
            }
        }
        return false;
    }

    /**
     * Registers the callback told, with the affected conversation ids (the requester and its parent), whenever a request
     * is parked or ends. One listener; a later call replaces it. Its errors are ignored: they never break the request.
     */
    setPendingListener(listener: ((conversationIds: readonly string[]) => void) | undefined): void {
        this.pendingListener = listener;
    }

    /**
     * Stores the user's values for a pending request and settles its waiter with one ref per field. The request must
     * exist and belong to `ownerLogin` and `taskId`; otherwise (or when it already ended) the answer is `expired`.
     * Invalid values keep the request pending so the user can correct them.
     */
    submit(ownerLogin: string, taskId: string, id: string, body: unknown): { ok: true } | { ok: false; code: 'invalid-request' | 'expired' } {
        this.sweep();
        const entry = this.pending.get(id);
        const owner = canonicalQaapTenantLogin(ownerLogin);
        if (!entry || entry.ownerLogin !== owner || entry.taskId !== taskId) {
            return { ok: false, code: 'expired' };
        }
        const validated = validateQaapSecretValues(entry.fields, body);
        if (!validated.ok) {
            return { ok: false, code: 'invalid-request' };
        }
        const expiresAt = this.now() + QAAP_SECRET_REF_TTL_MS;
        const refs: Record<string, string> = {};
        for (const field of entry.fields) {
            const ref = `qsr_${randomBytes(16).toString('hex')}`;
            this.refs.set(ref, { taskId, ownerLogin: owner, value: Buffer.from(validated.values[field.name], 'utf8'), expiresAt });
            refs[field.name] = ref;
        }
        this.finish(id, { ok: true, refs });
        return { ok: true };
    }

    /** The user declined a pending request: its waiter gets `cancelled`. False when there is no such request for them. */
    cancel(ownerLogin: string, taskId: string, id: string): boolean {
        const entry = this.pending.get(id);
        if (!entry || entry.ownerLogin !== canonicalQaapTenantLogin(ownerLogin) || entry.taskId !== taskId) {
            return false;
        }
        return this.finish(id, { ok: false, code: 'cancelled' });
    }

    /**
     * Returns the values behind `refs` and deletes them. All-or-nothing: every ref must be well-formed, unique, unexpired
     * and belong to `taskId` and `ownerLogin`; otherwise nothing is consumed.
     */
    consume(taskId: string, ownerLogin: string, refs: unknown): { ok: true; values: Record<string, string> } | { ok: false; code: 'invalid-request' | 'used-or-expired' } {
        this.sweep();
        if (!Array.isArray(refs) || refs.length < 1 || refs.length > 16) {
            return { ok: false, code: 'invalid-request' };
        }
        const unique = new Set<string>();
        for (const ref of refs as unknown[]) {
            if (typeof ref !== 'string' || !QAAP_SECRET_REF_PATTERN.test(ref)) {
                return { ok: false, code: 'invalid-request' };
            }
            unique.add(ref);
        }
        if (unique.size !== refs.length) {
            return { ok: false, code: 'invalid-request' };
        }
        const now = this.now();
        const owner = canonicalQaapTenantLogin(ownerLogin);
        for (const ref of unique) {
            const stored = this.refs.get(ref);
            if (!stored || stored.expiresAt <= now || stored.taskId !== taskId || stored.ownerLogin !== owner) {
                return { ok: false, code: 'used-or-expired' };
            }
        }
        const values: Record<string, string> = {};
        for (const ref of unique) {
            const stored = this.refs.get(ref)!;
            values[ref] = stored.value.toString('utf8');
            this.wipe(ref);
        }
        return { ok: true, values };
    }

    /** Wipes refs that were stored but never reached their taker (the response could not be written). */
    discard(refs: readonly string[]): void {
        for (const ref of refs) {
            this.wipe(ref);
        }
    }

    /**
     * The task ended: its pending requests end as `aborted`, and so do those of the helpers attended through it. Its
     * undelivered outcomes (its own and its helpers') and its unused refs are wiped.
     */
    releaseTask(taskId: string): void {
        for (const [id, entry] of [...this.pending]) {
            if (entry.taskId === taskId || entry.attendedViaTaskId === taskId) {
                this.finish(id, { ok: false, code: 'aborted' });
            }
        }
        for (const [id, slot] of [...this.slots]) {
            if (slot.taskId === taskId || slot.attendedViaTaskId === taskId) {
                this.dropSlot(id);
            }
        }
        for (const [ref, stored] of [...this.refs]) {
            if (stored.taskId === taskId) {
                this.wipe(ref);
            }
        }
    }

    /** Clock seam for tests. */
    protected now(): number {
        return Date.now();
    }

    /**
     * Adds a request to the pending map with its card, TTL timer and, for an HTTP-parked one, its resolver and abort
     * hook. Tells the pending listener about the conversations involved.
     */
    protected park(
        caller: QaapSecretRequestCaller,
        spec: QaapSecretRequestSpec,
        origin: QaapSecretRequestOrigin,
        signal: AbortSignal | undefined,
        resolve: ((outcome: QaapSecretRequestOutcome) => void) | undefined
    ): { id: string; expiresAt: number } {
        const id = randomBytes(16).toString('hex');
        const createdAt = this.now();
        const expiresAt = createdAt + spec.timeoutSec * 1000;
        const timer = setTimeout(() => this.finish(id, { ok: false, code: 'expired' }), spec.timeoutSec * 1000);
        const onAbort = signal ? (): void => {
            this.finish(id, { ok: false, code: 'aborted' });
        } : undefined;
        if (signal && onAbort) {
            signal.addEventListener('abort', onAbort, { once: true });
        }
        const requester = this.sanitizeRequester(caller.requester);
        this.pending.set(id, {
            id,
            taskId: caller.taskId,
            ownerLogin: canonicalQaapTenantLogin(caller.ownerLogin),
            conversationId: caller.conversationId,
            parentConversationId: caller.parentConversationId,
            attendedViaTaskId: caller.attendedViaTaskId,
            label: spec.label,
            reason: spec.reason,
            fields: [...spec.fields],
            single: spec.single,
            origin,
            ...(requester ? { requester } : {}),
            ...(caller.attendedViaTaskId !== undefined || caller.parentConversationId !== undefined ? { fromHelper: true } : {}),
            createdAt,
            expiresAt,
            signal,
            resolve,
            timer,
            onAbort,
        });
        this.notifyPending(caller.conversationId, caller.parentConversationId);
        return { id, expiresAt };
    }

    /** The task whose limit a caller counts against: a helper's requests count with the parent task that attended it. */
    protected treeOf(caller: QaapSecretRequestCaller): string {
        return caller.attendedViaTaskId ?? caller.taskId;
    }

    /** Pending requests of a task tree: the task's own plus those of the helpers attended through it. */
    protected pendingCount(treeTaskId: string): number {
        let count = 0;
        for (const entry of this.pending.values()) {
            if ((entry.attendedViaTaskId ?? entry.taskId) === treeTaskId) {
                count++;
            }
        }
        return count;
    }

    /** Keeps the helper's labels short and single-line; never returns an empty label. */
    protected sanitizeRequester(requester: QaapSecretRequester | undefined): QaapSecretRequester | undefined {
        if (!requester) {
            return undefined;
        }
        const clean = (value: string | undefined): string | undefined => {
            const text = value?.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, QAAP_SECRET_REQUESTER_LABEL_MAX).trim();
            return text || undefined;
        };
        const title = clean(requester.title);
        const agent = clean(requester.agent);
        const branch = clean(requester.branch);
        if (!title && !agent && !branch) {
            return undefined;
        }
        return { ...(title ? { title } : {}), ...(agent ? { agent } : {}), ...(branch ? { branch } : {}) };
    }

    /**
     * Removes a pending request and settles it: its resolver for an HTTP-parked request, otherwise a slot for `wait`.
     * False when it was no longer pending.
     */
    protected finish(id: string, outcome: QaapSecretRequestOutcome): boolean {
        const entry = this.pending.get(id);
        if (!entry) {
            return false;
        }
        this.pending.delete(id);
        clearTimeout(entry.timer);
        if (entry.signal && entry.onAbort) {
            entry.signal.removeEventListener('abort', entry.onAbort);
        }
        if (entry.resolve) {
            entry.resolve(outcome);
        } else {
            const timer = setTimeout(() => this.dropSlot(id), QAAP_SECRET_REF_TTL_MS);
            timer.unref?.();
            this.slots.set(id, {
                taskId: entry.taskId,
                ownerLogin: entry.ownerLogin,
                attendedViaTaskId: entry.attendedViaTaskId,
                single: entry.single,
                outcome,
                timer,
            });
        }
        this.wake(id);
        this.notifyPending(entry.conversationId, entry.parentConversationId);
        return true;
    }

    /** Forgets an undelivered outcome and wipes the refs it holds. */
    protected dropSlot(id: string): void {
        const slot = this.slots.get(id);
        if (!slot) {
            return;
        }
        clearTimeout(slot.timer);
        this.slots.delete(id);
        if (slot.outcome.ok) {
            for (const ref of Object.values(slot.outcome.refs)) {
                this.wipe(ref);
            }
        }
    }

    /** Resolves when `requestId` is no longer pending, `waitMs` passes or `signal` aborts; whichever comes first. */
    protected untilWoken(requestId: string, waitMs: number, signal: AbortSignal | undefined): Promise<void> {
        return new Promise<void>(resolve => {
            if (signal?.aborted) {
                resolve();
                return;
            }
            let done = false;
            const wakeUp = (): void => {
                if (done) {
                    return;
                }
                done = true;
                clearTimeout(timer);
                signal?.removeEventListener('abort', wakeUp);
                this.waiters.get(requestId)?.delete(wakeUp);
                resolve();
            };
            const timer = setTimeout(wakeUp, waitMs);
            signal?.addEventListener('abort', wakeUp, { once: true });
            let list = this.waiters.get(requestId);
            if (!list) {
                list = new Set();
                this.waiters.set(requestId, list);
            }
            list.add(wakeUp);
        });
    }

    /** Wakes every `wait` blocked on a request id. */
    protected wake(requestId: string): void {
        const list = this.waiters.get(requestId);
        this.waiters.delete(requestId);
        list?.forEach(wakeUp => wakeUp());
    }

    /** Tells the listener which conversations changed their live secret state. Its errors never reach the request. */
    protected notifyPending(conversationId: string, parentConversationId: string | undefined): void {
        if (!this.pendingListener) {
            return;
        }
        const ids = parentConversationId ? [conversationId, parentConversationId] : [conversationId];
        try {
            this.pendingListener(ids);
        } catch {
            // The live flag is advisory; a failing listener must not change the request's outcome.
        }
    }

    /** Deletes a ref and overwrites its value bytes. */
    protected wipe(ref: string): void {
        const stored = this.refs.get(ref);
        if (stored) {
            stored.value.fill(0);
            this.refs.delete(ref);
        }
    }

    /** Drops refs past their expiry. Called lazily on every entry point; no timer is needed. */
    protected sweep(): void {
        const now = this.now();
        for (const [ref, stored] of [...this.refs]) {
            if (stored.expiresAt <= now) {
                this.wipe(ref);
            }
        }
    }
}
