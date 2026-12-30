// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { qaapDescendantsByClass } from '@theia/qaap-transcript-overlay/lib/browser/qaap-transcript-dom-lookup';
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
import { createAgentBrandIcon } from '@theia/qaap-shared-core/lib/common/qaap-agent-branding';
import { formatQaiqModelDisplayLabel } from '@theia/qaap-shared-core/lib/common/qaap-qaiq-model-catalog';
import { QaapTeamMention } from '@theia/qaap-shared-core/lib/common/qaap-team-mention';
import { resolveAgentDisplayLabel } from '@theia/qaap-agents-ui/lib/browser/qaap-agent-ui';
import { createTranscriptWorkOutput, createTranscriptWorkOutputIcon } from './qaap-transcript-work-output';
import { MOBILE_PROCESS_ACCORDION_CLASS } from './mobile-process-accordion';
import {
    collectTranscriptDelegationChildren,
    formatTranscriptDelegationCost,
    formatTranscriptDelegationTokens,
    parseTranscriptDelegationChildren,
    resolveTranscriptDelegationChipState,
    resolveTranscriptDelegationTotals,
    isTranscriptDelegationChildChipKind,
    isTranscriptDelegationTerminalState,
    resolveTranscriptDelegationToolKind,
    type TranscriptDelegationChild,
    type TranscriptDelegationChildState,
    type TranscriptDelegationLiveStatus,
    type TranscriptDelegationTotals,
    type TranscriptDelegationToolCall,
    type TranscriptDelegationToolLabel,
} from '../common/qaap-transcript-delegation-core';

/*
 * Transcript UI of agent delegation: one row per child under the parent's `qaaq_delegate` tool call, and how far
 * the team is. Rows read live state from the thread store (the same summary the transcript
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
    readonly transcriptMessagesUi?: { renderMarkdown?(host: HTMLElement, markdown: string): void };
}

/** Conversation-wide input of a delegation card. */
export interface TranscriptDelegationCardOptions {
    /** Every tool call of the open conversation, in order (the latest child snapshot wins). */
    readonly calls: readonly TranscriptDelegationToolCall[];
    /** What the thread store knows of a child conversation now. */
    readonly summaryOf?: (childId: string) => LiveDelegationSummary | undefined;
    /** Who works in it, as the user named them (`GPT-6.3-Astra`), else the name of the model or the harness. */
    readonly nameOf?: (child: TranscriptDelegationChild) => string | undefined;
    /** Opens a child conversation. Omit to render the chips as read-only. */
    readonly openChild?: (childId: string) => void;
    /** With it a row opens in place what its subagent answered, and a button beside it opens the child. */
    readonly renderMarkdown?: (host: HTMLElement, markdown: string) => void;
}

const STATE_LABELS: Readonly<Record<TranscriptDelegationChildState, { readonly key: string; readonly text: string }>> = {
    queued: { key: 'theia/qaap/delegation/stateQueued', text: 'Queued' },
    running: { key: 'theia/qaap/delegation/stateWorking', text: 'Working' },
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

/** How far a team is, with known tokens and the total cost when each has one. */
export function formatTranscriptDelegationSummaryText(totals: TranscriptDelegationTotals, done: number, tokens?: string): string {
    const progress = nls.localize('theia/qaap/delegation/teamProgress', 'Team · {0} of {1} done', String(done), String(totals.count));
    const cost = totals.costUsd ? formatTranscriptDelegationCost(totals.costUsd) : undefined;
    return [progress, tokens && nls.localize('theia/qaap/delegation/teamTokens', '{0} tokens', tokens), cost].filter(value => value !== undefined).join(' · ');
}

interface TeammateView {
    readonly child: TranscriptDelegationChild;
    readonly name: string;
    readonly summary?: LiveDelegationSummary;
}

/** What each row on screen shows, to bring it up to date in place. */
const views = new WeakMap<HTMLElement, TeammateView>();

function viewOf(child: TranscriptDelegationChild, options: TranscriptDelegationCardOptions): TeammateView {
    const summary = options.summaryOf?.(child.childId);
    const agentId = child.agent ?? summary?.agentId;
    const modelId = child.model ?? summary?.agentModel?.modelId;
    const nameOf = (model: string | undefined): string =>
        options.nameOf?.({ ...child, model }) ?? (model ? formatQaiqModelDisplayLabel({ modelId: model }) : agentId ? resolveAgentDisplayLabel(agentId) : '');
    const name = child.askedModel && child.askedModel !== modelId ? `${nameOf(child.askedModel)} → ${nameOf(modelId)}` : nameOf(modelId);
    return { child: agentId && !child.agent ? { ...child, agent: agentId } : child, name, ...(summary ? { summary } : {}) };
}

function stateOf({ child, summary }: TeammateView): TranscriptDelegationChildState {
    return resolveTranscriptDelegationChipState(child, liveDelegationStatus(summary));
}

/** One line of plain text out of what an agent wrote. */
function plainLine(text: string | undefined): string {
    return (text ?? '')
        // A table makes no sense in one line.
        .replace(/\s*\|[^|]*\|[\s\S]*$/, '')
        .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/@@QAAP:\w+@@/g, ' ')
        .replace(/(\*\*|__|~~|`+|^#{1,6}\s)/gm, '')
        .replace(/\s+/g, ' ')
        .trim();
}

/** What it does now, what it asks, why it failed, or what it answered. */
function detailOf({ summary }: TeammateView, state: TranscriptDelegationChildState): string {
    switch (state) {
        case 'queued':
            return nls.localize('theia/qaap/delegation/detailQueued', 'Waiting for its turn to start');
        case 'running':
            return plainLine(summary?.activityLabel) || (summary?.lastMessageRole === 'agent' ? plainLine(summary.lastMessagePreview) : '');
        case 'failed':
            return plainLine(summary?.lastMessageError ?? summary?.lastMessagePreview);
        default:
            return summary?.lastMessageRole === 'agent' ? plainLine(summary.lastMessagePreview) : '';
    }
}

/** How long it took, the lines it changed, and its price (or its tokens when it has none). */
function usageOf({ child, summary }: TeammateView, state: TranscriptDelegationChildState): string {
    const time = isTranscriptDelegationTerminalState(state) && summary?.lastTurnDurationMs ? formatDuration(summary.lastTurnDurationMs) : '';
    const lines = summary?.linesAdded || summary?.linesRemoved ? [summary.linesAdded && `+${summary.linesAdded}`, summary.linesRemoved && `−${summary.linesRemoved}`].filter(Boolean).join(' ') : '';
    // A dollar amount only when the harness priced the child; a free one has nothing to say.
    const cost = child.costUsd === undefined ? formatTranscriptDelegationTokens(child) : child.costUsd > 0 ? formatTranscriptDelegationCost(child.costUsd) : undefined;
    return [lines, time, cost].filter(Boolean).join(' · ');
}

function formatDuration(ms: number): string {
    const seconds = Math.max(1, Math.round(ms / 1000));
    return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

const PART = (part: string): string => `${TRANSCRIPT_DELEGATION_CHIP_CLASS}-${part}`;

/** Writes `text` into the part of a row, touching the page only when it changed. */
function setPart(chip: HTMLElement, part: string, text: string): void {
    const element = chip.querySelector<HTMLElement>(`.${PART(part)}`);
    if (element && element.textContent !== text) {
        element.textContent = text;
        element.title = part === 'detail' ? text : '';
    }
}

function paintTeammate(chip: HTMLElement, view: TeammateView): void {
    views.set(chip, view);
    const state = stateOf(view);
    const label = localizeTranscriptDelegationState(state);
    const usage = usageOf(view, state);
    if (chip.dataset.state !== state) {
        chip.classList.remove(PART(chip.dataset.state ?? 'queued'));
        chip.classList.add(PART(state));
        chip.dataset.state = state;
    }
    chip.toggleAttribute('aria-busy', false);
    if (state === 'running') {
        chip.setAttribute('aria-busy', 'true');
    }
    setPart(chip, 'name', view.name);
    setPart(chip, 'title', view.child.title);
    setPart(chip, 'detail', detailOf(view, state));
    setPart(chip, 'state', label);
    setPart(chip, 'usage', usage);
    chip.setAttribute('aria-label', [view.name, view.child.title, label, usage].filter(Boolean).join(', '));
}

/** One teammate: its icon and name, what it was asked, how it is doing, and what it does or answered. A click shows its work. */
function createTeammate(doc: Document, view: TeammateView, { openChild, renderMarkdown }: TranscriptDelegationCardOptions, place: string): HTMLElement {
    const { child } = view;
    const chip = doc.createElement('button');
    chip.type = 'button';
    chip.className = TRANSCRIPT_DELEGATION_CHIP_CLASS;
    chip.dataset.childId = child.childId;
    chip.disabled = !openChild;
    const part = (name: string, ...children: HTMLElement[]): HTMLElement => {
        const element = doc.createElement('span');
        element.className = PART(name);
        element.append(...children);
        return element;
    };
    const avatar = part('avatar');
    avatar.setAttribute('aria-hidden', 'true');
    const icon = createAgentBrandIcon(child.agent, 'sm');
    if (icon) {
        avatar.append(icon);
    }
    chip.append(avatar, part('body', part('who', part('name'), part('title')), part('detail')), part('end', part('usage'), part('state')));
    paintTeammate(chip, view);
    if (openChild) {
        if (renderMarkdown) {
            chip.append(createTranscriptWorkOutputIcon(document));
            return createTranscriptWorkOutput(chip, { conversationId: child.childId, place, onOpen: () => openChild(child.childId), renderMarkdown });
        }
        const chevron = part('chevron');
        chevron.classList.add('codicon', 'codicon-chevron-right');
        chevron.setAttribute('aria-hidden', 'true');
        chip.append(chevron);
        chip.title = nls.localize('theia/qaap/delegation/openHelper', 'Open subagent: {0}', child.title);
        chip.addEventListener('click', event => {
            event.preventDefault();
            openChild(child.childId);
        });
    }
    return chip;
}

/** Writes how far the team of a card is. One agent alone needs no heading: its row says it all. */
function paintProgress(card: HTMLElement): void {
    const shown = Array.from(card.querySelectorAll<HTMLElement>(`.${TRANSCRIPT_DELEGATION_CHIP_CLASS}`), chip => views.get(chip)).filter((view): view is TeammateView => !!view);
    const heading = card.querySelector<HTMLElement>(`.${TRANSCRIPT_DELEGATION_SUMMARY_CLASS}`);
    if (!heading || shown.length === 0) {
        return;
    }
    let knownTokens: number | undefined;
    for (const { child } of shown) {
        if (child.inputTokens !== undefined || child.outputTokens !== undefined) {
            knownTokens = (knownTokens ?? 0) + (child.inputTokens ?? 0) + (child.outputTokens ?? 0);
        }
    }
    const text = formatTranscriptDelegationSummaryText(resolveTranscriptDelegationTotals(shown.map(view => view.child)),
        shown.filter(view => isTranscriptDelegationTerminalState(stateOf(view))).length,
        formatTranscriptDelegationTokens({ inputTokens: knownTokens }));
    if (heading.textContent !== text) {
        heading.textContent = text;
    }
}

function createTeam(doc: Document, children: readonly TranscriptDelegationChild[], options: TranscriptDelegationCardOptions, className: string): HTMLElement {
    const card = doc.createElement('section');
    card.className = className;
    card.setAttribute('aria-label', nls.localize('theia/qaap/delegation/teamLabel', 'Team'));
    if (children.length > 1) {
        const heading = doc.createElement('div');
        heading.className = TRANSCRIPT_DELEGATION_SUMMARY_CLASS;
        heading.setAttribute('aria-live', 'polite');
        card.append(heading);
    }
    const rows = doc.createElement('div');
    rows.className = TRANSCRIPT_DELEGATION_CHIP_ROW_CLASS;
    rows.append(...children.map(child => createTeammate(doc, viewOf(child, options), options, className)));
    card.append(rows);
    paintProgress(card);
    return card;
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
    return createTeam(doc, own.map(child => latest.get(child.childId) ?? child), options, TRANSCRIPT_DELEGATION_CARD_CLASS);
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
    return createTeam(doc, children, options, `${TRANSCRIPT_DELEGATION_CARD_CLASS} ${TRANSCRIPT_DELEGATION_TURN_CARD_CLASS}`);
}

/**
 * Places `card` directly after the process accordion that is a direct child of `body`, replacing any turn card
 * already there. Idempotent: calling it on every render or stream tick never duplicates the card. A card of the same
 * team keeps its live node and is brought up to date in place, so hover, focus and the running pulse survive the tick. Pass
 * `undefined` to remove the card.
 */
export function syncTranscriptDelegationTurnCard(body: HTMLElement, card: HTMLElement | undefined): void {
    const accordion = body.querySelector<HTMLElement>(`:scope > .${MOBILE_PROCESS_ACCORDION_CLASS}`);
    const existing = Array.from(body.querySelectorAll<HTMLElement>(`:scope > .${TRANSCRIPT_DELEGATION_TURN_CARD_CLASS}`));
    if (card && accordion && existing.length === 1 && accordion.nextElementSibling === existing[0]) {
        const [before, after] = [existing[0], card].map(team => Array.from(team.querySelectorAll<HTMLElement>(`.${TRANSCRIPT_DELEGATION_CHIP_CLASS}`)));
        if (before.length === after.length && before.every((chip, index) => chip.dataset.childId === after[index].dataset.childId && views.has(chip))) {
            before.forEach((chip, index) => paintTeammate(chip, views.get(after[index])!));
            paintProgress(existing[0]);
            return;
        }
    }
    for (const stale of existing) {
        stale.remove();
    }
    if (card && accordion) {
        accordion.after(card);
    }
}

type LiveDelegationSummary = Pick<QaapAgentConversationSummaryDTO, 'status' | 'lastMessageRole' | 'lastTurnBlocked' | 'lastTurnCancelled'>
    & Partial<Pick<QaapAgentConversationSummaryDTO, 'agentId' | 'agentModel' | 'activityLabel' | 'lastMessagePreview' | 'lastMessageError'
        | 'lastTurnDurationMs' | 'linesAdded' | 'linesRemoved'>>;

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

/** Subagents go on after the turn that started them was drawn: brings the teams on screen up to date, in place. */
export function refreshTranscriptDelegationChips(
    root: Element, summaryOf: (childId: string) => LiveDelegationSummary | undefined,
): void {
    for (const card of qaapDescendantsByClass(root, TRANSCRIPT_DELEGATION_CARD_CLASS)) {
        for (const chip of Array.from(card.querySelectorAll<HTMLElement>(`.${TRANSCRIPT_DELEGATION_CHIP_CLASS}[data-child-id]`))) {
            const view = views.get(chip);
            const summary = view && summaryOf(view.child.childId);
            if (view && summary && summary !== view.summary) {
                paintTeammate(chip, { ...view, summary });
            }
        }
        paintProgress(card);
    }
}

/** The card options of a turn: calls of the given conversation (or the open one), live state and the opener. */
export function createTranscriptDelegationTurnCardOptions(
    host: TranscriptDelegationOpenHost & { readonly transcriptLastConv: QaapAgentConversationDTO | undefined },
    conv: QaapAgentConversationDTO | undefined,
): TranscriptDelegationCardOptions {
    const threadStore = host.conversations?.threadStore;
    // The names the user called them by, the last one first.
    const named = (conv ?? host.transcriptLastConv)?.messages.flatMap(message => message.role === 'user' ? QaapTeamMention.parse(message.content) : []).reverse() ?? [];
    return {
        calls: listTranscriptDelegationCalls((conv ?? host.transcriptLastConv)?.messages),
        summaryOf: childId => threadStore?.getSummary(childId),
        nameOf: child => named.find(({ agentId, model }) => agentId === child.agent && (model?.modelId ?? child.model) === child.model)?.label,
        openChild: childId => { void openTranscriptDelegationChild(host, childId).catch(() => undefined); },
        ...(host.transcriptMessagesUi?.renderMarkdown ? { renderMarkdown: (target, markdown) => host.transcriptMessagesUi?.renderMarkdown?.(target, markdown) } : {}),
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
