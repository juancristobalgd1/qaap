// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { QaapRemoteSshProgress, QaapRemoteSshProgressStep } from '../common/qaap-remote-ssh-progress';

/** At most this often (4 per second) while the percentage of an upload moves. */
const DEFAULT_MIN_INTERVAL_MS = 250;
/** An upload report is only worth sending when the percentage moved by at least this much. */
const DEFAULT_MIN_PERCENT_DELTA = 1;

/**
 * Turns the firehose of an upload (`step` callbacks of ssh2 fire for every 32 KiB chunk) into the few reports the
 * dialog needs. A change of stage is always sent at once; progress within a stage is sent when it moved at least 1 %
 * and at least 250 ms passed since the previous report, except for the final 100 %, which is never held back.
 */
export class QaapSshProgressReporter {

    protected lastStep: QaapRemoteSshProgressStep | undefined;
    protected lastPercent = -1;
    protected lastSentAt = 0;

    constructor(
        protected readonly send: (update: QaapRemoteSshProgress) => void,
        protected readonly now: () => number = Date.now,
        protected readonly minIntervalMs: number = DEFAULT_MIN_INTERVAL_MS,
        protected readonly minPercentDelta: number = DEFAULT_MIN_PERCENT_DELTA
    ) { }

    /** A stage without measurable progress (or the start of one). */
    step(step: QaapRemoteSshProgressStep): void {
        this.emit({ step });
    }

    /** `transferred` of `total` bytes of the file the `step` stage uploads. */
    upload(step: QaapRemoteSshProgressStep, transferred: number, total: number): void {
        const percent = total > 0 ? Math.min(100, Math.max(0, Math.floor(transferred / total * 100))) : undefined;
        if (step === this.lastStep) {
            if (percent === undefined) {
                return;
            }
            if (percent - this.lastPercent < this.minPercentDelta) {
                return;
            }
            if (percent < 100 && this.now() - this.lastSentAt < this.minIntervalMs) {
                return;
            }
        }
        this.emit(percent === undefined ? { step } : { step, percent, transferredBytes: transferred, totalBytes: total });
    }

    protected emit(update: QaapRemoteSshProgress): void {
        this.lastStep = update.step;
        this.lastPercent = update.percent ?? -1;
        this.lastSentAt = this.now();
        this.send(update);
    }
}
