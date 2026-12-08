// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';

/**
 * Budget of one "Checking workspace changes…" read (the `/changes` request and its body). The server bounds its own
 * git and baseline-snapshot work well below this; past it the request is treated as hung.
 */
export const QAAP_DIFF_REVIEW_CHANGES_TIMEOUT_MS = 30_000;

/** The changes read did not answer in time, or a newer refresh superseded it. */
export class QaapDiffReviewChangesTimeoutError extends Error {
    constructor(readonly timeoutMs: number) {
        super(nls.localize('qaap/diff/changesTimeout', "Couldn't check the workspace changes. Try again."));
        this.name = 'QaapDiffReviewChangesTimeoutError';
    }
}

/**
 * Runs `request` with an abort signal that fires after `timeoutMs`, or when `supersede` aborts. Rejects with a
 * {@link QaapDiffReviewChangesTimeoutError} at the deadline even when the request ignores its signal, so the
 * caller's loading state can never outlive the budget.
 */
export function runQaapDiffReviewChangesRequest<T>(
    request: (signal: AbortSignal) => Promise<T>,
    timeoutMs: number = QAAP_DIFF_REVIEW_CHANGES_TIMEOUT_MS,
    supersede?: AbortSignal,
): Promise<T> {
    const controller = new AbortController();
    return new Promise<T>((resolve, reject) => {
        let settled = false;
        const finish = (settle: () => void): void => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timer);
            supersede?.removeEventListener('abort', onSupersede);
            settle();
        };
        const fail = (): void => {
            controller.abort();
            finish(() => reject(new QaapDiffReviewChangesTimeoutError(timeoutMs)));
        };
        const onSupersede = (): void => fail();
        const timer = setTimeout(fail, timeoutMs);
        if (supersede?.aborted) {
            fail();
            return;
        }
        supersede?.addEventListener('abort', onSupersede);
        request(controller.signal).then(
            value => finish(() => resolve(value)),
            error => finish(() => reject(controller.signal.aborted ? new QaapDiffReviewChangesTimeoutError(timeoutMs) : error)),
        );
    });
}
