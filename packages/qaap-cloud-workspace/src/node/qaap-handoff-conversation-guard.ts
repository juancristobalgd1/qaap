// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import { isQaapDesktopRuntime } from '@theia/qaap-adapters/lib/common/qaap-desktop-runtime';
import { isQaapHostedEnvironment } from '@theia/qaap-adapters/lib/common/qaap-hosted-runtime';
import { isQaapTenantBackendMode } from '@theia/qaap-adapters/lib/common/qaap-tenant-backend-auth';
import {
    isQaapConversationHandoffWritableHere,
    type QaapHandoffSide,
} from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-transfer-protocol';
import type { QaapAgentConversation } from '../common/qaap-agent-conversation';

/**
 * Which side of the desktop ↔ cloud handoff this backend is: a tenant or hosted backend is the cloud; the desktop app
 * (a packaged build runs with `NODE_ENV=production`) and local development are the local side.
 */
export function resolveQaapHandoffSide(env: NodeJS.ProcessEnv = process.env): QaapHandoffSide {
    if (isQaapTenantBackendMode(env)) {
        return 'cloud';
    }
    return !isQaapDesktopRuntime(env) && isQaapHostedEnvironment(env) ? 'cloud' : 'local';
}

/**
 * True when this backend holds the conversation's lease, so background services may act on it. A copy held by the
 * other side (a conversation that moved away, or the live view of a task that runs on a computer) is only displayed here.
 */
export function isQaapConversationWritableHere(conv: Pick<QaapAgentConversation, 'handoff'>, side: QaapHandoffSide = resolveQaapHandoffSide()): boolean {
    return isQaapConversationHandoffWritableHere(conv.handoff, side);
}

/** Error code of a refused turn on a conversation whose handoff lease is held by the other side. */
export const QAAP_HANDOFF_ELSEWHERE_CODE = 'handoff_elsewhere';

export class QaapHandoffElsewhereError extends Error {
    readonly code = QAAP_HANDOFF_ELSEWHERE_CODE;
    constructor(message: string) {
        super(message);
        this.name = 'QaapHandoffElsewhereError';
    }
}

/**
 * Refuses a new turn (message, retry) on a conversation that moved to the other side or is moving
 * (`doc/qaap-cloud-handoff.md`): only the lease owner writes. Conversations that never moved are unaffected.
 */
export function assertQaapConversationWritableHere(conv: Pick<QaapAgentConversation, 'handoff'>, side: QaapHandoffSide = resolveQaapHandoffSide()): void {
    if (isQaapConversationHandoffWritableHere(conv.handoff, side)) {
        return;
    }
    const state = conv.handoff?.state;
    if (conv.handoff?.arriving) {
        throw new QaapHandoffElsewhereError(nls.localize('theia/qaap/handoff/arriving',
            'This conversation is arriving from the cloud. Try again in a moment.'));
    }
    if (conv.handoff?.pendingDevice) {
        throw new QaapHandoffElsewhereError(nls.localize('theia/qaap/handoff/movingToDevice',
            'This conversation is moving to your computer. Try again in a moment.'));
    }
    if (state === 'moving' || state === 'returning') {
        throw new QaapHandoffElsewhereError(nls.localize('theia/qaap/handoff/inTransit',
            'This conversation is moving between this computer and Qaaq cloud. Try again in a moment.'));
    }
    throw new QaapHandoffElsewhereError(side === 'local'
        ? nls.localize('theia/qaap/handoff/inCloud', 'This conversation runs in Qaaq cloud now. Bring it back to continue it here.')
        : nls.localize('theia/qaap/handoff/onDesktop', 'This conversation went back to the desktop app. Continue it there.'));
}
