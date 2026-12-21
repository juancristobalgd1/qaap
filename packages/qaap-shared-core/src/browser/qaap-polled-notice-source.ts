// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable } from '@theia/core/shared/inversify';
import { Emitter, Event } from '@theia/core/lib/common/event';
import type { FrontendApplicationContribution } from '@theia/core/lib/browser/frontend-application-contribution';
import type { QaapSidebarNotice } from '../common/qaap-sidebar-notice';
import type { QaapSidebarNoticeContribution } from './qaap-sidebar-notice-service';

/**
 * A notice source whose data lives behind an async read (the desktop main process, the backend): it reads at start and
 * then every {@link intervalMs}, keeps the last answer, and fires {@link onDidChange} when the notices it derives from
 * it change. A failed read keeps the previous answer (a flaky read must not make a real warning blink).
 */
@injectable()
export abstract class QaapPolledNoticeSource implements QaapSidebarNoticeContribution, FrontendApplicationContribution {

    protected abstract readonly intervalMs: number;
    protected timer: ReturnType<typeof setInterval> | undefined;
    protected current: readonly QaapSidebarNotice[] = [];
    /** A read has succeeded at least once: before that {@link current} is "unknown", not "nothing to report". */
    protected hasRead = false;
    protected readonly onDidChangeEmitter = new Emitter<void>();
    readonly onDidChange: Event<void> = this.onDidChangeEmitter.event;

    /** Whether this runtime shows this notice at all (the desktop app only, for example); a source that is off never reads. */
    protected abstract isRelevant(): boolean;

    /** Reads the data and returns the notices it implies. */
    protected abstract read(): Promise<readonly QaapSidebarNotice[]>;

    onStart(): void {
        if (!this.isRelevant() || this.timer) {
            return;
        }
        void this.poll();
        this.timer = setInterval(() => { void this.poll(); }, this.intervalMs);
    }

    onStop(): void {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = undefined;
        }
    }

    /** The ids of the notices this source reports. */
    abstract ownsNotice(id: string): boolean;

    /** A source that is off in this runtime never reads and never reports: it has nothing to wait for. */
    isReady(): boolean {
        return this.hasRead || !this.isRelevant();
    }

    getNotices(): readonly QaapSidebarNotice[] {
        return this.current;
    }

    /** Reads once (also what the timer runs). */
    async poll(): Promise<void> {
        let next: readonly QaapSidebarNotice[];
        try {
            next = await this.read();
        } catch {
            return;
        }
        this.hasRead = true;
        if (this.fingerprint(next) !== this.fingerprint(this.current)) {
            this.current = next;
            this.onDidChangeEmitter.fire();
        }
    }

    protected fingerprint(notices: readonly QaapSidebarNotice[]): string {
        return notices.map(notice => `${notice.id}|${notice.severity}|${notice.title}|${notice.description}`).join('\n');
    }
}
