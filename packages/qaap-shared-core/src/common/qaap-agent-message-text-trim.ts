// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { QaapAgentConversationDTO, QaapAgentMessageDTO } from './qaap-agent-conversation-client';
import { parseDiffStatsFromText, textInvokesGit } from './qaap-agent-conversation-list-metrics';
import { isAgentToolResultFailure } from './qaap-transcript-content-display';
import { extractDevPreviewUrlFromAgentText } from './qaap-transcript-preview-offer';
import { hasActiveQaapTraceWork, type QaapTranscriptTraceEventDTO } from './qaap-transcript-trace-model';

/*
 * A settled agent turn carries the whole output of every tool call and all its reasoning, which is most of the bytes
 * of a conversation, and the transcript shows none of it until a terminal card is opened. Clients that ask for it
 * (`trim=1`) get the start and the end of those texts plus a marker; the full text of one event is read from
 * `GET /:id/messages/:messageId/events/:eventId`. Only the response is trimmed: the stored conversation never is.
 */

/** Where the full text of a trimmed trace event is, and how long it is. */
export interface QaapTrimmedTextRef {
    readonly conversationId: string;
    readonly messageId: string;
    readonly eventId: string;
    /** Length of the full text (`result` of a tool call, `content` of a thought). */
    readonly length: number;
}

/** Texts up to this length are always sent whole. */
export const QAAP_TRIM_MIN_CHARS = 1_200;
/** A refusal is read from the first 600 characters of a result (`isTranscriptToolCallRejected`). */
const TOOL_RESULT_HEAD_CHARS = 600;
const TOOL_RESULT_TAIL_CHARS = 200;
/** The transcript shows at most 120 characters of a thought next to tool calls. */
const THOUGHT_HEAD_CHARS = 300;
const TRIM_SEPARATOR = '\n…\n';

/**
 * Tools whose result the transcript reads beyond its first lines: file edits (diff counts), subagents and helpers
 * (child state), questions, plans and to-dos, web search (the list of sites) and Qaap's own preview / device tools.
 */
const PARSED_RESULT_TOOL_PATTERN = /edit|write|create|patch|replace|update|modify|apply|delete|agent|task|todo|plan|question|secret|skill|web.?search|qaa[pq]|preview_|device_|notebook/i;

/** Parsed by nobody, though its name says so: the list of agents and models is long. */
const LISTING_TOOL_PATTERN = /qaaq_list_agents$/;

const trimmedEvents = new WeakMap<QaapTranscriptTraceEventDTO, string | false>();

function cutText(text: string, head: number, tail: number): string {
    // Never split a surrogate pair: a lone half does not survive UTF-8.
    const headEnd = /[\uD800-\uDBFF]/.test(text[head - 1]) ? head - 1 : head;
    let tailStart = text.length - tail;
    if (tail > 0 && /[\uDC00-\uDFFF]/.test(text[tailStart])) {
        tailStart++;
    }
    return `${text.slice(0, headEnd)}${TRIM_SEPARATOR}${tail > 0 ? text.slice(tailStart) : ''}`;
}

function sameDiffStats(full: string, preview: string): boolean {
    const left = parseDiffStatsFromText(full);
    const right = parseDiffStatsFromText(preview);
    return left?.added === right?.added && left?.removed === right?.removed;
}

/** What the client derives from the text without showing it must not change with the trim. */
function keepsDerivedFacts(full: string, preview: string): boolean {
    return textInvokesGit(full) === textInvokesGit(preview)
        && extractDevPreviewUrlFromAgentText(full) === extractDevPreviewUrlFromAgentText(preview)
        && sameDiffStats(full, preview);
}

/** The short text sent instead of the event's, or `false` when the event has to be sent whole. */
function resolveTrimmedText(event: QaapTranscriptTraceEventDTO): string | false {
    if (event.type === 'thought') {
        if (event.content.length <= QAAP_TRIM_MIN_CHARS) {
            return false;
        }
        const preview = cutText(event.content, THOUGHT_HEAD_CHARS, 0);
        return keepsDerivedFacts(event.content, preview) && preview;
    }
    if (event.type !== 'tool_call' || !event.result || event.result.length <= QAAP_TRIM_MIN_CHARS || PARSED_RESULT_TOOL_PATTERN.test(event.name) && !LISTING_TOOL_PATTERN.test(event.name)) {
        return false;
    }
    const preview = cutText(event.result, TOOL_RESULT_HEAD_CHARS, TOOL_RESULT_TAIL_CHARS);
    return isAgentToolResultFailure(event.result, { toolName: event.name }) === isAgentToolResultFailure(preview, { toolName: event.name })
        && keepsDerivedFacts(event.result, preview)
        && preview;
}

function trimTraceEvent(conversationId: string, messageId: string, event: QaapTranscriptTraceEventDTO): QaapTranscriptTraceEventDTO {
    if (event.type !== 'thought' && event.type !== 'tool_call') {
        return event;
    }
    // Stored events are replaced, never mutated, so the scan of a long output runs once per event.
    let preview = trimmedEvents.get(event);
    if (preview === undefined) {
        preview = resolveTrimmedText(event);
        trimmedEvents.set(event, preview);
    }
    if (preview === false) {
        return event;
    }
    const trimmed = (length: number): QaapTrimmedTextRef => ({ conversationId, messageId, eventId: event.id, length });
    return event.type === 'thought'
        ? { ...event, content: preview, trimmed: trimmed(event.content.length) }
        : { ...event, result: preview, trimmed: trimmed(event.result!.length) };
}

/**
 * The message with its long tool results and thoughts cut, or the same object when nothing is cut. A turn that is
 * still running is sent whole (live deltas append to its texts), and so are a failed turn, whose error card quotes
 * tool output, and a turn without tool calls, whose reasoning the transcript shows in full.
 */
export function trimAgentMessageText(conversationId: string, message: QaapAgentMessageDTO): QaapAgentMessageDTO {
    const events = message.traceEvents;
    if (message.role !== 'agent' || !events?.length || message.runActive || message.error?.trim()
        || !events.some(event => event.type === 'tool_call') || hasActiveQaapTraceWork(message)) {
        return message;
    }
    // The full text is looked up by event id: a repeated id (old migrated turns) cannot be, so it stays whole.
    const ids = new Set<string>();
    const repeated = new Set<string>();
    for (const { id } of events) {
        (ids.has(id) ? repeated : ids).add(id);
    }
    let changed = false;
    const traceEvents = events.map(event => {
        const next = repeated.has(event.id) ? event : trimTraceEvent(conversationId, message.id, event);
        changed ||= next !== event;
        return next;
    });
    return changed ? { ...message, traceEvents } : message;
}

/** {@link trimAgentMessageText} over a page of messages. The newest answer of a streaming conversation stays whole. */
export function trimConversationMessagesText(
    conversationId: string,
    messages: readonly QaapAgentMessageDTO[],
    options: { readonly streaming: boolean },
): QaapAgentMessageDTO[] {
    const lastAgentIndex = options.streaming ? messages.map(message => message.role).lastIndexOf('agent') : -1;
    return messages.map((message, index) => index === lastAgentIndex ? message : trimAgentMessageText(conversationId, message));
}

export function hasTrimmedText(message: QaapAgentMessageDTO): boolean {
    return message.traceEvents?.some(event => (event.type === 'thought' || event.type === 'tool_call') && !!event.trimmed) ?? false;
}

export function conversationHasTrimmedText(conversation: Pick<QaapAgentConversationDTO, 'messages'>): boolean {
    return conversation.messages.some(hasTrimmedText);
}

function traceTextLength(event: QaapTranscriptTraceEventDTO): number {
    switch (event.type) {
        case 'thought': return event.trimmed?.length ?? event.content.length;
        case 'tool_call': return event.trimmed?.length ?? event.result?.length ?? 0;
        case 'assistant_text': return event.content.length;
        default: return 0;
    }
}

/** True when `loaded` is `fetched` with its full texts: same events in the same state, each text of the same full length. */
function isFullTextOf(loaded: QaapAgentMessageDTO, fetched: QaapAgentMessageDTO): boolean {
    const left = loaded.traceEvents ?? [];
    const right = fetched.traceEvents ?? [];
    return left.length === right.length && left.every((event, index) => {
        const other = right[index];
        return event.type === other.type && event.id === other.id && traceTextLength(event) === traceTextLength(other)
            && (!('status' in event) || !('status' in other) || event.status === other.status);
    });
}

/**
 * Keeps the full texts this client already has (a turn it watched live, for example) when a fetched document brings
 * the same message trimmed, so a refresh never swaps text the reader can open for its short form.
 */
export function keepLoadedFullText(
    loaded: QaapAgentConversationDTO | undefined,
    fetched: QaapAgentConversationDTO,
): QaapAgentConversationDTO {
    if (!loaded || loaded.id !== fetched.id || loaded === fetched) {
        return fetched;
    }
    const byId = new Map(loaded.messages.map(message => [message.id, message]));
    let changed = false;
    const messages = fetched.messages.map(message => {
        const existing = hasTrimmedText(message) ? byId.get(message.id) : undefined;
        if (!existing || hasTrimmedText(existing) || !isFullTextOf(existing, message)) {
            return message;
        }
        changed = true;
        return { ...message, traceEvents: existing.traceEvents };
    });
    return changed ? { ...fetched, messages } : fetched;
}
