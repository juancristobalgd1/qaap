// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { QaapRemoteLiveView } from '@theia/qaap-adapters/lib/common/qaap-remote-control-protocol';
import type { TranscriptFollowUpEntry } from '@theia/qaap-transcript-overlay/lib/common/qaap-transcript-follow-up-queue';
import type {
    QaapAgentConversationDTO,
    QaapAgentConversationSummaryDTO,
    QaapAgentMessageDTO,
    QaapPendingUserMessageDTO,
} from './qaap-agent-conversation-client';
import type { QaapTranscriptUserImagePreview } from './qaap-transcript-user-image-preview';

/**
 * Collect every identifier (server message id, client correlation id, and batched source ids)
 * of user messages already present in a conversation transcript.
 */
export function collectDeliveredUserMessageIds(
    messages: readonly Pick<QaapAgentMessageDTO, 'role' | 'id' | 'clientMessageId' | 'batchedFromMessageIds' | 'batchedFromClientMessageIds'>[] | undefined,
): Set<string> {
    const delivered = new Set<string>();
    for (const message of messages ?? []) {
        if (message.role !== 'user') {
            continue;
        }
        delivered.add(message.id);
        if (message.clientMessageId) {
            delivered.add(message.clientMessageId);
        }
        for (const id of message.batchedFromMessageIds ?? []) {
            delivered.add(id);
        }
        for (const id of message.batchedFromClientMessageIds ?? []) {
            delivered.add(id);
        }
    }
    return delivered;
}

/** Rows only this client made: the composer queue's, and the optimistic row of a send. */
const LOCAL_PENDING_ID_PREFIXES: readonly string[] = ['local-queue-', 'pending-user-'];

/**
 * The cloud copy of a task on a linked computer shows the computer's queue and nothing else: no row this client made, and no
 * row at all once the computer says nothing waits. `live` is a state known from elsewhere (the summary); the newer of it and
 * the document's own decides, so an answer written before the queue ran cannot bring a row back. Any other conversation, and
 * one with nothing to drop, is returned as it is.
 */
export function keepComputerQueueOnly(conv: QaapAgentConversationDTO, live?: QaapRemoteLiveView): QaapAgentConversationDTO {
    const handoff = conv.handoff;
    const pending = conv.pendingUserMessages;
    if (!pending?.length || handoff?.state !== 'local' || !handoff.movedToDevice) {
        return conv;
    }
    const newest = live && live.seq > (handoff.live?.seq ?? -1) ? live : handoff.live;
    const kept = newest && !newest.queuedCount ? [] : pending.filter(item => !LOCAL_PENDING_ID_PREFIXES.some(prefix => item.id.startsWith(prefix)));
    return kept.length === pending.length ? conv : { ...conv, pendingUserMessages: kept.length > 0 ? kept : undefined };
}

/** Whether a pending queue row has already been delivered into the transcript. */
export function isPendingUserMessageDelivered(
    pending: Pick<QaapPendingUserMessageDTO, 'id' | 'clientMessageId'>,
    deliveredIds: ReadonlySet<string>,
): boolean {
    return deliveredIds.has(pending.id)
        || (!!pending.clientMessageId && deliveredIds.has(pending.clientMessageId));
}

/** Whether a local composer-queue entry has already been delivered into the transcript. */
export function isLocalFollowUpEntryDelivered(
    entry: Pick<TranscriptFollowUpEntry, 'serverPendingId' | 'clientMessageId'>,
    deliveredIds: ReadonlySet<string>,
): boolean {
    return (!!entry.serverPendingId && deliveredIds.has(entry.serverPendingId))
        || (!!entry.clientMessageId && deliveredIds.has(entry.clientMessageId));
}

/**
 * A queued message as the transcript paints it. Local composer-queue rows carry their attachment
 * previews so the queued bubble can show the same thumbnails as a sent user bubble.
 */
export interface QaapQueuedPendingUserMessage extends QaapPendingUserMessageDTO {
    readonly optimisticImagePreviews?: readonly QaapTranscriptUserImagePreview[];
}

/**
 * Conversation the queued follow-ups are painted into. While the turn is still starting the
 * transcript may not hold this conversation yet (no cached snapshot, or another one is open); the
 * follow-up must still show at once, so it is painted over an empty copy of the summary.
 */
export function resolveQueuedFollowUpBaseConversation(
    cached: QaapAgentConversationDTO | undefined,
    summary: QaapAgentConversationSummaryDTO,
): QaapAgentConversationDTO {
    if (cached?.id === summary.id) {
        return cached;
    }
    return {
        id: summary.id,
        cwd: summary.cwd,
        agentId: summary.agentId,
        title: summary.title,
        status: summary.status,
        createdAt: summary.createdAt,
        updatedAt: Date.now(),
        messages: [],
    };
}

/**
 * Merge durable server `pendingUserMessages` with the local composer follow-up queue so every
 * same-session multitask message is visible in the transcript footer immediately — even before
 * the mirror POST lands.
 */
export function mergePendingUserMessagesWithLocalQueue(
    serverPending: readonly QaapPendingUserMessageDTO[] | undefined,
    localQueue: readonly TranscriptFollowUpEntry[],
    sentMessages?: readonly Pick<QaapAgentMessageDTO, 'role' | 'id' | 'clientMessageId' | 'batchedFromMessageIds' | 'batchedFromClientMessageIds'>[],
): QaapQueuedPendingUserMessage[] {
    const deliveredIds = sentMessages?.length ? collectDeliveredUserMessageIds(sentMessages) : undefined;
    const merged: QaapQueuedPendingUserMessage[] = (serverPending ?? []).filter(item =>
        !deliveredIds || !isPendingUserMessageDelivered(item, deliveredIds)
    );
    const localDrafts = new Set(localQueue.map(entry => entry.draft));

    for (const [index, entry] of localQueue.entries()) {
        if (deliveredIds && isLocalFollowUpEntryDelivered(entry, deliveredIds)) {
            continue;
        }
        if (entry.serverPendingId && merged.some(item => item.id === entry.serverPendingId)) {
            continue;
        }
        if (entry.clientMessageId && merged.some(item => item.clientMessageId === entry.clientMessageId || item.id === entry.clientMessageId)) {
            continue;
        }
        if (merged.some(item => item.content === entry.draft)) {
            continue;
        }
        merged.push({
            id: entry.serverPendingId ?? `local-queue-${index}-${stableDraftKey(entry.draft)}`,
            content: entry.draft,
            createdAt: Date.now(),
            turnAgentId: entry.selectedAgentId,
            clientMessageId: entry.clientMessageId ?? entry.serverPendingId,
            optimisticImagePreviews: entry.imagePreviews,
        });
    }

    // Drop optimistic local-only rows whose draft left the composer queue.
    return merged.filter(item => {
        if (!item.id.startsWith('local-queue-')) {
            return true;
        }
        return localDrafts.has(item.content);
    });
}

function stableDraftKey(draft: string): string {
    let hash = 0;
    for (let i = 0; i < draft.length; i += 1) {
        hash = ((hash << 5) - hash) + draft.charCodeAt(i);
        hash |= 0;
    }
    return Math.abs(hash).toString(36);
}
