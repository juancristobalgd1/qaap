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

/** The output on screen. There is one at most: it takes the whole chat. */
interface FullView {
    readonly key: string;
    readonly options: TranscriptWorkOutputOptions;
    readonly element: HTMLElement;
    readonly frame: HTMLElement;
    readonly body: HTMLElement;
    /** The row it came from and goes back to. A list drawn again brings another one. */
    row: HTMLElement;
    readonly bindRow: (row: HTMLElement) => void;
    readonly dispose: () => void;
    stamp?: string;
    loading?: boolean;
    requestedStamp?: string;
    timer?: ReturnType<typeof setTimeout>;
    retryDelay?: number;
}

export const TRANSCRIPT_WORK_OUTPUT_FULL_CLASS = 'qaap-work-output-full';
const MAXIMIZE_ICON = 'codicon-screen-full';
const MINIMIZE_ICON = 'codicon-screen-normal';
/** The center column of the Work Hub, below its tabs. */
const CHAT_AREA_SELECTOR = '.theia-mobile-projects-scroll';
const MOVE_MS = 380;
const MOVE_EASING = 'cubic-bezier(0.32, 0.72, 0, 1)';
const MAX_REMEMBERED = 12;

let full: FullView | undefined;
/** What was shown last, to show it at once while it is read again. */
const remembered = new Map<string, TranscriptWorkOutput>();
const painted = new WeakMap<Element, TranscriptWorkOutputPart>();

/** The icon a row ends with: it opens the output over the whole chat. */
export function createTranscriptWorkOutputIcon(doc: Document): HTMLElement {
    const icon = doc.createElement('span');
    icon.className = `codicon ${MAXIMIZE_ICON} ${TRANSCRIPT_WORK_OUTPUT_CLASS}-icon`;
    icon.setAttribute('aria-hidden', 'true');
    return icon;
}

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
 * Makes `row` open what the agent of a conversation answered, or what it is doing, over the whole chat, and gives it a button beside
 * it that opens the conversation. The row grows into the view, and the view goes back to the row.
 */
export function createTranscriptWorkOutput(row: HTMLButtonElement, options: TranscriptWorkOutputOptions): HTMLElement {
    const doc = row.ownerDocument;
    const head = doc.createElement('div');
    head.className = `${TRANSCRIPT_WORK_OUTPUT_CLASS}-head`;
    head.append(row, createOpenButton(doc, options.onOpen));
    const wrap = doc.createElement('div');
    wrap.className = TRANSCRIPT_WORK_OUTPUT_CLASS;
    wrap.dataset.conversationId = options.conversationId;
    wrap.append(head);

    const key = keyOf(options);
    row.setAttribute('aria-expanded', String(full?.key === key));
    row.addEventListener('click', event => {
        event.preventDefault();
        openFull(row, options);
    });
    if (full?.key === key) {
        // The list was drawn again behind the view. A row that is thrown away (they are drawn on every tick to compare them) is not it.
        queueMicrotask(() => {
            if (row.isConnected && full?.key === key) {
                full.bindRow(row);
            }
        });
    }
    return wrap;
}

function keyOf(options: TranscriptWorkOutputOptions): string {
    return `${options.place}|${options.conversationId}`;
}

function createOpenButton(doc: Document, onOpen: () => void): HTMLButtonElement {
    const button = doc.createElement('button');
    button.type = 'button';
    button.className = `${TRANSCRIPT_WORK_OUTPUT_CLASS}-open codicon codicon-link-external`;
    button.title = nls.localize('qaap/workOutput/open', 'Open in another tab');
    button.setAttribute('aria-label', button.title);
    button.addEventListener('click', event => {
        event.preventDefault();
        onOpen();
    });
    return button;
}

/** Whether an output covers the chat: what is behind it (a menu with its row) then leaves Escape and its clicks alone. */
export function isTranscriptWorkOutputOpen(): boolean {
    return !!full;
}

function openFull(row: HTMLElement, options: TranscriptWorkOutputOptions): void {
    closeFull(false);
    const doc = row.ownerDocument;
    const window = doc.defaultView!;
    const area = [...doc.querySelectorAll<HTMLElement>(CHAT_AREA_SELECTOR)].find(candidate => candidate.getClientRects().length > 0);
    const body = doc.createElement('div');
    body.className = `${TRANSCRIPT_WORK_OUTPUT_CLASS}-body`;
    body.tabIndex = -1;
    const back = doc.createElement('button');
    const head = doc.createElement('div');
    head.className = `${TRANSCRIPT_WORK_OUTPUT_CLASS}-head`;
    head.append(back, createOpenButton(doc, () => {
        // Through the button of the row, so the menu the row is in closes too.
        const button = view.row.isConnected ? view.row.parentElement?.querySelector<HTMLElement>(`.${TRANSCRIPT_WORK_OUTPUT_CLASS}-open`) : undefined;
        closeFull(false);
        if (button) {
            button.click();
        } else {
            options.onOpen();
        }
    }));
    const frame = doc.createElement('div');
    frame.className = `${TRANSCRIPT_WORK_OUTPUT_FULL_CLASS}-frame`;
    frame.append(head, body);
    const element = doc.createElement('section');
    element.className = `${TRANSCRIPT_WORK_OUTPUT_CLASS} ${TRANSCRIPT_WORK_OUTPUT_FULL_CLASS}`;
    element.setAttribute('role', 'dialog');
    element.append(frame);

    // The top of the view is the row itself, with the way back where the way in was.
    const mirror = new window.MutationObserver(() => syncBack());
    const syncBack = (): void => {
        const source = view.row;
        back.type = 'button';
        back.className = source.className;
        back.replaceChildren(...[...source.childNodes].map(node => node.cloneNode(true)));
        back.querySelector(`.${MAXIMIZE_ICON}`)?.classList.replace(MAXIMIZE_ICON, MINIMIZE_ICON);
        back.title = nls.localize('qaap/workOutput/minimize', 'Back to its place');
        back.setAttribute('aria-expanded', 'true');
        element.setAttribute('aria-label', source.getAttribute('aria-label') ?? source.textContent ?? '');
    };
    const place = (): void => {
        const rect = window.matchMedia?.('(max-width: 767px)').matches ? undefined : area?.getBoundingClientRect();
        for (const side of ['left', 'top', 'width', 'height'] as const) {
            element.style[side] = rect ? `${rect[side]}px` : '';
        }
    };
    const onKeyDown = (event: KeyboardEvent): void => {
        if (event.key === 'Escape') {
            event.preventDefault();
            event.stopImmediatePropagation();
            closeFull(true);
        }
    };
    // Another chat can be opened beside the view: it goes with the row it came from.
    const onPointerDown = (event: Event): void => {
        if (!(event.target instanceof window.Node) || !element.contains(event.target)) {
            setTimeout(closeOrphan, 400);
        }
    };
    const resize = area && window.ResizeObserver ? new window.ResizeObserver(place) : undefined;
    const view: FullView = {
        key: keyOf(options), options, element, frame, body, row,
        bindRow: next => {
            view.row.setAttribute('aria-expanded', 'false');
            view.row = next;
            next.setAttribute('aria-expanded', 'true');
            mirror.disconnect();
            mirror.observe(next, { attributes: true, attributeFilter: ['class'], childList: true, characterData: true, subtree: true });
            syncBack();
        },
        dispose: () => {
            mirror.disconnect();
            resize?.disconnect();
            window.removeEventListener('resize', place);
            doc.removeEventListener('keydown', onKeyDown, true);
            doc.removeEventListener('pointerdown', onPointerDown, true);
            clearTimeout(view.timer);
        },
    };
    full = view;
    view.bindRow(row);
    back.addEventListener('click', event => {
        event.preventDefault();
        closeFull(true);
    });
    window.addEventListener('resize', place);
    doc.addEventListener('keydown', onKeyDown, true);
    doc.addEventListener('pointerdown', onPointerDown, true);
    if (area) {
        resize?.observe(area);
    }
    place();
    doc.body.append(element);
    const known = remembered.get(view.key);
    if (known) {
        paint(body, known, options);
    }
    move(view, 'open');
    back.focus({ preventScroll: true });
    load(view);
}

/**
 * Moves the view between its row and the whole chat. Only a clip and a translation change, so a long text is laid out once and never
 * reflows on the way.
 */
function move(view: FullView, direction: 'open' | 'close'): Animation | undefined {
    const window = view.element.ownerDocument.defaultView!;
    if (!view.element.animate || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
        return undefined;
    }
    const to = view.element.getBoundingClientRect();
    const from = view.row.isConnected ? view.row.getBoundingClientRect() : undefined;
    // Both ways start fast and land softly.
    const animate = (element: HTMLElement, atRow: Keyframe, atFull: Keyframe): Animation =>
        element.animate(direction === 'open' ? [atRow, atFull] : [atFull, atRow], { duration: MOVE_MS, easing: MOVE_EASING, fill: 'both' });
    if (!from || from.width === 0) {
        return animate(view.element, { opacity: 0 }, { opacity: 1 });
    }
    const [left, top] = [from.left - to.left, from.top - to.top];
    animate(view.frame, { transform: `translate(${left}px, ${top}px)` }, { transform: 'none' });
    return animate(view.element,
        { clipPath: `inset(${top}px ${to.right - from.right}px ${to.bottom - from.bottom}px ${left}px round 10px)` },
        { clipPath: 'inset(0px 0px 0px 0px round 0px)' });
}

function closeFull(animated: boolean): void {
    const view = full;
    if (!view) {
        return;
    }
    full = undefined;
    view.dispose();
    view.row.setAttribute('aria-expanded', 'false');
    const motion = animated ? move(view, 'close') : undefined;
    if (!motion) {
        view.element.remove();
    } else {
        view.element.inert = true;
        motion.onfinish = motion.oncancel = () => view.element.remove();
    }
    if (animated && view.row.isConnected) {
        view.row.focus({ preventScroll: true });
    }
}

/** Out of the page, or in a chat that is not the one on screen. */
function isGone(row: HTMLElement): boolean {
    return !row.isConnected || row.checkVisibility?.() === false;
}

function closeOrphan(): void {
    if (full && isGone(full.row)) {
        closeFull(true);
    }
}

/** Brings the output on screen up to date with what its agent did since, and closes it when its chat is gone. */
export function refreshTranscriptWorkOutput(summaryOf: (conversationId: string) => LiveSummary | undefined): void {
    // A list that is being drawn again has its new row in place by the next task.
    if (full && isGone(full.row)) {
        setTimeout(closeOrphan);
    }
    const summary = full && summaryOf(full.options.conversationId);
    if (full && summary) {
        full.requestedStamp = JSON.stringify([summary.status, summary.updatedAt, summary.activityLabel, summary.lastMessagePreview]);
        if (full.stamp !== full.requestedStamp && full.timer === undefined) {
            load(full);
        }
    }
}

function load(view: FullView): void {
    if (view.loading || full !== view) {
        return;
    }
    clearTimeout(view.timer);
    view.timer = undefined;
    view.loading = true;
    const { options, body, requestedStamp, key } = view;
    getConversation(options.conversationId, { limit: 2, compact: true }).then(readTranscriptWorkOutput, () => undefined).then(output => {
        view.loading = false;
        if (full !== view) {
            return;
        }
        if (output) {
            view.stamp = requestedStamp;
            view.retryDelay = undefined;
            remembered.delete(key);
            remembered.set(key, output);
            if (remembered.size > MAX_REMEMBERED) {
                remembered.delete(remembered.keys().next().value!);
            }
            paint(body, output, options);
        } else {
            view.retryDelay = Math.min((view.retryDelay ?? RELOAD_MS / 2) * 2, 30000);
            const previous = remembered.get(key);
            paint(body, {
                running: false,
                parts: [...(previous?.parts ?? []), { kind: 'error', text: nls.localize('qaap/workOutput/failed', 'Could not read what it did') }],
            }, options);
            const retry = body.ownerDocument.createElement('button');
            retry.type = 'button';
            retry.className = `${TRANSCRIPT_WORK_OUTPUT_CLASS}-retry theia-button`;
            retry.textContent = nls.localizeByDefault('Retry');
            retry.addEventListener('click', () => load(view));
            body.append(retry);
        }
        // Coalesce updates during a read or its cooldown. A failed read needs no new summary to retry.
        view.timer = setTimeout(() => {
            view.timer = undefined;
            if (!output || view.stamp !== view.requestedStamp) {
                load(view);
            }
        }, view.retryDelay ?? RELOAD_MS);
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
            // Reads like an answer of the chat.
            element.classList.add('theia-mobile-agent-transcript-content', 'theia-mod-markdown');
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
