// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type {
    QaapAgentConversationDTO,
    QaapAgentConversationSummaryDTO,
    QaapAgentMessageDTO,
} from './qaap-transcript-agent-types';
import { fingerprintAgentSegments, fingerprintTurnProvenance } from './qaap-transcript-incremental-update';
import type { QaapTranscriptTraceEventDTO } from './qaap-transcript-agent-types';

export interface QaapTranscriptSseMessageEvent {
    readonly conversationId: string;
    readonly cwd: string;
    readonly message: QaapAgentMessageDTO;
}

/** Whether an SSE message payload can be merged into the open transcript without a refetch. */
export function canApplySseMessageDelta(
    conv: QaapAgentConversationDTO | undefined,
    conversationId: string,
    message: QaapAgentMessageDTO,
): conv is QaapAgentConversationDTO {
    if (!conv || conv.id !== conversationId) {
        return false;
    }
    const existingIndex = conv.messages.findIndex(entry => entry.id === message.id);
    if (existingIndex >= 0) {
        // Post-settlement patches (visual evidence, failure notes) reuse the settled
        // agent row id — merge them in place instead of forcing a refetch race.
        if (message.role === 'agent') {
            return !!message.segments?.length || !!message.traceEvents?.length || !!message.content?.trim();
        }
        return !!message.content?.trim();
    }
    if (message.role === 'user') {
        // A brand-new user message can start a turn directly from `idle` (e.g. drained queue
        // batch, PR autofix wake, goal-loop iteration, or another browser tab).
        return !!message.content?.trim();
    }
    if (conv.status !== 'streaming') {
        return false;
    }
    return !!message.segments?.length || !!message.traceEvents?.length || !!message.content?.trim();
}

/** Apply summary fields from an SSE `updated` event without refetching messages. */
export function applyConversationSummaryDelta(
    conv: QaapAgentConversationDTO,
    summary: QaapAgentConversationSummaryDTO,
): QaapAgentConversationDTO {
    return {
        ...conv,
        status: summary.status,
        updatedAt: Math.max(conv.updatedAt, summary.updatedAt),
        title: summary.title,
        ...(summary.autoApprove === false ? { autoApprove: false } : {}),
        ...(summary.linesAdded !== undefined ? { gitDiffAdded: summary.linesAdded } : {}),
        ...(summary.linesRemoved !== undefined ? { gitDiffRemoved: summary.linesRemoved } : {}),
        ...(summary.contextUsage ? { contextUsage: summary.contextUsage } : {}),
        ...(summary.contextWindowSize ? { contextWindowSize: summary.contextWindowSize } : {}),
        ...(summary.contextUsageEstimated ? { contextUsageEstimated: true } : {}),
        // Transient: a newer summary without the flag clears it, so the poll stops once the card is gone.
        secretRequestPending: summary.secretRequestPending === true ? true : undefined,
    };
}

/** Skip a debounced GET while SSE message deltas are still arriving. */
export function shouldSkipStreamingTranscriptRefetch(
    conv: QaapAgentConversationDTO | undefined,
    lastSseDeltaAt: number | undefined,
    graceMs = 12_000,
): boolean {
    if (!conv || conv.status !== 'streaming') {
        return false;
    }
    return lastSseDeltaAt !== undefined && Date.now() - lastSseDeltaAt < graceMs;
}

function fingerprintTraceEvents(events: readonly QaapTranscriptTraceEventDTO[] | undefined): string {
    return (events ?? []).map(event => {
        switch (event.type) {
            case 'thought':
            case 'assistant_text':
                return `${event.type}:${event.id}:${event.status}:${event.content.length}`;
            case 'tool_call':
                return [
                    event.type,
                    event.id,
                    event.status,
                    event.name,
                    event.args.length,
                    event.result?.length ?? 0,
                    event.parentId ?? '',
                ].join(':');
            case 'error':
                return `${event.type}:${event.id}:${event.message.length}`;
            default:
                return 'unknown';
        }
    }).join('|');
}

function agentMessageSnapshotFingerprint(message: QaapAgentMessageDTO): string {
    return [
        message.content ?? '',
        fingerprintAgentSegments(message.segments ?? []),
        fingerprintTraceEvents(message.traceEvents),
        // A turn-provenance re-seal changes nothing else on the row: without this the merge
        // below early-returns the unchanged conversation and the badge keeps the stale model.
        fingerprintTurnProvenance(message),
    ].join('|');
}

/** True when an SSE payload would change the in-memory agent/user row. */
export function agentMessageDeltaChanged(
    previous: QaapAgentMessageDTO,
    incoming: QaapAgentMessageDTO,
): boolean {
    if (previous.id !== incoming.id || previous.role !== incoming.role) {
        return true;
    }
    return agentMessageSnapshotFingerprint(previous) !== agentMessageSnapshotFingerprint(incoming);
}

/** Strip trailing optimistic user rows before painting another outbound bubble. */
export function stripTrailingPendingUserMessages(
    messages: readonly QaapAgentMessageDTO[],
): QaapAgentMessageDTO[] {
    let trimmed = [...messages];
    while (trimmed.length > 0) {
        const last = trimmed[trimmed.length - 1];
        if (last?.role === 'user' && last.id.startsWith('pending-user-')) {
            trimmed = trimmed.slice(0, -1);
            continue;
        }
        break;
    }
    return trimmed;
}

/**
 * Append (or replace) the optimistic pending-user row without duplicating a settled user turn.
 * Guards against double-tap submits and SSE/refetch races that already committed the user message.
 */
export function appendOptimisticPendingUserMessage(
    messages: readonly QaapAgentMessageDTO[],
    pending: QaapAgentMessageDTO,
): QaapAgentMessageDTO[] {
    const correlated = messages.some(message =>
        message.role === 'user' && message.clientMessageId === pending.id
    );
    if (correlated) {
        return messages.filter(message => message.id !== pending.id);
    }
    let replacedExistingPending = false;
    const withExistingPendingReplaced = messages.flatMap(message => {
        if (message.id !== pending.id) {
            return [message];
        }
        if (replacedExistingPending) {
            return [];
        }
        replacedExistingPending = true;
        return [pending];
    });
    if (replacedExistingPending) {
        return withExistingPendingReplaced;
    }
    const trimmed = stripTrailingPendingUserMessages(messages);
    const last = trimmed[trimmed.length - 1];
    const outbound = pending.content ?? '';
    if (last?.role === 'user' && !last.id.startsWith('pending-user-') && (last.content ?? '') === outbound) {
        return trimmed;
    }
    return [...trimmed, pending];
}

/** Adds a new message at the end, or before the reply of the turn it joined (see `joinedTurnOfMessageId`). */
export function withNewConversationMessage<T extends { readonly role: string; readonly runUserMessageId?: string; readonly joinedTurnOfMessageId?: string }>(
    messages: readonly T[], message: T,
): T[] {
    const reply = message.joinedTurnOfMessageId
        ? messages.findIndex(entry => entry.role === 'agent' && entry.runUserMessageId === message.joinedTurnOfMessageId)
        : -1;
    return reply < 0 ? [...messages, message] : [...messages.slice(0, reply), message, ...messages.slice(reply)];
}

/** Merge one live SSE message into the in-memory conversation snapshot. */
export function applyConversationMessageDelta(
    conv: QaapAgentConversationDTO,
    message: QaapAgentMessageDTO,
): QaapAgentConversationDTO {
    // Gather both matches in one pass. This is on the SSE hot path, where the old
    // findIndex + reduce pair scanned the complete transcript before constructing
    // the replacement array.
    let index = -1;
    const matchingPendingIndexes: number[] = [];
    for (let entryIndex = 0; entryIndex < conv.messages.length; entryIndex++) {
        const entry = conv.messages[entryIndex];
        if (entry?.id === message.id && index < 0) {
            index = entryIndex;
        }
        if (
            message.role === 'user'
            && entry?.role === 'user'
            && entry.id.startsWith('pending-user-')
            && (
                entry.id === message.clientMessageId
                || (!!message.clientMessageId && entry.clientMessageId === message.clientMessageId)
                || (entry.id.startsWith('pending-user-dispatch-') && (entry.content ?? '') === (message.content ?? ''))
                || (!message.clientMessageId && (entry.content ?? '') === (message.content ?? ''))
            )
        ) {
            matchingPendingIndexes.push(entryIndex);
        }
    }
    if (index >= 0) {
        const previous = conv.messages[index];
        if (previous && !agentMessageDeltaChanged(previous, message) && matchingPendingIndexes.length === 0) {
            return conv;
        }
    }
    const updatedAt = Math.max(conv.updatedAt, message.createdAt);
    let messages: QaapAgentMessageDTO[];
    if (matchingPendingIndexes.length > 0) {
        const matchingPending = new Set(matchingPendingIndexes);
        let inserted = false;
        messages = [];
        for (let entryIndex = 0; entryIndex < conv.messages.length; entryIndex++) {
            const entry = conv.messages[entryIndex];
            if (matchingPending.has(entryIndex)) {
                if (index < 0 && !inserted) {
                    messages.push(message);
                    inserted = true;
                }
                continue;
            }
            if (entry?.id === message.id) {
                if (!inserted) {
                    messages.push(message);
                    inserted = true;
                }
                continue;
            }
            if (entry) {
                messages.push(entry);
            }
        }
        if (!inserted) {
            messages.push(message);
        }
    } else if (index >= 0) {
        if (index === conv.messages.length - 1) {
            messages = conv.messages.slice(0, index).concat(message);
        } else {
            messages = conv.messages.map((entry, i) => (i === index ? message : entry));
        }
    } else {
        const last = conv.messages[conv.messages.length - 1];
        if (
            message.role === 'user'
            && last?.role === 'user'
            && last.id.startsWith('pending-user-')
        ) {
            messages = conv.messages.slice(0, -1).concat(message);
        } else {
            messages = withNewConversationMessage(conv.messages, message);
        }
    }
    let pendingUserMessages = conv.pendingUserMessages;
    if (message.role === 'user' && pendingUserMessages?.length) {
        const deliveredIds = new Set<string>([message.id]);
        if (message.clientMessageId) {
            deliveredIds.add(message.clientMessageId);
        }
        for (const batchedId of message.batchedFromMessageIds ?? []) {
            deliveredIds.add(batchedId);
        }
        for (const batchedClientId of message.batchedFromClientMessageIds ?? []) {
            deliveredIds.add(batchedClientId);
        }
        const remaining = pendingUserMessages.filter(item =>
            !deliveredIds.has(item.id) && !(item.clientMessageId && deliveredIds.has(item.clientMessageId))
        );
        if (remaining.length !== pendingUserMessages.length) {
            pendingUserMessages = remaining.length > 0 ? remaining : undefined;
        }
    }
    const nextStatus = conv.status === 'streaming'
        ? 'streaming'
        : (index < 0 && message.role === 'user' ? 'streaming' : conv.status);
    return {
        ...conv,
        messages,
        pendingUserMessages,
        status: nextStatus,
        updatedAt,
    };
}
