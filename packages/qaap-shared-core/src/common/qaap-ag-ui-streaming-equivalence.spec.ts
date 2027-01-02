// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { QaapAgentMessageDTO } from './qaap-agent-conversation-client';
import { applyQaapJsonPatch, type QaapJsonPatchOperation } from './qaap-ag-ui-json-patch';
import {
    QAAP_AG_UI_AGENT_TRACE_ACTIVITY_TYPE,
    applyQaapAgUiEventToReducer,
    buildAgentMessageFromQaapAgUiReducer,
    createQaapAgUiTraceReducer,
    normalizeQaapAgUiEventType,
    reduceQaapAgUiTranscriptEvent,
    type QaapAgUiEvent,
} from './qaap-ag-ui-transcript-adapter';
import { unwrapQaapDispatchedToolRecord } from './qaap-agent-mcp-catalog-protocol';
import {
    applyAgentMessageWireDelta,
    computeAgentMessageWireDelta,
    toAgentMessageWirePayload,
    toAgentMessageWireSnapshot,
    type QaapAgentMessageWireDelta,
    type QaapAgentMessageWireSnapshot,
} from './qaap-agent-message-wire-delta';
import * as traceModel from './qaap-transcript-trace-model';
import {
    fingerprintQaapTraceEvent,
    resolveAgentMessageDisplayContent,
    type QaapTranscriptTraceEventDTO,
} from './qaap-transcript-trace-model';

/**
 * Independent, unoptimized reference implementation of the AG-UI reducer and trace wire delta
 * logic (linear scans, full startsWith comparisons, full array copies, uncached display text).
 * Used as an oracle to verify 100% behavioral equivalence of the O(1) fast paths.
 */
interface ReferenceReducerState {
    readonly agentMessageId: string;
    readonly run: { readonly threadId?: string; readonly runId?: string; readonly parentRunId?: string };
    readonly traceEvents: readonly QaapTranscriptTraceEventDTO[];
    readonly activities: Readonly<Record<string, { readonly activityType: string; readonly content: unknown }>>;
    readonly toolArgsById: Readonly<Record<string, string>>;
}

function refReadString(event: QaapAgUiEvent, ...keys: string[]): string | undefined {
    for (const key of keys) {
        const value = event[key];
        if (typeof value === 'string') {
            return value;
        }
    }
    return undefined;
}

function refReadPatch(event: QaapAgUiEvent): readonly QaapJsonPatchOperation[] {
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

function refParseTraceEvents(content: unknown): QaapTranscriptTraceEventDTO[] | undefined {
    if (!content || typeof content !== 'object') {
        return undefined;
    }
    const events = (content as { readonly events?: unknown }).events;
    if (!Array.isArray(events)) {
        return undefined;
    }
    return events.filter((value): value is QaapTranscriptTraceEventDTO => {
        if (!value || typeof value !== 'object') {
            return false;
        }
        const type = (value as { type?: unknown }).type;
        return type === 'thought' || type === 'tool_call' || type === 'assistant_text'
            || type === 'error' || type === 'run_cancelled' || type === 'checkpoint';
    });
}

function refCreateReducer(agentMessageId: string): ReferenceReducerState {
    return { agentMessageId, run: {}, traceEvents: [], activities: {}, toolArgsById: {} };
}

function refApplyEvent(state: ReferenceReducerState, event: QaapAgUiEvent): ReferenceReducerState {
    const type = normalizeQaapAgUiEventType(event.type);
    switch (type) {
        case 'RUN_STARTED':
            return {
                ...state,
                run: {
                    threadId: refReadString(event, 'threadId', 'thread_id') ?? state.run.threadId,
                    runId: refReadString(event, 'runId', 'run_id') ?? state.run.runId,
                    parentRunId: refReadString(event, 'parentRunId', 'parent_run_id') ?? state.run.parentRunId,
                },
            };
        case 'TOOL_CALL_START': {
            const id = refReadString(event, 'toolCallId', 'tool_call_id')
                ?? refReadString(event, 'messageId', 'message_id')
                ?? `tool-${state.traceEvents.length}`;
            const name = refReadString(event, 'toolCallName', 'tool_call_name', 'name') ?? 'tool';
            return {
                ...state,
                traceEvents: [...state.traceEvents, { type: 'tool_call', id, name, args: '', status: 'running' }],
                toolArgsById: { ...state.toolArgsById, [id]: '' },
            };
        }
        case 'TOOL_CALL_ARGS': {
            const id = refReadString(event, 'toolCallId', 'tool_call_id');
            const delta = refReadString(event, 'delta', 'args');
            if (!id || delta === undefined || delta.length === 0) {
                return state;
            }
            const merged = `${state.toolArgsById[id] ?? ''}${delta}`;
            const traceEvents = state.traceEvents.map(item => {
                if (item.type !== 'tool_call' || item.id !== id || item.args === merged) {
                    return item;
                }
                const next = { ...item, args: merged };
                return next.status === 'running' || next.status === 'pending' ? next : unwrapQaapDispatchedToolRecord(next);
            });
            return { ...state, traceEvents, toolArgsById: { ...state.toolArgsById, [id]: merged } };
        }
        case 'TOOL_CALL_RESULT': {
            const id = refReadString(event, 'toolCallId', 'tool_call_id');
            const result = refReadString(event, 'result', 'content');
            if (!id) {
                return state;
            }
            const traceEvents = state.traceEvents.map(item => {
                if (item.type !== 'tool_call' || item.id !== id) {
                    return item;
                }
                const nextResult = result !== undefined ? result : item.result;
                if (nextResult === item.result && item.status === 'completed') {
                    return item;
                }
                const next = {
                    ...item,
                    ...(result !== undefined ? { result: nextResult } : {}),
                    status: 'completed' as const,
                };
                return unwrapQaapDispatchedToolRecord(next);
            });
            return { ...state, traceEvents };
        }
        case 'TOOL_CALL_END': {
            const id = refReadString(event, 'toolCallId', 'tool_call_id');
            if (!id) {
                return state;
            }
            const traceEvents = state.traceEvents.map(item => {
                if (item.type !== 'tool_call' || item.id !== id || item.status === 'completed') {
                    return item;
                }
                return unwrapQaapDispatchedToolRecord({ ...item, status: 'completed' as const });
            });
            return { ...state, traceEvents };
        }
        case 'TEXT_MESSAGE_START': {
            const id = refReadString(event, 'messageId', 'message_id') ?? `text-${state.traceEvents.length}`;
            return {
                ...state,
                traceEvents: [...state.traceEvents, { type: 'assistant_text', id, content: '', status: 'streaming' }],
            };
        }
        case 'TEXT_MESSAGE_CONTENT': {
            const id = refReadString(event, 'messageId', 'message_id');
            const delta = refReadString(event, 'delta', 'content');
            if (!id || delta === undefined) {
                return state;
            }
            const traceEvents = state.traceEvents.map(item => {
                if (item.type !== 'assistant_text' || item.id !== id) {
                    return item;
                }
                const nextContent = `${item.content ?? ''}${delta}`;
                return nextContent === item.content ? item : { ...item, content: nextContent };
            });
            return { ...state, traceEvents };
        }
        case 'TEXT_MESSAGE_END': {
            const id = refReadString(event, 'messageId', 'message_id');
            if (!id) {
                return state;
            }
            const traceEvents = state.traceEvents.map(item => (
                item.type === 'assistant_text' && item.id === id && item.status !== 'completed'
                    ? { ...item, status: 'completed' as const }
                    : item
            ));
            return { ...state, traceEvents };
        }
        case 'REASONING_MESSAGE_START':
        case 'REASONING_START': {
            const id = refReadString(event, 'messageId', 'message_id') ?? `thought-${state.traceEvents.length}`;
            return {
                ...state,
                traceEvents: [...state.traceEvents, { type: 'thought', id, content: '', status: 'running' }],
            };
        }
        case 'REASONING_MESSAGE_CONTENT':
        case 'REASONING_MESSAGE_CHUNK': {
            const id = refReadString(event, 'messageId', 'message_id');
            const delta = refReadString(event, 'delta', 'content');
            if (!id || delta === undefined) {
                return state;
            }
            const traceEvents = state.traceEvents.map(item => {
                if (item.type !== 'thought' || item.id !== id) {
                    return item;
                }
                const nextContent = `${item.content ?? ''}${delta}`;
                return nextContent === item.content ? item : { ...item, content: nextContent };
            });
            return { ...state, traceEvents };
        }
        case 'REASONING_MESSAGE_END':
        case 'REASONING_END': {
            const id = refReadString(event, 'messageId', 'message_id');
            if (!id) {
                return state;
            }
            const traceEvents = state.traceEvents.map(item => (
                item.type === 'thought' && item.id === id && item.status !== 'completed'
                    ? { ...item, status: 'completed' as const }
                    : item
            ));
            return { ...state, traceEvents };
        }
        case 'ACTIVITY_SNAPSHOT': {
            const id = refReadString(event, 'messageId', 'message_id');
            const activityType = refReadString(event, 'activityType', 'activity_type');
            if (!id || !activityType || event.content === undefined) {
                return state;
            }
            const activities = { ...state.activities, [id]: { activityType, content: event.content } };
            if (activityType !== QAAP_AG_UI_AGENT_TRACE_ACTIVITY_TYPE) {
                return { ...state, activities };
            }
            const events = refParseTraceEvents(event.content);
            return events ? { ...state, activities, traceEvents: events } : { ...state, activities };
        }
        case 'ACTIVITY_DELTA': {
            const id = refReadString(event, 'messageId', 'message_id');
            const activityType = refReadString(event, 'activityType', 'activity_type');
            const patch = refReadPatch(event);
            if (!id || !activityType || patch.length === 0) {
                return state;
            }
            const existing = state.activities[id];
            const baseContent = existing?.content ?? (activityType === QAAP_AG_UI_AGENT_TRACE_ACTIVITY_TYPE ? { events: state.traceEvents } : {});
            const nextContent = applyQaapJsonPatch(baseContent, patch);
            const activities = { ...state.activities, [id]: { activityType, content: nextContent } };
            if (activityType !== QAAP_AG_UI_AGENT_TRACE_ACTIVITY_TYPE) {
                return { ...state, activities };
            }
            const events = refParseTraceEvents(nextContent);
            return events ? { ...state, activities, traceEvents: events } : { ...state, activities };
        }
        case 'RUN_ERROR':
            return {
                ...state,
                traceEvents: [
                    ...state.traceEvents,
                    { type: 'error', id: `error-${state.traceEvents.length}`, message: refReadString(event, 'message', 'error') ?? 'Agent run failed' },
                ],
            };
        default:
            return state;
    }
}

function refBuildMessage(state: ReferenceReducerState, createdAt: number): QaapAgentMessageDTO {
    const base: QaapAgentMessageDTO = {
        id: state.agentMessageId,
        role: 'agent',
        content: '',
        createdAt,
        traceEvents: [...state.traceEvents],
    };
    const content = resolveAgentMessageDisplayContent(base);
    return content ? { ...base, content } : base;
}

function refComputeTracePatch(
    previous: QaapTranscriptTraceEventDTO,
    incoming: QaapTranscriptTraceEventDTO,
    messageId: string,
): Extract<QaapAgentMessageWireDelta, { kind: 'patch_trace_event' }> | undefined {
    if (previous.type !== incoming.type || previous.id !== incoming.id) {
        return undefined;
    }
    if (previous.type === 'tool_call' && incoming.type === 'tool_call') {
        if (previous.name !== incoming.name) {
            return undefined;
        }
        const prevArgs = previous.args ?? '';
        const nextArgs = incoming.args ?? '';
        const prevResult = previous.result ?? '';
        const nextResult = incoming.result ?? '';
        const argsAppend = nextArgs.startsWith(prevArgs) && nextArgs.length > prevArgs.length ? nextArgs.slice(prevArgs.length) : undefined;
        const resultAppend = nextResult.startsWith(prevResult) && nextResult.length > prevResult.length ? nextResult.slice(prevResult.length) : undefined;
        const status = previous.status !== incoming.status ? incoming.status : undefined;
        if (!argsAppend && !resultAppend && status === undefined) {
            return undefined;
        }
        return {
            kind: 'patch_trace_event',
            messageId,
            eventId: incoming.id,
            ...(argsAppend ? { argsAppend, argsBaseLength: prevArgs.length } : {}),
            ...(resultAppend ? { resultAppend, resultBaseLength: prevResult.length } : {}),
            ...(status ? { status } : {}),
        };
    }
    if ((previous.type === 'thought' || previous.type === 'assistant_text')
        && (incoming.type === 'thought' || incoming.type === 'assistant_text')) {
        const prevContent = previous.content ?? '';
        const nextContent = incoming.content ?? '';
        const contentAppend = nextContent.startsWith(prevContent) && nextContent.length > prevContent.length
            ? nextContent.slice(prevContent.length)
            : undefined;
        const status = previous.status !== incoming.status ? incoming.status : undefined;
        if (!contentAppend && status === undefined) {
            return undefined;
        }
        return {
            kind: 'patch_trace_event',
            messageId,
            eventId: incoming.id,
            ...(contentAppend ? { contentAppend, contentBaseLength: prevContent.length } : {}),
            ...(status ? { status } : {}),
        };
    }
    return undefined;
}

function refComputeWireDelta(
    previous: QaapAgentMessageWireSnapshot | undefined,
    next: QaapAgentMessageWireSnapshot,
): QaapAgentMessageWireDelta {
    if (!previous) {
        return { kind: 'message_start', message: toAgentMessageWirePayload(next) };
    }
    if (previous.id !== next.id || previous.role !== next.role) {
        return { kind: 'replace', message: toAgentMessageWirePayload(next) };
    }
    const prevEvents = previous.traceEvents ?? [];
    const nextEvents = next.traceEvents ?? [];
    if (nextEvents.length === 0) {
        return prevEvents.length === 0 ? { kind: 'noop' } : { kind: 'replace', message: toAgentMessageWirePayload(next) };
    }
    if (prevEvents.length === nextEvents.length
        && prevEvents.every((event, index) => fingerprintQaapTraceEvent(event) === fingerprintQaapTraceEvent(nextEvents[index]))) {
        return { kind: 'noop' };
    }
    if (prevEvents.length === 0 && nextEvents.length === 1) {
        return { kind: 'append_trace_event', messageId: next.id, event: nextEvents[0] };
    }
    if (nextEvents.length === prevEvents.length + 1) {
        let allPrefixEqual = true;
        for (let i = 0; i < prevEvents.length; i++) {
            if (fingerprintQaapTraceEvent(prevEvents[i]) !== fingerprintQaapTraceEvent(nextEvents[i])) {
                allPrefixEqual = false;
                break;
            }
        }
        if (allPrefixEqual) {
            return { kind: 'append_trace_event', messageId: next.id, event: nextEvents[nextEvents.length - 1] };
        }
        return { kind: 'replace', message: toAgentMessageWirePayload(next) };
    }
    if (prevEvents.length !== nextEvents.length) {
        return { kind: 'replace', message: toAgentMessageWirePayload(next) };
    }
    let tracePatch: Extract<QaapAgentMessageWireDelta, { kind: 'patch_trace_event' }> | undefined;
    for (let i = 0; i < prevEvents.length; i++) {
        if (fingerprintQaapTraceEvent(prevEvents[i]) === fingerprintQaapTraceEvent(nextEvents[i])) {
            continue;
        }
        const candidate = refComputeTracePatch(prevEvents[i], nextEvents[i], next.id);
        if (!candidate || tracePatch) {
            return { kind: 'replace', message: toAgentMessageWirePayload(next) };
        }
        tracePatch = candidate;
    }
    return tracePatch ?? { kind: 'replace', message: toAgentMessageWirePayload(next) };
}

function seededRandom(seed: number): (bound: number) => number {
    let state = seed | 0;
    return bound => {
        state = (Math.imul(state, 1664525) + 1013904223) | 0;
        return (state >>> 8) % bound;
    };
}

function applyDeltaToClient(
    current: QaapAgentMessageDTO | undefined,
    delta: QaapAgentMessageWireDelta,
): QaapAgentMessageDTO | undefined {
    if (delta.kind === 'noop') {
        return current;
    }
    if (delta.kind === 'message_start' || delta.kind === 'replace') {
        return structuredClone(delta.message);
    }
    if (!current) {
        return current;
    }
    const patched = applyAgentMessageWireDelta({ messages: [current] }, delta);
    expect(patched, `client delta ${delta.kind} must apply without resync gap`).to.not.equal(undefined);
    return patched;
}

describe('AG-UI streaming differential equivalence & scaling', function (): void {
    this.timeout(30_000);

    it('matches reference reducer, wire deltas, and applied client state across randomized & adversarial streams', () => {
        const sharedIds = [
            '__proto__', 'constructor', 'toString', 'hasOwnProperty',
            'dup-1', 'dup-2', 'shared-id',
            ...Array.from({ length: 90 }, (_, i) => `id-${i}`),
        ];
        const chunks = [
            '', ' ', '  ', '\n\n', '\t\u00A0\uFEFF', 'a', 'hello ', ' world\n',
            '{"file":"a.ts"}', '{"tool":"preview_start","arguments":{"port":3000}}',
            'foo\n  bar  ', 'ok', 'ok-more',
        ];
        const toolNames = [
            'Read', 'Write', 'Bash', 'mcp__qaaq_0123456789abcdef__qaaq_call',
        ];

        for (const seed of [7, 42, 1337, 9001]) {
            const rand = seededRandom(seed);
            let optState = createQaapAgUiTraceReducer('msg-1');
            let refState = refCreateReducer('msg-1');
            let optPrevSnap: QaapAgentMessageWireSnapshot | undefined;
            let refPrevSnap: QaapAgentMessageWireSnapshot | undefined;
            let optClient: QaapAgentMessageDTO | undefined;
            let refClient: QaapAgentMessageDTO | undefined;

            for (let step = 0; step < 600; step++) {
                const id = sharedIds[rand(sharedIds.length)];
                const chunk = chunks[rand(chunks.length)];
                let event: QaapAgUiEvent;
                const roll = rand(100);
                if (roll < 8) {
                    event = { type: 'TOOL_CALL_START', toolCallId: id, toolCallName: toolNames[rand(toolNames.length)] };
                } else if (roll < 28) {
                    event = { type: 'TOOL_CALL_ARGS', toolCallId: id, delta: chunk };
                } else if (roll < 36) {
                    event = { type: 'TOOL_CALL_RESULT', toolCallId: id, result: rand(5) === 0 ? undefined : chunk };
                } else if (roll < 42) {
                    event = { type: 'TOOL_CALL_END', toolCallId: id };
                } else if (roll < 50) {
                    event = { type: 'TEXT_MESSAGE_START', messageId: id };
                } else if (roll < 70) {
                    event = { type: 'TEXT_MESSAGE_CONTENT', messageId: id, delta: chunk };
                } else if (roll < 76) {
                    event = { type: 'TEXT_MESSAGE_END', messageId: id };
                } else if (roll < 82) {
                    event = { type: rand(2) === 0 ? 'REASONING_START' : 'REASONING_MESSAGE_START', messageId: id };
                } else if (roll < 90) {
                    event = { type: rand(2) === 0 ? 'REASONING_MESSAGE_CONTENT' : 'REASONING_MESSAGE_CHUNK', messageId: id, delta: chunk };
                } else if (roll < 94) {
                    event = { type: rand(2) === 0 ? 'REASONING_END' : 'REASONING_MESSAGE_END', messageId: id };
                } else if (roll < 96) {
                    event = { type: 'RUN_ERROR', message: chunk || 'boom' };
                } else if (roll < 98) {
                    event = {
                        type: 'ACTIVITY_SNAPSHOT',
                        messageId: 'act-1',
                        activityType: rand(3) === 0 ? 'other-activity' : QAAP_AG_UI_AGENT_TRACE_ACTIVITY_TYPE,
                        content: {
                            events: [
                                { type: 'assistant_text', id: 'dup-1', content: chunk, status: 'streaming' },
                                { type: 'tool_call', id: 'dup-2', name: 'Read', args: 'snap-args', status: 'running' },
                            ],
                        },
                    };
                } else {
                    event = {
                        type: 'ACTIVITY_DELTA',
                        messageId: 'act-1',
                        activityType: QAAP_AG_UI_AGENT_TRACE_ACTIVITY_TYPE,
                        patch: [{ op: 'add', path: '/events/-', value: { type: 'thought', id: `patch-${step}`, content: chunk, status: 'running' } }],
                    };
                }

                const prevOptState = optState;
                optState = applyQaapAgUiEventToReducer(optState, event);
                refState = refApplyEvent(refState, event);

                const optMsg = buildAgentMessageFromQaapAgUiReducer(optState, 1);
                const refMsg = refBuildMessage(refState, 1);
                const where = `seed=${seed} step=${step} type=${event.type}`;

                expect(optMsg, `${where}: built message`).to.deep.equal(refMsg);

                const optNextSnap = toAgentMessageWireSnapshot(optMsg);
                const refNextSnap = toAgentMessageWireSnapshot(refMsg);

                const optDelta = computeAgentMessageWireDelta(optPrevSnap, optNextSnap, 'claude');
                const refDelta = refComputeWireDelta(refPrevSnap, refNextSnap);
                expect(optDelta, `${where}: wire delta`).to.deep.equal(refDelta);

                // Also verify reduceQaapAgUiTranscriptEvent wrapper produces the same delta as reference.
                const reduced = reduceQaapAgUiTranscriptEvent(prevOptState, event, {
                    agentMessageId: 'msg-1',
                    createdAt: 1,
                    agentId: 'claude',
                });
                expect(reduced.next.traceEvents, `${where}: reduced traceEvents`).to.deep.equal(refState.traceEvents);

                optClient = applyDeltaToClient(optClient, optDelta);
                refClient = applyDeltaToClient(refClient, refDelta);
                expect(optClient?.traceEvents, `${where}: client traceEvents`).to.deep.equal(refClient?.traceEvents);

                optPrevSnap = optNextSnap;
                refPrevSnap = refNextSnap;
            }
        }
    });

    it('handles branching reducer states, cloned trace arrays, and multi-hop skipped snapshots identically', () => {
        let base = createQaapAgUiTraceReducer('m1');
        base = applyQaapAgUiEventToReducer(base, { type: 'TOOL_CALL_START', toolCallId: 't1', toolCallName: 'Write' });
        const snapBase = toAgentMessageWireSnapshot(buildAgentMessageFromQaapAgUiReducer(base, 1));

        // Branch A and Branch B from the exact same base state.
        const branchA = applyQaapAgUiEventToReducer(base, { type: 'TOOL_CALL_ARGS', toolCallId: 't1', delta: 'alpha' });
        const branchB = applyQaapAgUiEventToReducer(base, { type: 'TOOL_CALL_ARGS', toolCallId: 't1', delta: 'beta!' });
        const snapA = toAgentMessageWireSnapshot(buildAgentMessageFromQaapAgUiReducer(branchA, 1));
        const snapB = toAgentMessageWireSnapshot(buildAgentMessageFromQaapAgUiReducer(branchB, 1));

        expect(computeAgentMessageWireDelta(snapBase, snapA, 'claude')).to.deep.equal({
            kind: 'patch_trace_event',
            messageId: 'm1',
            eventId: 't1',
            argsAppend: 'alpha',
            argsBaseLength: 0,
        });
        expect(computeAgentMessageWireDelta(snapBase, snapB, 'claude')).to.deep.equal({
            kind: 'patch_trace_event',
            messageId: 'm1',
            eventId: 't1',
            argsAppend: 'beta!',
            argsBaseLength: 0,
        });

        // Multi-hop skipped snapshots + externally cloned traceEvents arrays (still avoids startsWith!).
        let s = branchA;
        for (let i = 0; i < 10; i++) {
            s = applyQaapAgUiEventToReducer(s, { type: 'TOOL_CALL_ARGS', toolCallId: 't1', delta: `-${i}` });
        }
        const clonedPrev: QaapAgentMessageWireSnapshot = { ...snapA, traceEvents: [...(snapA.traceEvents ?? [])] };
        const clonedNext: QaapAgentMessageWireSnapshot = {
            ...toAgentMessageWireSnapshot(buildAgentMessageFromQaapAgUiReducer(s, 1)),
            traceEvents: [...s.traceEvents],
        };

        const originalStartsWith = String.prototype.startsWith;
        let startsWithCalls = 0;
        String.prototype.startsWith = function (this: string, search: string, position?: number): boolean {
            startsWithCalls++;
            return originalStartsWith.call(this, search, position);
        };
        let multiHopDelta: QaapAgentMessageWireDelta;
        try {
            multiHopDelta = computeAgentMessageWireDelta(clonedPrev, clonedNext, 'claude');
        } finally {
            String.prototype.startsWith = originalStartsWith;
        }
        expect(startsWithCalls).to.equal(0);
        expect(multiHopDelta).to.deep.equal({
            kind: 'patch_trace_event',
            messageId: 'm1',
            eventId: 't1',
            argsAppend: '-0-1-2-3-4-5-6-7-8-9',
            argsBaseLength: 5,
        });
    });

    it('performs zero startsWith / fingerprint / long-trim scans across 100 KB TOOL_CALL_ARGS and TEXT_MESSAGE_CONTENT streams with 200+ prior tools', () => {
        const runStream = (mode: 'tool_args' | 'assistant_text', priorTools: number, chunks: number, chunkSize: number): {
            readonly startsWithCalls: number;
            readonly fingerprintCalls: number;
            readonly longTrimCalls: number;
            readonly finalLength: number;
            readonly elapsedMs: number;
        } => {
            let reducer = createQaapAgUiTraceReducer('m1');
            for (let i = 0; i < priorTools; i++) {
                reducer = applyQaapAgUiEventToReducer(reducer, { type: 'TOOL_CALL_START', toolCallId: `p${i}`, toolCallName: 'Read' });
                reducer = applyQaapAgUiEventToReducer(reducer, { type: 'TOOL_CALL_ARGS', toolCallId: `p${i}`, delta: '{"file":"a.ts"}' });
                reducer = applyQaapAgUiEventToReducer(reducer, { type: 'TOOL_CALL_RESULT', toolCallId: `p${i}`, content: 'ok' });
            }
            if (mode === 'tool_args') {
                reducer = applyQaapAgUiEventToReducer(reducer, { type: 'TOOL_CALL_START', toolCallId: 'big', toolCallName: 'Write' });
            } else {
                reducer = applyQaapAgUiEventToReducer(reducer, { type: 'TEXT_MESSAGE_START', messageId: 'big-text' });
            }
            let prevSnap = toAgentMessageWireSnapshot(buildAgentMessageFromQaapAgUiReducer(reducer, 1));
            let client: QaapAgentMessageDTO | undefined = toAgentMessageWirePayload(prevSnap);
            const piece = 'a'.repeat(chunkSize);

            const originalStartsWith = String.prototype.startsWith;
            const originalTrim = String.prototype.trim;
            const exportedTraceModel = traceModel as { fingerprintQaapTraceEvent: typeof traceModel.fingerprintQaapTraceEvent };
            const originalFingerprint = exportedTraceModel.fingerprintQaapTraceEvent;
            let startsWithCalls = 0;
            let fingerprintCalls = 0;
            let longTrimCalls = 0;

            String.prototype.startsWith = function (this: string, search: string, position?: number): boolean {
                startsWithCalls++;
                return originalStartsWith.call(this, search, position);
            };
            String.prototype.trim = function (this: string): string {
                if (this.length > 64) {
                    longTrimCalls++;
                }
                return originalTrim.call(this);
            };
            exportedTraceModel.fingerprintQaapTraceEvent = event => {
                fingerprintCalls++;
                return originalFingerprint(event);
            };

            const t0 = performance.now();
            try {
                for (let i = 0; i < chunks; i++) {
                    const event: QaapAgUiEvent = mode === 'tool_args'
                        ? { type: 'TOOL_CALL_ARGS', toolCallId: 'big', delta: piece }
                        : { type: 'TEXT_MESSAGE_CONTENT', messageId: 'big-text', delta: piece };
                    reducer = applyQaapAgUiEventToReducer(reducer, event);
                    const msg = buildAgentMessageFromQaapAgUiReducer(reducer, 1);
                    const nextSnap = toAgentMessageWireSnapshot(msg);
                    const delta = computeAgentMessageWireDelta(prevSnap, nextSnap, 'claude');
                    expect(delta.kind).to.equal('patch_trace_event');
                    if (i === chunks - 1 || i === 0) {
                        // Spot-check exact payload on first and last chunk.
                        if (mode === 'tool_args') {
                            expect(delta).to.deep.equal({
                                kind: 'patch_trace_event',
                                messageId: 'm1',
                                eventId: 'big',
                                argsAppend: piece,
                                argsBaseLength: i * chunkSize,
                            });
                        } else {
                            expect(delta).to.deep.equal({
                                kind: 'patch_trace_event',
                                messageId: 'm1',
                                eventId: 'big-text',
                                contentAppend: piece,
                                contentBaseLength: i * chunkSize,
                            });
                        }
                    }
                    prevSnap = nextSnap;
                }
            } finally {
                String.prototype.startsWith = originalStartsWith;
                String.prototype.trim = originalTrim;
                exportedTraceModel.fingerprintQaapTraceEvent = originalFingerprint;
            }
            const elapsedMs = performance.now() - t0;

            // Verify final message content & trace integrity.
            const finalMsg = buildAgentMessageFromQaapAgUiReducer(reducer, 1);
            const lastEvent = finalMsg.traceEvents![finalMsg.traceEvents!.length - 1];
            const finalLength = lastEvent.type === 'tool_call'
                ? lastEvent.args.length
                : lastEvent.type === 'assistant_text'
                    ? lastEvent.content.length
                    : 0;
            if (mode === 'assistant_text') {
                expect(finalMsg.content.length).to.equal(chunks * chunkSize);
            }
            // Verify client can apply a combined patch cleanly.
            client = applyDeltaToClient(client, {
                kind: 'patch_trace_event',
                messageId: 'm1',
                eventId: mode === 'tool_args' ? 'big' : 'big-text',
                ...(mode === 'tool_args'
                    ? { argsAppend: piece.repeat(chunks), argsBaseLength: 0 }
                    : { contentAppend: piece.repeat(chunks), contentBaseLength: 0 }),
            });
            expect(client?.traceEvents).to.deep.equal(finalMsg.traceEvents);
            return { startsWithCalls, fingerprintCalls, longTrimCalls, finalLength, elapsedMs };
        };

        const tool50 = runStream('tool_args', 200, 6_000, 8);
        const tool100 = runStream('tool_args', 200, 12_000, 8);
        const text100 = runStream('assistant_text', 200, 12_000, 8);

        for (const result of [tool50, tool100, text100]) {
            expect(result.startsWithCalls).to.equal(0);
            expect(result.fingerprintCalls).to.equal(0);
            expect(result.longTrimCalls).to.equal(0);
        }
        expect(tool50.finalLength).to.equal(48_000);
        expect(tool100.finalLength).to.equal(96_000);
        expect(text100.finalLength).to.equal(96_000);
        // Previously 200 tools / 100 KB took ~950 ms CPU; linear O(1)-per-delta runs well under 300 ms even under CI load.
        expect(tool100.elapsedMs).to.be.below(300);
        expect(text100.elapsedMs).to.be.below(300);
    });
});
