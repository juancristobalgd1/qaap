// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * What a notification is about; each kind has its switch in Settings → Notifications. One without a kind (a notice for
 * the server's operators) is always delivered.
 */
export type QaapNotificationKind = 'finished' | 'attention' | 'automation' | 'pull-request' | 'github-task' | 'handoff' | 'preview';

export const QAAP_NOTIFICATION_KINDS: readonly QaapNotificationKind[] =
    ['finished', 'attention', 'automation', 'pull-request', 'github-task', 'handoff', 'preview'];

export function isQaapNotificationKind(value: unknown): value is QaapNotificationKind {
    return typeof value === 'string' && (QAAP_NOTIFICATION_KINDS as readonly string[]).includes(value);
}

/** Known kinds only, each once. */
export function parseQaapNotificationKinds(value: unknown): QaapNotificationKind[] {
    return Array.isArray(value) ? QAAP_NOTIFICATION_KINDS.filter(kind => value.includes(kind)) : [];
}

/** GET and PUT {@link QaapPushPreferences} of the signed-in account; they apply to all its devices. */
export const QAAP_PUSH_PREFERENCES_PATH = '/qaap/api/cloud/push/preferences';

export interface QaapPushPreferences {
    /** Kinds turned off. Stored this way, a kind added later starts on. */
    readonly disabled: readonly QaapNotificationKind[];
}
