// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import {
    conversationToSummary,
    getConversation,
    type QaapAgentConversationDTO,
    type QaapAgentConversationSummaryDTO,
    type QaapAgentMessageSegmentDTO,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import { traceEventsToSegments, type QaapTranscriptTraceEventDTO } from '@theia/qaap-shared-core/lib/common/qaap-transcript-trace-model';
import { MOBILE_PROCESS_ACCORDION_CLASS } from './mobile-process-accordion';
import {
    collectTranscriptDelegationChildren,
    formatTranscriptDelegationCost,
    formatTranscriptDelegationTokens,
    parseTranscriptDelegationChildren,
    resolveTranscriptDelegationChipState,
    resolveTranscriptDelegationTotals,
    isTranscriptDelegationChildChipKind,
    resolveTranscriptDelegationToolKind,
    type TranscriptDelegationChild,
    type TranscriptDelegationChildState,
    type TranscriptDelegationLiveStatus,
    type TranscriptDelegationTotals,
    type TranscriptDelegationToolCall,
    type TranscriptDelegationToolLabel,
} from '../common/qaap-transcript-delegation-core';

/*
 * Transcript UI of agent delegation: one chip per child under the parent's `qaaq_delegate` tool call, and the
 * "N helpers · $X" summary. Chips read live state from the thread store (the same summary the transcript
 * already subscribes to), so a child's chip moves from running to done without a reload. Pure logic lives in
 * `../common/qaap-transcript-delegation-core.ts`.
 */

export const TRANSCRIPT_DELEGATION_CARD_CLASS = 'theia-mobile-agent-delegation';
export const TRANSCRIPT_DELEGATION_CHIP_ROW_CLASS = 'theia-mobile-agent-delegation-chips';
export const TRANSCRIPT_DELEGATION_CHIP_CLASS = 'theia-mobile-agent-delegation-chip';
export const TRANSCRIPT_DELEGATION_SUMMARY_CLASS = 'theia-mobile-agent-delegation-summary';
/** Modifier on the card of one agent message's helpers, placed right after its process accordion. */
export const TRANSCRIPT_DELEGATION_TURN_CARD_CLASS = 'theia-mobile-agent-delegation-turn';

/** Host members the delegation UI reads. Structural, so the transcript layer never imports the Work Hub. */
export interface TranscriptDelegationOpenHost {
    readonly transcriptOpenProject?: MobileProjectEntry;
    openConversationSummary?(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO): Promise<void>;
    readonly conversations?: { readonly threadStore: { getSummary(id: string): QaapAgentConversationSummaryDTO | undefined } };
}

/** Conversation-wide input of a delegation card. */
export interface TranscriptDelegationCardOptions {
    /** Every tool call of the open conversation, in order (the latest child snapshot wins). */
    readonly calls: readonly TranscriptDelegationToolCall[];
    /** Live status of a child conversation, if the thread store knows it. */
    readonly liveStatus?: (childId: string) => TranscriptDelegationLiveStatus | undefined;
    /** Opens a child conversation. Omit to render the chips as read-only. */
    readonly openChild?: (childId: string) => void;
    /** Shows the conversation summary. Defaults to true only on the conversation's first delegation call. */
    readonly showSummary?: boolean;
}

const STATE_LABELS: Readonly<Record<TranscriptDelegationChildState, { readonly key: string; readonly text: string }>> = {
    queued: { key: 'theia/qaap/delegation/stateQueued', text: 'Queued' },
    running: { key: 'theia/qaap/delegation/stateRunning', text: 'Running' },
    completed: { key: 'theia/qaap/delegation/stateCompleted', text: 'Done' },
    blocked: { key: 'theia/qaap/delegation/stateBlocked', text: 'Needs input' },
    failed: { key: 'theia/qaap/delegation/stateFailed', text: 'Failed' },
    cancelled: { key: 'theia/qaap/delegation/stateCancelled', text: 'Cancelled' },
};

/** Localized text of a friendly tool label (see `resolveTranscriptDelegationToolLabel`). */
export function localizeTranscriptDelegationLabel(label: TranscriptDelegationToolLabel): string {
    return nls.localize(label.key, label.defaultText, ...label.args);
}

/** Localized state name for a chip, e.g. `Running`. */
export function localizeTranscriptDelegationState(state: TranscriptDelegationChildState): string {
    const label = STATE_LABELS[state];
    return nls.localize(label.key, label.text);
}

/** "1 helper" / "3 helpers", with " · $X" appended when the total cost is known. */
export function formatTranscriptDelegationSummaryText(totals: TranscriptDelegationTotals): string {
    const count = totals.count === 1
        ? nls.localize('theia/qaap/delegation/summaryOne', '1 subagent')
        : nls.localize('theia/qaap/delegation/summaryMany', '{0} subagents', String(totals.count));
    const cost = formatTranscriptDelegationCost(totals.costUsd);
    return cost ? `${count} · ${cost}` : count;
}

/** Summary line of the conversation's helpers ("N helpers · $X"). Undefined when there are none. */
export function createTranscriptDelegationSummary(doc: Document, children: Iterable<TranscriptDelegationChild>): HTMLElement | undefined {
    const totals = resolveTranscriptDelegationTotals(children);
    if (totals.count === 0) {
        return undefined;
    }
    const summary = doc.createElement('div');
    summary.className = TRANSCRIPT_DELEGATION_SUMMARY_CLASS;
    summary.setAttribute('aria-live', 'polite');
    summary.textContent = formatTranscriptDelegationSummaryText(totals);
    return summary;
}

/** One chip: title, harness/model, state, and the cost (or the tokens when no cost is known). */
export function createTranscriptDelegationChip(
    doc: Document,
    child: TranscriptDelegationChild,
    state: TranscriptDelegationChildState,
    openChild?: (childId: string) => void,
): HTMLButtonElement {
    const chip = doc.createElement('button');
    chip.type = 'button';
    chip.className = `${TRANSCRIPT_DELEGATION_CHIP_CLASS} ${TRANSCRIPT_DELEGATION_CHIP_CLASS}-${state}`;
    chip.dataset.childId = child.childId;
    chip.disabled = !openChild;
    if (state === 'running') {
        chip.setAttribute('aria-busy', 'true');
    }

    const title = doc.createElement('span');
    title.className = `${TRANSCRIPT_DELEGATION_CHIP_CLASS}-title`;
    title.textContent = child.title;

    const meta = doc.createElement('span');
    meta.className = `${TRANSCRIPT_DELEGATION_CHIP_CLASS}-meta`;
    meta.textContent = [child.agent, child.model].filter(Boolean).join(' · ');

    const stateText = localizeTranscriptDelegationState(state);
    const stateEl = doc.createElement('span');
    stateEl.className = `${TRANSCRIPT_DELEGATION_CHIP_CLASS}-state ${TRANSCRIPT_DELEGATION_CHIP_CLASS}-state-${state}`;
    stateEl.textContent = stateText;

    const usage = doc.createElement('span');
    usage.className = `${TRANSCRIPT_DELEGATION_CHIP_CLASS}-usage`;
    // A dollar amount only when the harness priced the child; tokens otherwise; nothing if neither is known.
    usage.textContent = formatTranscriptDelegationCost(child.costUsd) ?? formatTranscriptDelegationTokens(child) ?? '';

    chip.append(title, meta, stateEl, usage);
    if (openChild) {
        const chevron = doc.createElement('span');
        chevron.className = `${TRANSCRIPT_DELEGATION_CHIP_CLASS}-chevron codicon codicon-chevron-right`;
        chevron.setAttribute('aria-hidden', 'true');
        chip.append(chevron);
    }

    const label = [child.title, stateText, meta.textContent, usage.textContent].filter(Boolean).join(', ');
    chip.setAttribute('aria-label', label);
    chip.title = openChild
        ? nls.localize('theia/qaap/delegation/openHelper', 'Open subagent: {0}', child.title)
        : child.title;
    if (openChild) {
        chip.addEventListener('click', event => {
            event.preventDefault();
            openChild(child.childId);
        });
    }
    return chip;
}

/**
 * The card under a `qaaq_delegate` tool call: one chip for the child it started. Returns undefined while the call
 * has no result yet (the caller keeps the normal pill) or when the call is not a delegation.
 */
export function createTranscriptDelegationToolCard(
    doc: Document,
    call: TranscriptDelegationToolCall,
    options: TranscriptDelegationCardOptions,
): HTMLElement | undefined {
    const kind = resolveTranscriptDelegationToolKind(call.name);
    if (kind === undefined || !isTranscriptDelegationChildChipKind(kind)) {
        return undefined;
    }
    const own = parseTranscriptDelegationChildren(kind, call.result);
    if (own.length === 0) {
        return undefined;
    }
    const latest = collectTranscriptDelegationChildren(options.calls);
    const card = doc.createElement('section');
    card.className = TRANSCRIPT_DELEGATION_CARD_CLASS;
    card.setAttribute('aria-label', nls.localize('theia/qaap/delegation/cardLabel', 'Subagents'));

    const firstDelegation = options.calls.find(candidate => isTranscriptDelegationChildChipKind(resolveTranscriptDelegationToolKind(candidate.name)));
    const showSummary = options.showSummary ?? firstDelegation?.toolUseId === call.toolUseId;
    if (showSummary) {
        const summary = createTranscriptDelegationSummary(doc, latest.values());
        if (summary) {
            card.append(summary);
        }
    }

    const row = doc.createElement('div');
    row.className = TRANSCRIPT_DELEGATION_CHIP_ROW_CLASS;
    for (const ownChild of own) {
        const child = latest.get(ownChild.childId) ?? ownChild;
        const state = resolveTranscriptDelegationChipState(child, options.liveStatus?.(child.childId));
        row.append(createTranscriptDelegationChip(doc, child, state, options.openChild));
    }
    card.append(row);
    return card;
}

/** True when a segment is a tool call that starts or continues a helper (`qaaq_delegate`, `qaaq_task_send`). */
export function isTranscriptDelegationChildSegment(segment: QaapAgentMessageSegmentDTO): boolean {
    return segment.type === 'tool' && isTranscriptDelegationChildChipKind(resolveTranscriptDelegationToolKind(segment.name));
}

/**
 * The helpers card of ONE agent message: a chip for every child that the message's own segments started or
 * continued, in first-appearance order, with the newest state from the conversation's calls. Shown once per turn
 * right after the process accordion, so the helpers are visible without opening it. Undefined when the message
 * delegated nothing.
 */
export function createTranscriptDelegationTurnCard(
    doc: Document,
    segments: readonly QaapAgentMessageSegmentDTO[],
    options: TranscriptDelegationCardOptions,
): HTMLElement | undefined {
    const own = new Map<string, TranscriptDelegationChild>();
    for (const segment of segments) {
        if (segment.type !== 'tool') {
            continue;
        }
        const kind = resolveTranscriptDelegationToolKind(segment.name);
        if (kind === undefined || !isTranscriptDelegationChildChipKind(kind)) {
            continue;
        }
        for (const child of parseTranscriptDelegationChildren(kind, segment.result)) {
            if (!own.has(child.childId)) {
                own.set(child.childId, child);
            }
        }
    }
    if (own.size === 0) {
        return undefined;
    }
    const latest = collectTranscriptDelegationChildren(options.calls);
    const children = Array.from(own.values(), ownChild => latest.get(ownChild.childId) ?? ownChild);
    const card = doc.createElement('section');
    card.className = `${TRANSCRIPT_DELEGATION_CARD_CLASS} ${TRANSCRIPT_DELEGATION_TURN_CARD_CLASS}`;
    card.setAttribute('aria-label', nls.localize('theia/qaap/delegation/cardLabel', 'Subagents'));
    const summary = createTranscriptDelegationSummary(doc, children);
    if (summary) {
        card.append(summary);
    }
    const row = doc.createElement('div');
    row.className = TRANSCRIPT_DELEGATION_CHIP_ROW_CLASS;
    for (const child of children) {
        const state = resolveTranscriptDelegationChipState(child, options.liveStatus?.(child.childId));
        row.append(createTranscriptDelegationChip(doc, child, state, options.openChild));
    }
    card.append(row);
    return card;
}

/**
 * Places `card` directly after the process accordion that is a direct child of `body`, replacing any turn card
 * already there. Idempotent: calling it on every render or stream tick never duplicates the card. An unchanged
 * card (same text) keeps its live node, so chip hover and focus and the running pulse survive the tick. Pass
 * `undefined` to remove the card.
 */
export function syncTranscriptDelegationTurnCard(body: HTMLElement, card: HTMLElement | undefined): void {
    const accordion = body.querySelector<HTMLElement>(`:scope > .${MOBILE_PROCESS_ACCORDION_CLASS}`);
    const existing = Array.from(body.querySelectorAll<HTMLElement>(`:scope > .${TRANSCRIPT_DELEGATION_TURN_CARD_CLASS}`));
    if (card && accordion && existing.length === 1 && accordion.nextElementSibling === existing[0]
        && existing[0].textContent === card.textContent) {
        return;
    }
    for (const stale of existing) {
        stale.remove();
    }
    if (card && accordion) {
        accordion.after(card);
    }
}

type LiveDelegationSummary = Pick<QaapAgentConversationSummaryDTO, 'status' | 'lastMessageRole' | 'lastTurnBlocked' | 'lastTurnCancelled'>;

/**
 * How a subagent is doing, from its live summary. One that is idle after an answer has finished; one that is idle without any has
 * not started yet.
 */
export function liveDelegationStatus(
    summary: LiveDelegationSummary | undefined,
): TranscriptDelegationLiveStatus | undefined {
    if (summary?.status !== 'idle' && summary?.status !== 'settled') {
        return summary?.status;
    }
    if (summary.lastTurnBlocked) {
        return 'blocked';
    }
    if (summary.lastTurnCancelled) {
        return 'cancelled';
    }
    return summary.lastMessageRole === 'agent' ? 'settled' : summary.status;
}

/** Subagents end after the turn that started them was drawn: brings the chips on screen up to date, in place. */
export function refreshTranscriptDelegationChips(
    root: ParentNode, summaryOf: (childId: string) => LiveDelegationSummary | undefined,
): void {
    for (const shown of ['running', 'queued'] as const) {
        for (const chip of Array.from(root.querySelectorAll<HTMLElement>(`.${TRANSCRIPT_DELEGATION_CHIP_CLASS}-${shown}[data-child-id]`))) {
            const state = resolveTranscriptDelegationChipState({ state: shown } as TranscriptDelegationChild, liveDelegationStatus(summaryOf(chip.dataset.childId!)));
            const label = chip.querySelector<HTMLElement>(`.${TRANSCRIPT_DELEGATION_CHIP_CLASS}-state`);
            if (state === shown || !label) {
                continue;
            }
            const before = localizeTranscriptDelegationState(shown);
            const after = localizeTranscriptDelegationState(state);
            chip.classList.replace(`${TRANSCRIPT_DELEGATION_CHIP_CLASS}-${shown}`, `${TRANSCRIPT_DELEGATION_CHIP_CLASS}-${state}`);
            label.classList.replace(`${TRANSCRIPT_DELEGATION_CHIP_CLASS}-state-${shown}`, `${TRANSCRIPT_DELEGATION_CHIP_CLASS}-state-${state}`);
            label.textContent = after;
            chip.toggleAttribute('aria-busy', false);
            if (state === 'running') {
                chip.setAttribute('aria-busy', 'true');
            }
            chip.setAttribute('aria-label', (chip.getAttribute('aria-label') ?? '').replace(`, ${before}`, `, ${after}`));
        }
    }
}

/** The card options of a turn: calls of the given conversation (or the open one), live state and the opener. */
export function createTranscriptDelegationTurnCardOptions(
    host: TranscriptDelegationOpenHost & { readonly transcriptLastConv: QaapAgentConversationDTO | undefined },
    conv: QaapAgentConversationDTO | undefined,
): TranscriptDelegationCardOptions {
    const threadStore = host.conversations?.threadStore;
    return {
        calls: listTranscriptDelegationCalls((conv ?? host.transcriptLastConv)?.messages),
        liveStatus: childId => liveDelegationStatus(threadStore?.getSummary(childId)),
        openChild: childId => { void openTranscriptDelegationChild(host, childId).catch(() => undefined); },
    };
}

/**
 * Renders or refreshes the turn card of an agent message's segments inside its segments body. Creates no card
 * (and removes a stale one) when the segments delegated nothing.
 */
export function syncTranscriptDelegationTurnCardForSegments(
    body: HTMLElement,
    segments: readonly QaapAgentMessageSegmentDTO[],
    conv: QaapAgentConversationDTO | undefined,
    host: TranscriptDelegationOpenHost & { readonly transcriptLastConv: QaapAgentConversationDTO | undefined },
): void {
    const card = segments.some(isTranscriptDelegationChildSegment)
        ? createTranscriptDelegationTurnCard(body.ownerDocument, segments, createTranscriptDelegationTurnCardOptions(host, conv))
        : undefined;
    syncTranscriptDelegationTurnCard(body, card);
}

/** A message as the delegation calls are read from it: legacy `segments`, or `traceEvents` in a compact load. */
export interface TranscriptDelegationCallsMessage {
    readonly segments?: readonly QaapAgentMessageSegmentDTO[];
    readonly traceEvents?: readonly QaapTranscriptTraceEventDTO[];
}

/** True for a tool call of the qaaq MCP server, the only kind that can start or continue a helper. */
function isQaaqToolTraceEvent(event: QaapTranscriptTraceEventDTO): boolean {
    return event.type === 'tool_call' && event.name.includes('qaaq_');
}

/**
 * The segments of one message for delegation purposes. Non-empty `segments` win. Compact loads carry only
 * `traceEvents`, so those are converted, but only when they hold a qaaq tool call (this runs on every render tick).
 */
function resolveTranscriptDelegationSegments(message: TranscriptDelegationCallsMessage): readonly QaapAgentMessageSegmentDTO[] {
    if (message.segments?.length) {
        return message.segments;
    }
    if (!message.traceEvents?.some(isQaaqToolTraceEvent)) {
        return [];
    }
    return traceEventsToSegments(message.traceEvents);
}

/** Every tool call of a conversation's messages, in order, as the delegation core reads them. */
export function listTranscriptDelegationCalls(
    messages: readonly TranscriptDelegationCallsMessage[] | undefined,
): TranscriptDelegationToolCall[] {
    const calls: TranscriptDelegationToolCall[] = [];
    for (const message of messages ?? []) {
        for (const segment of resolveTranscriptDelegationSegments(message)) {
            if (segment.type === 'tool') {
                calls.push({ toolUseId: segment.toolUseId, name: segment.name, args: segment.args, result: segment.result });
            }
        }
    }
    return calls;
}

/**
 * Opens a child conversation the way a Work Hub row tap does. Resolves the child from the thread store, or from the
 * server when the store has not loaded it yet. Does nothing when the host cannot open conversations.
 */
export async function openTranscriptDelegationChild(host: TranscriptDelegationOpenHost, childId: string): Promise<void> {
    const project = host.transcriptOpenProject;
    if (!project || !host.openConversationSummary) {
        return;
    }
    const summary = host.conversations?.threadStore.getSummary(childId)
        ?? conversationToSummary(await getConversation(childId));
    await host.openConversationSummary(project, summary);
}
