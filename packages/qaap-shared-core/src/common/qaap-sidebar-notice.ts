// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/** How serious a sidebar notice is: it colours the footer button (the most serious notice wins). */
export type QaapSidebarNoticeSeverity = 'warning' | 'error';

/** The optional button of a notice ("Open Settings", "Restart now", "Sign in"). */
export interface QaapSidebarNoticeAction {
    readonly label: string;
    run(): void | Promise<void>;
}

/** Something the user should know about the app or the computer, shown from the Work Hub sidebar footer. */
export interface QaapSidebarNotice {
    /** Stable across refreshes: the per-device dismissal is keyed by it (for example `disk-space`, `agent-signin:codex`). */
    readonly id: string;
    readonly severity: QaapSidebarNoticeSeverity;
    readonly title: string;
    readonly description: string;
    readonly action?: QaapSidebarNoticeAction;
}

/**
 * How long a dismissal lasts:
 * - `until-cleared`: while the notice stays active at the same severity (it returns once it clears and comes back).
 * - `one-hour`: one hour from now.
 * - `until-tomorrow`: until the next local midnight.
 */
export type QaapSidebarNoticeDismissMode = 'until-cleared' | 'one-hour' | 'until-tomorrow';

/** A stored dismissal (the value kept per notice id on this device). */
export interface QaapSidebarNoticeDismissal {
    readonly mode: QaapSidebarNoticeDismissMode;
    /** Severity of the notice when it was dismissed: a worse one is shown again. */
    readonly severity: QaapSidebarNoticeSeverity;
    /** Epoch ms the timed modes stay hidden until. */
    readonly until?: number;
}

export const QAAP_SIDEBAR_NOTICE_ONE_HOUR_MS = 60 * 60 * 1000;

export namespace QaapSidebarNotices {

    export function severityRank(severity: QaapSidebarNoticeSeverity): number {
        return severity === 'error' ? 2 : 1;
    }

    /** Most serious first; notices of the same severity keep the order their sources gave them. */
    export function sort(notices: readonly QaapSidebarNotice[]): QaapSidebarNotice[] {
        return notices
            .map((notice, index) => ({ notice, index }))
            .sort((a, b) => severityRank(b.notice.severity) - severityRank(a.notice.severity) || a.index - b.index)
            .map(entry => entry.notice);
    }

    /** The most serious severity of `notices` (`undefined` for none). */
    export function worstSeverity(notices: readonly QaapSidebarNotice[]): QaapSidebarNoticeSeverity | undefined {
        return notices.some(notice => notice.severity === 'error') ? 'error' : notices.length > 0 ? 'warning' : undefined;
    }

    /** The next local midnight after `now`. */
    export function nextLocalMidnight(now: number): number {
        const date = new Date(now);
        date.setHours(24, 0, 0, 0);
        return date.getTime();
    }

    export function createDismissal(mode: QaapSidebarNoticeDismissMode, severity: QaapSidebarNoticeSeverity, now: number): QaapSidebarNoticeDismissal {
        switch (mode) {
            case 'one-hour':
                return { mode, severity, until: now + QAAP_SIDEBAR_NOTICE_ONE_HOUR_MS };
            case 'until-tomorrow':
                return { mode, severity, until: nextLocalMidnight(now) };
            default:
                return { mode: 'until-cleared', severity };
        }
    }

    /**
     * Whether `dismissal` still hides `notice`. A notice that got worse since it was dismissed (warning, then error) is
     * shown again whatever the mode; otherwise "until it clears" hides it while it is active and the timed modes hide it
     * until their time.
     */
    export function isHidden(dismissal: QaapSidebarNoticeDismissal | undefined, notice: QaapSidebarNotice, now: number): boolean {
        if (!dismissal) {
            return false;
        }
        if (severityRank(notice.severity) > severityRank(dismissal.severity)) {
            return false;
        }
        if (dismissal.mode === 'until-cleared') {
            return true;
        }
        return typeof dismissal.until === 'number' && now < dismissal.until;
    }

    /** Whether the stored record of a notice that is no longer active can go: cleared, or its time passed. */
    export function isObsoleteWhenInactive(dismissal: QaapSidebarNoticeDismissal, now: number): boolean {
        return dismissal.mode === 'until-cleared' || typeof dismissal.until !== 'number' || now >= dismissal.until;
    }

    /** Validates a stored value (the storage is shared with whatever else touches it), `undefined` for anything else. */
    export function parseDismissal(raw: unknown): QaapSidebarNoticeDismissal | undefined {
        if (!raw || typeof raw !== 'object') {
            return undefined;
        }
        const { mode, severity, until } = raw as { mode?: unknown; severity?: unknown; until?: unknown };
        if (mode !== 'until-cleared' && mode !== 'one-hour' && mode !== 'until-tomorrow') {
            return undefined;
        }
        if (severity !== 'warning' && severity !== 'error') {
            return undefined;
        }
        if (mode !== 'until-cleared' && (typeof until !== 'number' || !Number.isFinite(until))) {
            return undefined;
        }
        return mode === 'until-cleared' ? { mode, severity } : { mode, severity, until: until as number };
    }
}
