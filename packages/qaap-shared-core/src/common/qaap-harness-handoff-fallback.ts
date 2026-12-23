// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { isAgentOutOfQuota } from './qaap-agent-limit-reset';
import type { QaapAgentTaskAgentOption } from './qaap-agent-task-client';

/** Minimal catalog entry needed to pick an alternate harness when a turn hits a quota or model failure. */
export interface QaapFallbackHarnessCandidate {
    readonly id: string;
    readonly label: string;
    readonly available?: boolean;
    readonly session?: QaapAgentTaskAgentOption['session'];
    readonly limitResetAt?: number;
}

/** Chosen alternate harness for a 1-click "Continue with <harness>" recovery CTA. */
export interface QaapFallbackHarnessChoice {
    readonly agentId: string;
    readonly label: string;
}

const NON_FALLBACK_AGENT_IDS: ReadonlySet<string> = new Set([
    'shell',
    'theia-coder',
]);

const DEFAULT_FALLBACK_ORDER: readonly string[] = [
    'claude',
    'codex',
    'antigravity',
    'copilot',
    'opencode',
    'pi',
    'qaiq',
];

function fallbackOrderFor(failedId: string): readonly string[] {
    if (failedId === 'claude') {
        return ['codex', 'antigravity', 'copilot', 'opencode', 'pi', 'qaiq'];
    }
    if (failedId === 'codex') {
        return ['claude', 'antigravity', 'copilot', 'opencode', 'pi', 'qaiq'];
    }
    return DEFAULT_FALLBACK_ORDER;
}

function rankFallbackCandidate(
    candidate: QaapFallbackHarnessCandidate,
    order: readonly string[],
    catalogIndex: number,
): readonly [number, number, number] {
    const id = candidate.id.trim().toLowerCase();
    // Strongly prefer a harness whose session is confirmed signed-in over an unprobed ('unknown') one.
    const sessionTier = candidate.session === 'signed-in' ? 0 : 1;
    const preferredIndex = order.indexOf(id);
    const preferenceTier = preferredIndex >= 0 ? preferredIndex : order.length;
    return [sessionTier, preferenceTier, catalogIndex];
}

function compareRanks(a: readonly [number, number, number], b: readonly [number, number, number]): number {
    return (a[0] - b[0]) || (a[1] - b[1]) || (a[2] - b[2]);
}

/**
 * Picks the best ready alternate AI coding harness to continue a failed turn when the current
 * harness hit a usage limit, quota exhaustion, billing failure, or unavailable model.
 *
 * Excludes the failed harness itself, non-coding/internal entries (`shell`, `theia-coder`),
 * user-disabled harnesses, uninstalled (`available === false`) entries, and harnesses known
 * to be signed out (`session === 'signed-out'`) or out of quota themselves.
 */
export function selectFallbackHarnessForFailedTurn(input: {
    readonly failedAgentId: string | undefined;
    readonly agents: readonly QaapFallbackHarnessCandidate[];
    readonly disabledHarnessIds?: ReadonlySet<string>;
}): QaapFallbackHarnessChoice | undefined {
    const failedId = input.failedAgentId?.trim().toLowerCase() ?? '';
    const disabled = new Set<string>(
        input.disabledHarnessIds
            ? Array.from(input.disabledHarnessIds, id => id.trim().toLowerCase())
            : [],
    );
    const order = fallbackOrderFor(failedId);

    let best: { readonly choice: QaapFallbackHarnessChoice; readonly rank: readonly [number, number, number] } | undefined;

    for (let i = 0; i < input.agents.length; i++) {
        const agent = input.agents[i];
        const rawId = agent.id?.trim();
        const normalizedId = rawId?.toLowerCase();
        if (!rawId || !normalizedId) {
            continue;
        }
        if (normalizedId === failedId || NON_FALLBACK_AGENT_IDS.has(normalizedId) || disabled.has(normalizedId)) {
            continue;
        }
        if (agent.available === false) {
            continue;
        }
        if (agent.session === 'signed-out' || isAgentOutOfQuota(agent)) {
            continue;
        }
        const label = agent.label?.trim() || rawId;
        const rank = rankFallbackCandidate(agent, order, i);
        if (!best || compareRanks(rank, best.rank) < 0) {
            best = { choice: { agentId: rawId, label }, rank };
        }
    }

    return best?.choice;
}
