// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable } from '@theia/core/shared/inversify';
import { qaapSelfRepairMetadata, type QaapSelfRepairReport } from './qaap-self-repair-report';

export const QAAP_SELF_REPAIR_OUTBOX_CAPACITY = 50;
export const QAAP_SELF_REPAIR_OUTBOX_TTL_MS = 6 * 60 * 60 * 1000;

/**
 * In-memory, bounded queue of "Qaap repair" reports in the backend that saw them. The control plane drains it (tenant
 * backends) or the same process does (a single backend); either way only the drainer holds the GitHub credentials.
 * Oldest entries are dropped beyond the capacity; delivery is at-most-once.
 */
@injectable()
export class QaapSelfRepairOutbox {

    protected entries: QaapSelfRepairReport[] = [];

    enqueue(report: Omit<QaapSelfRepairReport, 'occurredAt' | 'build'> & { occurredAt?: number }, now = Date.now()): void {
        this.prune(now);
        this.entries.push({
            kind: report.kind,
            category: report.category,
            occurredAt: report.occurredAt ?? now,
            harness: qaapSelfRepairMetadata(report.harness),
            build: qaapSelfRepairMetadata(process.env.QAAP_BUILD_SHA?.trim()),
        });
        if (this.entries.length > QAAP_SELF_REPAIR_OUTBOX_CAPACITY) {
            this.entries.splice(0, this.entries.length - QAAP_SELF_REPAIR_OUTBOX_CAPACITY);
        }
    }

    /** Returns the live entries and empties the queue. */
    drain(now = Date.now()): QaapSelfRepairReport[] {
        this.prune(now);
        const drained = this.entries;
        this.entries = [];
        return drained;
    }

    size(): number {
        return this.entries.length;
    }

    protected prune(now: number): void {
        this.entries = this.entries.filter(entry => now - entry.occurredAt <= QAAP_SELF_REPAIR_OUTBOX_TTL_MS);
    }
}
