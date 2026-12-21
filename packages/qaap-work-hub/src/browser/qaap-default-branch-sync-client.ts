// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable } from '@theia/core/shared/inversify';
import { Emitter, type Event } from '@theia/core/lib/common/event';
import {
    QAAP_DEFAULT_BRANCH_SYNC_GLOBAL_PATH,
    QAAP_DEFAULT_BRANCH_SYNC_PREFERENCES_PATH,
    QAAP_DEFAULT_BRANCH_SYNC_PREFERENCE_PATH,
    QAAP_DEFAULT_BRANCH_SYNC_RUN_PATH,
    QAAP_DEFAULT_BRANCH_SYNC_STATUS_PATH,
    type QaapDefaultBranchSyncGlobalUpdate,
    type QaapDefaultBranchSyncPreferenceUpdate,
    type QaapDefaultBranchSyncPreferencesResponse,
    type QaapDefaultBranchSyncRequest,
    type QaapDefaultBranchSyncStatus,
} from '@theia/qaap-shared-core/lib/common/qaap-default-branch-sync';

/** Shared by every client instance (Settings builds its own), so the Work Hub contribution hears Settings changes. */
const preferencesChangedEmitter = new Emitter<void>();

export type QaapDefaultBranchSyncFetch = (input: string, init?: RequestInit) => Promise<Response>;

/** HTTP client of the "Keep the default branch up to date" API (`/qaap/api/default-branch-sync`). */
@injectable()
export class QaapDefaultBranchSyncClient {

    /** Replaced by specs; defaults to the global `fetch` (resolved per call so a late polyfill still works). */
    fetchImpl: QaapDefaultBranchSyncFetch = (input, init) => fetch(input, init);

    /** Fires after any client stored a project preference, snooze or the global switch. */
    readonly onDidChangePreferences: Event<void> = preferencesChangedEmitter.event;

    status(cwd: string): Promise<QaapDefaultBranchSyncStatus> {
        const body: QaapDefaultBranchSyncRequest = { cwd };
        return this.request<QaapDefaultBranchSyncStatus>(QAAP_DEFAULT_BRANCH_SYNC_STATUS_PATH, 'POST', body);
    }

    sync(cwd: string): Promise<QaapDefaultBranchSyncStatus> {
        const body: QaapDefaultBranchSyncRequest = { cwd };
        return this.request<QaapDefaultBranchSyncStatus>(QAAP_DEFAULT_BRANCH_SYNC_RUN_PATH, 'POST', body);
    }

    /** Stores auto-sync and/or the 24h snooze for the project of `update.cwd` (server-side, per user). */
    updatePreference(update: QaapDefaultBranchSyncPreferenceUpdate): Promise<void> {
        return this.request<void>(QAAP_DEFAULT_BRANCH_SYNC_PREFERENCE_PATH, 'POST', update).then(() => preferencesChangedEmitter.fire());
    }

    /** Stores the per-user "Keep all projects up to date" switch. */
    updateGlobal(autoSyncAll: boolean): Promise<void> {
        const body: QaapDefaultBranchSyncGlobalUpdate = { autoSyncAll };
        return this.request<void>(QAAP_DEFAULT_BRANCH_SYNC_GLOBAL_PATH, 'POST', body).then(() => preferencesChangedEmitter.fire());
    }

    listPreferences(): Promise<QaapDefaultBranchSyncPreferencesResponse> {
        return this.request<QaapDefaultBranchSyncPreferencesResponse>(QAAP_DEFAULT_BRANCH_SYNC_PREFERENCES_PATH, 'GET');
    }

    protected async request<T>(url: string, method: 'GET' | 'POST', body?: unknown): Promise<T> {
        const response = await this.fetchImpl(url, {
            method,
            credentials: 'include',
            headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        if (!response.ok) {
            let message = `${response.status} ${response.statusText}`.trim();
            try {
                const payload = await response.json() as { error?: unknown };
                if (typeof payload?.error === 'string' && payload.error) {
                    message = payload.error;
                }
            } catch {
                // Not JSON: keep the status line.
            }
            throw new Error(message);
        }
        if (response.status === 204) {
            return undefined as T;
        }
        const text = await response.text();
        return (text ? JSON.parse(text) : undefined) as T;
    }
}
