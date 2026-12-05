// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * The composer choices that follow the user's account: the last harness picked and, per harness, the last
 * model picked. The browser keeps its own copy in localStorage (fast, synchronous reads at render time); this
 * server copy only seeds a browser that has none (a fresh profile, another device, an automation browser),
 * so a new session no longer falls back to the default harness.
 */

export const QAAP_USER_COMPOSER_PREFERENCES_API_PATH = '/qaap/api/user-preferences/composer';

export interface QaapComposerModelPreference {
    readonly provider: string;
    readonly vendor: string;
    readonly modelId: string;
}

export interface QaapUserComposerPreferences {
    /** Harness id of the last pick (`codex`, `opencode`, …). */
    readonly agentId?: string;
    /** Harness id → the model last picked for it. */
    readonly models?: Readonly<Record<string, QaapComposerModelPreference>>;
}

const ID_PATTERN = /^[a-z0-9][a-z0-9._@/-]{0,63}$/i;
const MAX_FIELD_LENGTH = 200;
const MAX_MODELS = 40;

function cleanField(value: unknown): string | undefined {
    if (typeof value !== 'string') {
        return undefined;
    }
    const trimmed = value.trim();
    return trimmed && trimmed.length <= MAX_FIELD_LENGTH ? trimmed : undefined;
}

/**
 * Keeps only well-formed fields: a harness id, and per harness a model with provider, vendor and id. Anything
 * else is dropped, so the server never stores (and a browser never hydrates) arbitrary data.
 */
export function sanitizeQaapUserComposerPreferences(value: unknown): QaapUserComposerPreferences {
    if (!value || typeof value !== 'object') {
        return {};
    }
    const input = value as { agentId?: unknown; models?: unknown };
    const agentId = cleanField(input.agentId);
    const models: Record<string, QaapComposerModelPreference> = {};
    if (input.models && typeof input.models === 'object') {
        for (const [agent, raw] of Object.entries(input.models as Record<string, unknown>).slice(0, MAX_MODELS)) {
            if (!ID_PATTERN.test(agent) || !raw || typeof raw !== 'object') {
                continue;
            }
            const model = raw as { provider?: unknown; vendor?: unknown; modelId?: unknown };
            const provider = cleanField(model.provider);
            const vendor = cleanField(model.vendor);
            const modelId = cleanField(model.modelId);
            if (provider && vendor && modelId) {
                models[agent] = { provider, vendor, modelId };
            }
        }
    }
    return {
        ...(agentId && ID_PATTERN.test(agentId) ? { agentId } : {}),
        ...(Object.keys(models).length > 0 ? { models } : {}),
    };
}

/** `next` over `current`: a new harness replaces the old one, models merge per harness. */
export function mergeQaapUserComposerPreferences(
    current: QaapUserComposerPreferences,
    next: QaapUserComposerPreferences,
): QaapUserComposerPreferences {
    const models = { ...(current.models ?? {}), ...(next.models ?? {}) };
    const agentId = next.agentId ?? current.agentId;
    return {
        ...(agentId ? { agentId } : {}),
        ...(Object.keys(models).length > 0 ? { models } : {}),
    };
}

const SYNC_DELAY_MS = 800;
let pendingPatch: QaapUserComposerPreferences | undefined;
let pendingTimer: ReturnType<typeof setTimeout> | undefined;

function canSync(): boolean {
    return typeof window !== 'undefined' && typeof window.fetch === 'function' && typeof window.location?.origin === 'string';
}

/**
 * Queues a change for the account copy. Bursts (picking a harness writes the harness and its model) are sent
 * as one PUT after a short pause. Best effort: a failed request leaves the browser copy as the source.
 */
export function queueQaapUserComposerPreferences(patch: QaapUserComposerPreferences): void {
    if (!canSync()) {
        return;
    }
    pendingPatch = mergeQaapUserComposerPreferences(pendingPatch ?? {}, sanitizeQaapUserComposerPreferences(patch));
    if (pendingTimer !== undefined) {
        return;
    }
    pendingTimer = setTimeout(() => {
        pendingTimer = undefined;
        const body = pendingPatch;
        pendingPatch = undefined;
        if (!body || (!body.agentId && !body.models)) {
            return;
        }
        void window.fetch(QAAP_USER_COMPOSER_PREFERENCES_API_PATH, {
            method: 'PUT',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
        }).catch(() => undefined);
    }, SYNC_DELAY_MS);
}

/** The account copy, or `undefined` when signed out, offline or on a backend without the route. */
export async function fetchQaapUserComposerPreferences(): Promise<QaapUserComposerPreferences | undefined> {
    if (!canSync()) {
        return undefined;
    }
    try {
        const response = await window.fetch(QAAP_USER_COMPOSER_PREFERENCES_API_PATH, { credentials: 'same-origin' });
        if (!response.ok) {
            return undefined;
        }
        return sanitizeQaapUserComposerPreferences(await response.json());
    } catch {
        return undefined;
    }
}
