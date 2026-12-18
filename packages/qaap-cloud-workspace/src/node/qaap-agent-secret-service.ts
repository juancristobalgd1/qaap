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

/** Who parked a secret request: the agent task that asked, its owner and the conversation it runs in. */
export interface QaapSecretRequestCaller {
    readonly taskId: string;
    readonly ownerLogin: string;
    readonly conversationId: string;
}

/** Outcome of a parked secret request: the refs of the submitted values, or why it ended without them. */
export type QaapSecretRequestOutcome =
    | { readonly ok: true; readonly refs: Record<string, string> }
    | { readonly ok: false; readonly code: 'too-many' | 'cancelled' | 'expired' | 'aborted' };

/** Card metadata of a pending request. Never carries a value. */
export interface QaapSecretPendingSummary {
    readonly id: string;
    readonly label: string;
    readonly reason: string;
    readonly fields: readonly QaapSecretNormalizedField[];
    readonly createdAt: number;
    readonly expiresAt: number;
}

interface PendingRequest extends QaapSecretPendingSummary {
    readonly taskId: string;
    readonly ownerLogin: string;
    readonly signal: AbortSignal;
    readonly resolve: (outcome: QaapSecretRequestOutcome) => void;
    readonly timer: ReturnType<typeof setTimeout>;
    readonly onAbort: () => void;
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
 */
@injectable()
export class QaapAgentSecretService {

    protected readonly pending = new Map<string, PendingRequest>();
    protected readonly refs = new Map<string, StoredValue>();

    /**
     * Parks a request until the user submits it, cancels it, it expires, the signal aborts or the task is released.
     * Resolves with the refs (one per field, by field name) or with the reason it ended.
     */
    async request(caller: QaapSecretRequestCaller, spec: QaapSecretRequestSpec, signal: AbortSignal): Promise<QaapSecretRequestOutcome> {
        this.sweep();
        if (this.pendingCount(caller.taskId) >= QAAP_SECRET_MAX_PENDING_PER_TASK) {
            return { ok: false, code: 'too-many' };
        }
        if (signal.aborted) {
            return { ok: false, code: 'aborted' };
        }
        const id = randomBytes(16).toString('hex');
        const createdAt = this.now();
        return new Promise<QaapSecretRequestOutcome>(resolve => {
            const onAbort = (): void => {
                this.finish(id, { ok: false, code: 'aborted' });
            };
            const timer = setTimeout(() => this.finish(id, { ok: false, code: 'expired' }), spec.timeoutSec * 1000);
            signal.addEventListener('abort', onAbort, { once: true });
            this.pending.set(id, {
                id,
                taskId: caller.taskId,
                ownerLogin: canonicalQaapTenantLogin(caller.ownerLogin),
                label: spec.label,
                reason: spec.reason,
                fields: [...spec.fields],
                createdAt,
                expiresAt: createdAt + spec.timeoutSec * 1000,
                signal,
                resolve,
                timer,
                onAbort,
            });
        });
    }

    /** The pending requests of a task, metadata only. */
    listPending(taskId: string): QaapSecretPendingSummary[] {
        this.sweep();
        return [...this.pending.values()]
            .filter(entry => entry.taskId === taskId)
            .map(entry => ({
                id: entry.id,
                label: entry.label,
                reason: entry.reason,
                fields: [...entry.fields],
                createdAt: entry.createdAt,
                expiresAt: entry.expiresAt,
            }));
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

    /** The task ended: its pending requests end as `aborted` and its unused refs are wiped. */
    releaseTask(taskId: string): void {
        for (const [id, entry] of [...this.pending]) {
            if (entry.taskId === taskId) {
                this.finish(id, { ok: false, code: 'aborted' });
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

    protected pendingCount(taskId: string): number {
        let count = 0;
        for (const entry of this.pending.values()) {
            if (entry.taskId === taskId) {
                count++;
            }
        }
        return count;
    }

    /** Removes a pending request and settles its waiter. False when it was no longer pending. */
    protected finish(id: string, outcome: QaapSecretRequestOutcome): boolean {
        const entry = this.pending.get(id);
        if (!entry) {
            return false;
        }
        this.pending.delete(id);
        clearTimeout(entry.timer);
        entry.signal.removeEventListener('abort', entry.onAbort);
        entry.resolve(outcome);
        return true;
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
