// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { QaapAgentMessageWireDelta } from '@theia/qaap-shared-core/lib/common/qaap-agent-message-wire-delta';

type Delta<K extends QaapAgentMessageWireDelta['kind']> = Extract<QaapAgentMessageWireDelta, { kind: K }>;

/**
 * One delta equal to applying `first` and then `second` to the same message, or `undefined` when no
 * exact one exists (the caller then sends both, in order). Compressed fields cannot be concatenated.
 */
export function mergeAgentMessageWireDeltas(
    first: QaapAgentMessageWireDelta,
    second: QaapAgentMessageWireDelta,
): QaapAgentMessageWireDelta | undefined {
    if (first.kind === 'append_content' && second.kind === 'append_content') {
        return mergeTextAppend(first, second);
    }
    if (first.kind === 'append_segment_text' && second.kind === 'append_segment_text') {
        return first.segmentIndex === second.segmentIndex ? mergeTextAppend(first, second) : undefined;
    }
    if (first.kind === 'patch_tool' && second.kind === 'patch_tool') {
        return mergeToolPatch(first, second);
    }
    if (first.kind === 'patch_trace_event' && second.kind === 'patch_trace_event') {
        return mergeTraceEventPatch(first, second);
    }
    return undefined;
}

/** True when `secondBase` continues exactly where appending `firstText` at `firstBase` ends. */
function continues(firstBase: number | undefined, firstText: string, secondBase: number | undefined): boolean {
    return firstBase === undefined ? secondBase === undefined : secondBase === firstBase + firstText.length;
}

function mergeTextAppend<T extends Delta<'append_content'> | Delta<'append_segment_text'>>(first: T, second: T): T | undefined {
    if (first.textEncoding || second.textEncoding || !continues(first.baseLength, first.text, second.baseLength)) {
        return undefined;
    }
    return { ...first, text: first.text + second.text };
}

function mergeToolPatch(first: Delta<'patch_tool'>, second: Delta<'patch_tool'>): Delta<'patch_tool'> | undefined {
    if (first.toolUseId !== second.toolUseId) {
        return undefined;
    }
    const merged: Record<string, unknown> = { ...first };
    for (const field of ['args', 'result'] as const) {
        const append = `${field}Append` as const;
        const encoding = `${field}AppendEncoding` as const;
        const next = second[append];
        if (next === undefined) {
            continue;
        }
        const previous = first[append];
        if (previous === undefined) {
            merged[append] = next;
            merged[encoding] = second[encoding];
        } else if (first[encoding] || second[encoding]) {
            return undefined;
        } else {
            merged[append] = previous + next;
        }
    }
    if (second.finished) {
        merged.finished = true;
    }
    return withoutUndefined(merged) as Delta<'patch_tool'>;
}

function mergeTraceEventPatch(
    first: Delta<'patch_trace_event'>,
    second: Delta<'patch_trace_event'>,
): Delta<'patch_trace_event'> | undefined {
    if (first.eventId !== second.eventId) {
        return undefined;
    }
    const merged: Record<string, unknown> = { ...first };
    for (const field of ['content', 'args', 'result'] as const) {
        const append = `${field}Append` as const;
        const encoding = `${field}AppendEncoding` as const;
        const base = `${field}BaseLength` as const;
        const next = second[append];
        if (next === undefined) {
            continue;
        }
        const previous = first[append];
        if (previous === undefined) {
            merged[append] = next;
            merged[encoding] = second[encoding];
            merged[base] = second[base];
        } else if (first[encoding] || second[encoding] || !continues(first[base], previous, second[base])) {
            return undefined;
        } else {
            merged[append] = previous + next;
        }
    }
    if (second.status !== undefined) {
        merged.status = second.status;
    }
    return withoutUndefined(merged) as Delta<'patch_trace_event'>;
}

function withoutUndefined(value: Record<string, unknown>): Record<string, unknown> {
    return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined));
}
