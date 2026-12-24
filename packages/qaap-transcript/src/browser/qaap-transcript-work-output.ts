// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import {
    getConversation,
    type QaapAgentConversationDTO,
    type QaapAgentConversationSummaryDTO,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { formatToolActivityLabel } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-list-metrics';
import { traceEventsToSegments } from '@theia/qaap-shared-core/lib/common/qaap-transcript-trace-model';

export const TRANSCRIPT_WORK_OUTPUT_CLASS = 'qaap-work-output';

/** While an agent works its output is read again at most this often. */
const RELOAD_MS = 1000;

export interface TranscriptWorkOutputPart {
    readonly kind: 'text' | 'step' | 'note' | 'error';
    readonly text: string;
}

export interface TranscriptWorkOutput {
    readonly running: boolean;
    readonly parts: readonly TranscriptWorkOutputPart[];
}

export interface TranscriptWorkOutputOptions {
    readonly conversationId: string;
    /** The list the row is in: the same work can be open in one and closed in another. */
    readonly place: string;
    /** Opens the whole conversation. */
    readonly onOpen: () => void;
    readonly renderMarkdown: (host: HTMLElement, markdown: string) => void;
}

type LiveSummary = Partial<Pick<QaapAgentConversationSummaryDTO, 'status' | 'updatedAt' | 'activityLabel' | 'lastMessagePreview'>>;

interface OutputState {
    readonly options: TranscriptWorkOutputOptions;
    readonly body: HTMLElement;
    stamp?: string;
    loading?: boolean;
    requestedStamp?: string;
    timer?: ReturnType<typeof setTimeout>;
    retryDelay?: number;
}

const states = new WeakMap<HTMLElement, OutputState>();
/** What is open, with what it showed last: a list drawn again keeps it open and does not blink. */
const opened = new Map<string, TranscriptWorkOutput | undefined>();
const painted = new WeakMap<Element, TranscriptWorkOutputPart>();

/** What the last turn of an agent has to show: its answer, or its steps so far while it works. */
export function readTranscriptWorkOutput(conv: Pick<QaapAgentConversationDTO, 'messages' | 'status'>): TranscriptWorkOutput {
    const running = conv.status === 'streaming';
    const last = conv.messages[conv.messages.length - 1];
    const message = last?.role === 'agent' ? last : undefined;
    const segments = message?.segments?.length ? message.segments : traceEventsToSegments(message?.traceEvents ?? []);
    const parts: TranscriptWorkOutputPart[] = [];
    for (const segment of segments) {
        if (segment.type === 'text' && segment.content.trim()) {
            parts.push({ kind: 'text', text: segment.content.trim() });
        } else if (segment.type === 'tool' && running) {
            parts.push({ kind: 'step', text: formatToolActivityLabel(segment.name, segment.args) });
        }
    }
    if (running) {
        return { running, parts: parts.length > 0 ? parts : [{ kind: 'note', text: nls.localize('qaap/workOutput/starting', 'Starting…') }] };
    }
    const answer = parts.length > 0 ? parts.slice(-1) : message?.content.trim() ? [{ kind: 'text' as const, text: message.content.trim() }] : [];
    const error = message?.error?.trim();
    const shown = [...answer, ...(error ? [{ kind: 'error' as const, text: error }] : [])];
    return { running, parts: shown.length > 0 ? shown : [{ kind: 'note', text: nls.localize('qaap/workOutput/none', 'No answer yet') }] };
}

/**
 * Makes `row` open right below itself what the agent of a conversation answered, or what it is doing, with a button beside it
 * that opens the whole conversation.
 */
export function createTranscriptWorkOutput(row: HTMLButtonElement, options: TranscriptWorkOutputOptions): HTMLElement {
    const doc = row.ownerDocument;
    const element = (className: string, ...children: HTMLElement[]): HTMLElement => {
        const created = doc.createElement('div');
        created.className = `${TRANSCRIPT_WORK_OUTPUT_CLASS}${className}`;
        created.append(...children);
        return created;
    };
    const openButton = doc.createElement('button');
    openButton.type = 'button';
    openButton.className = `${TRANSCRIPT_WORK_OUTPUT_CLASS}-open codicon codicon-link-external`;
    openButton.title = nls.localize('qaap/workOutput/open', 'Open in another tab');
    openButton.setAttribute('aria-label', openButton.title);
    openButton.addEventListener('click', event => {
        event.preventDefault();
        options.onOpen();
    });
    const body = element('-body');
    const panel = element('-panel', element('-clip', body));
    const wrap = element('', element('-head', row, openButton), panel);
    wrap.dataset.conversationId = options.conversationId;
    const state: OutputState = { options, body };
    states.set(wrap, state);

    const key = `${options.place}|${options.conversationId}`;
    const show = (): boolean => {
        const known = opened.get(key);
        if (wrap.isConnected && opened.has(key)) {
            if (known) {
                paint(body, known, options);
            }
            load(wrap);
        }
        return wrap.isConnected;
    };
    const setOpen = (open: boolean): void => {
        wrap.classList.toggle('theia-mod-open', open);
        row.setAttribute('aria-expanded', String(open));
        panel.toggleAttribute('inert', !open);
        if (open) {
            opened.set(key, opened.get(key));
            // The caller has placed it by then, or thrown it away: a turn that streams draws its rows on every tick to compare them.
            queueMicrotask(() => show() || setTimeout(show, 300));
        } else {
            opened.delete(key);
            clearTimeout(state.timer);
            state.timer = undefined;
            state.retryDelay = undefined;
        }
    };
    row.addEventListener('click', event => {
        event.preventDefault();
        setOpen(!wrap.classList.contains('theia-mod-open'));
    });
    setOpen(opened.has(key));
    return wrap;
}

/** Brings the outputs that are open up to date with what their agents did since. */
export function refreshTranscriptWorkOutputs(root: ParentNode, summaryOf: (conversationId: string) => LiveSummary | undefined): void {
    for (const wrap of Array.from(root.querySelectorAll<HTMLElement>(`.${TRANSCRIPT_WORK_OUTPUT_CLASS}.theia-mod-open`))) {
        const state = states.get(wrap);
        const summary = state && summaryOf(state.options.conversationId);
        if (state && summary) {
            state.requestedStamp = JSON.stringify([summary.status, summary.updatedAt, summary.activityLabel, summary.lastMessagePreview]);
            if (state.stamp !== state.requestedStamp && state.timer === undefined) {
                load(wrap);
            }
        }
    }
}

function load(wrap: HTMLElement): void {
    const state = states.get(wrap);
    const isOpen = (): boolean => wrap.isConnected && wrap.classList.contains('theia-mod-open');
    if (!state || state.loading || !isOpen()) {
        return;
    }
    clearTimeout(state.timer);
    state.timer = undefined;
    state.loading = true;
    const { options, body, requestedStamp } = state;
    const key = `${options.place}|${options.conversationId}`;
    getConversation(options.conversationId, { limit: 2, compact: true }).then(readTranscriptWorkOutput, () => undefined).then(output => {
        state.loading = false;
        if (!isOpen()) {
            return;
        }
        if (output) {
            state.stamp = requestedStamp;
            state.retryDelay = undefined;
            opened.set(key, output);
            paint(body, output, options);
        } else {
            state.retryDelay = Math.min((state.retryDelay ?? RELOAD_MS / 2) * 2, 30000);
            const previous = opened.get(key);
            paint(body, {
                running: false,
                parts: [...(previous?.parts ?? []), { kind: 'error', text: nls.localize('qaap/workOutput/failed', 'Could not read what it did') }],
            }, options);
            const retry = body.ownerDocument.createElement('button');
            retry.type = 'button';
            retry.className = `${TRANSCRIPT_WORK_OUTPUT_CLASS}-retry theia-button`;
            retry.textContent = nls.localizeByDefault('Retry');
            retry.addEventListener('click', () => load(wrap));
            body.append(retry);
        }
        // Coalesce updates during a read or its cooldown. A failed read needs no new summary to retry.
        state.timer = setTimeout(() => {
            state.timer = undefined;
            if (!output || state.stamp !== state.requestedStamp) {
                load(wrap);
            }
        }, state.retryDelay ?? RELOAD_MS);
    });
}

function paint(body: HTMLElement, output: TranscriptWorkOutput, options: TranscriptWorkOutputOptions): void {
    // Follows the work unless the user scrolled up to read.
    const follows = output.running && body.scrollHeight - body.scrollTop - body.clientHeight < 24;
    output.parts.forEach((part, index) => {
        const existing = body.children[index];
        const before = existing && painted.get(existing);
        if (before?.kind === part.kind && before.text === part.text) {
            return;
        }
        const element = body.ownerDocument.createElement('div');
        element.className = `${TRANSCRIPT_WORK_OUTPUT_CLASS}-part theia-mod-${part.kind}`;
        if (part.kind === 'text') {
            options.renderMarkdown(element, part.text);
        } else {
            element.textContent = part.text;
        }
        painted.set(element, part);
        if (existing) {
            existing.replaceWith(element);
        } else {
            body.append(element);
        }
    });
    while (body.children.length > output.parts.length) {
        body.lastElementChild!.remove();
    }
    if (follows) {
        body.scrollTop = body.scrollHeight;
    }
}
