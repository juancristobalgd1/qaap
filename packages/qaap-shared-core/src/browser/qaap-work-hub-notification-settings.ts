// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable, postConstruct } from '@theia/core/shared/inversify';
import { Emitter, Event } from '@theia/core/lib/common/event';
import { fetchDisabledQaapNotificationKinds } from './qaap-notification-preferences-client';
import { parseQaapNotificationKinds, type QaapNotificationKind } from '../common/qaap-notification-kinds';

/** localStorage key for the System Notifications toggle ('1' / '0'). Absent means ON. */
export const QAAP_WORK_HUB_SYSTEM_NOTIFICATIONS_KEY = 'qaap.workHub.settings.systemNotifications';
/** localStorage key for the Completion Sound toggle ('1' / '0'). Absent means OFF. */
export const QAAP_WORK_HUB_COMPLETION_SOUND_KEY = 'qaap.workHub.settings.completionSound';

/** localStorage copy of the account's switched-off kinds, for the notifications this page shows by itself. */
export const QAAP_WORK_HUB_DISABLED_NOTIFICATION_KINDS_KEY = 'qaap.workHub.settings.disabledNotificationKinds';

/** A page that comes back to the front asks for the account's switches again at most this often. */
const DISABLED_KINDS_REFRESH_MS = 5 * 60_000;

/**
 * Work Hub notification preferences (System Notifications, Completion Sound). Backed by
 * localStorage so notifiers that are host-instantiated (no DI) can read the same values via
 * `new QaapWorkHubNotificationSettings()`. Changes made in other tabs are re-emitted through
 * `onDidChange`.
 */
@injectable()
export class QaapWorkHubNotificationSettings {

    protected readonly onDidChangeEmitter = new Emitter<void>();
    readonly onDidChange: Event<void> = this.onDidChangeEmitter.event;

    @postConstruct()
    protected init(): void {
        if (typeof window === 'undefined') {
            return;
        }
        window.addEventListener('storage', this.onStorage);
        document.addEventListener('visibilitychange', this.refreshDisabledKinds);
        void this.refreshDisabledKinds();
    }

    protected disabledKindsLoadedAt = 0;

    /** The switches belong to the account: one moved on another device must count here without opening Settings. */
    protected readonly refreshDisabledKinds = async (): Promise<void> => {
        if (document.visibilityState === 'hidden' || Date.now() - this.disabledKindsLoadedAt < DISABLED_KINDS_REFRESH_MS) {
            return;
        }
        this.disabledKindsLoadedAt = Date.now();
        const before = this.disabledKinds.join();
        const kinds = await fetchDisabledQaapNotificationKinds().catch(() => undefined);
        if (!kinds) {
            this.disabledKindsLoadedAt = 0;
        } else if (this.disabledKinds.join() === before) {
            // Unless Settings changed them while the answer was on its way.
            this.rememberDisabledKinds(kinds);
        }
    };

    /** Whether Work Hub may show OS (Web) notifications. Defaults to true. */
    get systemNotifications(): boolean {
        return readFlag(QAAP_WORK_HUB_SYSTEM_NOTIFICATIONS_KEY, true);
    }

    setSystemNotifications(on: boolean): void {
        writeFlag(QAAP_WORK_HUB_SYSTEM_NOTIFICATIONS_KEY, on);
        this.onDidChangeEmitter.fire(undefined);
    }

    /** Whether a short sound plays when a turn completes or needs attention. Defaults to false. */
    get completionSound(): boolean {
        return readFlag(QAAP_WORK_HUB_COMPLETION_SOUND_KEY, false);
    }

    setCompletionSound(on: boolean): void {
        writeFlag(QAAP_WORK_HUB_COMPLETION_SOUND_KEY, on);
        this.onDidChangeEmitter.fire(undefined);
    }

    /** Whether the account wants this kind, as far as this browser knows. The server applies the same to web push. */
    allows(kind: QaapNotificationKind): boolean {
        return !this.disabledKinds.includes(kind);
    }

    get disabledKinds(): readonly QaapNotificationKind[] {
        try {
            return parseQaapNotificationKinds(JSON.parse(window.localStorage.getItem(QAAP_WORK_HUB_DISABLED_NOTIFICATION_KINDS_KEY) ?? '[]'));
        } catch {
            return [];
        }
    }

    rememberDisabledKinds(kinds: readonly QaapNotificationKind[]): void {
        try {
            window.localStorage.setItem(QAAP_WORK_HUB_DISABLED_NOTIFICATION_KINDS_KEY, JSON.stringify(kinds));
        } catch {
            /* storage blocked: only the page's own notifications miss the change */
        }
    }

    protected readonly onStorage = (event: StorageEvent): void => {
        if (event.key === QAAP_WORK_HUB_SYSTEM_NOTIFICATIONS_KEY || event.key === QAAP_WORK_HUB_COMPLETION_SOUND_KEY || event.key === null) {
            this.onDidChangeEmitter.fire(undefined);
        }
    };
}

function readFlag(key: string, fallback: boolean): boolean {
    try {
        const raw = window.localStorage.getItem(key);
        if (raw === null) {
            return fallback;
        }
        return raw === '1';
    } catch {
        return fallback;
    }
}

function writeFlag(key: string, on: boolean): void {
    try {
        window.localStorage.setItem(key, on ? '1' : '0');
    } catch {
        /* storage blocked: the in-memory value is unchanged, the event still reports the attempt */
    }
}
