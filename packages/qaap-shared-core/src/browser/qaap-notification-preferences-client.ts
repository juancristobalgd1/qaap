// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { qaapAuthenticatedFetchInit } from '@theia/qaap-adapters/lib/browser/qaap-github-auth-client';
import { QAAP_PUSH_PREFERENCES_PATH, parseQaapNotificationKinds, type QaapNotificationKind } from '../common/qaap-notification-kinds';

/** The kinds the account turned off; `undefined` when the server cannot answer. */
export async function fetchDisabledQaapNotificationKinds(): Promise<QaapNotificationKind[] | undefined> {
    const response = await fetch(QAAP_PUSH_PREFERENCES_PATH, qaapAuthenticatedFetchInit());
    return response.ok ? parseQaapNotificationKinds((await response.json() as { disabled?: unknown }).disabled) : undefined;
}

export async function saveDisabledQaapNotificationKinds(disabled: readonly QaapNotificationKind[]): Promise<QaapNotificationKind[]> {
    const response = await fetch(QAAP_PUSH_PREFERENCES_PATH, qaapAuthenticatedFetchInit({
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ disabled }),
    }));
    if (!response.ok) {
        throw new Error(`Saving the notification preferences failed (${response.status})`);
    }
    return parseQaapNotificationKinds((await response.json() as { disabled?: unknown }).disabled);
}
