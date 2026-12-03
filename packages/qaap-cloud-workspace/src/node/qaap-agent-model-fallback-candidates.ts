// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { QaapCreateAgentTaskQaiqModel } from '../common/qaap-agent-task';
import { isPiAgent } from '@theia/qaap-shared-core/lib/common/qaap-agent-task-client';
import {
    agentTurnOpencodeSuggestedModelIds,
    opencodeSuggestedModelIds,
    type QaapAgentModelFallbackEvidence,
} from '../common/qaap-agent-model-fallback';
import { expireNativeAgentModels, listNativeAgentModels } from './qaap-agent-native-models';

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

/**
 * The ids OpenCode suggested in a "Model not found: opencode/x. Did you mean: a, b?" failure (`log` for a standalone
 * task, a turn's evidence for a conversation), to be tried before the catalog's candidates: they come from the binary
 * that runs the tasks, so they are right even when the backend's own listing is stale. A suggestion also proves the
 * cached catalog wrong, so it is marked stale: the next picker request relists (with `--refresh`) instead of
 * serving it for hours. Empty for other agents and for failures without suggestions.
 */
export function suggestedFallbackModelIds(agentId: string, failure: string | QaapAgentModelFallbackEvidence | undefined): readonly string[] {
    if (agentId.trim().toLowerCase() !== OPENCODE_AGENT_ID) {
        return [];
    }
    const ids = typeof failure === 'string' ? opencodeSuggestedModelIds(failure) : agentTurnOpencodeSuggestedModelIds(failure);
    if (ids.length > 0) {
        expireNativeAgentModels(OPENCODE_AGENT_ID);
    }
    return ids;
}
