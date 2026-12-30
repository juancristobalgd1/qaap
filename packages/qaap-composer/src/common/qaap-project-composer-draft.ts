// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Session-scoped composer draft persistence, keyed per project.
 *
 * Used by composer surfaces that are addressed by project id rather than by conversation id —
 * the home "repos" sticky composer and the Agents Hub idle (pre-conversation) composer both
 * share a single durable draft per project, backed by `sessionStorage` so it survives an F5
 * reload but not a closed tab. Falls back to an in-memory value supplied by the caller when
 * `sessionStorage` is unavailable (e.g. private browsing).
 */

export function projectComposerDraftStorageKey(projectId: string): string {
    return `qaap.composerDraft.${projectId}`;
}

function unsentDraftStorageKey(projectId: string): string {
    return `qaap.composerUnsentDraft.${projectId}`;
}

/** Projects whose unsent draft is held by this page; one left by an earlier page load is not in here. */
const heldHere = new Set<string>();

/**
 * Keeps the text of a new task that waits for a decision of the user before the server stores it (the
 * dirty-workspace dialog): the composer is already empty then, so a reload used to lose the message. It has its own
 * key because the composer re-reads its draft on every render, which would put the text back behind the open dialog.
 * After a reload, {@link readProjectComposerDraft} gives it back as the draft. Returns the function that drops it.
 */
export function holdUnsentProjectComposerDraft(projectId: string, text: string): () => void {
    const key = unsentDraftStorageKey(projectId);
    heldHere.add(projectId);
    try {
        window.sessionStorage.setItem(key, text);
    } catch {
        // sessionStorage unavailable: the text lives in memory only, as before.
    }
    return () => {
        heldHere.delete(projectId);
        try {
            window.sessionStorage.removeItem(key);
        } catch {
            // Nothing was stored.
        }
    };
}

/** Moves an unsent draft an earlier page load left behind into the project's draft, before any newer text. */
function recoverUnsentDraft(projectId: string): void {
    if (heldHere.has(projectId)) {
        return;
    }
    const unsent = window.sessionStorage.getItem(unsentDraftStorageKey(projectId));
    if (unsent === null) {
        return;
    }
    const key = projectComposerDraftStorageKey(projectId);
    const draft = window.sessionStorage.getItem(key);
    window.sessionStorage.setItem(key, draft?.trim() && draft !== unsent ? `${unsent}\n\n${draft}` : unsent);
    window.sessionStorage.removeItem(unsentDraftStorageKey(projectId));
}

export function readProjectComposerDraft(projectId: string, inMemoryFallback: string): string {
    try {
        recoverUnsentDraft(projectId);
        const stored = window.sessionStorage.getItem(projectComposerDraftStorageKey(projectId));
        if (stored !== null) {
            return stored;
        }
    } catch {
        // sessionStorage unavailable (e.g. private browsing) — fall back to the in-memory draft below.
    }
    return inMemoryFallback;
}

export function writeProjectComposerDraft(projectId: string, value: string): void {
    try {
        const key = projectComposerDraftStorageKey(projectId);
        if (value) {
            window.sessionStorage.setItem(key, value);
        } else {
            window.sessionStorage.removeItem(key);
        }
    } catch {
        // sessionStorage unavailable — the caller's in-memory field still holds the draft for this session.
    }
}
