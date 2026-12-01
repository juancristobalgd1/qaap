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
const advancedBaselineByConversationId = new Map<string, string>();

/** Remembers the baseline a task commit of `conversationId` answered. */
export function rememberComposerTaskBaseline(conversationId: string, baseCommit: string | undefined): void {
    if (baseCommit && /^[0-9a-f]{40,64}$/.test(baseCommit)) {
        advancedBaselineByConversationId.set(conversationId, baseCommit);
    }
}

/** Forgets the remembered baselines (tests). */
export function clearComposerTaskBaselines(): void {
    advancedBaselineByConversationId.clear();
}

/**
 * Baseline for `summary`: the one the last composer commit answered, else the loaded conversation's (which
 * includes a persisted advanced baseline), else the summary's own.
 */
export function resolveComposerTaskBaseline(
    summary: { readonly id: string; readonly baselineCommit?: string },
    loadedConversation: (QaapTurnDiffConversationLike & { readonly id: string }) | undefined,
): string | undefined {
    const advanced = advancedBaselineByConversationId.get(summary.id);
    if (advanced) {
        return advanced;
    }
    if (loadedConversation?.id === summary.id) {
        return resolveTaskBaselineCommit(loadedConversation) ?? summary.baselineCommit;
    }
    return summary.baselineCommit;
}
