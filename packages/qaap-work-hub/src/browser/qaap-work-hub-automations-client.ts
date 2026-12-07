// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import {
    QAAP_WORK_HUB_ROUTINE_API_PATH,
    type QaapCreateWorkHubRoutineBody,
    type QaapUpdateWorkHubRoutineBody,
    type QaapWorkHubRoutine,
    type QaapWorkHubRoutineListResponse,
} from '@theia/qaap-shared-core/lib/common/qaap-work-hub-routine';

export type QaapAutomationsFetch = (input: string, init?: RequestInit) => Promise<Response>;

/** HTTP client of the Work Hub routines API (`/qaap/api/work-hub-routines`), which backs Automations. */
export class QaapWorkHubAutomationsClient {

    constructor(protected readonly fetchImpl: QaapAutomationsFetch = (input, init) => fetch(input, init)) { }

    list(): Promise<QaapWorkHubRoutineListResponse> {
        return this.request<QaapWorkHubRoutineListResponse>(QAAP_WORK_HUB_ROUTINE_API_PATH, { method: 'GET' });
    }

    create(body: QaapCreateWorkHubRoutineBody): Promise<QaapWorkHubRoutine> {
        return this.request<QaapWorkHubRoutine>(QAAP_WORK_HUB_ROUTINE_API_PATH, { method: 'POST', body: JSON.stringify(body) });
    }

    update(id: string, body: QaapUpdateWorkHubRoutineBody): Promise<QaapWorkHubRoutine> {
        return this.request<QaapWorkHubRoutine>(this.routineUrl(id), { method: 'PATCH', body: JSON.stringify(body) });
    }

    async remove(id: string): Promise<void> {
        await this.request<void>(this.routineUrl(id), { method: 'DELETE' });
    }

    run(id: string): Promise<QaapWorkHubRoutine> {
        return this.request<QaapWorkHubRoutine>(`${this.routineUrl(id)}/run`, { method: 'POST' });
    }

    protected routineUrl(id: string): string {
        return `${QAAP_WORK_HUB_ROUTINE_API_PATH}/${encodeURIComponent(id)}`;
    }

    protected async request<T>(url: string, init: RequestInit): Promise<T> {
        const response = await this.fetchImpl(url, {
            ...init,
            credentials: 'include',
            headers: init.body ? { 'Content-Type': 'application/json' } : undefined,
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
        return await response.json() as T;
    }
}
