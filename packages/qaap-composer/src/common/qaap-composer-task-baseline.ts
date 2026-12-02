// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { resolveTaskBaselineCommit, type QaapTurnDiffConversationLike } from '@theia/qaap-shared-core/lib/common/qaap-turn-diff-stats';

/**
 * The task baseline the composer sends with a commit and uses to scope the Changes list.
 *
 * Each task commit made from the composer moves the baseline forward (the server answers it as `baseCommit`):
 * the committed paths are no longer "task changes since the baseline". The composer's mount closure holds the
 * summary from mount time, so resending its `baselineCommit` made the next commit of the same file a 409
 * ("pre-task dirt the task also changed"). The conversation persists the advanced baseline when the git
 * action is recorded; until that round trip lands (or when it fails) the last one answered by the server wins.
 */
interface RememberedTaskBaseline {
    readonly baseCommit: string;
    /** The conversation's persisted `taskBaselineCommit` when this was remembered (undefined: none yet). */
    readonly supersedes: string | undefined;
}

const advancedBaselineByConversationId = new Map<string, RememberedTaskBaseline>();

/**
 * Remembers the baseline a task commit of `conversationId` answered. `persistedBefore` is the conversation's
 * `taskBaselineCommit` as loaded at that moment: once the loaded conversation carries a different one (this
 * tab's own record landing, or a commit from another tab), the conversation is newer and wins.
 */
export function rememberComposerTaskBaseline(conversationId: string, baseCommit: string | undefined, persistedBefore?: string): void {
    if (baseCommit && /^[0-9a-f]{40,64}$/.test(baseCommit)) {
        advancedBaselineByConversationId.set(conversationId, { baseCommit, supersedes: persistedBefore });
    }
}

/** Forgets the remembered baselines (tests). */
export function clearComposerTaskBaselines(): void {
    advancedBaselineByConversationId.clear();
}

/**
 * Baseline for `summary`: the one the last composer commit answered, until the loaded conversation persists a
 * newer one; else the loaded conversation's (which includes a persisted advanced baseline); else the summary's.
 */
export function resolveComposerTaskBaseline(
    summary: { readonly id: string; readonly baselineCommit?: string },
    loadedConversation: (QaapTurnDiffConversationLike & { readonly id: string }) | undefined,
): string | undefined {
    const loaded = loadedConversation?.id === summary.id ? loadedConversation : undefined;
    const remembered = advancedBaselineByConversationId.get(summary.id);
    if (remembered) {
        const persisted = loaded?.taskBaselineCommit;
        if (!persisted || persisted === remembered.supersedes) {
            return remembered.baseCommit;
        }
        // The conversation moved on after this was remembered: it is the newer state.
        advancedBaselineByConversationId.delete(summary.id);
    }
    if (loaded) {
        return resolveTaskBaselineCommit(loaded) ?? summary.baselineCommit;
    }
    return summary.baselineCommit;
}
