// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { QaapAgentConversationDTO, QaapAgentMessageDTO } from './qaap-agent-conversation-client';
import { QAAP_VISUAL_VERIFICATION_MARKER } from './qaap-visual-verification';
import {
    mergeSegmentTraceEvents,
    hasActiveQaapTraceWork,
    resolveAgentMessageDisplayContent,
    resolveQaapTranscriptTrace,
    sanitizeQaapTraceEchoes,
    type QaapTranscriptTraceEventDTO,
} from './qaap-transcript-trace-model';

export interface BackfillAgentMessageTraceOptions {
    /** When true, tail thought/text rows stay in running/streaming state (live turn). */
    readonly streamingTail?: boolean;
}

export interface BackfillConversationTraceResult {
    readonly conversation: QaapAgentConversationDTO;
    readonly changed: boolean;
}

export interface BackfillAgentMessageTraceResult {
    readonly message: QaapAgentMessageDTO;
    readonly changed: boolean;
}

const isUnsettledTraceEvent = (event: QaapTranscriptTraceEventDTO): boolean =>
    (event.type === 'thought' && event.status === 'running')
    || (event.type === 'assistant_text' && event.status === 'streaming')
    || (event.type === 'tool_call' && (event.status === 'pending' || event.status === 'running'));

/** Mark in-flight trace rows as settled after a turn completes or is recovered from disk. */
export function settleTraceEvents(
    events: readonly QaapTranscriptTraceEventDTO[],
): QaapTranscriptTraceEventDTO[] {
    if (!events.some(isUnsettledTraceEvent)) {
        return events as QaapTranscriptTraceEventDTO[];
    }
    const now = Date.now();
    return events.map(event => {
        if (event.type === 'thought' && event.status === 'running') {
            return { ...event, status: 'completed' as const, finishedAt: event.finishedAt ?? now };
        }
        if (event.type === 'assistant_text' && event.status === 'streaming') {
            return { ...event, status: 'completed' as const };
        }
        if (event.type === 'tool_call' && (event.status === 'pending' || event.status === 'running')) {
            return { ...event, status: 'completed' as const, finishedAt: event.finishedAt ?? now };
        }
        return event;
    });
}

export function backfillAgentMessageTraceEvents(
    message: QaapAgentMessageDTO,
    options: BackfillAgentMessageTraceOptions = {},
): BackfillAgentMessageTraceResult {
    if (message.role !== 'agent') {
        return { message, changed: false };
    }
    const segments = message.segments ?? [];
    const persisted = message.traceEvents ?? [];
    if (segments.length === 0 && persisted.length === 0) {
        return { message, changed: false };
    }
    const existing = sanitizeQaapTraceEchoes(persisted);
    let traceEvents: QaapTranscriptTraceEventDTO[] = existing;
    if (segments.length > 0 && !hasStructuredTraceEvents(existing)) {
        traceEvents = mergeSegmentTraceEvents(
            existing,
            segments,
            options.streamingTail ? { streaming: true } : undefined,
        );
    }
    if (!options.streamingTail) {
        traceEvents = settleTraceEvents(traceEvents);
    }
    const traceChanged = !traceEventsEqual(traceEvents, persisted);
    const base: QaapAgentMessageDTO = traceChanged ? { ...message, traceEvents } : message;
    const next = options.streamingTail ? base : compactAgentMessageTraceStorage(base);
    if (!traceChanged && next === base) {
        return { message, changed: false };
    }
    return { message: next, changed: true };
}

/**
 * Compact API projection of an agent message: ensures display {@link content} is populated when
 * empty, while omitting redundant {@link segments} whenever structured {@link traceEvents} are
 * already present (halving JSON payload size for trace-aware clients).
 */
export function materializeAgentMessageForCompactApi(message: QaapAgentMessageDTO): QaapAgentMessageDTO {
    if (message.role !== 'agent') {
        return message;
    }
    const hasTrace = (message.traceEvents?.length ?? 0) > 0 && hasStructuredTraceEvents(message.traceEvents!);
    const content = message.content ? message.content : resolveAgentMessageDisplayContent(message);
    const needsContent = Boolean(content && content !== message.content);
    const stripSegments = hasTrace && Boolean(message.segments?.length);
    if (!needsContent && !stripSegments) {
        return keepVisualEvidenceSegment(message);
    }
    if (stripSegments) {
        const { segments: _segments, ...withoutSegments } = message;
        return keepVisualEvidenceSegment(needsContent ? { ...withoutSegments, content } : withoutSegments);
    }
    return keepVisualEvidenceSegment({ ...message, content });
}

/** Remove duplicate legacy segments once settled traceEvents are authoritative. */
export function compactAgentMessageTraceStorage(message: QaapAgentMessageDTO): QaapAgentMessageDTO {
    return hasActiveQaapTraceWork(message) ? message : preferTraceFirstAgentMessageStorage(message);
}

/** Drop redundant segments when traceEvents are the live structured payload (streaming or settled). */
export function preferTraceFirstAgentMessageStorage(message: QaapAgentMessageDTO): QaapAgentMessageDTO {
    if (message.role !== 'agent' || !(message.traceEvents?.length ?? 0) || message.segments === undefined) {
        return message;
    }
    const { segments: _segments, ...withoutSegments } = message;
    return withoutSegments;
}

/**
 * Enrich agent rows for REST/detail consumers: derive {@link content} and legacy {@link segments}
 * from traceEvents when the AG-UI wire path left them empty.
 */
export function materializeAgentMessageForApi(message: QaapAgentMessageDTO): QaapAgentMessageDTO {
    if (message.role !== 'agent') {
        return message;
    }
    const trace = resolveQaapTranscriptTrace(message);
    let next = message;
    const content = resolveAgentMessageDisplayContent(message);
    if (content && content !== message.content) {
        next = { ...next, content };
    }
    const persistedCount = next.segments?.length ?? 0;
    if (trace.segments.length > 0 && (persistedCount === 0 || hasStructuredTraceEvents(message.traceEvents ?? []))) {
        next = { ...next, segments: [...trace.segments] };
    }
    return keepVisualEvidenceSegment(next);
}

/** Trace id of the evidence block re-attached after the turn (stable, so a second pass is a no-op). */
const QAAP_VISUAL_EVIDENCE_TRACE_ID = 'qaap-visual-evidence';

function keepVisualEvidenceSegment(message: QaapAgentMessageDTO): QaapAgentMessageDTO {
    const content = message.content ?? '';
    const markerAt = content.indexOf(QAAP_VISUAL_VERIFICATION_MARKER);
    if (markerAt < 0) {
        return message;
    }
    const divider = content.lastIndexOf('---', markerAt);
    const rawBlock = content.slice(divider >= 0 && !content.slice(divider + 3, markerAt).trim() ? divider : markerAt).trimEnd();
    const block = rawBlock.replace(QAAP_VISUAL_VERIFICATION_MARKER, '').replace(/\n{3,}/g, '\n\n').trimEnd();
    let next = message;
    if (next.traceEvents?.length && !next.traceEvents.some(event => event.type === 'assistant_text'
        && (event.id === QAAP_VISUAL_EVIDENCE_TRACE_ID || !!event.content?.includes(QAAP_VISUAL_VERIFICATION_MARKER)))) {
        next = {
            ...next,
            traceEvents: [...next.traceEvents, { type: 'assistant_text', id: QAAP_VISUAL_EVIDENCE_TRACE_ID, content: block, status: 'completed' }],
        };
    }
    if (next.segments?.length && !next.segments.some(segment => segment.type === 'text'
        && (segment.content === block || !!segment.content?.includes(QAAP_VISUAL_VERIFICATION_MARKER)))) {
        next = { ...next, segments: [...next.segments, { type: 'text', content: block }] };
    }
    return next;
}

export function materializeConversationForApiWithChanges(
    conversation: QaapAgentConversationDTO,
): BackfillConversationTraceResult {
    let changed = false;
    const messages = conversation.messages.map(message => {
        const materialized = materializeAgentMessageForApi(message);
        if (materialized.content !== message.content
            || (materialized.segments?.length ?? 0) !== (message.segments?.length ?? 0)) {
            changed = true;
        }
        return materialized;
    });
    return changed ? { conversation: { ...conversation, messages }, changed: true } : { conversation, changed: false };
}

export function backfillConversationTraceEvents(
    conversation: QaapAgentConversationDTO,
): BackfillConversationTraceResult {
    const source = conversation.messages;
    let lastAgentIndex = -1;
    if (conversation.status === 'streaming') {
        for (let i = source.length - 1; i >= 0; i--) {
            if (source[i].role === 'agent') {
                lastAgentIndex = i;
                break;
            }
        }
    }
    let updated: QaapAgentMessageDTO[] | undefined;
    for (let index = 0; index < source.length; index++) {
        const message = source[index];
        if (message.role !== 'agent') {
            continue;
        }
        const result = backfillAgentMessageTraceEvents(message, { streamingTail: index === lastAgentIndex });
        if (result.changed) {
            updated ??= source.slice();
            updated[index] = result.message;
        }
    }
    return updated ? { conversation: { ...conversation, messages: updated }, changed: true } : { conversation, changed: false };
}

function hasStructuredTraceEvents(events: readonly QaapTranscriptTraceEventDTO[]): boolean {
    return events.some(event => event.type === 'assistant_text' || event.type === 'thought' || event.type === 'tool_call');
}

function traceEventsEqual(
    left: readonly QaapTranscriptTraceEventDTO[],
    right: readonly QaapTranscriptTraceEventDTO[],
): boolean {
    if (left === right) {
        return true;
    }
    if (left.length !== right.length) {
        return false;
    }
    for (let index = 0; index < left.length; index++) {
        const event = left[index];
        const other = right[index];
        if (event === other) {
            continue;
        }
        if (event.type !== other.type || event.id !== other.id || JSON.stringify(event) !== JSON.stringify(other)) {
            return false;
        }
    }
    return true;
}
