// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { SELECTED_AGENT_STORAGE_KEY } from '../common/qaap-agent-task-client';
import { globalAgentModelStorageKey } from '../common/qaap-agent-model-selection';
import {
    fetchQaapUserComposerPreferences,
    type QaapUserComposerPreferences,
} from '../common/qaap-user-composer-preferences';

let hydration: Promise<boolean> | undefined;

/**
 * Copies the account's composer choices into localStorage where the browser has none (a fresh profile,
 * another device, an automation browser), so the synchronous readers (`readStoredAgent`,
 * `readStoredAgentModel`) find them. A choice this browser already holds always wins. Runs once per page;
 * resolves true when something was written.
 */
export function hydrateQaapComposerPreferencesOnce(
    fetchPreferences: () => Promise<QaapUserComposerPreferences | undefined> = fetchQaapUserComposerPreferences,
): Promise<boolean> {
    hydration ??= fetchPreferences()
        .then(preferences => applyQaapComposerPreferencesToLocalStorage(preferences))
        .catch(() => false);
    return hydration;
}

/** Waits for the hydration at most `timeoutMs`, so a slow backend never holds the composer. */
export async function awaitQaapComposerPreferencesHydration(timeoutMs = 1500): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<boolean>(resolve => {
        timer = setTimeout(() => resolve(false), timeoutMs);
    });
    try {
        return await Promise.race([hydrateQaapComposerPreferencesOnce(), timeout]);
    } finally {
        if (timer !== undefined) {
            clearTimeout(timer);
        }
    }
}

export function applyQaapComposerPreferencesToLocalStorage(preferences: QaapUserComposerPreferences | undefined): boolean {
    if (!preferences || typeof window === 'undefined' || !window.localStorage) {
        return false;
    }
    let changed = false;
    try {
        const storage = window.localStorage;
        if (preferences.agentId && !storage.getItem(SELECTED_AGENT_STORAGE_KEY)) {
            storage.setItem(SELECTED_AGENT_STORAGE_KEY, preferences.agentId);
            changed = true;
        }
        for (const [agentId, model] of Object.entries(preferences.models ?? {})) {
            const key = globalAgentModelStorageKey(agentId);
            if (!storage.getItem(key)) {
                storage.setItem(key, JSON.stringify({ ...model, userChosen: true }));
                changed = true;
            }
        }
    } catch {
        return changed;
    }
    return changed;
}

/** Test seam: forget the page's hydration so a spec can run it again. */
export function resetQaapComposerPreferencesHydrationForTests(): void {
    hydration = undefined;
}
