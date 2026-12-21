// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable, named, postConstruct } from '@theia/core/shared/inversify';
import { ContributionProvider } from '@theia/core/lib/common/contribution-provider';
import { Disposable } from '@theia/core/lib/common/disposable';
import { Emitter, Event } from '@theia/core/lib/common/event';
import {
    QaapSidebarNotice,
    QaapSidebarNoticeDismissal,
    QaapSidebarNoticeDismissMode,
    QaapSidebarNotices
} from '../common/qaap-sidebar-notice';

/**
 * A source of sidebar notices (disk space, signed-out agents, an update waiting for a restart...). It reports the
 * notices that are active now; it never deals with dismissals, the {@link QaapSidebarNoticeService} does.
 */
export const QaapSidebarNoticeContribution = Symbol('QaapSidebarNoticeContribution');
export interface QaapSidebarNoticeContribution {
    /** The notices that are active now (all of them, dismissed or not). */
    getNotices(): readonly QaapSidebarNotice[];
    /** Fires when {@link getNotices} may answer something else. */
    readonly onDidChange: Event<void>;
}

/** Where dismissals are kept, one entry per notice id, on this device. */
const DISMISSAL_KEY_PREFIX = 'qaap.sidebarNotice.dismissed.';

/** Per-device dismissals (`localStorage`, one key per notice id). Every access is guarded: the storage can be missing or throw. */
@injectable()
export class QaapSidebarNoticeDismissStore {

    protected storage(): Storage | undefined {
        try {
            return globalThis.localStorage;
        } catch {
            return undefined;
        }
    }

    read(id: string): QaapSidebarNoticeDismissal | undefined {
        try {
            const raw = this.storage()?.getItem(DISMISSAL_KEY_PREFIX + id);
            return raw ? QaapSidebarNotices.parseDismissal(JSON.parse(raw)) : undefined;
        } catch {
            return undefined;
        }
    }

    write(id: string, dismissal: QaapSidebarNoticeDismissal): void {
        try {
            this.storage()?.setItem(DISMISSAL_KEY_PREFIX + id, JSON.stringify(dismissal));
        } catch {
            /* storage full or blocked: the dismissal only lasts until the next refresh */
        }
    }

    remove(id: string): void {
        try {
            this.storage()?.removeItem(DISMISSAL_KEY_PREFIX + id);
        } catch {
            /* nothing to remove */
        }
    }

    /** The ids that have a stored dismissal. */
    ids(): string[] {
        const ids: string[] = [];
        try {
            const storage = this.storage();
            for (let index = 0; storage && index < storage.length; index++) {
                const key = storage.key(index);
                if (key?.startsWith(DISMISSAL_KEY_PREFIX)) {
                    ids.push(key.slice(DISMISSAL_KEY_PREFIX.length));
                }
            }
        } catch {
            /* none */
        }
        return ids;
    }
}

/**
 * Aggregates the notices of every {@link QaapSidebarNoticeContribution} (and of sources registered later, such as
 * the panel-scoped "agent signed out"), sorts them by severity and hides the dismissed ones.
 */
@injectable()
export class QaapSidebarNoticeService {

    @inject(ContributionProvider) @named(QaapSidebarNoticeContribution)
    protected readonly contributions: ContributionProvider<QaapSidebarNoticeContribution>;

    @inject(QaapSidebarNoticeDismissStore)
    protected readonly store: QaapSidebarNoticeDismissStore;

    protected readonly sources = new Set<QaapSidebarNoticeContribution>();
    protected readonly onDidChangeEmitter = new Emitter<void>();
    /** Fires when the visible notices may have changed (a source changed, a notice was dismissed, a dismissal expired). */
    readonly onDidChange: Event<void> = this.onDidChangeEmitter.event;

    @postConstruct()
    protected init(): void {
        for (const contribution of this.contributions.getContributions()) {
            this.sources.add(contribution);
            contribution.onDidChange(() => this.refresh());
        }
    }

    /** Adds a source that lives as long as its owner (a panel); dispose it to remove it. */
    registerSource(source: QaapSidebarNoticeContribution): Disposable {
        this.sources.add(source);
        const subscription = source.onDidChange(() => this.refresh());
        this.refresh();
        return Disposable.create(() => {
            subscription.dispose();
            this.sources.delete(source);
            this.refresh();
        });
    }

    /** Current time (overridable for specs). */
    protected now(): number {
        return Date.now();
    }

    /** Every active notice, dismissed or not, most serious first. */
    getActiveNotices(): QaapSidebarNotice[] {
        const byId = new Map<string, QaapSidebarNotice>();
        for (const source of this.sources) {
            let notices: readonly QaapSidebarNotice[] = [];
            try {
                notices = source.getNotices();
            } catch (error) {
                console.warn('[qaap-sidebar-notice] a notice source failed', error);
            }
            for (const notice of notices) {
                if (!byId.has(notice.id)) {
                    byId.set(notice.id, notice);
                }
            }
        }
        return QaapSidebarNotices.sort([...byId.values()]);
    }

    /** The notices to show: active and not dismissed, most serious first. Also forgets the dismissals that no longer apply. */
    getNotices(): QaapSidebarNotice[] {
        const now = this.now();
        const active = this.getActiveNotices();
        const activeIds = new Set(active.map(notice => notice.id));
        for (const id of this.store.ids()) {
            if (activeIds.has(id)) {
                continue;
            }
            const dismissal = this.store.read(id);
            if (!dismissal || QaapSidebarNotices.isObsoleteWhenInactive(dismissal, now)) {
                this.store.remove(id);
            }
        }
        return active.filter(notice => !QaapSidebarNotices.isHidden(this.store.read(notice.id), notice, now));
    }

    /** When the first timed dismissal ends (epoch ms), so a view can re-read the notices then; `undefined` for none. */
    getNextDismissalExpiry(): number | undefined {
        const now = this.now();
        let next: number | undefined;
        for (const id of this.store.ids()) {
            const until = this.store.read(id)?.until;
            if (typeof until === 'number' && until > now && (next === undefined || until < next)) {
                next = until;
            }
        }
        return next;
    }

    dismiss(notice: QaapSidebarNotice, mode: QaapSidebarNoticeDismissMode): void {
        this.store.write(notice.id, QaapSidebarNotices.createDismissal(mode, notice.severity, this.now()));
        this.onDidChangeEmitter.fire();
    }

    /** Tells the listeners to read the notices again (also called when a timed dismissal may have ended). */
    refresh(): void {
        this.onDidChangeEmitter.fire();
    }
}
