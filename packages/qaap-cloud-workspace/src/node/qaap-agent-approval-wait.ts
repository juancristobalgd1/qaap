// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************
import type { QaapQaiqPendingControlRequest } from '../common/qaap-qaiq-stdio-approvals';

// Keep timing local to the runner without changing the request sent to clients.
const queuedAt = new WeakMap<QaapQaiqPendingControlRequest, number>();

export function enqueueApproval(pending: QaapQaiqPendingControlRequest[], request: QaapQaiqPendingControlRequest, nowMs = Date.now()): void {
    queuedAt.set(request, nowMs);
    pending.push(request);
}

export function oldestApprovalSince(pending: readonly QaapQaiqPendingControlRequest[], turnStartMs: number): number | undefined {
    const oldest = pending[0];
    return oldest ? queuedAt.get(oldest) ?? turnStartMs : undefined;
}
