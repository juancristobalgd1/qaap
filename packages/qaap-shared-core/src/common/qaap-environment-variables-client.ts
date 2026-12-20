// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { QaapUserFacingErrors } from '@theia/qaap-adapters/lib/common/qaap-user-facing-error';
import {
    QAAP_ENV_VARS_API_PATH,
    QAAP_ENV_VARS_IMPORT_PATH,
    QaapEnvVarImportRequest,
    QaapEnvVarImportResult,
    QaapEnvVarList,
    QaapEnvVarSummary,
    QaapEnvVarUpsertRequest,
} from './qaap-environment-variables-protocol';

/**
 * Typed browser client of `QAAP_ENV_VARS_API_PATH`. A refusal throws a `QaapUserFacingError` carrying the backend's
 * localized text. The API never returns a value, so nothing here can hold one that was stored.
 */
export class QaapEnvVarsClient {

    async list(scope: string): Promise<QaapEnvVarList> {
        return this.send<QaapEnvVarList>('GET', `${QAAP_ENV_VARS_API_PATH}?scope=${encodeURIComponent(scope)}`);
    }

    async upsert(request: QaapEnvVarUpsertRequest): Promise<QaapEnvVarSummary> {
        return this.send<QaapEnvVarSummary>('PUT', QAAP_ENV_VARS_API_PATH, request);
    }

    async remove(scope: string, name: string): Promise<void> {
        await this.send<{ removed: boolean }>('DELETE', `${QAAP_ENV_VARS_API_PATH}?scope=${encodeURIComponent(scope)}&name=${encodeURIComponent(name)}`);
    }

    async importDotEnv(request: QaapEnvVarImportRequest): Promise<QaapEnvVarImportResult> {
        return this.send<QaapEnvVarImportResult>('POST', QAAP_ENV_VARS_IMPORT_PATH, request);
    }

    protected async send<T>(method: string, path: string, body?: unknown): Promise<T> {
        const response = await fetch(path, {
            method,
            credentials: 'include',
            headers: body === undefined
                ? { Accept: 'application/json' }
                : { Accept: 'application/json', 'Content-Type': 'application/json' },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        if (!response.ok) {
            throw await QaapUserFacingErrors.fromResponse(response);
        }
        return await response.json() as T;
    }
}
