// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { qaapDescendantsByClass, qaapDirectChildByClass, qaapDirectChildrenByClass } from '@theia/qaap-transcript-overlay/lib/browser/qaap-transcript-dom-lookup';
import { nls } from '@theia/core/lib/common/nls';
import {
    formatTranscriptOutputTokenCount,
    formatTranscriptStreamElapsed,
    formatTranscriptTokenCount,
} from './qaap-transcript-stream-status';
import {
    totalTokensFromContextUsage,
    type QaapAgentContextUsage,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-context-usage';
import { isTurnUserDecisionPending } from '@theia/qaap-shared-core/lib/common/qaap-turn-user-decision-wait';
import { QAAP_BRAND_LOGO_INDICATOR_CLASS, syncShimmerTextElement } from '@theia/qaap-agents-ui/lib/common/qaap-agent-setup-phrases';

/** Live turn row: always the last child of the transcript scroller while the turn is in flight. */
export const TRANSCRIPT_LIVE_STATUS_ATTR = 'data-transcript-live-status';
export const TRANSCRIPT_LIVE_STATUS_CLASS = 'theia-mobile-agent-live-status';
export const TRANSCRIPT_LIVE_STATUS_LOGO_CLASS = 'qaap-transcript-live-status-logo';
/**
 * Legacy pinned host (sibling of the scroller). Kept for host reshape / clear paths;
 * live-status mounts inside the scroller as its last child.
 */
export const TRANSCRIPT_STREAM_FOOTER_HOST_CLASS = 'theia-mobile-agent-transcript-stream-footer';
const TRANSCRIPT_LIVE_STATUS_UPGRADE_CLASS = 'qaap-transcript-live-status-upgrade';

export interface TranscriptLiveStatusSnapshot {
    readonly elapsedMs: number;
    readonly streamChars: number;
    /** Preferred token count (provider usage); falls back to streamChars estimate. */
    readonly tokenCount?: number;
    /**
     * True when {@link tokenCount} is a chars/4 estimate of this turn's output rather than
     * provider usage. Defaults to true when no `tokenCount` is given (streamChars fallback).
     */
    readonly tokenCountEstimated?: boolean;
    readonly activityTitle: string;
    readonly activityKind?: string;
    readonly stalled?: boolean;
    readonly timedOut?: boolean;
    /** The agent has not started: why, instead of what the model is doing. */
    readonly waitingNote?: string;
    /** Offers a larger plan, where one would end the wait. */
    readonly onUpgrade?: () => void;
}

/**
 * Tokens shown next to elapsed time: provider usage when present, else a
 * chars/4 estimate from the in-flight agent turn (incl. tool I/O).
 */
export function resolveTranscriptLiveStatusTokenCount(options: {
    readonly streamChars: number;
    readonly contextUsage?: QaapAgentContextUsage;
}): number {
    const usage = options.contextUsage;
    if (usage) {
        const produced = (usage.outputTokensTotal ?? usage.outputTokens) + (usage.reasoningTokens ?? 0);
        if (produced > 0) {
            return produced;
        }
        const total = totalTokensFromContextUsage(usage);
        if (total > 0) {
            return total;
        }
    }
    return Math.max(0, Math.round(options.streamChars / 4));
}

export interface CreateTranscriptLiveStatusElementOptions {
    /** Override the default brand-logo host (e.g. ThinkingOrb). */
    readonly createIndicator?: () => HTMLElement;
}

export function createTranscriptLiveStatusElement(
    options?: CreateTranscriptLiveStatusElementOptions,
): HTMLElement {
    const root = document.createElement('div');
    root.className = TRANSCRIPT_LIVE_STATUS_CLASS;
    root.setAttribute(TRANSCRIPT_LIVE_STATUS_ATTR, 'true');
    root.setAttribute('aria-live', 'polite');
    root.setAttribute('aria-busy', 'true');

    const logo = options?.createIndicator?.() ?? document.createElement('span');
    if (!options?.createIndicator) {
        logo.className = QAAP_BRAND_LOGO_INDICATOR_CLASS;
        logo.setAttribute('aria-hidden', 'true');
    }
    logo.classList.add(TRANSCRIPT_LIVE_STATUS_LOGO_CLASS);

    const activity = document.createElement('span');
    activity.className = 'qaap-agent-setup-text qaap-transcript-live-status-activity';

    const meta = document.createElement('span');
    meta.className = 'qaap-transcript-live-status-meta';

    root.classList.add('theia-mod-real-status');
    root.append(logo, activity, meta);
    return root;
}

export function resolveTranscriptChatHostFromNode(node: ParentNode | null | undefined): HTMLElement | undefined {
    if (!(node instanceof Element)) {
        return undefined;
    }
    const chatHost = node.closest('.theia-mobile-agent-transcript-real-chat');
    return chatHost instanceof HTMLElement ? chatHost : undefined;
}

export function resolveTranscriptScroller(chatHost: HTMLElement): HTMLElement | undefined {
    const scroller = qaapDirectChildByClass(chatHost, 'theia-mobile-agent-transcript');
    return scroller instanceof HTMLElement ? scroller : undefined;
}

/**
 * Strip live-status copies nested inside message rows/segments and remove any
 * additional direct copies. Keeps one canonical direct child of the scroller
 * (always-last transcript tail).
 */
export function removeNestedTranscriptLiveStatusCopies(chatHost: HTMLElement): void {
    const scroller = resolveTranscriptScroller(chatHost);
    if (!scroller) {
        return;
    }
    const directStatuses = qaapDirectChildrenByClass(scroller, TRANSCRIPT_LIVE_STATUS_CLASS);
    const canonical = directStatuses[0];
    for (const element of qaapDescendantsByClass(scroller, TRANSCRIPT_LIVE_STATUS_CLASS)) {
        if (element.parentElement !== scroller || (canonical && element !== canonical)) {
            element.remove();
        }
    }
}

/**
 * Detach the canonical scroller-tail live-status (same node) so a full
 * `replaceChildren` / virtual mount can rebuild messages without destroying the
 * ThinkingOrb + shimmer timers. Caller must re-append via
 * {@link ensureTranscriptLiveStatusAtScrollerTail}.
 */
export function detachTranscriptLiveStatusFromScroller(scroller: HTMLElement): HTMLElement | undefined {
    const live = qaapDirectChildByClass(scroller, TRANSCRIPT_LIVE_STATUS_CLASS);
    live?.remove();
    return live;
}

/**
 * Insert message / activity / compaction nodes *before* the live-status tail so
 * a mid-turn append never buries the chrome for a frame (visible jump + orb flash).
 */
export function appendBeforeTranscriptLiveStatus(scroller: HTMLElement, node: Node): void {
    const live = qaapDirectChildByClass(scroller, TRANSCRIPT_LIVE_STATUS_CLASS);
    if (live) {
        scroller.insertBefore(node, live);
        return;
    }
    scroller.append(node);
}

/**
 * Keep `element` as the last child of the transcript scroller so new message rows
 * never bury the live-status chrome mid-turn.
 */
export function ensureTranscriptLiveStatusAtScrollerTail(
    chatHost: HTMLElement,
    element: HTMLElement,
): HTMLElement | undefined {
    const scroller = resolveTranscriptScroller(chatHost);
    if (!scroller) {
        return undefined;
    }
    const directStatuses = qaapDirectChildrenByClass(scroller, TRANSCRIPT_LIVE_STATUS_CLASS);
    const canonical = directStatuses[0] ?? element;
    for (const duplicate of directStatuses.slice(1)) {
        duplicate.remove();
    }
    if (element !== canonical) {
        element.remove();
    }
    if (canonical.parentElement !== scroller || scroller.lastElementChild !== canonical) {
        scroller.append(canonical);
    }
    return scroller;
}

/** Hide and empty the legacy pinned footer host (live-status no longer mounts there). */
export function clearLegacyTranscriptStreamFooterHost(chatHost: HTMLElement): void {
    const footerHost = qaapDirectChildByClass(chatHost, TRANSCRIPT_STREAM_FOOTER_HOST_CLASS);
    if (!footerHost) {
        return;
    }
    footerHost.hidden = true;
    footerHost.replaceChildren();
}

/** After this long with nothing from the model, the live status says so. */
export const TRANSCRIPT_LIVE_STATUS_SLOW_FIRST_REPLY_MS = 60_000;

export function formatTranscriptLiveStatusMeta(snapshot: TranscriptLiveStatusSnapshot): string {
    const parts: string[] = [formatTranscriptStreamElapsed(snapshot.elapsedMs)];
    if (snapshot.waitingNote) {
        parts.push(snapshot.waitingNote);
        return parts.join(' · ');
    }
    const rawTokens = Math.max(0, snapshot.tokenCount !== undefined
        ? snapshot.tokenCount
        : Math.round(snapshot.streamChars / 4));
    const estimated = snapshot.tokenCountEstimated ?? snapshot.tokenCount === undefined;
    if (rawTokens === 0) {
        // "~0 output tokens" for minutes reads as a hang. Say what is going on instead: the model has
        // not sent anything yet, and after a minute, that this is taking long. While a card such as
        // "This workspace has uncommitted changes" waits for the user, the agent has not started at all.
        if (isTurnUserDecisionPending()) {
            parts.push(nls.localize('qaap/transcript/liveStatusWaitingForYou', 'waiting for your choice'));
            return parts.join(' · ');
        }
        parts.push(snapshot.elapsedMs >= TRANSCRIPT_LIVE_STATUS_SLOW_FIRST_REPLY_MS
            ? nls.localize('qaap/transcript/liveStatusNoReplyYet', 'no reply from the model yet')
            : nls.localize('qaap/transcript/liveStatusWaitingForModel', 'waiting for the model'));
        return parts.join(' · ');
    }
    // An estimate only covers what this turn has streamed so far; label it as output so it is
    // not read against the provider context total of the context ring.
    parts.push((estimated ? formatTranscriptOutputTokenCount(rawTokens) : formatTranscriptTokenCount(rawTokens))
        ?? '~0 tokens');
    return parts.join(' · ');
}

export function formatTranscriptLiveStatusActivity(snapshot: TranscriptLiveStatusSnapshot): string {
    const label = snapshot.activityTitle.replace(/…+$/u, '').trim();
    if (!label) {
        return '…';
    }
    // Duration-based labels ("Processing for 12s", "Processed in 8s") read as
    // complete sentences — appending "…" makes them look unfinished.
    if (/\d+s$/.test(label) || /\d+m\b/.test(label)) {
        return label;
    }
    return `${label}…`;
}

export function syncTranscriptLiveStatusElement(
    element: HTMLElement,
    snapshot: TranscriptLiveStatusSnapshot,
): void {
    const meta = element.querySelector('.qaap-transcript-live-status-meta');
    const activity = element.querySelector<HTMLElement>('.qaap-transcript-live-status-activity');
    const nextMeta = formatTranscriptLiveStatusMeta(snapshot);
    const nextActivity = formatTranscriptLiveStatusActivity(snapshot);
    if (meta && meta.textContent !== nextMeta) {
        meta.textContent = nextMeta;
    }
    if (activity) {
        syncShimmerTextElement(activity, nextActivity);
    }
    element.classList.toggle('theia-mod-stalled', !!snapshot.stalled || !!snapshot.timedOut);
    syncTranscriptLiveStatusUpgrade(element, snapshot.onUpgrade);
}

/** "Upgrade" next to a wait that a larger plan would end. */
function syncTranscriptLiveStatusUpgrade(element: HTMLElement, onUpgrade: (() => void) | undefined): void {
    const existing = element.querySelector<HTMLButtonElement>(`.${TRANSCRIPT_LIVE_STATUS_UPGRADE_CLASS}`);
    if (!onUpgrade) {
        existing?.remove();
        return;
    }
    if (existing) {
        return;
    }
    const button = document.createElement('button');
    button.type = 'button';
    button.className = TRANSCRIPT_LIVE_STATUS_UPGRADE_CLASS;
    button.textContent = nls.localize('qaap/transcript/liveStatusUpgrade', 'Upgrade');
    button.addEventListener('click', event => {
        event.stopPropagation();
        onUpgrade();
    });
    element.append(button);
}

export function removeTranscriptLiveStatusElement(
    root: ParentNode,
    options?: { readonly beforeRemove?: (element: HTMLElement) => void },
): void {
    const element = root.querySelector<HTMLElement>(`.${TRANSCRIPT_LIVE_STATUS_CLASS}`);
    if (!element) {
        return;
    }
    options?.beforeRemove?.(element);
    element.remove();
}

/** Insertion anchor for closing narrative blocks: before diff summary or live footer. */
export function resolveTranscriptSegmentsFooterAnchor(segmentsBody: ParentNode): ChildNode | null {
    return segmentsBody.querySelector(`.theia-mobile-diff-summary, .${TRANSCRIPT_LIVE_STATUS_CLASS}`);
}
