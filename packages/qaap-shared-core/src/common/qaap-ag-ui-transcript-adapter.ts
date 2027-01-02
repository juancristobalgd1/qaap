// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { QaapAgentMessageDTO } from './qaap-agent-conversation-client';
import {
    computeAgentMessageWireDelta,
    isTraceEventsArrayImmutable,
    markTraceEventsArrayImmutable,
    recordTraceEventAppendTransition,
    recordTraceEventsAppendTransition,
    recordTraceEventsPatchTransition,
    type QaapAgentMessageWireDelta,
    type QaapAgentMessageWireSnapshot,
} from './qaap-agent-message-wire-delta';
import { applyQaapJsonPatch, type QaapJsonPatchOperation } from './qaap-ag-ui-json-patch';
import { createAgUiCliStreamEmitter } from './qaap-cli-ag-ui-stream';
import { unwrapQaapDispatchedToolRecord } from './qaap-agent-mcp-catalog-protocol';
import { filterQaiqStreamProcessLogLines } from './qaap-qaiq-stream';
import { resolveAgentMessageDisplayContent } from './qaap-transcript-trace-model';
import type { QaapTranscriptTraceEventDTO } from './qaap-transcript-trace-model';

/** activityType for Cursor-style execution traces in AG-UI ActivitySnapshot/Delta. */
export const QAAP_AG_UI_AGENT_TRACE_ACTIVITY_TYPE = 'qaap-agent-trace';

export interface QaapAgUiRunContext {
    readonly threadId?: string;
    readonly runId?: string;
    readonly parentRunId?: string;
}

/** Loose AG-UI event envelope (camelCase or SCREAMING_SNAKE). */
export type QaapAgUiEvent = Readonly<Record<string, unknown>> & {
    readonly type: string;
};

export interface QaapAgUiTraceReducerState {
    readonly agentMessageId: string;
    readonly run: QaapAgUiRunContext;
    readonly traceEvents: readonly QaapTranscriptTraceEventDTO[];
    readonly activities: Readonly<Record<string, { readonly activityType: string; readonly content: unknown }>>;
    readonly toolArgsById: Readonly<Record<string, string>>;
    /** Arguments written since {@link toolArgsById} was last copied: they win over it, and few enough to copy on every event. */
    readonly recentToolArgsById?: Readonly<Record<string, string>>;
    /** Single-entry hot tier in front of {@link recentToolArgsById} so repeated args deltas for the active tool call stay O(1). */
    readonly lastToolArg?: { readonly id: string; readonly args: string };
    /** The reply text of {@link traceEvents}. Unset: not known, it is read from the whole trace. */
    readonly replyText?: QaapAgUiReplyText;
    /** Two-tier functional id -> index(es) map for O(1) trace event patching without scanning `0..T-1`. */
    readonly traceIndex?: QaapAgUiTraceIdIndex;
}

/** What `resolveAgentMessageDisplayContent` returns for a trace, kept so that one more event does not join it all again. */
interface QaapAgUiReplyText {
    readonly text: string;
    /** The part of the text that comes before the last `assistant_text` event. */
    readonly head: string;
    /** Trimmed content of the last `assistant_text` event (empty when it is all whitespace or absent). */
    readonly lastTrimmed: string;
    /** Trailing whitespace after `lastTrimmed` on the last `assistant_text` event (empty when `lastTrimmed` is empty). */
    readonly lastTrailingWs: string;
    /** Position of the last `assistant_text` event, -1 when there is none. */
    readonly lastIndex: number;
}

interface QaapAgUiTraceIdIndex {
    readonly base: ReadonlyMap<string, number | readonly number[]>;
    readonly recent: ReadonlyMap<string, number | readonly number[]> | undefined;
    readonly length: number;
}

const NO_REPLY_TEXT: QaapAgUiReplyText = { text: '', head: '', lastTrimmed: '', lastTrailingWs: '', lastIndex: -1 };
const EMPTY_TRACE_INDEX_MAP: ReadonlyMap<string, number | readonly number[]> = new Map();
const EMPTY_TRACE_INDEX: QaapAgUiTraceIdIndex = { base: EMPTY_TRACE_INDEX_MAP, recent: undefined, length: 0 };
const UNINDEXED_TRACE = Symbol('unindexed');

/** More entries than this move from `recentToolArgsById` to `toolArgsById`. */
const RECENT_TOOL_ARGS_LIMIT = 64;
/** More entries than this move from `traceIndex.recent` to `traceIndex.base`. */
const RECENT_TRACE_INDEX_LIMIT = 64;

function joinReplyParts(head: string, trimmed: string): string {
    return head && trimmed ? `${head}\n\n${trimmed}` : head || trimmed;
}

function splitTrimmedContent(content: string | undefined): { readonly trimmed: string; readonly trailingWs: string } {
    if (!content) {
        return { trimmed: '', trailingWs: '' };
    }
    const trimmed = content.trim();
    if (!trimmed) {
        return { trimmed: '', trailingWs: '' };
    }
    const trimEndLength = content.trimEnd().length;
    return {
        trimmed,
        trailingWs: trimEndLength < content.length ? content.slice(trimEndLength) : '',
    };
}

/**
 * Incrementally updates `replyText` when `patchTraceAssistantText` modified `changedIndices`.
 * Avoids both O(T) prefix scanning and O(L) `.trim()` flattening of V8 ConsStrings on `contentAppend`.
 */
function patchReplyTextIncremental(
    state: QaapAgUiTraceReducerState,
    changedIndices: readonly number[],
    contentAppend: string | undefined,
): QaapAgUiReplyText | undefined {
    const { replyText } = state;
    if (!replyText || changedIndices.length !== 1 || changedIndices[0] !== replyText.lastIndex) {
        return undefined;
    }
    if (contentAppend === undefined || contentAppend.length === 0) {
        return replyText;
    }
    const { head, lastTrimmed, lastTrailingWs, lastIndex } = replyText;
    if (lastTrimmed.length === 0) {
        const { trimmed, trailingWs } = splitTrimmedContent(contentAppend);
        return {
            text: joinReplyParts(head, trimmed),
            head,
            lastTrimmed: trimmed,
            lastTrailingWs: trailingWs,
            lastIndex,
        };
    }
    const deltaTrimEnd = contentAppend.trimEnd();
    if (deltaTrimEnd.length === 0) {
        return {
            ...replyText,
            lastTrailingWs: lastTrailingWs.length > 0 ? `${lastTrailingWs}${contentAppend}` : contentAppend,
        };
    }
    const nextTrimmed = lastTrailingWs.length > 0
        ? `${lastTrimmed}${lastTrailingWs}${deltaTrimEnd}`
        : `${lastTrimmed}${deltaTrimEnd}`;
    const nextTrailingWs = deltaTrimEnd.length < contentAppend.length
        ? contentAppend.slice(deltaTrimEnd.length)
        : '';
    return {
        text: joinReplyParts(head, nextTrimmed),
        head,
        lastTrimmed: nextTrimmed,
        lastTrailingWs: nextTrailingWs,
        lastIndex,
    };
}

function addTraceIndexEntry(
    existing: number | readonly number[] | undefined,
    position: number,
): number | readonly number[] {
    if (existing === undefined) {
        return position;
    }
    return typeof existing === 'number' ? [existing, position] : [...existing, position];
}

function mergeTraceIndexEntries(
    left: number | readonly number[] | undefined,
    right: number | readonly number[],
): number | readonly number[] {
    if (left === undefined) {
        return right;
    }
    if (typeof left === 'number') {
        return typeof right === 'number' ? [left, right] : [left, ...right];
    }
    return typeof right === 'number' ? [...left, right] : [...left, ...right];
}

function buildTraceIdIndex(events: readonly QaapTranscriptTraceEventDTO[]): QaapAgUiTraceIdIndex {
    if (events.length === 0) {
        return EMPTY_TRACE_INDEX;
    }
    const base = new Map<string, number | readonly number[]>();
    for (let index = 0; index < events.length; index++) {
        const id = events[index].id;
        base.set(id, addTraceIndexEntry(base.get(id), index));
    }
    return { base, recent: undefined, length: events.length };
}

function appendTraceIdIndex(
    state: QaapAgUiTraceReducerState,
    id: string,
    position: number,
): QaapAgUiTraceIdIndex {
    const index = state.traceIndex;
    if (!index || index.length !== state.traceEvents.length) {
        const rebuiltBase = new Map<string, number | readonly number[]>();
        for (let i = 0; i < state.traceEvents.length; i++) {
            const existingId = state.traceEvents[i].id;
            rebuiltBase.set(existingId, addTraceIndexEntry(rebuiltBase.get(existingId), i));
        }
        rebuiltBase.set(id, addTraceIndexEntry(rebuiltBase.get(id), position));
        return { base: rebuiltBase, recent: undefined, length: position + 1 };
    }
    const recentSize = index.recent?.size ?? 0;
    if (recentSize < RECENT_TRACE_INDEX_LIMIT) {
        const recent = new Map<string, number | readonly number[]>(index.recent);
        recent.set(id, addTraceIndexEntry(recent.get(id), position));
        return {
            base: index.base,
            recent,
            length: position + 1,
        };
    }
    const mergedBase = new Map<string, number | readonly number[]>(index.base);
    if (index.recent) {
        for (const [key, entry] of index.recent) {
            mergedBase.set(key, mergeTraceIndexEntries(mergedBase.get(key), entry));
        }
    }
    mergedBase.set(id, addTraceIndexEntry(mergedBase.get(id), position));
    return { base: mergedBase, recent: undefined, length: position + 1 };
}

function lookupTraceIndices(
    state: QaapAgUiTraceReducerState,
    id: string,
): number | readonly number[] | undefined | typeof UNINDEXED_TRACE {
    const index = state.traceIndex;
    if (!index || index.length !== state.traceEvents.length) {
        // Signal unindexed state so callers fall back to a linear scan.
        return UNINDEXED_TRACE;
    }
    const fromBase = index.base.get(id);
    const fromRecent = index.recent?.get(id);
    if (fromBase === undefined) {
        return fromRecent;
    }
    if (fromRecent === undefined) {
        return fromBase;
    }
    return mergeTraceIndexEntries(fromBase, fromRecent);
}

function toolArgsOf(state: QaapAgUiTraceReducerState, toolCallId: string): string | undefined {
    if (state.lastToolArg && state.lastToolArg.id === toolCallId) {
        return state.lastToolArg.args;
    }
    return state.recentToolArgsById?.[toolCallId] ?? state.toolArgsById[toolCallId];
}

function withToolArgs(
    state: QaapAgUiTraceReducerState,
    toolCallId: string,
    args: string,
): Pick<QaapAgUiTraceReducerState, 'toolArgsById' | 'recentToolArgsById' | 'lastToolArg'> {
    if (state.lastToolArg && state.lastToolArg.id === toolCallId) {
        return {
            toolArgsById: state.toolArgsById,
            recentToolArgsById: state.recentToolArgsById,
            lastToolArg: { id: toolCallId, args },
        };
    }
    if (!state.lastToolArg) {
        return {
            toolArgsById: state.toolArgsById,
            recentToolArgsById: state.recentToolArgsById,
            lastToolArg: { id: toolCallId, args },
        };
    }
    const recentToolArgsById = { ...state.recentToolArgsById, [state.lastToolArg.id]: state.lastToolArg.args };
    return Object.keys(recentToolArgsById).length > RECENT_TOOL_ARGS_LIMIT
        ? {
            toolArgsById: { ...state.toolArgsById, ...recentToolArgsById },
            recentToolArgsById: undefined,
            lastToolArg: { id: toolCallId, args },
        }
        : {
            toolArgsById: state.toolArgsById,
            recentToolArgsById,
            lastToolArg: { id: toolCallId, args },
        };
}

export interface QaapAgUiAgentTraceActivityContent {
    readonly events?: readonly QaapTranscriptTraceEventDTO[];
}

export function createQaapAgUiTraceReducer(
    agentMessageId: string,
    run: QaapAgUiRunContext = {},
): QaapAgUiTraceReducerState {
    const traceEvents: QaapTranscriptTraceEventDTO[] = [];
    markTraceEventsArrayImmutable(traceEvents);
    return {
        agentMessageId,
        run,
        traceEvents,
        activities: {},
        toolArgsById: {},
        replyText: NO_REPLY_TEXT,
        traceIndex: EMPTY_TRACE_INDEX,
    };
}

export function toQaapAgUiWireSnapshot(
    reducer: QaapAgUiTraceReducerState,
    createdAt: number,
): QaapAgentMessageWireSnapshot {
    return {
        id: reducer.agentMessageId,
        role: 'agent',
        content: '',
        createdAt,
        traceEvents: isTraceEventsArrayImmutable(reducer.traceEvents)
            ? reducer.traceEvents as QaapTranscriptTraceEventDTO[]
            : [...reducer.traceEvents],
    };
}

export function buildAgentMessageFromQaapAgUiReducer(
    reducer: QaapAgUiTraceReducerState,
    createdAt: number,
): QaapAgentMessageDTO {
    const message: QaapAgentMessageDTO = {
        id: reducer.agentMessageId,
        role: 'agent',
        content: '',
        createdAt,
        traceEvents: isTraceEventsArrayImmutable(reducer.traceEvents)
            ? reducer.traceEvents as QaapTranscriptTraceEventDTO[]
            : [...reducer.traceEvents],
    };
    const content = reducer.replyText ? reducer.replyText.text : resolveAgentMessageDisplayContent(message);
    return content ? { ...message, content } : message;
}

/** Replay a settled QAIQ/Claude NDJSON log through the AG-UI reducer (store backfill when live stream missed rows). */
export function buildAgentMessageFromAgUiStructuredLog(
    agentId: string,
    agentMessageId: string,
    createdAt: number,
    log: string,
): QaapAgentMessageDTO | undefined {
    const emitter = createAgUiCliStreamEmitter(agentId);
    if (!emitter || !log.trim()) {
        return undefined;
    }
    let state: QaapAgUiTraceReducerState | undefined;
    const filtered = filterQaiqStreamProcessLogLines(log);
    for (const line of filtered.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) {
            continue;
        }
        for (const event of emitter.push(`${trimmed}\n`)) {
            state = applyQaapAgUiEventToReducer(state ?? createQaapAgUiTraceReducer(agentMessageId), event);
        }
    }
    if (!state || state.traceEvents.length === 0) {
        return undefined;
    }
    return buildAgentMessageFromQaapAgUiReducer(state, createdAt);
}

/** Map one AG-UI event into trace state and the smallest wire delta vs the previous snapshot. */
export function reduceQaapAgUiTranscriptEvent(
    previous: QaapAgUiTraceReducerState | undefined,
    event: QaapAgUiEvent,
    options: {
        readonly agentMessageId: string;
        readonly createdAt: number;
        readonly agentId: string;
    },
): { readonly next: QaapAgUiTraceReducerState; readonly delta: QaapAgentMessageWireDelta } {
    const base = previous ?? createQaapAgUiTraceReducer(options.agentMessageId);
    const next = applyQaapAgUiEventToReducer(base, event);
    const prevSnapshot = previous ? toQaapAgUiWireSnapshot(previous, options.createdAt) : undefined;
    const nextSnapshot = toQaapAgUiWireSnapshot(next, options.createdAt);
    const delta = computeAgentMessageWireDelta(prevSnapshot, nextSnapshot, options.agentId);
    return { next, delta };
}

export function applyQaapAgUiEventToReducer(
    state: QaapAgUiTraceReducerState,
    event: QaapAgUiEvent,
): QaapAgUiTraceReducerState {
    const type = normalizeQaapAgUiEventType(event.type);
    switch (type) {
        case 'RUN_STARTED':
            return {
                ...state,
                run: {
                    threadId: readString(event, 'threadId', 'thread_id') ?? state.run.threadId,
                    runId: readString(event, 'runId', 'run_id') ?? state.run.runId,
                    parentRunId: readString(event, 'parentRunId', 'parent_run_id') ?? state.run.parentRunId,
                },
            };
        case 'TOOL_CALL_START':
            return appendTraceToolCall(state, {
                type: 'tool_call',
                id: readString(event, 'toolCallId', 'tool_call_id') ?? readString(event, 'messageId', 'message_id') ?? `tool-${state.traceEvents.length}`,
                name: readString(event, 'toolCallName', 'tool_call_name', 'name') ?? 'tool',
                args: '',
                status: 'running',
            });
        case 'TOOL_CALL_ARGS': {
            const toolCallId = readString(event, 'toolCallId', 'tool_call_id');
            const delta = readString(event, 'delta', 'args');
            if (!toolCallId || delta === undefined || delta.length === 0) {
                return state;
            }
            const previousToolArgs = toolArgsOf(state, toolCallId) ?? '';
            const mergedArgs = `${previousToolArgs}${delta}`;
            return patchTraceToolCall(state, toolCallId, {
                args: mergedArgs,
                argsAppend: delta,
                expectedPrevArgs: previousToolArgs,
            });
        }
        case 'TOOL_CALL_RESULT': {
            const toolCallId = readString(event, 'toolCallId', 'tool_call_id');
            const result = readString(event, 'result', 'content');
            if (!toolCallId) {
                return state;
            }
            return patchTraceToolCall(state, toolCallId, {
                result,
                status: 'completed',
            });
        }
        case 'TOOL_CALL_END': {
            const toolCallId = readString(event, 'toolCallId', 'tool_call_id');
            if (!toolCallId) {
                return state;
            }
            return patchTraceToolCall(state, toolCallId, { status: 'completed' });
        }
        case 'TEXT_MESSAGE_START':
            return appendTraceAssistantText(state, {
                type: 'assistant_text',
                id: readString(event, 'messageId', 'message_id') ?? `text-${state.traceEvents.length}`,
                content: '',
                status: 'streaming',
            });
        case 'TEXT_MESSAGE_CONTENT': {
            const messageId = readString(event, 'messageId', 'message_id');
            const delta = readString(event, 'delta', 'content');
            if (!messageId || delta === undefined) {
                return state;
            }
            return patchTraceAssistantText(state, messageId, { contentAppend: delta });
        }
        case 'TEXT_MESSAGE_END': {
            const messageId = readString(event, 'messageId', 'message_id');
            if (!messageId) {
                return state;
            }
            return patchTraceAssistantText(state, messageId, { status: 'completed' });
        }
        case 'REASONING_MESSAGE_START':
        case 'REASONING_START':
            return appendTraceThought(state, {
                type: 'thought',
                id: readString(event, 'messageId', 'message_id') ?? `thought-${state.traceEvents.length}`,
                content: '',
                status: 'running',
            });
        case 'REASONING_MESSAGE_CONTENT':
        case 'REASONING_MESSAGE_CHUNK': {
            const messageId = readString(event, 'messageId', 'message_id');
            const delta = readString(event, 'delta', 'content');
            if (!messageId || delta === undefined) {
                return state;
            }
            return patchTraceThought(state, messageId, { contentAppend: delta });
        }
        case 'REASONING_MESSAGE_END':
        case 'REASONING_END': {
            const messageId = readString(event, 'messageId', 'message_id');
            if (!messageId) {
                return state;
            }
            return patchTraceThought(state, messageId, { status: 'completed' });
        }
        case 'ACTIVITY_SNAPSHOT':
            return applyActivitySnapshot(state, event);
        case 'ACTIVITY_DELTA':
            return applyActivityDelta(state, event);
        case 'RUN_ERROR':
            return appendTraceError(state, readString(event, 'message', 'error') ?? 'Agent run failed');
        default:
            return state;
    }
}

export function normalizeQaapAgUiEventType(type: string): string {
    if (type.includes('_')) {
        return type.toUpperCase();
    }
    return type.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase();
}

function readString(event: QaapAgUiEvent, ...keys: string[]): string | undefined {
    for (const key of keys) {
        const value = event[key];
        if (typeof value === 'string') {
            return value;
        }
    }
    return undefined;
}

function readPatch(event: QaapAgUiEvent): readonly QaapJsonPatchOperation[] {
    const patch = event.patch ?? event.delta;
    if (!Array.isArray(patch)) {
        return [];
    }
    return patch.filter((entry): entry is QaapJsonPatchOperation => (
        !!entry
        && typeof entry === 'object'
        && (entry.op === 'add' || entry.op === 'replace' || entry.op === 'remove')
        && typeof entry.path === 'string'
    ));
}

interface PatchTraceEventsResult {
    readonly events: readonly QaapTranscriptTraceEventDTO[];
    readonly changedIndices: readonly number[];
}

function patchTraceEventsLinear(
    events: readonly QaapTranscriptTraceEventDTO[],
    match: (event: QaapTranscriptTraceEventDTO) => boolean,
    patcher: (event: QaapTranscriptTraceEventDTO) => QaapTranscriptTraceEventDTO,
): PatchTraceEventsResult {
    let next: QaapTranscriptTraceEventDTO[] | undefined;
    const changedIndices: number[] = [];
    for (let index = 0; index < events.length; index++) {
        const event = events[index];
        if (!match(event)) {
            if (next) {
                next.push(event);
            }
            continue;
        }
        const patched = patcher(event);
        if (patched === event) {
            if (next) {
                next.push(event);
            }
            continue;
        }
        if (!next) {
            next = events.slice(0, index);
        }
        next.push(patched);
        changedIndices.push(index);
    }
    if (next) {
        markTraceEventsArrayImmutable(next);
    }
    return { events: next ?? events, changedIndices };
}

function patchTraceEventsById(
    state: QaapAgUiTraceReducerState,
    id: string,
    type: 'tool_call' | 'assistant_text' | 'thought',
    patcher: (event: QaapTranscriptTraceEventDTO) => QaapTranscriptTraceEventDTO,
): PatchTraceEventsResult {
    const lookedUp = lookupTraceIndices(state, id);
    if (lookedUp === UNINDEXED_TRACE) {
        return patchTraceEventsLinear(
            state.traceEvents,
            event => event.type === type && event.id === id,
            patcher,
        );
    }
    if (lookedUp === undefined) {
        return { events: state.traceEvents, changedIndices: [] };
    }
    const events = state.traceEvents;
    if (typeof lookedUp === 'number') {
        const event = events[lookedUp];
        if (event.type !== type) {
            return { events, changedIndices: [] };
        }
        const patched = patcher(event);
        if (patched === event) {
            return { events, changedIndices: [] };
        }
        const singleUpdatedEvents = events.slice();
        singleUpdatedEvents[lookedUp] = patched;
        markTraceEventsArrayImmutable(singleUpdatedEvents);
        return { events: singleUpdatedEvents, changedIndices: [lookedUp] };
    }
    let updatedEvents: QaapTranscriptTraceEventDTO[] | undefined;
    const changedIndices: number[] = [];
    for (let i = 0; i < lookedUp.length; i++) {
        const index = lookedUp[i];
        const event = events[index];
        if (event.type !== type) {
            continue;
        }
        const patched = patcher(event);
        if (patched === event) {
            continue;
        }
        if (!updatedEvents) {
            updatedEvents = events.slice();
        }
        updatedEvents[index] = patched;
        changedIndices.push(index);
    }
    if (updatedEvents) {
        markTraceEventsArrayImmutable(updatedEvents);
    }
    return { events: updatedEvents ?? events, changedIndices };
}

function appendTraceEventArray(
    previous: readonly QaapTranscriptTraceEventDTO[],
    event: QaapTranscriptTraceEventDTO,
): readonly QaapTranscriptTraceEventDTO[] {
    const next = [...previous, event];
    recordTraceEventsAppendTransition(previous, next);
    return next;
}

function appendTraceToolCall(
    state: QaapAgUiTraceReducerState,
    event: Extract<QaapTranscriptTraceEventDTO, { type: 'tool_call' }>,
): QaapAgUiTraceReducerState {
    const position = state.traceEvents.length;
    return {
        ...state,
        traceEvents: appendTraceEventArray(state.traceEvents, event),
        traceIndex: appendTraceIdIndex(state, event.id, position),
        ...withToolArgs(state, event.id, event.args),
    };
}

function patchTraceToolCall(
    state: QaapAgUiTraceReducerState,
    toolCallId: string,
    patch: {
        readonly args?: string;
        readonly argsAppend?: string;
        readonly expectedPrevArgs?: string;
        readonly result?: string;
        readonly status?: Extract<QaapTranscriptTraceEventDTO, { type: 'tool_call' }>['status'];
    },
): QaapAgUiTraceReducerState {
    const toolArgs = patch.args !== undefined
        ? withToolArgs(state, toolCallId, patch.args)
        : patch.argsAppend !== undefined
            ? withToolArgs(state, toolCallId, `${toolArgsOf(state, toolCallId) ?? ''}${patch.argsAppend}`)
            : undefined;
    let unwrappedAny = false;
    const { events: traceEvents, changedIndices } = patchTraceEventsById(
        state,
        toolCallId,
        'tool_call',
        event => {
            if (event.type !== 'tool_call') {
                return event;
            }
            const nextArgs = patch.args !== undefined
                ? patch.args
                : patch.argsAppend !== undefined
                    ? `${event.args ?? ''}${patch.argsAppend}`
                    : event.args;
            const nextResult = patch.result !== undefined ? patch.result : event.result;
            const nextStatus = patch.status ?? event.status;
            if (nextArgs === event.args && nextResult === event.result && nextStatus === event.status) {
                return event;
            }
            const next: Extract<QaapTranscriptTraceEventDTO, { type: 'tool_call' }> = {
                ...event,
                ...(patch.args !== undefined || patch.argsAppend !== undefined ? { args: nextArgs } : {}),
                ...(patch.result !== undefined ? { result: nextResult } : {}),
                ...(patch.status ? { status: nextStatus } : {}),
            };
            // Once its arguments are complete, an on-demand `qaaq_call` is shown as the Qaap tool it ran (display only).
            const finalEvent = next.status === 'running' || next.status === 'pending' ? next : unwrapQaapDispatchedToolRecord(next);
            if (finalEvent !== next) {
                unwrappedAny = true;
            }
            return finalEvent;
        },
    );
    if (traceEvents === state.traceEvents && !toolArgs) {
        return state;
    }
    if (!unwrappedAny && changedIndices.length === 1) {
        const index = changedIndices[0];
        const prevEvent = state.traceEvents[index];
        const nextEvent = traceEvents[index];
        if (prevEvent.type === 'tool_call' && nextEvent.type === 'tool_call') {
            if (patch.argsAppend !== undefined
                && patch.argsAppend.length > 0
                && patch.result === undefined
                && patch.status === undefined
                && (patch.expectedPrevArgs === undefined || (prevEvent.args ?? '') === patch.expectedPrevArgs)) {
                const baseLength = (prevEvent.args ?? '').length;
                recordTraceEventAppendTransition(prevEvent, nextEvent, 'args', patch.argsAppend, baseLength, nextEvent.args.length);
                recordTraceEventsPatchTransition(state.traceEvents, traceEvents, {
                    kind: 'patch_trace_event',
                    eventId: nextEvent.id,
                    argsAppend: patch.argsAppend,
                    argsBaseLength: baseLength,
                });
            } else if (patch.args === undefined && patch.argsAppend === undefined) {
                const status = prevEvent.status !== nextEvent.status ? nextEvent.status : undefined;
                if (patch.result === undefined) {
                    if (status !== undefined) {
                        recordTraceEventsPatchTransition(state.traceEvents, traceEvents, {
                            kind: 'patch_trace_event',
                            eventId: nextEvent.id,
                            status,
                        });
                    }
                } else if ((prevEvent.result ?? '') === '') {
                    const resultAppend = patch.result.length > 0 ? patch.result : undefined;
                    if (resultAppend !== undefined) {
                        recordTraceEventAppendTransition(prevEvent, nextEvent, 'result', resultAppend, 0, resultAppend.length);
                    }
                    if (resultAppend !== undefined || status !== undefined) {
                        recordTraceEventsPatchTransition(state.traceEvents, traceEvents, {
                            kind: 'patch_trace_event',
                            eventId: nextEvent.id,
                            ...(resultAppend ? { resultAppend, resultBaseLength: 0 } : {}),
                            ...(status ? { status } : {}),
                        });
                    }
                }
            }
        }
    }
    return { ...state, traceEvents, ...toolArgs };
}

function appendTraceAssistantText(
    state: QaapAgUiTraceReducerState,
    event: Extract<QaapTranscriptTraceEventDTO, { type: 'assistant_text' }>,
): QaapAgUiTraceReducerState {
    const position = state.traceEvents.length;
    const head = state.replyText?.text;
    let replyText: QaapAgUiReplyText | undefined;
    if (head !== undefined) {
        const { trimmed, trailingWs } = splitTrimmedContent(event.content);
        replyText = {
            text: joinReplyParts(head, trimmed),
            head,
            lastTrimmed: trimmed,
            lastTrailingWs: trailingWs,
            lastIndex: position,
        };
    }
    return {
        ...state,
        traceEvents: appendTraceEventArray(state.traceEvents, event),
        traceIndex: appendTraceIdIndex(state, event.id, position),
        replyText,
    };
}

function patchTraceAssistantText(
    state: QaapAgUiTraceReducerState,
    messageId: string,
    patch: { readonly contentAppend?: string; readonly status?: 'streaming' | 'completed' },
): QaapAgUiTraceReducerState {
    const { events: traceEvents, changedIndices } = patchTraceEventsById(
        state,
        messageId,
        'assistant_text',
        event => {
            if (event.type !== 'assistant_text') {
                return event;
            }
            const nextContent = patch.contentAppend !== undefined
                ? `${event.content ?? ''}${patch.contentAppend}`
                : event.content;
            const nextStatus = patch.status ?? event.status;
            if (nextContent === event.content && nextStatus === event.status) {
                return event;
            }
            return {
                ...event,
                ...(patch.contentAppend !== undefined ? { content: nextContent } : {}),
                ...(patch.status ? { status: nextStatus } : {}),
            };
        },
    );
    if (traceEvents === state.traceEvents) {
        return state;
    }
    if (changedIndices.length === 1) {
        const index = changedIndices[0];
        const prevEvent = state.traceEvents[index];
        const nextEvent = traceEvents[index];
        if (prevEvent.type === 'assistant_text' && nextEvent.type === 'assistant_text') {
            const contentAppend = patch.contentAppend && patch.contentAppend.length > 0 ? patch.contentAppend : undefined;
            const status = prevEvent.status !== nextEvent.status ? nextEvent.status : undefined;
            const baseLength = (prevEvent.content ?? '').length;
            if (contentAppend !== undefined) {
                recordTraceEventAppendTransition(prevEvent, nextEvent, 'content', contentAppend, baseLength, nextEvent.content.length);
            }
            if (contentAppend !== undefined || status !== undefined) {
                recordTraceEventsPatchTransition(state.traceEvents, traceEvents, {
                    kind: 'patch_trace_event',
                    eventId: nextEvent.id,
                    ...(contentAppend ? { contentAppend, contentBaseLength: baseLength } : {}),
                    ...(status ? { status } : {}),
                });
            }
        }
    }
    return {
        ...state,
        traceEvents,
        replyText: patchReplyTextIncremental(state, changedIndices, patch.contentAppend),
    };
}

function appendTraceThought(
    state: QaapAgUiTraceReducerState,
    event: Extract<QaapTranscriptTraceEventDTO, { type: 'thought' }>,
): QaapAgUiTraceReducerState {
    const position = state.traceEvents.length;
    return {
        ...state,
        traceEvents: appendTraceEventArray(state.traceEvents, event),
        traceIndex: appendTraceIdIndex(state, event.id, position),
    };
}

function patchTraceThought(
    state: QaapAgUiTraceReducerState,
    messageId: string,
    patch: { readonly contentAppend?: string; readonly status?: 'running' | 'completed' },
): QaapAgUiTraceReducerState {
    const { events: traceEvents, changedIndices } = patchTraceEventsById(
        state,
        messageId,
        'thought',
        event => {
            if (event.type !== 'thought') {
                return event;
            }
            const nextContent = patch.contentAppend !== undefined
                ? `${event.content ?? ''}${patch.contentAppend}`
                : event.content;
            const nextStatus = patch.status ?? event.status;
            if (nextContent === event.content && nextStatus === event.status) {
                return event;
            }
            return {
                ...event,
                ...(patch.contentAppend !== undefined ? { content: nextContent } : {}),
                ...(patch.status ? { status: nextStatus } : {}),
            };
        },
    );
    if (traceEvents === state.traceEvents) {
        return state;
    }
    if (changedIndices.length === 1) {
        const index = changedIndices[0];
        const prevEvent = state.traceEvents[index];
        const nextEvent = traceEvents[index];
        if (prevEvent.type === 'thought' && nextEvent.type === 'thought') {
            const contentAppend = patch.contentAppend && patch.contentAppend.length > 0 ? patch.contentAppend : undefined;
            const status = prevEvent.status !== nextEvent.status ? nextEvent.status : undefined;
            const baseLength = (prevEvent.content ?? '').length;
            if (contentAppend !== undefined) {
                recordTraceEventAppendTransition(prevEvent, nextEvent, 'content', contentAppend, baseLength, nextEvent.content.length);
            }
            if (contentAppend !== undefined || status !== undefined) {
                recordTraceEventsPatchTransition(state.traceEvents, traceEvents, {
                    kind: 'patch_trace_event',
                    eventId: nextEvent.id,
                    ...(contentAppend ? { contentAppend, contentBaseLength: baseLength } : {}),
                    ...(status ? { status } : {}),
                });
            }
        }
    }
    return { ...state, traceEvents };
}

function appendTraceError(state: QaapAgUiTraceReducerState, message: string): QaapAgUiTraceReducerState {
    const position = state.traceEvents.length;
    const id = `error-${position}`;
    return {
        ...state,
        traceEvents: appendTraceEventArray(state.traceEvents, { type: 'error', id, message }),
        traceIndex: appendTraceIdIndex(state, id, position),
    };
}

function applyActivitySnapshot(
    state: QaapAgUiTraceReducerState,
    event: QaapAgUiEvent,
): QaapAgUiTraceReducerState {
    const messageId = readString(event, 'messageId', 'message_id');
    const activityType = readString(event, 'activityType', 'activity_type');
    const content = event.content;
    if (!messageId || !activityType || content === undefined) {
        return state;
    }
    const activities = {
        ...state.activities,
        [messageId]: { activityType, content },
    };
    if (activityType !== QAAP_AG_UI_AGENT_TRACE_ACTIVITY_TYPE) {
        return { ...state, activities };
    }
    const events = parseAgentTraceActivityEvents(content);
    if (!events) {
        return { ...state, activities };
    }
    markTraceEventsArrayImmutable(events);
    return { ...state, activities, traceEvents: events, replyText: undefined, traceIndex: buildTraceIdIndex(events) };
}

function applyActivityDelta(
    state: QaapAgUiTraceReducerState,
    event: QaapAgUiEvent,
): QaapAgUiTraceReducerState {
    const messageId = readString(event, 'messageId', 'message_id');
    const activityType = readString(event, 'activityType', 'activity_type');
    const patch = readPatch(event);
    if (!messageId || !activityType || patch.length === 0) {
        return state;
    }
    const existing = state.activities[messageId];
    const baseContent = existing?.content ?? (activityType === QAAP_AG_UI_AGENT_TRACE_ACTIVITY_TYPE ? { events: state.traceEvents } : {});
    const nextContent = applyQaapJsonPatch(baseContent, patch);
    const activities = {
        ...state.activities,
        [messageId]: { activityType, content: nextContent },
    };
    if (activityType !== QAAP_AG_UI_AGENT_TRACE_ACTIVITY_TYPE) {
        return { ...state, activities };
    }
    const events = parseAgentTraceActivityEvents(nextContent);
    if (!events) {
        return { ...state, activities };
    }
    markTraceEventsArrayImmutable(events);
    return { ...state, activities, traceEvents: events, replyText: undefined, traceIndex: buildTraceIdIndex(events) };
}

function parseAgentTraceActivityEvents(content: unknown): QaapTranscriptTraceEventDTO[] | undefined {
    if (!content || typeof content !== 'object') {
        return undefined;
    }
    const events = (content as QaapAgUiAgentTraceActivityContent).events;
    if (!Array.isArray(events)) {
        return undefined;
    }
    return events.filter(isQaapTranscriptTraceEvent);
}

function isQaapTranscriptTraceEvent(value: unknown): value is QaapTranscriptTraceEventDTO {
    if (!value || typeof value !== 'object') {
        return false;
    }
    const type = (value as { type?: unknown }).type;
    return type === 'thought'
        || type === 'tool_call'
        || type === 'assistant_text'
        || type === 'error'
        || type === 'run_cancelled'
        || type === 'checkpoint';
}
