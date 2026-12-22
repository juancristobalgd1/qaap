// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable } from '@theia/core/shared/inversify';
import {
    QAAP_GIT_PREFERENCES_API_PATH,
    type QaapGitPreferencesPatch,
    type QaapGitPreferencesResponse,
} from '@theia/qaap-shared-core/lib/common/qaap-git-preferences';

export type QaapGitPreferencesFetch = (input: string, init?: RequestInit) => Promise<Response>;

/** HTTP client of the Git preferences API (`/qaap/api/git-preferences`). */
@injectable()
export class QaapGitPreferencesClient {

    /** Replaced by specs; defaults to the global `fetch` (resolved per call so a late polyfill still works). */
    fetchImpl: QaapGitPreferencesFetch = (input, init) => fetch(input, init);

    /** The signed-in user's preferences and what this deployment can do with them. */
    get(): Promise<QaapGitPreferencesResponse> {
        return this.request<QaapGitPreferencesResponse>('GET');
    }

    /** Applies a patch (a value sets a field, `null` clears it) and returns the stored preferences. */
    update(patch: QaapGitPreferencesPatch): Promise<QaapGitPreferencesResponse> {
        return this.request<QaapGitPreferencesResponse>('POST', patch);
    }

    protected async request<T>(method: 'GET' | 'POST', body?: unknown): Promise<T> {
        const response = await this.fetchImpl(QAAP_GIT_PREFERENCES_API_PATH, {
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
        return await response.json() as T;
    }
}
