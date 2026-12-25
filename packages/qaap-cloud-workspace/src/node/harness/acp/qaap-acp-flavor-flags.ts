// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * The one place that decides which harnesses run through the ACP bridge (`qaap-acp-bridge-launch.ts`) and how their
 * per-flavor kill switch reads. It has no imports on purpose: the docker orchestrator forwards the same flags to the
 * tenant backends, and must not pull in the bridge's launch graph to do so.
 */

/** ACP flavors the bridge knows (`FLAVORS` in `resources/qaap-acp-bridge.mjs`). */
export type QaapAcpFlavorId = 'opencode' | 'copilot' | 'grok' | 'antigravity';

/** The kill switch of each flavor. Forwarded to tenant backends by the docker orchestrator. */
export const QAAP_ACP_FLAVOR_FLAGS: Readonly<Record<QaapAcpFlavorId, string>> = {
    opencode: 'QAAP_HARNESS_ACP_OPENCODE',
    copilot: 'QAAP_HARNESS_ACP_COPILOT',
    grok: 'QAAP_HARNESS_ACP_GROK',
    antigravity: 'QAAP_HARNESS_ACP_ANTIGRAVITY',
};

/**
 * Whether a flavor runs through ACP when its flag is unset or not a recognized word. Copilot, Grok and Antigravity
 * are on: their ACP path is the default and `0` is the kill switch. OpenCode keeps its native path until its ACP E2E
 * is green, so it stays opt-in with `1`.
 */
export const QAAP_ACP_FLAVOR_DEFAULT_ON: Readonly<Record<QaapAcpFlavorId, boolean>> = {
    opencode: false,
    copilot: true,
    grok: true,
    antigravity: true,
};

const QAAP_ACP_FLAG_ON_WORDS: ReadonlySet<string> = new Set(['1', 'true', 'on', 'yes']);
const QAAP_ACP_FLAG_OFF_WORDS: ReadonlySet<string> = new Set(['0', 'false', 'off', 'no']);

/**
 * The flag's value as `'1'` (on) or `'0'` (off), case-insensitive and trimmed. Undefined when the flag is unset or is
 * not one of the recognized words, so the flavor's default decides. Only this normalized form ever leaves the process.
 */
export function normalizeQaapAcpFlagValue(value: string | undefined): '0' | '1' | undefined {
    const normalized = value?.trim().toLowerCase();
    if (normalized === undefined || normalized === '') {
        return undefined;
    }
    if (QAAP_ACP_FLAG_ON_WORDS.has(normalized)) {
        return '1';
    }
    if (QAAP_ACP_FLAG_OFF_WORDS.has(normalized)) {
        return '0';
    }
    return undefined;
}

/** Whether a flavor runs through ACP: its normalized flag when set, otherwise its entry in {@link QAAP_ACP_FLAVOR_DEFAULT_ON}. */
export function isQaapAcpFlavorEnabled(flavor: QaapAcpFlavorId, env: NodeJS.ProcessEnv = process.env): boolean {
    const state = normalizeQaapAcpFlagValue(env[QAAP_ACP_FLAVOR_FLAGS[flavor]]);
    return state === undefined ? QAAP_ACP_FLAVOR_DEFAULT_ON[flavor] : state === '1';
}
