// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/** Bounded preview for the transcript. The review surface owns the full list. */
export interface QaapTurnFileSummary {
    readonly total: number;
    readonly files: readonly { readonly path: string; readonly status: string; readonly added: number; readonly removed: number }[];
}

export function summarizeTurnFiles(files: QaapTurnFileSummary['files']): QaapTurnFileSummary {
    return { total: files.length, files: files.slice(0, 6).map(({ path, status, added, removed }) => ({ path, status, added, removed })) };
}

/** The checkpoint fields the diff helpers read. */
export interface QaapTurnDiffCheckpointLike {
    readonly messageId: string;
    readonly commit: string;
    readonly kind?: 'pre-turn';
    readonly added?: number;
    readonly removed?: number;
}

/** The conversation fields the diff helpers read. */
export interface QaapTurnDiffConversationLike {
    readonly messages: ReadonlyArray<{ readonly id: string; readonly role: string }>;
    readonly checkpoints?: ReadonlyArray<QaapTurnDiffCheckpointLike>;
    /** Baseline moved forward by a composer task commit; wins over the first pre-turn checkpoint. */
    readonly taskBaselineCommit?: string;
}

/**
 * Task baseline commit: the baseline a composer task commit moved forward, else the first pre-turn snapshot of the
 * conversation's first user message. Same rule as
 * the backend's `resolveBaselineCommit`, so the client and the server name the same baseline.
 */
export function resolveTaskBaselineCommit(conv: QaapTurnDiffConversationLike): string | undefined {
    if (conv.taskBaselineCommit) {
        return conv.taskBaselineCommit;
    }
    const firstUser = conv.messages.find(message => message.role === 'user');
    if (!firstUser) {
        return undefined;
    }
    return (conv.checkpoints ?? [])
        .find(checkpoint => checkpoint.kind === 'pre-turn' && checkpoint.messageId === firstUser.id && !!checkpoint.commit)
        ?.commit;
}

/**
 * Line totals of the one turn that produced `agentMessageId`, from the post-turn checkpoint the backend wrote
 * when that turn settled (the user message before the agent reply owns it). Undefined when there is none.
 */
export function resolveTurnCheckpointStats(conv: QaapTurnDiffConversationLike, agentMessageId: string): { readonly added: number; readonly removed: number } | undefined {
    const last = resolveTurnCheckpoint(conv, agentMessageId);
    return last ? { added: last.added ?? 0, removed: last.removed ?? 0 } : undefined;
}

export function resolveTurnCheckpoint<T extends QaapTurnDiffCheckpointLike>(
    conv: QaapTurnDiffConversationLike & { readonly checkpoints?: readonly T[] }, agentMessageId: string,
): T | undefined {
    const index = conv.messages.findIndex(message => message.id === agentMessageId);
    if (index < 0) {
        return undefined;
    }
    let userMessageId: string | undefined;
    for (let position = index - 1; position >= 0; position--) {
        if (conv.messages[position].role === 'user') {
            userMessageId = conv.messages[position].id;
            break;
        }
    }
    if (!userMessageId) {
        return undefined;
    }
    const checkpoints: readonly T[] = conv.checkpoints ?? [];
    const settled = checkpoints.filter(checkpoint =>
        checkpoint.messageId === userMessageId && checkpoint.kind !== 'pre-turn'
        && checkpoint.added !== undefined && checkpoint.removed !== undefined);
    return settled[settled.length - 1];
}
