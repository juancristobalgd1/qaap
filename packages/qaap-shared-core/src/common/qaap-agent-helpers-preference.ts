// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/** Settings → General: agents may start helpers (delegated agents). Per user; `ai-features.*` so the backend reads it too. */
export const QAAP_AGENT_HELPERS_PREF = 'ai-features.agentHelpers.enabled';

/** On unless the person turned it off: anything that is not an explicit `false` counts as on. */
export function isQaapAgentHelpersPreferenceOn(value: unknown): boolean {
    return value !== false;
}
