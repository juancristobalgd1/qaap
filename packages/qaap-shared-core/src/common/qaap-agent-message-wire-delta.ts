// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { QaapAgentMessageDTO, QaapAgentMessageSegmentDTO } from './qaap-agent-conversation-client';
import { usesStructuredAgentTranscript } from './qaap-agent-task-client';
import type { QaapAgentWireCompressionEncoding } from './qaap-agent-wire-encoding';
import {
    fingerprintQaapTraceEvent,
    type QaapTranscriptTraceEventDTO,
} from './qaap-transcript-trace-model';

/** Incremental wire ops for live agent transcript streaming (shared server + browser). */
export type QaapAgentMessageWireDelta =
    | { readonly kind: 'noop' }
    | { readonly kind: 'message_start'; readonly message: QaapAgentMessageDTO }
    | { readonly kind: 'replace'; readonly message: QaapAgentMessageDTO }
    | {
        readonly kind: 'append_content';
        readonly messageId: string;
        readonly text: string;
        readonly textEncoding?: QaapAgentWireCompressionEncoding;
        /**
         * Length the producer assumed the target already held. Appends carry no sequence
         * number, so without this a dropped or reordered delta is concatenated onto a
         * shorter base and silently loses that chunk for the rest of the turn (visible as
         * text with fragments missing until the settle poll repairs it). Optional for wire
         * compatibility: when absent the append is applied unchecked, as before.
         */
        readonly baseLength?: number;
    }
    | {
        readonly kind: 'append_segment_text';
        readonly messageId: string;
        readonly segmentIndex: number;
        readonly text: string;
        readonly textEncoding?: QaapAgentWireCompressionEncoding;
        /** @see the `append_content` counterpart. */
        readonly baseLength?: number;
    }
    | {
        readonly kind: 'patch_tool';
        readonly messageId: string;
        readonly toolUseId: string;
        readonly argsAppend?: string;
        readonly argsAppendEncoding?: QaapAgentWireCompressionEncoding;
        readonly resultAppend?: string;
        readonly resultAppendEncoding?: QaapAgentWireCompressionEncoding;
        readonly finished?: boolean;
    }
    | {
        readonly kind: 'append_segment';
        readonly messageId: string;
        readonly segment: QaapAgentMessageSegmentDTO;
    }
    | {
        readonly kind: 'append_trace_event';
        readonly messageId: string;
        readonly event: QaapTranscriptTraceEventDTO;
    }
    | {
        readonly kind: 'patch_trace_event';
        readonly messageId: string;
        readonly eventId: string;
        readonly contentAppend?: string;
        readonly contentAppendEncoding?: QaapAgentWireCompressionEncoding;
        readonly argsAppend?: string;
        readonly argsAppendEncoding?: QaapAgentWireCompressionEncoding;
        readonly resultAppend?: string;
        readonly resultAppendEncoding?: QaapAgentWireCompressionEncoding;
        /**
         * Lengths the producer assumed each target field already held. This is the path that
         * carries structured-agent assistant text, so a lost delta here is what shows up as
         * streamed prose with fragments missing. @see the `append_content` counterpart.
         */
        readonly contentBaseLength?: number;
        readonly argsBaseLength?: number;
        readonly resultBaseLength?: number;
        readonly status?: QaapTranscriptTraceEventDTO extends infer Event
            ? Event extends { readonly status: infer Status } ? Status : never
            : never;
    };

export interface QaapAgentMessageWireSnapshot {
    readonly id: string;
    readonly role: 'user' | 'agent';
    readonly content: string;
    readonly traceEvents?: QaapTranscriptTraceEventDTO[];
    readonly segments?: QaapAgentMessageSegmentDTO[];
    readonly createdAt: number;
    /** @see QaapAgentMessageDTO.turnAgentId */
    readonly turnAgentId?: string;
    /** @see QaapAgentMessageDTO.turnAgentModel */
    readonly turnAgentModel?: QaapAgentMessageDTO['turnAgentModel'];
    /** @see QaapAgentMessageDTO.fallbackFromModel */
    readonly fallbackFromModel?: QaapAgentMessageDTO['fallbackFromModel'];
    /** @see QaapAgentMessageDTO.fallbackReason */
    readonly fallbackReason?: QaapAgentMessageDTO['fallbackReason'];
    /** @see QaapAgentMessageDTO.runUserMessageId */
    readonly runUserMessageId?: string;
    readonly runActive?: boolean;
    readonly runFinishedAt?: number;
}

function toWireMessage(message: QaapAgentMessageWireSnapshot): QaapAgentMessageDTO {
    return toAgentMessageWirePayload({
        id: message.id,
        role: message.role,
        content: message.content,
        createdAt: message.createdAt,
        traceEvents: message.traceEvents,
        segments: message.segments,
        turnAgentId: message.turnAgentId,
        turnAgentModel: message.turnAgentModel,
        fallbackFromModel: message.fallbackFromModel,
        fallbackReason: message.fallbackReason,
        runUserMessageId: message.runUserMessageId,
        runActive: message.runActive,
        runFinishedAt: message.runFinishedAt,
    });
}

/** Drop legacy segments from live wire payloads when structured traceEvents are present. */
export function toAgentMessageWirePayload(
    message: Pick<
        QaapAgentMessageDTO,
        'id' | 'role' | 'content' | 'createdAt' | 'traceEvents' | 'segments' | 'turnAgentId' | 'turnAgentModel' | 'fallbackFromModel' | 'fallbackReason' | 'runUserMessageId' | 'runActive' | 'runFinishedAt'
    >,
): QaapAgentMessageDTO {
    const base: QaapAgentMessageDTO = {
        ...(message.runActive !== undefined ? { runActive: message.runActive } : {}),
        ...(message.runFinishedAt !== undefined ? { runFinishedAt: message.runFinishedAt } : {}),
        id: message.id,
        role: message.role,
        content: message.content,
        createdAt: message.createdAt,
        ...(message.turnAgentId ? { turnAgentId: message.turnAgentId } : {}),
        ...(message.turnAgentModel ? { turnAgentModel: message.turnAgentModel } : {}),
        ...(message.fallbackFromModel ? { fallbackFromModel: message.fallbackFromModel } : {}),
        ...(message.fallbackReason ? { fallbackReason: message.fallbackReason } : {}),
        ...(message.runUserMessageId ? { runUserMessageId: message.runUserMessageId } : {}),
    };
    if (message.traceEvents?.length) {
        return { ...base, traceEvents: [...message.traceEvents] };
    }
    if (message.segments?.length) {
        return { ...base, segments: [...message.segments] };
    }
    return base;
}

/** Snapshot for delta computation — traceEvents-only when structured trace is available. */
export function toAgentMessageWireSnapshot(
    message: Pick<
        QaapAgentMessageDTO,
        'id' | 'role' | 'content' | 'createdAt' | 'traceEvents' | 'segments' | 'turnAgentId' | 'turnAgentModel' | 'fallbackFromModel' | 'fallbackReason' | 'runUserMessageId' | 'runActive' | 'runFinishedAt'
    >,
): QaapAgentMessageWireSnapshot {
    const snapshot: QaapAgentMessageWireSnapshot = {
        ...(message.runActive !== undefined ? { runActive: message.runActive } : {}),
        ...(message.runFinishedAt !== undefined ? { runFinishedAt: message.runFinishedAt } : {}),
        id: message.id,
        role: message.role,
        content: message.content,
        createdAt: message.createdAt,
        ...(message.turnAgentId ? { turnAgentId: message.turnAgentId } : {}),
        ...(message.turnAgentModel ? { turnAgentModel: message.turnAgentModel } : {}),
        ...(message.fallbackFromModel ? { fallbackFromModel: message.fallbackFromModel } : {}),
        ...(message.fallbackReason ? { fallbackReason: message.fallbackReason } : {}),
        ...(message.runUserMessageId ? { runUserMessageId: message.runUserMessageId } : {}),
    };
    if (message.traceEvents?.length) {
        return {
            ...snapshot,
            traceEvents: isTraceEventsArrayImmutable(message.traceEvents)
                ? message.traceEvents
                : [...message.traceEvents],
        };
    }
    if (message.segments?.length) {
        return { ...snapshot, segments: [...message.segments] };
    }
    return snapshot;
}

/**
 * Turn provenance (which agent/model actually drove the turn) is sealed onto the USER message and
 * has no representation in any incremental delta kind — a change to it can only travel as a full
 * message. Comparing it here keeps `computeAgentMessageWireDelta` from collapsing a re-seal
 * (fallback-model retry) into `noop`, which `fireAgentMessageWireUpdate` drops outright.
 */
function turnProvenanceEqual(
    left: Pick<QaapAgentMessageDTO, 'turnAgentId' | 'turnAgentModel' | 'fallbackFromModel' | 'runActive' | 'runFinishedAt'>,
    right: Pick<QaapAgentMessageDTO, 'turnAgentId' | 'turnAgentModel' | 'fallbackFromModel' | 'runActive' | 'runFinishedAt'>,
): boolean {
    if ((left.runActive ?? false) !== (right.runActive ?? false)
        || left.runFinishedAt !== right.runFinishedAt
        || (left.turnAgentId ?? '') !== (right.turnAgentId ?? '')) {
        return false;
    }
    const leftModel = left.turnAgentModel;
    const rightModel = right.turnAgentModel;
    if (leftModel !== rightModel && (
        !leftModel
        || !rightModel
        || leftModel.provider !== rightModel.provider
        || leftModel.vendor !== rightModel.vendor
        || leftModel.modelId !== rightModel.modelId
    )) {
        return false;
    }
    const leftFallback = left.fallbackFromModel;
    const rightFallback = right.fallbackFromModel;
    if (leftFallback !== rightFallback && (
        !leftFallback
        || !rightFallback
        || leftFallback.vendor !== rightFallback.vendor
        || leftFallback.modelId !== rightFallback.modelId
    )) {
        return false;
    }
    return true;
}

function segmentFingerprint(segment: QaapAgentMessageSegmentDTO): string {
    if (segment.type === 'tool') {
        return `t:${segment.toolUseId}:${segment.finished ? '1' : '0'}:${segment.args?.length ?? 0}:${segment.result?.length ?? 0}:${segment.name}`;
    }
    return `${segment.type}:${segment.content ?? ''}`;
}

function segmentsEqual(
    left: QaapAgentMessageSegmentDTO,
    right: QaapAgentMessageSegmentDTO,
): boolean {
    return segmentFingerprint(left) === segmentFingerprint(right);
}

function traceEventsEqual(
    left: QaapTranscriptTraceEventDTO,
    right: QaapTranscriptTraceEventDTO,
): boolean {
    // An object has its own fingerprint, whatever was done to it in place: only different objects need one taken.
    return left === right || fingerprintQaapTraceEvent(left) === fingerprintQaapTraceEvent(right);
}

type TraceEventPatch = Extract<QaapAgentMessageWireDelta, { kind: 'patch_trace_event' }>;
export type QaapTraceEventPatchWithoutMessageId = Omit<TraceEventPatch, 'messageId'>;

interface TraceEventsArrayMeta {
    readonly id: number;
    readonly prevId: number;
    readonly kind?: 'append' | 'patch_single';
    readonly patch?: QaapTraceEventPatchWithoutMessageId;
}

interface TraceEventAppendMeta {
    readonly id: number;
    readonly prevId: number;
    readonly field?: 'args' | 'content' | 'result';
    readonly appended?: string;
    readonly baseLength?: number;
    readonly nextLength?: number;
}

const TRACE_EVENTS_META_SYMBOL = Symbol('qaapTraceEventsMeta');
const TRACE_EVENT_META_SYMBOL = Symbol('qaapTraceEventMeta');
const MAX_EVENT_APPEND_TRANSITION_HOPS = 64;
const APPEND_STEP_RING_MASK = 255;

let nextTraceArrayMetaId = 1;
let nextTraceEventMetaId = 1;
/**
 * Fixed-size ring buffer of recent append steps (primitives + small delta strings only, no object
 * references) for bounded multi-hop lookup when intermediate snapshots were skipped.
 */
const recentEventAppendSteps: Array<TraceEventAppendMeta | undefined> = new Array(APPEND_STEP_RING_MASK + 1);

function readTraceArrayMeta(events: readonly QaapTranscriptTraceEventDTO[]): TraceEventsArrayMeta | undefined {
    return (events as unknown as Record<symbol, TraceEventsArrayMeta | undefined>)[TRACE_EVENTS_META_SYMBOL];
}

function writeTraceArrayMeta(events: readonly QaapTranscriptTraceEventDTO[], meta: TraceEventsArrayMeta): void {
    Object.defineProperty(events, TRACE_EVENTS_META_SYMBOL, {
        value: meta,
        enumerable: false,
        configurable: true,
        writable: true,
    });
}

function readTraceEventMeta(event: QaapTranscriptTraceEventDTO): TraceEventAppendMeta | undefined {
    return (event as unknown as Record<symbol, TraceEventAppendMeta | undefined>)[TRACE_EVENT_META_SYMBOL];
}

function writeTraceEventMeta(event: QaapTranscriptTraceEventDTO, meta: TraceEventAppendMeta): void {
    Object.defineProperty(event, TRACE_EVENT_META_SYMBOL, {
        value: meta,
        enumerable: false,
        configurable: true,
        writable: true,
    });
}

function ensureTraceArrayMetaId(events: readonly QaapTranscriptTraceEventDTO[]): number {
    const existing = readTraceArrayMeta(events);
    if (existing) {
        return existing.id;
    }
    const id = nextTraceArrayMetaId++;
    writeTraceArrayMeta(events, { id, prevId: 0 });
    return id;
}

function ensureTraceEventMetaId(event: QaapTranscriptTraceEventDTO): number {
    const existing = readTraceEventMeta(event);
    if (existing) {
        return existing.id;
    }
    const id = nextTraceEventMetaId++;
    writeTraceEventMeta(event, { id, prevId: 0 });
    return id;
}

/** Mark an owned immutable `traceEvents` array so snapshots can reuse it without defensive cloning. */
export function markTraceEventsArrayImmutable(events: readonly QaapTranscriptTraceEventDTO[]): void {
    if (!readTraceArrayMeta(events)) {
        writeTraceArrayMeta(events, { id: nextTraceArrayMetaId++, prevId: 0 });
    }
}

/** True when `events` is an immutable reducer-owned array that callers will not mutate in place. */
export function isTraceEventsArrayImmutable(events: readonly QaapTranscriptTraceEventDTO[]): boolean {
    return readTraceArrayMeta(events) !== undefined;
}

/** Record an O(1) append transition from `prevEvents` to `nextEvents` (`nextEvents = [...prevEvents, event]`). */
export function recordTraceEventsAppendTransition(
    prevEvents: readonly QaapTranscriptTraceEventDTO[],
    nextEvents: readonly QaapTranscriptTraceEventDTO[],
): void {
    const prevId = ensureTraceArrayMetaId(prevEvents);
    writeTraceArrayMeta(nextEvents, {
        id: nextTraceArrayMetaId++,
        prevId,
        kind: 'append',
    });
}

/** Record an O(1) single-element patch transition from `prevEvents` to `nextEvents`. */
export function recordTraceEventsPatchTransition(
    prevEvents: readonly QaapTranscriptTraceEventDTO[],
    nextEvents: readonly QaapTranscriptTraceEventDTO[],
    patch: QaapTraceEventPatchWithoutMessageId,
): void {
    const prevId = ensureTraceArrayMetaId(prevEvents);
    writeTraceArrayMeta(nextEvents, {
        id: nextTraceArrayMetaId++,
        prevId,
        kind: 'patch_single',
        patch,
    });
}

/** Record an append-only field transition from `prevEvent` to `nextEvent` to avoid `startsWith` string flattening. */
export function recordTraceEventAppendTransition(
    prevEvent: QaapTranscriptTraceEventDTO,
    nextEvent: QaapTranscriptTraceEventDTO,
    field: 'args' | 'content' | 'result',
    appended: string,
    baseLength: number,
    nextLength: number,
): void {
    const prevId = ensureTraceEventMetaId(prevEvent);
    const id = nextTraceEventMetaId++;
    const meta: TraceEventAppendMeta = {
        id,
        prevId,
        field,
        appended,
        baseLength,
        nextLength,
    };
    writeTraceEventMeta(nextEvent, meta);
    recentEventAppendSteps[id & APPEND_STEP_RING_MASK] = meta;
}

function resolveRecordedFieldAppend(
    previous: QaapTranscriptTraceEventDTO,
    incoming: QaapTranscriptTraceEventDTO,
    field: 'args' | 'content' | 'result',
    previousLength: number,
    incomingLength: number,
): { readonly appended: string; readonly baseLength: number } | undefined {
    const first = readTraceEventMeta(incoming);
    if (!first || first.field !== field || first.nextLength !== incomingLength || first.appended === undefined || first.baseLength === undefined) {
        return undefined;
    }
    const prevMeta = readTraceEventMeta(previous);
    if (!prevMeta) {
        return undefined;
    }
    if (first.prevId === prevMeta.id) {
        if (first.baseLength !== previousLength) {
            return undefined;
        }
        return { appended: first.appended, baseLength: first.baseLength };
    }
    const chunks: string[] = [first.appended];
    let currentPrevId = first.prevId;
    let expectedLength = first.baseLength;
    for (let hop = 1; hop < MAX_EVENT_APPEND_TRANSITION_HOPS && currentPrevId !== 0; hop++) {
        const step = recentEventAppendSteps[currentPrevId & APPEND_STEP_RING_MASK];
        if (!step || step.id !== currentPrevId || step.field !== field || step.nextLength !== expectedLength
            || step.appended === undefined || step.baseLength === undefined) {
            return undefined;
        }
        chunks.push(step.appended);
        expectedLength = step.baseLength;
        if (step.prevId === prevMeta.id) {
            if (expectedLength !== previousLength) {
                return undefined;
            }
            chunks.reverse();
            return { appended: chunks.join(''), baseLength: expectedLength };
        }
        currentPrevId = step.prevId;
    }
    return undefined;
}

function computeTraceEventPatch(
    previous: QaapTranscriptTraceEventDTO,
    incoming: QaapTranscriptTraceEventDTO,
    messageId: string,
): TraceEventPatch | undefined {
    if (previous.type !== incoming.type || previous.id !== incoming.id) {
        return undefined;
    }
    if (previous.type === 'error' || incoming.type === 'error'
        || previous.type === 'run_cancelled' || incoming.type === 'run_cancelled'
        || previous.type === 'checkpoint' || incoming.type === 'checkpoint') {
        return undefined;
    }
    if (previous.type === 'tool_call' && incoming.type === 'tool_call') {
        if (previous.name !== incoming.name) {
            return undefined;
        }
        const previousArgs = previous.args ?? '';
        const incomingArgs = incoming.args ?? '';
        const previousResult = previous.result ?? '';
        const incomingResult = incoming.result ?? '';
        let argsAppend: string | undefined;
        if (previousArgs !== incomingArgs) {
            const recordedArgs = resolveRecordedFieldAppend(previous, incoming, 'args', previousArgs.length, incomingArgs.length);
            if (recordedArgs) {
                argsAppend = recordedArgs.appended.length > 0 ? recordedArgs.appended : undefined;
            } else if (incomingArgs.length > previousArgs.length && incomingArgs.startsWith(previousArgs)) {
                argsAppend = incomingArgs.slice(previousArgs.length);
            }
        }
        let resultAppend: string | undefined;
        if (previousResult !== incomingResult) {
            const recordedResult = resolveRecordedFieldAppend(previous, incoming, 'result', previousResult.length, incomingResult.length);
            if (recordedResult) {
                resultAppend = recordedResult.appended.length > 0 ? recordedResult.appended : undefined;
            } else if (incomingResult.length > previousResult.length && incomingResult.startsWith(previousResult)) {
                resultAppend = incomingResult.slice(previousResult.length);
            }
        }
        const status = previous.status !== incoming.status ? incoming.status : undefined;
        if (!argsAppend && !resultAppend && status === undefined) {
            return undefined;
        }
        return {
            kind: 'patch_trace_event',
            messageId,
            eventId: incoming.id,
            ...(argsAppend ? { argsAppend, argsBaseLength: previousArgs.length } : {}),
            ...(resultAppend ? { resultAppend, resultBaseLength: previousResult.length } : {}),
            ...(status ? { status } : {}),
        };
    }
    if ((previous.type === 'thought' || previous.type === 'assistant_text')
        && (incoming.type === 'thought' || incoming.type === 'assistant_text')) {
        const previousContent = previous.content ?? '';
        const incomingContent = incoming.content ?? '';
        let contentAppend: string | undefined;
        if (previousContent !== incomingContent) {
            const recordedContent = resolveRecordedFieldAppend(previous, incoming, 'content', previousContent.length, incomingContent.length);
            if (recordedContent) {
                contentAppend = recordedContent.appended.length > 0 ? recordedContent.appended : undefined;
            } else if (incomingContent.length > previousContent.length && incomingContent.startsWith(previousContent)) {
                contentAppend = incomingContent.slice(previousContent.length);
            }
        }
        const status = previous.status !== incoming.status ? incoming.status : undefined;
        if (!contentAppend && status === undefined) {
            return undefined;
        }
        return {
            kind: 'patch_trace_event',
            messageId,
            eventId: incoming.id,
            ...(contentAppend ? { contentAppend, contentBaseLength: previousContent.length } : {}),
            ...(status ? { status } : {}),
        };
    }
    return undefined;
}

function computeTraceEventsWireDelta(
    previous: QaapAgentMessageWireSnapshot,
    next: QaapAgentMessageWireSnapshot,
): QaapAgentMessageWireDelta | undefined {
    const prevEvents = previous.traceEvents ?? [];
    const nextEvents = next.traceEvents ?? [];
    if (prevEvents === nextEvents) {
        return { kind: 'noop' };
    }
    const recorded = readTraceArrayMeta(nextEvents);
    if (recorded && recorded.prevId !== 0) {
        const prevMeta = readTraceArrayMeta(prevEvents);
        if (prevMeta && prevMeta.id === recorded.prevId) {
            if (recorded.kind === 'append') {
                return {
                    kind: 'append_trace_event',
                    messageId: next.id,
                    event: nextEvents[nextEvents.length - 1],
                };
            }
            if (recorded.kind === 'patch_single' && recorded.patch) {
                return {
                    ...recorded.patch,
                    messageId: next.id,
                };
            }
        }
    }
    if (prevEvents.length === 0 && nextEvents.length === 1) {
        return {
            kind: 'append_trace_event',
            messageId: next.id,
            event: nextEvents[0],
        };
    }
    if (nextEvents.length === prevEvents.length + 1) {
        for (let index = 0; index < prevEvents.length; index++) {
            if (!traceEventsEqual(prevEvents[index], nextEvents[index])) {
                return undefined;
            }
        }
        return {
            kind: 'append_trace_event',
            messageId: next.id,
            event: nextEvents[nextEvents.length - 1],
        };
    }
    if (prevEvents.length !== nextEvents.length) {
        return undefined;
    }

    let tracePatch: TraceEventPatch | undefined;
    let changed = false;
    for (let index = 0; index < prevEvents.length; index++) {
        const prev = prevEvents[index];
        const incoming = nextEvents[index];
        if (traceEventsEqual(prev, incoming)) {
            continue;
        }
        changed = true;
        if (tracePatch) {
            return undefined;
        }
        const candidate = computeTraceEventPatch(prev, incoming, next.id);
        if (!candidate) {
            return undefined;
        }
        tracePatch = candidate;
    }
    return changed ? tracePatch : { kind: 'noop' };
}

/** Gap-checked append for one trace-event field; `''` when there is nothing left to add. */
function resolveTraceAppend(
    current: string | undefined,
    baseLength: number | undefined,
    append: string | undefined,
): string | undefined {
    if (append === undefined) {
        return '';
    }
    return resolveAppendSuffix((current ?? '').length, baseLength, append);
}

/** `undefined` signals a detected gap — the caller must resync instead of applying. */
function patchTraceEventInPlace(
    event: QaapTranscriptTraceEventDTO,
    delta: TraceEventPatch,
): QaapTranscriptTraceEventDTO | undefined {
    if (event.id !== delta.eventId) {
        return event;
    }
    switch (event.type) {
        case 'tool_call': {
            const status = delta.status;
            const nextStatus = status === 'pending'
                || status === 'running'
                || status === 'completed'
                || status === 'failed'
                || status === 'cancelled'
                ? status
                : event.status;
            const args = resolveTraceAppend(event.args, delta.argsBaseLength, delta.argsAppend);
            const result = resolveTraceAppend(event.result, delta.resultBaseLength, delta.resultAppend);
            if (args === undefined || result === undefined) {
                return undefined;
            }
            return {
                ...event,
                status: nextStatus,
                ...(args.length ? { args: `${event.args ?? ''}${args}` } : {}),
                ...(result.length ? { result: `${event.result ?? ''}${result}` } : {}),
            };
        }
        case 'thought': {
            const status = delta.status;
            const nextStatus = status === 'running' || status === 'completed' ? status : event.status;
            const content = resolveTraceAppend(event.content, delta.contentBaseLength, delta.contentAppend);
            if (content === undefined) {
                return undefined;
            }
            return {
                ...event,
                status: nextStatus,
                ...(content.length ? { content: `${event.content ?? ''}${content}` } : {}),
            };
        }
        case 'assistant_text': {
            const status = delta.status;
            const nextStatus = status === 'streaming' || status === 'completed' ? status : event.status;
            const content = resolveTraceAppend(event.content, delta.contentBaseLength, delta.contentAppend);
            if (content === undefined) {
                return undefined;
            }
            return {
                ...event,
                status: nextStatus,
                ...(content.length ? { content: `${event.content ?? ''}${content}` } : {}),
            };
        }
        case 'error':
        case 'run_cancelled':
        case 'checkpoint':
            return event;
        default: {
            const exhaustive: never = event;
            return exhaustive;
        }
    }
}

/** Smallest wire delta between two in-memory agent message snapshots. */
export function computeAgentMessageWireDelta(
    previous: QaapAgentMessageWireSnapshot | undefined,
    next: QaapAgentMessageWireSnapshot,
    agentId: string,
): QaapAgentMessageWireDelta {
    if (!previous) {
        return { kind: 'message_start', message: toWireMessage(next) };
    }
    if (previous.id !== next.id || previous.role !== next.role) {
        return { kind: 'replace', message: toWireMessage(next) };
    }
    if (!turnProvenanceEqual(previous, next)) {
        return { kind: 'replace', message: toWireMessage(next) };
    }

    const nextTraceEvents = next.traceEvents ?? [];
    if (nextTraceEvents.length > 0) {
        if ((previous.segments?.length ?? 0) > 0 && (previous.traceEvents?.length ?? 0) === 0) {
            return { kind: 'replace', message: toWireMessage(next) };
        }
        const traceDelta = computeTraceEventsWireDelta(previous, next);
        if (traceDelta) {
            return traceDelta;
        }
        return { kind: 'replace', message: toWireMessage(next) };
    }

    const structured = usesStructuredAgentTranscript(agentId);
    if (!structured) {
        const prevContent = previous.content ?? '';
        const nextContent = next.content ?? '';
        if (nextContent === prevContent) {
            return { kind: 'noop' };
        }
        if (nextContent.startsWith(prevContent) && nextContent.length > prevContent.length) {
            return {
                kind: 'append_content',
                messageId: next.id,
                text: nextContent.slice(prevContent.length),
                baseLength: prevContent.length,
            };
        }
        return { kind: 'replace', message: toWireMessage(next) };
    }

    const prevSegments = previous.segments ?? [];
    const nextSegments = next.segments ?? [];
    if (prevSegments.length === 0 && nextSegments.length > 0) {
        return { kind: 'replace', message: toWireMessage(next) };
    }

    if (nextSegments.length === prevSegments.length + 1) {
        for (let index = 0; index < prevSegments.length; index++) {
            if (!segmentsEqual(prevSegments[index], nextSegments[index])) {
                return { kind: 'replace', message: toWireMessage(next) };
            }
        }
        return {
            kind: 'append_segment',
            messageId: next.id,
            segment: nextSegments[nextSegments.length - 1],
        };
    }

    if (prevSegments.length !== nextSegments.length) {
        return { kind: 'replace', message: toWireMessage(next) };
    }

    let textGrowth: { segmentIndex: number; text: string; baseLength: number } | undefined;
    let toolPatch: Extract<QaapAgentMessageWireDelta, { kind: 'patch_tool' }> | undefined;

    for (let index = 0; index < prevSegments.length; index++) {
        const prev = prevSegments[index];
        const incoming = nextSegments[index];
        if (segmentsEqual(prev, incoming)) {
            continue;
        }
        if (prev.type === 'text' && incoming.type === 'text') {
            const previousText = prev.content ?? '';
            const incomingText = incoming.content ?? '';
            if (incomingText.startsWith(previousText) && incomingText.length > previousText.length) {
                const candidate = {
                    segmentIndex: index,
                    text: incomingText.slice(previousText.length),
                    baseLength: previousText.length,
                };
                if (textGrowth) {
                    return { kind: 'replace', message: toWireMessage(next) };
                }
                textGrowth = candidate;
                continue;
            }
            return { kind: 'replace', message: toWireMessage(next) };
        }
        if (prev.type === 'tool' && incoming.type === 'tool') {
            if (prev.toolUseId !== incoming.toolUseId || prev.name !== incoming.name) {
                return { kind: 'replace', message: toWireMessage(next) };
            }
            const previousArgs = prev.args ?? '';
            const incomingArgs = incoming.args ?? '';
            const previousResult = prev.result ?? '';
            const incomingResult = incoming.result ?? '';
            const argsAppend = incomingArgs.startsWith(previousArgs) && incomingArgs.length > previousArgs.length
                ? incomingArgs.slice(previousArgs.length)
                : undefined;
            const resultAppend = incomingResult.startsWith(previousResult) && incomingResult.length > previousResult.length
                ? incomingResult.slice(previousResult.length)
                : undefined;
            const finished = !prev.finished && incoming.finished ? true : undefined;
            if (!argsAppend && !resultAppend && finished === undefined) {
                return { kind: 'replace', message: toWireMessage(next) };
            }
            const candidate = {
                kind: 'patch_tool' as const,
                messageId: next.id,
                toolUseId: incoming.toolUseId,
                ...(argsAppend ? { argsAppend } : {}),
                ...(resultAppend ? { resultAppend } : {}),
                ...(finished ? { finished } : {}),
            };
            if (toolPatch) {
                return { kind: 'replace', message: toWireMessage(next) };
            }
            toolPatch = candidate;
            continue;
        }
        return { kind: 'replace', message: toWireMessage(next) };
    }

    if (textGrowth && toolPatch) {
        return { kind: 'replace', message: toWireMessage(next) };
    }
    if (textGrowth) {
        return {
            kind: 'append_segment_text',
            messageId: next.id,
            segmentIndex: textGrowth.segmentIndex,
            text: textGrowth.text,
            baseLength: textGrowth.baseLength,
        };
    }
    if (toolPatch) {
        return toolPatch;
    }

    const prevContent = previous.content ?? '';
    const nextContent = next.content ?? '';
    if (nextContent !== prevContent) {
        if (nextContent.startsWith(prevContent) && nextContent.length > prevContent.length) {
            return {
                kind: 'append_content',
                messageId: next.id,
                text: nextContent.slice(prevContent.length),
                baseLength: prevContent.length,
            };
        }
        return { kind: 'replace', message: toWireMessage(next) };
    }

    return { kind: 'noop' };
}

/** Apply one wire delta onto an in-memory conversation snapshot. */
export function applyAgentMessageWireDelta(
    conv: { readonly messages: readonly QaapAgentMessageDTO[] },
    delta: QaapAgentMessageWireDelta,
): QaapAgentMessageDTO | undefined {
    switch (delta.kind) {
        case 'noop':
            return undefined;
        case 'message_start':
        case 'replace':
            return delta.message;
        case 'append_content': {
            // The producer tells us how long the target was when it sliced this append.
            // Behind that mark we lost a delta — concatenating anyway would silently drop the
            // missing chunk for the rest of the turn, so bail and let the caller resync.
            const current = findMessage(conv, delta.messageId)?.content ?? '';
            const text = resolveAppendSuffix(current.length, delta.baseLength, delta.text);
            if (text === undefined) {
                return undefined;
            }
            return patchMessage(conv, delta.messageId, message => ({
                ...message,
                content: `${message.content ?? ''}${text}`,
            }));
        }
        case 'append_segment_text': {
            const targetSegment = findMessage(conv, delta.messageId)?.segments?.[delta.segmentIndex];
            if (delta.baseLength !== undefined && targetSegment !== undefined && targetSegment.type !== 'text') {
                return undefined;
            }
            const text = resolveAppendSuffix(
                (targetSegment?.type === 'text' ? targetSegment.content ?? '' : '').length,
                delta.baseLength,
                delta.text,
            );
            if (text === undefined) {
                return undefined;
            }
            return patchMessage(conv, delta.messageId, message => ({
                ...message,
                segments: (message.segments ?? []).map((segment, index) => (
                    index === delta.segmentIndex && segment.type === 'text'
                        ? { ...segment, content: `${segment.content ?? ''}${text}` }
                        : segment
                )),
            }));
        }
        case 'patch_tool':
            return patchMessage(conv, delta.messageId, message => ({
                ...message,
                segments: (message.segments ?? []).map(segment => {
                    if (segment.type !== 'tool' || segment.toolUseId !== delta.toolUseId) {
                        return segment;
                    }
                    return {
                        ...segment,
                        ...(delta.argsAppend !== undefined
                            ? { args: `${segment.args ?? ''}${delta.argsAppend}` }
                            : {}),
                        ...(delta.resultAppend !== undefined
                            ? { result: `${segment.result ?? ''}${delta.resultAppend}` }
                            : {}),
                        ...(delta.finished ? { finished: true } : {}),
                    };
                }),
            }));
        case 'append_segment':
            return patchMessage(conv, delta.messageId, message => ({
                ...message,
                segments: [...(message.segments ?? []), delta.segment],
            }));
        case 'append_trace_event':
            return patchMessage(conv, delta.messageId, message => ({
                ...message,
                traceEvents: [...(message.traceEvents ?? []), delta.event],
            }));
        case 'patch_trace_event': {
            const target = findMessage(conv, delta.messageId);
            if (!target) {
                return undefined;
            }
            const patchedEvents: QaapTranscriptTraceEventDTO[] = [];
            for (const event of target.traceEvents ?? []) {
                const patchedEvent = patchTraceEventInPlace(event, delta);
                if (!patchedEvent) {
                    // Gap on the structured-text path — refetch rather than stream a string
                    // that is permanently missing a chunk.
                    return undefined;
                }
                patchedEvents.push(patchedEvent);
            }
            return { ...target, traceEvents: patchedEvents };
        }
        default: {
            const exhaustive: never = delta;
            return exhaustive;
        }
    }
}

/**
 * Reconcile an append against the producer's assumed base length.
 *
 * - No `baseLength` (older producer): apply as-is.
 * - Target shorter than the base: a delta was lost or reordered — return `undefined` so the
 *   caller refetches instead of concatenating into a permanently corrupted string.
 * - Target at or past the base: apply only the part we do not already hold, so a duplicate or
 *   late-arriving delta is idempotent rather than a resync loop.
 */
function resolveAppendSuffix(
    currentLength: number,
    baseLength: number | undefined,
    text: string,
): string | undefined {
    if (baseLength === undefined) {
        return text;
    }
    if (currentLength < baseLength) {
        return undefined;
    }
    return text.slice(Math.min(currentLength - baseLength, text.length));
}

function findMessage(
    conv: { readonly messages: readonly QaapAgentMessageDTO[] },
    messageId: string,
): QaapAgentMessageDTO | undefined {
    return conv.messages.find(message => message.id === messageId);
}

function patchMessage(
    conv: { readonly messages: readonly QaapAgentMessageDTO[] },
    messageId: string,
    patch: (message: QaapAgentMessageDTO) => QaapAgentMessageDTO,
): QaapAgentMessageDTO | undefined {
    const existing = conv.messages.find(message => message.id === messageId);
    if (!existing) {
        return undefined;
    }
    return patch(existing);
}
