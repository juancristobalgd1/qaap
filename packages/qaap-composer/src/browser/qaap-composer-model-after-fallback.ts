// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { QaapAgentMessageDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import type { QaapCreateAgentTaskQaiqModel } from '@theia/qaap-shared-core/lib/common/qaap-agent-task-client';

const sameModel = (left: QaapCreateAgentTaskQaiqModel | undefined, right: QaapCreateAgentTaskQaiqModel | undefined): boolean =>
    !!left && !!right && left.modelId.trim().toLowerCase() === right.modelId.trim().toLowerCase();

/**
 * The model the composer should switch to after the last turn moved to a fallback model, or `undefined` to keep it.
 *
 * The backend already makes the fallback the conversation's model, so the next turn runs on it, but the composer reads
 * its prefs once per conversation and kept showing the model that did not answer ("DeepSeek" over a turn flint ran).
 * Only switches while the composer still shows the model that was replaced: a model the user picked since is theirs.
 */
export function resolveComposerModelAfterFallback(
    messages: readonly QaapAgentMessageDTO[] | undefined,
    composerModel: QaapCreateAgentTaskQaiqModel | undefined,
): QaapCreateAgentTaskQaiqModel | undefined {
    const lastUser = messages ? [...messages].reverse().find(message => message.role === 'user') : undefined;
    const from = lastUser?.fallbackFromModel;
    const used = lastUser?.turnAgentModel;
    if (!from || !used || sameModel(from, used)) {
        return undefined;
    }
    return sameModel(composerModel, from) ? used : undefined;
}
