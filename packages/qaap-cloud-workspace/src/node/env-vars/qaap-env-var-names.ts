// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { checkQaapEnvVarName, type QaapEnvVarNameIssue } from '@theia/qaap-shared-core/lib/common/qaap-environment-variables-protocol';
import { AGENT_ENV_PREFS } from '../qaap-agent-task-runner-constants';
import { SHARED_PROVIDER_ONLY_ENV } from '../qaap-agent-provider-env';
import { isQaapBackendOnlyEnvKey } from '../qaap-child-process-env';

/** Compat variables {@link stripSharedProviderEnv} also removes so a user value cannot short-circuit per-user provider resolution. */
const PROVIDER_COMPAT_NAMES = ['OPENAI_BASE_URL', 'CLAUDE_CODE_USE_OPENAI', 'NVIDIA_NIM'];

/**
 * The names a user variable may never take on the backend: the generic reserved set of the shared check, every
 * operator/provider credential the runner strips from agent environments (they have their own per-user Settings)
 * and every backend-only secret. Refusing them up front beats a variable that is silently ignored.
 */
export function checkQaapEnvVarNameOnBackend(name: string): QaapEnvVarNameIssue | undefined {
    const issue = checkQaapEnvVarName(name);
    if (issue) {
        return issue;
    }
    const upper = name.toUpperCase();
    if (SHARED_PROVIDER_ONLY_ENV.includes(upper)
        || PROVIDER_COMPAT_NAMES.includes(upper)
        || AGENT_ENV_PREFS.some(mapping => mapping.env.toUpperCase() === upper)
        || isQaapBackendOnlyEnvKey(name)) {
        return 'reserved';
    }
    return undefined;
}
