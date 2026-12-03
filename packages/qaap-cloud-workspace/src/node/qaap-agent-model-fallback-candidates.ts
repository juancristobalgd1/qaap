// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { QaapCreateAgentTaskQaiqModel } from '../common/qaap-agent-task';
import { isPiAgent } from '@theia/qaap-shared-core/lib/common/qaap-agent-task-client';
import { listNativeAgentModels } from './qaap-agent-native-models';

/** OpenCode's live `opencode models` catalog is the source of its fallback chain too (see {@link discoveredFallbackModels}). */
const OPENCODE_AGENT_ID = 'opencode';

/**
 * The models the agent's CLI reports, as fallback candidates: Pi's owner listing (`pi --list-models` under the owner's
 * sign-in) and OpenCode's live `opencode models` catalog, the same list the picker shows. Pi lists only the providers
 * the owner signed in to, and the OpenCode curated list drifts from what the gateway serves (`opencode/beam-free` was
 * still listed while OpenCode answered "Model not found"), so the chain proposes only what the live catalog names.
 * Empty for other agents and while the live listing is not cached yet: the chain then uses the curated list.
 */
export function discoveredFallbackModels(agentId: string, ownerLogin: string | undefined): readonly QaapCreateAgentTaskQaiqModel[] {
    const normalized = agentId.trim().toLowerCase();
    if (!isPiAgent(agentId) && normalized !== OPENCODE_AGENT_ID) {
        return [];
    }
    return listNativeAgentModels(agentId, ownerLogin).map(option => ({
        provider: option.provider,
        vendor: option.vendor,
        modelId: option.modelId,
    }));
}
