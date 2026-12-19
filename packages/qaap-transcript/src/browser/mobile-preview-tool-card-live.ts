// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import { FileUri } from '@theia/core/lib/common/file-uri';
import type { QaapAgentPreviewState } from '@theia/qaap-shared-core/lib/common/qaap-agent-preview-protocol';
import type { QaapDevPreviewProbeResponse } from '@theia/qaap-shared-core/lib/common/qaap-dev-preview';
import type { QaapAgentConversationDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { fetchQaapCurrentDevPreviewOutcome, type QaapCurrentDevPreviewOutcome } from '@theia/qaap-shared-core/lib/browser/qaap-dev-preview-client';
import type { MobilePreviewToolCardCallbacks } from './mobile-preview-tool-card';

/** Class of the preview tool card root; kept literal so this module never imports the card module at runtime. */
const CARD_CLASS = 'theia-mobile-preview-tool-card';

/** What the dev server really is right now, as far as the IDE backend can tell. `unknown` = the check failed. */
export type MobilePreviewLiveState = 'live' | 'starting' | 'stopped' | 'unknown';

/** Delay between checks while a stored `ready` preview is still `starting` on the backend. */
export const MOBILE_PREVIEW_LIVE_POLL_INTERVAL_MS = 2000;

/** Polls after the first check: 45 × 2 s ≈ 90 s before the card stops asking. */
export const MOBILE_PREVIEW_LIVE_MAX_POLLS = 45;

/** Timer seam; the default schedules on the card's own window so tests can inject fake timers. */
export interface MobilePreviewToolCardScheduler {
    setTimeout(callback: () => void, ms: number): unknown;
}

/** Options for {@link syncMobilePreviewToolCardLiveState}. */
export interface MobilePreviewToolCardLiveOptions {
    readonly scheduler?: MobilePreviewToolCardScheduler;
    /** False: one check, no polling (used for cards of older agent messages). Defaults to true. */
    readonly poll?: boolean;
}

/**
 * Checks the stored `ready` preview of a card against the live backend and re-renders the card to
 * match: `live` restores the Open preview action, `stopped` shows Run app, `starting` polls until the
 * preview is `live` or `stopped`. `unknown` (or a throwing resolver) leaves the stored rendering alone.
 * Resolves once the check, and any polling, has finished.
 */
export async function syncMobilePreviewToolCardLiveState(
    card: HTMLElement,
    state: QaapAgentPreviewState,
    callbacks: MobilePreviewToolCardCallbacks,
    options: MobilePreviewToolCardLiveOptions = {},
): Promise<void> {
    const resolve = callbacks.resolveLiveState;
    if (state.status !== 'ready' || !resolve) {
        return;
    }
    const scheduler = options.scheduler ?? createDefaultScheduler(card);
    const poll = options.poll !== false;
    let polls = 0;
    let live = await readLiveState(resolve);
    for (;;) {
        if (live === 'unknown') {
            return;
        }
        applyMobilePreviewToolCardLiveState(card, state, live, callbacks);
        if (live !== 'starting' || !poll || polls >= MOBILE_PREVIEW_LIVE_MAX_POLLS) {
            return;
        }
        await waitFor(scheduler, MOBILE_PREVIEW_LIVE_POLL_INTERVAL_MS);
        polls++;
        // The transcript re-rendered or the row was dropped: nobody is looking at this card any more.
        if (!card.isConnected) {
            return;
        }
        live = await readLiveState(resolve);
    }
}

/**
 * Maps the backend's current-claim answer to a live state: no claim → `stopped`, a ready claim →
 * `live`, a claim that is not ready yet → `starting`, a failed check → `unknown`.
 */
export function mapQaapCurrentDevPreviewToLiveState(
    outcome: { readonly claim?: QaapDevPreviewProbeResponse; readonly unreachable: boolean },
): MobilePreviewLiveState {
    if (outcome.unreachable) {
        return 'unknown';
    }
    if (!outcome.claim) {
        return 'stopped';
    }
    return outcome.claim.ready ? 'live' : 'starting';
}

/** How long a resolved conversation preview state is reused before the backend is asked again. */
export const QAAP_CONVERSATION_PREVIEW_LIVE_TTL_MS = 2000;
/** Most conversations whose preview state is remembered; the oldest entry is dropped first. */
export const QAAP_CONVERSATION_PREVIEW_LIVE_CACHE_MAX = 50;

/** Seams of {@link createQaapConversationPreviewLiveResolver}. The defaults read the wall clock and ask the IDE backend. */
export interface QaapConversationPreviewLiveOptions {
    readonly now?: () => number;
    readonly fetchOutcome?: (projectCandidates: Array<string | undefined>, conversationId: string) => Promise<QaapCurrentDevPreviewOutcome>;
}

interface QaapConversationPreviewLiveEntry {
    /** The last answer that was not `unknown`, at any age. Read by {@link peekQaapConversationPreviewLiveState}. */
    lastKnown?: MobilePreviewLiveState;
    /** The last resolved answer (any state) and when it resolved, for the TTL. */
    resolved?: { readonly state: MobilePreviewLiveState; readonly at: number };
    /** The check in progress, shared by every card of the conversation that asks while it runs. */
    inFlight?: Promise<MobilePreviewLiveState>;
}

/** Module-level cache keyed by conversation id, bounded by {@link QAAP_CONVERSATION_PREVIEW_LIVE_CACHE_MAX}. */
const conversationPreviewLiveEntries = new Map<string, QaapConversationPreviewLiveEntry>();

function conversationPreviewLiveEntry(conversationId: string): QaapConversationPreviewLiveEntry {
    let entry = conversationPreviewLiveEntries.get(conversationId);
    if (!entry) {
        if (conversationPreviewLiveEntries.size >= QAAP_CONVERSATION_PREVIEW_LIVE_CACHE_MAX) {
            const oldest = conversationPreviewLiveEntries.keys().next();
            if (!oldest.done) {
                conversationPreviewLiveEntries.delete(oldest.value);
            }
        }
        entry = {};
        conversationPreviewLiveEntries.set(conversationId, entry);
    }
    return entry;
}

/**
 * Builds the live-state resolver of one conversation: its claim is looked up under the conversation's
 * working directory (as a file URI, the form the backend canonicalises). A conversation without a
 * working directory cannot be checked, so it resolves to `unknown`.
 *
 * Every card of a conversation shares one check: a call while a check runs gets the same promise, and a
 * resolved state is reused for {@link QAAP_CONVERSATION_PREVIEW_LIVE_TTL_MS}, so a re-rendered transcript
 * does not ask the backend again for each card.
 */
export function createQaapConversationPreviewLiveResolver(
    conv: Pick<QaapAgentConversationDTO, 'id' | 'cwd'>,
    options: QaapConversationPreviewLiveOptions = {},
): () => Promise<MobilePreviewLiveState> {
    const now = options.now ?? (() => Date.now());
    const fetchOutcome = options.fetchOutcome ?? fetchQaapCurrentDevPreviewOutcome;
    return () => {
        const cwd = conv.cwd?.trim();
        if (!cwd) {
            return Promise.resolve('unknown');
        }
        const entry = conversationPreviewLiveEntry(conv.id);
        if (entry.inFlight) {
            return entry.inFlight;
        }
        if (entry.resolved && now() - entry.resolved.at < QAAP_CONVERSATION_PREVIEW_LIVE_TTL_MS) {
            return Promise.resolve(entry.resolved.state);
        }
        const check = checkQaapConversationPreviewLive(cwd, conv.id, fetchOutcome).then(state => {
            entry.resolved = { state, at: now() };
            if (state !== 'unknown') {
                entry.lastKnown = state;
            }
            return state;
        }).finally(() => {
            entry.inFlight = undefined;
        });
        entry.inFlight = check;
        return check;
    };
}

/**
 * The last known live state of a conversation's preview (any age), or undefined when none was ever resolved
 * (or the cache has dropped the conversation). Lets a recreated card show the state it had without a flicker.
 */
export function peekQaapConversationPreviewLiveState(conversationId: string): MobilePreviewLiveState | undefined {
    return conversationPreviewLiveEntries.get(conversationId)?.lastKnown;
}

async function checkQaapConversationPreviewLive(
    cwd: string,
    conversationId: string,
    fetchOutcome: NonNullable<QaapConversationPreviewLiveOptions['fetchOutcome']>,
): Promise<MobilePreviewLiveState> {
    try {
        return mapQaapCurrentDevPreviewToLiveState(await fetchOutcome([FileUri.create(cwd).toString()], conversationId));
    } catch {
        return 'unknown';
    }
}

async function readLiveState(resolve: () => Promise<MobilePreviewLiveState>): Promise<MobilePreviewLiveState> {
    try {
        const live = await resolve();
        return live === 'live' || live === 'starting' || live === 'stopped' ? live : 'unknown';
    } catch {
        return 'unknown';
    }
}

function createDefaultScheduler(card: HTMLElement): MobilePreviewToolCardScheduler {
    return {
        setTimeout: (callback, ms) => {
            const view = card.ownerDocument.defaultView;
            if (view) {
                return view.setTimeout(callback, ms);
            }
            return setTimeout(callback, ms);
        },
    };
}

function waitFor(scheduler: MobilePreviewToolCardScheduler, ms: number): Promise<void> {
    return new Promise<void>(resolve => {
        scheduler.setTimeout(resolve, ms);
    });
}

/**
 * Renders a card for a known live state, synchronously: no check, no polling. Used at creation to show the last
 * known state of a conversation's preview before the first check lands. `unknown` is a no-op.
 */
export function applyMobilePreviewToolCardLiveState(
    card: HTMLElement,
    state: QaapAgentPreviewState,
    live: MobilePreviewLiveState,
    callbacks: MobilePreviewToolCardCallbacks,
): void {
    if (live === 'unknown') {
        return;
    }
    const header = card.querySelector<HTMLElement>(`.${CARD_CLASS}-header`);
    const icon = card.querySelector<HTMLElement>(`.${CARD_CLASS}-icon`);
    const title = card.querySelector<HTMLElement>(`.${CARD_CLASS}-title`);
    if (!header || !icon || !title) {
        return;
    }
    const doc = card.ownerDocument;
    header.querySelector(`.${CARD_CLASS}-open`)?.remove();
    header.querySelector(`.${CARD_CLASS}-run`)?.remove();
    card.classList.remove('theia-mod-ready', 'theia-mod-stopped', 'theia-mod-starting');

    if (live === 'live') {
        card.classList.add('theia-mod-ready');
        icon.className = `codicon codicon-pass ${CARD_CLASS}-icon`;
        title.textContent = state.httpStatus
            ? nls.localize('qaap/transcript/previewToolReadyHttp', 'Preview live (HTTP {0})', String(state.httpStatus))
            : nls.localize('qaap/transcript/previewToolReady', 'Preview live');
        if (state.url && callbacks.onOpenPreview) {
            const previewUrl = state.url;
            const openBtn = doc.createElement('button');
            openBtn.type = 'button';
            openBtn.className = `${CARD_CLASS}-open`;
            openBtn.textContent = nls.localize('qaap/transcript/previewToolOpen', 'Open preview');
            openBtn.addEventListener('click', () => callbacks.onOpenPreview?.(previewUrl));
            header.append(openBtn);
        }
        return;
    }
    if (live === 'starting') {
        card.classList.add('theia-mod-starting');
        icon.className = `codicon codicon-loading codicon-modifier-spin ${CARD_CLASS}-icon`;
        title.textContent = nls.localize('qaap/transcript/previewToolStarting', 'Preview starting…');
        return;
    }
    card.classList.add('theia-mod-stopped');
    icon.className = `codicon codicon-debug-stop ${CARD_CLASS}-icon`;
    title.textContent = nls.localize('qaap/transcript/previewToolStopped', 'Preview stopped');
    if (callbacks.onRunApp) {
        const onRunApp = callbacks.onRunApp;
        const runBtn = doc.createElement('button');
        runBtn.type = 'button';
        runBtn.className = `${CARD_CLASS}-run`;
        runBtn.textContent = nls.localize('qaap/transcript/previewToolRunApp', 'Run app');
        runBtn.addEventListener('click', () => onRunApp());
        header.append(runBtn);
    }
}
