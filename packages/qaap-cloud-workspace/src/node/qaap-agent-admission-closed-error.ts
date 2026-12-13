// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';

/** Recoverable rejection: clients must retain the user's draft and wait for an explicit retry. */
export class QaapAgentAdmissionClosedError extends Error {
    readonly code = 'QAAP_AGENT_ADMISSION_CLOSED';
    readonly retryable = true;

    constructor() {
        super(nls.localize('qaap/agentTasks/admissionClosed',
            'This server is draining and did not accept the request. Your changes were not saved; retry after reconnecting.'));
        this.name = 'QaapAgentAdmissionClosedError';
    }
}
