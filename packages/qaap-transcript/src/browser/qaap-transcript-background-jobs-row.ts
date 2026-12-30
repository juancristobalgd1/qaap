// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { qaapDirectChildByClass } from '@theia/qaap-transcript-overlay/lib/browser/qaap-transcript-dom-lookup';
import { nls } from '@theia/core/lib/common/nls';
import { MobileSnackbar } from '@theia/qaap-mobile-shell/lib/browser/mobile-snackbar';
import {
    isBackgroundJobActive,
    lastUserMessageAt,
    summarizeDisplayedBackgroundJobs,
    type QaapAgentBackgroundJob,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-background-job';
import {
    stopBackgroundJob,
    type QaapAgentConversationDTO,
    type QaapAgentConversationSummaryDTO,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';

/*
 * Background jobs of the open conversation. With the sticky composer present (Work Hub) they show as ONE pill in the
 * composer's pill strip, next to View Preview (`⟳ npm run compile · 12 min ⌄`); tapping it unfolds the job list (one
 * line per job, each with Stop) in the composer column, below any pending approval card so the agent's questions stay
 * on top. Without a sticky composer the list is a compact status row at the end of the transcript.
 *
 * The list (formerly always a transcript row) while `qaaq-bg` background jobs run
 * (`Running in the background: npm install · 3 min · Stop`, one line per job). A stop shows `Stopping…` at once
 * (button disabled) and, once the process is gone, a muted `Background job bg-3 stopped` trace that stays until the
 * user writes again (the summary carries jobs stopped since the last user message). A sibling of `.theia-mobile-agent-transcript` inside
 * `.theia-mobile-agent-transcript-real-chat`, so message re-renders never wipe it. Elapsed time is computed
 * client-side and refreshed every {@link TRANSCRIPT_BG_JOBS_REFRESH_MS}.
 */

export const TRANSCRIPT_BG_JOBS_ROW_CLASS = 'theia-mobile-transcript-bg-jobs';
export const TRANSCRIPT_BG_JOBS_REFRESH_MS = 15_000;
/** The composer-strip pill that toggles the job list (composer keeps it across pill-host re-renders). */
export const TRANSCRIPT_BG_JOBS_PILL_CLASS = 'theia-mobile-transcript-bg-jobs-pill';
const PILL_LABEL_CLASS = `${TRANSCRIPT_BG_JOBS_PILL_CLASS}-label`;
const PILL_ICON_CLASS = `${TRANSCRIPT_BG_JOBS_PILL_CLASS}-icon`;
/**
 * The pill's shell in the composer strip. Like the Working control it grows in place into the job list panel
 * (`theia-mod-expanded`), reusing the Working popover's panel / row classes so both read as one family.
 */
export const TRANSCRIPT_BG_JOBS_CONTROL_CLASS = 'theia-mobile-transcript-bg-jobs-control';
/** The list element (the jobs "row") while it lives inside the composer control's panel. */
const COMPOSER_PANEL_MOD_CLASS = 'theia-mod-composer-panel';
const POPOVER_ROW_CLASS = 'qaap-working-agents-popover-row';
const REAL_CHAT_CLASS = 'theia-mobile-agent-transcript-real-chat';
const JOB_LINE_CLASS = `${TRANSCRIPT_BG_JOBS_ROW_CLASS}-job`;
const COMPOSER_COLUMN_SELECTOR = '.theia-mobile-projects-sticky-composer-column';
const COMPOSER_INNER_CLASS = 'theia-mobile-projects-sticky-composer-inner';
const PILL_HOST_CLASS = 'theia-mobile-sticky-composer-changes-pill-host';
const PILLS_ONLY_HOST_CLASS = 'theia-mod-working-only';
const PILL_ROW_CLASS = 'theia-mobile-sticky-composer-changes-pill-row';

export interface TranscriptBackgroundJobsSource {
    readonly id: string;
    readonly backgroundJobs?: readonly QaapAgentBackgroundJob[];
}

export interface TranscriptBackgroundJobsRowDeps {
    readonly stopJob?: (conversationId: string, jobId: string) => Promise<QaapAgentConversationDTO>;
    readonly showError?: (message: string) => void;
    readonly now?: () => number;
    /** The sticky composer host: when it has a pill strip, the jobs show as a pill there instead of a transcript row. */
    readonly composerHost?: HTMLElement;
}

export interface TranscriptBackgroundJobsHost {
    readonly transcriptOpenSummary?: QaapAgentConversationSummaryDTO;
    /** The open conversation document: the fallback source when the thread store has no summary for it. */
    readonly transcriptLastConv?: QaapAgentConversationDTO;
    readonly conversations?: { readonly threadStore: { getSummary(id: string): QaapAgentConversationSummaryDTO | undefined } };
    readonly transcriptComposerHost?: HTMLElement;
}

interface JobsRowState {
    conversationId: string;
    jobs: readonly QaapAgentBackgroundJob[];
    deps: TranscriptBackgroundJobsRowDeps;
    /** `${conversationId}:${jobId}` shown as stopping while their DELETE is in flight (before the server says so). */
    readonly stopping: Set<string>;
    refreshTimer?: number;
    /** The list is unfolded from the composer pill (per conversation; folded again when the conversation changes). */
    expanded: boolean;
    /** The pill in the composer strip while the list lives in the composer control. */
    pill?: HTMLButtonElement;
    /** Shell holding the pill and the expand clip with the list panel. */
    control?: HTMLElement;
    /** Removes the outside-click / Escape listeners of an expanded control. */
    disposeDismiss?: () => void;
}

const rowStates = new WeakMap<HTMLElement, JobsRowState>();
const deferredMountHosts = new WeakSet<HTMLElement>();

/** Elapsed time label: `<1 min`, `3 min`, `1 h 05 min`. */
export function formatBackgroundJobElapsed(ms: number): string {
    const minutes = Math.floor(Math.max(0, ms) / 60_000);
    if (minutes < 1) {
        return nls.localize('qaap/backgroundJobs/elapsedUnderMinute', '<1 min');
    }
    if (minutes < 60) {
        return nls.localize('qaap/backgroundJobs/elapsedMinutes', '{0} min', String(minutes));
    }
    return nls.localize('qaap/backgroundJobs/elapsedHours', '{0} h {1} min', String(Math.floor(minutes / 60)), String(minutes % 60).padStart(2, '0'));
}

/** How one job line reads: running, being stopped, ended by a stop, or lost when the Qaap backend restarted. */
type JobLinePhase = 'running' | 'stopping' | 'stopped' | 'lost';

/** Jobs the row shows: active ones and the stopped or lost trace (the summary already limits traces to the current turn). */
function displayedJobs(source: TranscriptBackgroundJobsSource | undefined): readonly QaapAgentBackgroundJob[] {
    return (source?.backgroundJobs ?? []).filter(job => isBackgroundJobActive(job) || job.state === 'stopped' || job.state === 'lost');
}

/**
 * Shows, updates or removes the background jobs of `source`: as a composer pill + unfoldable list when
 * `deps.composerHost` has a sticky composer column, else as a row at the end of the transcript in `chatHost`.
 */
export function syncTranscriptBackgroundJobsRow(
    chatHost: HTMLElement | undefined,
    source: TranscriptBackgroundJobsSource | undefined,
    deps: TranscriptBackgroundJobsRowDeps = {},
): void {
    const chatMountHost = resolveMountHost(chatHost);
    const composer = resolveComposerMount(deps.composerHost);
    if (!chatMountHost && !composer) {
        return;
    }
    const existing = (composer ? findComposerRow(composer) : undefined) ?? (chatMountHost ? findRow(chatMountHost) : undefined);
    const running = displayedJobs(source);
    if (!source || running.length === 0) {
        if (existing) {
            removeRow(existing);
        }
        if (chatMountHost && composer) {
            // A transcript row left from before the composer mounted.
            const stale = findRow(chatMountHost);
            if (stale) {
                removeRow(stale);
            }
        }
        return;
    }
    let row = existing;
    let state = row ? rowStates.get(row) : undefined;
    if (!row || !state) {
        row = createRow(composer?.column.ownerDocument ?? chatMountHost!.ownerDocument);
        state = { conversationId: source.id, jobs: running, deps, stopping: new Set(), expanded: false };
        rowStates.set(row, state);
        wireRowHandlers(row);
    }
    if (state.conversationId !== source.id) {
        state.stopping.clear();
        state.expanded = false;
    }
    // A local "stopping" mark is only needed until the server reports the stop itself.
    for (const key of [...state.stopping]) {
        const jobId = key.slice(source.id.length + 1);
        if (!key.startsWith(`${source.id}:`) || !running.some(job => job.id === jobId && job.state === 'running')) {
            state.stopping.delete(key);
        }
    }
    state.conversationId = source.id;
    state.jobs = running;
    state.deps = deps;
    renderJobs(row, state);
    if (composer) {
        placeInComposer(row, state, composer);
    } else if (chatMountHost) {
        if (row.classList.contains(COMPOSER_PANEL_MOD_CLASS)) {
            removeControl(state);
            row.classList.remove(COMPOSER_PANEL_MOD_CLASS, 'qaap-working-agents-popover-list');
            row.setAttribute('role', 'status');
            row.replaceChildren();
            renderJobs(row, state);
        }
        row.hidden = false;
        if (row.parentElement !== chatMountHost) {
            chatMountHost.append(row);
        }
    }
    ensureRefreshTimer(row, state);
}

interface ComposerMount {
    readonly column: HTMLElement;
    readonly inner: HTMLElement;
    readonly card: HTMLElement;
}

function resolveComposerMount(composerHost: HTMLElement | undefined): ComposerMount | undefined {
    if (!composerHost?.isConnected) {
        return undefined;
    }
    const column = composerHost.matches(COMPOSER_COLUMN_SELECTOR) ? composerHost : composerHost.querySelector<HTMLElement>(COMPOSER_COLUMN_SELECTOR);
    const inner = column?.querySelector<HTMLElement>(`:scope > .${COMPOSER_INNER_CLASS}`);
    const card = inner?.querySelector<HTMLElement>(':scope > .theia-mobile-projects-sticky-composer-card');
    return column && inner && card ? { column, inner, card } : undefined;
}

/** Control (pill + expand panel holding the list) in the composer strip, before View Preview / Run app. */
function placeInComposer(row: HTMLElement, state: JobsRowState, composer: ComposerMount): void {
    if (!row.classList.contains(COMPOSER_PANEL_MOD_CLASS)) {
        // Lines were built for the transcript row: rebuild them in the popover-row shape.
        row.replaceChildren();
        row.classList.add(COMPOSER_PANEL_MOD_CLASS, 'qaap-working-agents-popover-list');
        row.setAttribute('role', 'list');
        renderJobs(row, state);
    }
    row.hidden = false;
    const control = state.control ?? createControl(row, state);
    state.control = control;
    renderPill(state.pill!, state);
    applyExpanded(row, state);
    const pillRow = ensureComposerPillRow(composer);
    if (control.parentElement !== pillRow) {
        pillRow.insertBefore(control, pillRow.querySelector(':scope > .theia-mobile-sticky-composer-next-actions'));
    }
}

/** The composer's pill strip: the Changes row when it renders, else the pills-only host the Step / Goal pills share. */
function ensureComposerPillRow(composer: ComposerMount): HTMLElement {
    const hosts = Array.from(composer.inner.querySelectorAll<HTMLElement>(`:scope > .${PILL_HOST_CLASS}`));
    const changesRow = hosts.find(host => !host.classList.contains(PILLS_ONLY_HOST_CLASS))?.querySelector<HTMLElement>(`.${PILL_ROW_CLASS}`);
    if (changesRow) {
        return changesRow;
    }
    let host = hosts.find(candidate => candidate.classList.contains(PILLS_ONLY_HOST_CLASS));
    if (!host) {
        const doc = composer.inner.ownerDocument;
        host = doc.createElement('div');
        host.className = `${PILL_HOST_CLASS} ${PILLS_ONLY_HOST_CLASS}`;
        const section = doc.createElement('div');
        section.className = 'theia-mobile-sticky-composer-activity-section theia-mod-files theia-mod-changes-pill';
        const pillRow = doc.createElement('div');
        pillRow.className = PILL_ROW_CLASS;
        section.append(pillRow);
        host.append(section);
    }
    if (host.parentElement !== composer.inner || host.compareDocumentPosition(composer.card) & Node.DOCUMENT_POSITION_PRECEDING) {
        composer.inner.insertBefore(host, composer.card);
    }
    let pillRow = host.querySelector<HTMLElement>(`.${PILL_ROW_CLASS}`);
    if (!pillRow) {
        pillRow = composer.inner.ownerDocument.createElement('div');
        pillRow.className = PILL_ROW_CLASS;
        host.append(pillRow);
    }
    return pillRow;
}

/** Shell > [pill, expand clip > inner > panel > (header: title + minimize, list)] — the Working control's anatomy. */
function createControl(row: HTMLElement, state: JobsRowState): HTMLElement {
    const doc = row.ownerDocument;
    const control = doc.createElement('div');
    control.className = TRANSCRIPT_BG_JOBS_CONTROL_CLASS;

    const pill = doc.createElement('button');
    pill.type = 'button';
    pill.className = TRANSCRIPT_BG_JOBS_PILL_CLASS;
    pill.setAttribute('aria-expanded', 'false');
    const icon = doc.createElement('span');
    icon.className = `codicon codicon-loading codicon-modifier-spin ${PILL_ICON_CLASS}`;
    icon.setAttribute('aria-hidden', 'true');
    const label = doc.createElement('span');
    label.className = PILL_LABEL_CLASS;
    const chevron = doc.createElement('span');
    chevron.className = `codicon codicon-chevron-up ${TRANSCRIPT_BG_JOBS_PILL_CLASS}-chevron`;
    chevron.setAttribute('aria-hidden', 'true');
    pill.append(icon, label, chevron);
    pill.addEventListener('click', () => setExpanded(row, true));

    const clip = doc.createElement('div');
    clip.className = 'qaap-working-agents-expand-clip';
    clip.setAttribute('role', 'dialog');
    const inner = doc.createElement('div');
    inner.className = 'qaap-working-agents-expand-inner';
    const panel = doc.createElement('div');
    panel.className = 'qaap-working-agents-popover-panel';
    const header = doc.createElement('div');
    header.className = 'qaap-working-agents-popover-header';
    const title = doc.createElement('span');
    title.className = `qaap-working-agents-popover-title ${TRANSCRIPT_BG_JOBS_CONTROL_CLASS}-title`;
    const actions = doc.createElement('div');
    actions.className = 'qaap-working-agents-popover-actions';
    const minimize = doc.createElement('button');
    minimize.type = 'button';
    minimize.className = 'qaap-working-agents-popover-close';
    minimize.title = nls.localize('qaap/workHubChrome/workingMinimize', 'Minimize');
    minimize.setAttribute('aria-label', minimize.title);
    minimize.innerHTML = '<span class="codicon codicon-chevron-down" aria-hidden="true"></span>';
    minimize.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        setExpanded(row, false);
        pill.focus();
    });
    actions.append(minimize);
    header.append(title, actions);
    panel.append(header, row);
    inner.append(panel);
    clip.append(inner);
    control.append(pill, clip);
    state.pill = pill;
    return control;
}

function setExpanded(row: HTMLElement, expanded: boolean): void {
    const state = rowStates.get(row);
    if (!state || state.expanded === expanded) {
        return;
    }
    state.expanded = expanded;
    applyExpanded(row, state);
    if (state.pill) {
        renderPill(state.pill, state);
    }
}

function applyExpanded(row: HTMLElement, state: JobsRowState): void {
    const control = state.control;
    if (!control) {
        return;
    }
    control.classList.toggle('theia-mod-expanded', state.expanded);
    control.querySelector('.qaap-working-agents-expand-clip')?.classList.toggle('theia-mod-open', state.expanded);
    if (state.expanded && !state.disposeDismiss) {
        state.disposeDismiss = wireDismiss(row, control);
    } else if (!state.expanded && state.disposeDismiss) {
        state.disposeDismiss();
        state.disposeDismiss = undefined;
    }
}

/** Like the Working panel: a tap outside the control or Escape minimizes it. */
function wireDismiss(row: HTMLElement, control: HTMLElement): () => void {
    const doc = control.ownerDocument;
    const onPointerDown = (event: Event): void => {
        const target = event.target;
        if (control.isConnected && target instanceof Node && !control.contains(target)) {
            setExpanded(row, false);
        }
    };
    const onKeyDown = (event: KeyboardEvent): void => {
        if (event.key === 'Escape' && control.isConnected) {
            event.preventDefault();
            setExpanded(row, false);
            rowStates.get(row)?.pill?.focus();
        }
    };
    doc.addEventListener('pointerdown', onPointerDown, true);
    doc.addEventListener('keydown', onKeyDown, true);
    return () => {
        doc.removeEventListener('pointerdown', onPointerDown, true);
        doc.removeEventListener('keydown', onKeyDown, true);
    };
}

/** `⟳ npm run compile · 12 min` for one job, `⟳ 2 background jobs · 12 min` for several (oldest elapsed). */
function renderPill(pill: HTMLButtonElement, state: JobsRowState): void {
    const now = state.deps.now?.() ?? Date.now();
    const active = state.jobs.filter(isBackgroundJobActive);
    const stopping = active.filter(job => job.state === 'stopping' || state.stopping.has(`${state.conversationId}:${job.id}`));
    let text: string;
    if (active.length === 0) {
        const ended = state.jobs[state.jobs.length - 1];
        const anyLost = state.jobs.some(job => job.state === 'lost');
        if (state.jobs.length === 1 && ended?.state === 'lost') {
            text = nls.localize('qaap/backgroundJobs/pillLost', '{0} · lost (Qaap restarted)', ended.id);
        } else if (state.jobs.length === 1 && ended) {
            text = nls.localize('qaap/backgroundJobs/pillStopped', '{0} stopped', ended.id);
        } else {
            text = anyLost
                ? nls.localize('qaap/backgroundJobs/pillEndedMany', '{0} background jobs ended', String(state.jobs.length))
                : nls.localize('qaap/backgroundJobs/pillStoppedMany', '{0} background jobs stopped', String(state.jobs.length));
        }
    } else if (stopping.length === active.length) {
        text = nls.localize('qaap/backgroundJobs/stopping', 'Stopping…');
    } else {
        const oldest = Math.min(...active.map(job => job.startedAt));
        const elapsed = formatBackgroundJobElapsed(now - oldest);
        if (active.length === 1 && active[0].kind === 'watch') {
            text = nls.localize('qaap/backgroundJobs/watchingLabel', 'Watching · {0} · {1}', active[0].command, elapsed);
        } else {
            text = active.length === 1
                ? nls.localize('qaap/backgroundJobs/pillOne', '{0} · {1}', active[0].command, elapsed)
                : nls.localize('qaap/backgroundJobs/pillMany', '{0} background jobs · {1}', String(active.length), elapsed);
        }
    }
    const label = pill.querySelector<HTMLElement>(`.${PILL_LABEL_CLASS}`);
    if (label && label.textContent !== text) {
        label.textContent = text;
    }
    const icon = pill.querySelector<HTMLElement>(`.${PILL_ICON_CLASS}`);
    const iconClass = active.length === 0
        ? `codicon codicon-circle-slash ${PILL_ICON_CLASS}`
        : `codicon codicon-loading codicon-modifier-spin ${PILL_ICON_CLASS}`;
    if (icon && icon.className !== iconClass) {
        icon.className = iconClass;
    }
    pill.setAttribute('aria-expanded', state.expanded ? 'true' : 'false');
    const aria = nls.localize('qaap/backgroundJobs/pillShowAria', 'Show background jobs: {0}', text);
    pill.setAttribute('aria-label', aria);
    pill.title = active.length === 1 ? active[0].command : aria;
    const title = state.control?.querySelector<HTMLElement>(`.${TRANSCRIPT_BG_JOBS_CONTROL_CLASS}-title`);
    const titleText = active.length === 0
        ? nls.localize('qaap/backgroundJobs/panelTitleStopped', 'Background jobs')
        : nls.localize('qaap/backgroundJobs/panelTitle', '{0} in the background', String(active.length));
    if (title && title.textContent !== titleText) {
        title.textContent = titleText;
    }
    state.control?.querySelector('.qaap-working-agents-expand-clip')?.setAttribute('aria-label', titleText);
}

function removeControl(state: JobsRowState | undefined): void {
    if (!state) {
        return;
    }
    state.disposeDismiss?.();
    state.disposeDismiss = undefined;
    const control = state.control;
    state.control = undefined;
    state.pill = undefined;
    if (!control) {
        return;
    }
    const host = control.closest<HTMLElement>(`.${PILL_HOST_CLASS}.${PILLS_ONLY_HOST_CLASS}`);
    control.remove();
    // A pills-only host this control alone kept alive goes too (the composer prunes it the same way for Step / Goal).
    if (host && !host.querySelector(`.${PILL_ROW_CLASS} > *`)) {
        host.remove();
    }
}

/**
 * Moves the jobs control into a composer pill host that replaces `fromHost` (full Changes-row re-render), so the
 * composer strip never drops it between job syncs. Called by the composer next to its Step / Goal pill transfers.
 */
export function transferTranscriptBackgroundJobsPillToHost(fromHost: HTMLElement, toHost: HTMLElement): void {
    const control = fromHost.querySelector<HTMLElement>(`.${TRANSCRIPT_BG_JOBS_CONTROL_CLASS}`);
    const toRow = toHost.querySelector<HTMLElement>(`.${PILL_ROW_CLASS}`);
    if (!control || !toRow) {
        return;
    }
    toRow.insertBefore(control, toRow.querySelector(':scope > .theia-mobile-sticky-composer-next-actions'));
}

/**
 * The open conversation's jobs: the live thread-store summary, else the open summary, else the open document
 * (whose full job list is narrowed the way the summary is).
 */
export function resolveOpenTranscriptBackgroundJobsSource(host: TranscriptBackgroundJobsHost): TranscriptBackgroundJobsSource | undefined {
    const openId = host.transcriptOpenSummary?.id ?? host.transcriptLastConv?.id;
    if (!openId) {
        return undefined;
    }
    const summary = host.conversations?.threadStore.getSummary(openId)
        ?? (host.transcriptOpenSummary?.id === openId ? host.transcriptOpenSummary : undefined);
    if (summary?.backgroundJobs?.length) {
        return summary;
    }
    const document = host.transcriptLastConv?.id === openId ? host.transcriptLastConv : undefined;
    if (document?.backgroundJobs?.length) {
        return { id: openId, backgroundJobs: summarizeDisplayedBackgroundJobs(document.backgroundJobs, lastUserMessageAt(document.messages)) };
    }
    return summary ?? (document ? { id: openId } : undefined);
}

/**
 * Syncs the background-jobs row of the conversation open in `chatHost`. Called on summary changes AND after every
 * transcript render: an idle conversation gets no summary event, so a row whose first sync ran before the transcript
 * list existed (or that a full render replaced) would otherwise never come back while the job runs.
 */
export function syncOpenTranscriptBackgroundJobsRow(host: TranscriptBackgroundJobsHost, chatHost: HTMLElement | undefined): void {
    const source = resolveOpenTranscriptBackgroundJobsSource(host);
    const mountHost = resolveMountHost(chatHost);
    const hasRunning = displayedJobs(source).length > 0;
    const composer = resolveComposerMount(host.transcriptComposerHost);
    if (composer) {
        if (hasRunning || findComposerRow(composer) || (mountHost && findRow(mountHost))) {
            syncTranscriptBackgroundJobsRow(mountHost, source, { composerHost: host.transcriptComposerHost });
        }
        return;
    }
    if (!mountHost || (!hasRunning && !findRow(mountHost))) {
        return;
    }
    if (!mountHost.querySelector(':scope > .theia-mobile-agent-transcript')) {
        if (!deferredMountHosts.has(mountHost)) {
            deferredMountHosts.add(mountHost);
            mountHost.ownerDocument.defaultView?.setTimeout(() => {
                deferredMountHosts.delete(mountHost);
                if (mountHost.isConnected && mountHost.querySelector(':scope > .theia-mobile-agent-transcript')) {
                    syncOpenTranscriptBackgroundJobsRow(host, mountHost);
                }
            }, 0);
        }
        return;
    }
    syncTranscriptBackgroundJobsRow(mountHost, source);
}

function renderJobs(row: HTMLElement, state: JobsRowState): void {
    const doc = row.ownerDocument;
    const now = state.deps.now?.() ?? Date.now();
    const wanted = new Set(state.jobs.map(job => job.id));
    for (const line of Array.from(row.querySelectorAll<HTMLElement>(`:scope > .${JOB_LINE_CLASS}`))) {
        if (!wanted.has(line.dataset.jobId ?? '')) {
            line.remove();
        }
    }
    for (const job of state.jobs) {
        let line = row.querySelector<HTMLElement>(`:scope > .${JOB_LINE_CLASS}[data-job-id="${job.id}"]`);
        const popover = row.classList.contains(COMPOSER_PANEL_MOD_CLASS);
        if (!line) {
            line = popover ? createPopoverJobLine(doc, job.id) : createJobLine(doc, job.id);
            row.append(line);
        }
        const phase: JobLinePhase = job.state === 'stopped' || job.state === 'lost'
            ? job.state
            : job.state === 'stopping' || state.stopping.has(`${state.conversationId}:${job.id}`) ? 'stopping' : 'running';
        if (popover) {
            renderPopoverJobLine(line, job, phase, now);
        } else {
            renderJobLine(line, job, phase, now);
        }
    }
    if (state.pill) {
        renderPill(state.pill, state);
    }
}

function renderJobLine(line: HTMLElement, job: QaapAgentBackgroundJob, phase: JobLinePhase, now: number): void {
    line.dataset.phase = phase;
    line.classList.toggle(`${JOB_LINE_CLASS}-stopped`, phase === 'stopped' || phase === 'lost');
    const icon = line.querySelector<HTMLElement>(`.${JOB_LINE_CLASS}-icon`);
    const iconClass = phase === 'stopped' || phase === 'lost'
        ? `codicon codicon-circle-slash ${JOB_LINE_CLASS}-icon`
        : `codicon codicon-loading codicon-modifier-spin ${JOB_LINE_CLASS}-icon`;
    if (icon && icon.className !== iconClass) {
        icon.className = iconClass;
    }
    const label = line.querySelector<HTMLElement>(`.${JOB_LINE_CLASS}-label`);
    const text = phase === 'stopped'
        ? nls.localize('qaap/backgroundJobs/stoppedLabel', 'Background job {0} stopped · {1}', job.id, job.command)
        : phase === 'lost'
            ? nls.localize('qaap/backgroundJobs/lostLabel', 'Background job {0} lost (Qaap restarted) · {1}', job.id, job.command)
            : phase === 'stopping'
                ? nls.localize('qaap/backgroundJobs/stoppingLabel', 'Stopping background job: {0}', job.command)
                : job.kind === 'watch'
                    ? nls.localize('qaap/backgroundJobs/watchingLabel', 'Watching · {0} · {1}', job.command, formatBackgroundJobElapsed(now - job.startedAt))
                    : nls.localize('qaap/backgroundJobs/runningLabel', 'Running in the background: {0} · {1}', job.command, formatBackgroundJobElapsed(now - job.startedAt));
    if (label && label.textContent !== text) {
        label.textContent = text;
        label.title = job.command;
    }
    const button = line.querySelector<HTMLButtonElement>('.theia-mod-stop');
    if (button) {
        button.hidden = phase === 'stopped' || phase === 'lost';
        button.disabled = phase !== 'running';
        const buttonText = phase === 'stopping' ? nls.localize('qaap/backgroundJobs/stopping', 'Stopping…') : nls.localizeByDefault('Stop');
        if (button.textContent !== buttonText) {
            button.textContent = buttonText;
        }
        button.setAttribute('aria-label', phase === 'running'
            ? nls.localize('qaap/backgroundJobs/stopAria', 'Stop background job {0}', job.id)
            : buttonText);
    }
}

/** A job inside the composer panel, in the Working popover's row shape: icon · command / status · elapsed · ⏹. */
function renderPopoverJobLine(line: HTMLElement, job: QaapAgentBackgroundJob, phase: JobLinePhase, now: number): void {
    const ended = phase === 'stopped' || phase === 'lost';
    line.dataset.phase = phase;
    line.dataset.workingState = ended ? 'done' : 'working';
    const icon = line.querySelector<HTMLElement>(`.${JOB_LINE_CLASS}-icon`);
    const iconClass = ended
        ? `codicon codicon-circle-slash ${JOB_LINE_CLASS}-icon qaap-working-agents-popover-row-icon`
        : `codicon codicon-loading codicon-modifier-spin ${JOB_LINE_CLASS}-icon qaap-working-agents-popover-row-icon`;
    if (icon && icon.className !== iconClass) {
        icon.className = iconClass;
    }
    const title = line.querySelector<HTMLElement>(`.${JOB_LINE_CLASS}-label`);
    if (title && title.textContent !== job.command) {
        title.textContent = job.command;
        title.title = job.command;
    }
    const status = line.querySelector<HTMLElement>('.qaap-working-agents-popover-row-status');
    const statusText = phase === 'stopped'
        ? nls.localize('qaap/backgroundJobs/rowStopped', '{0} · stopped', job.id)
        : phase === 'lost'
            ? nls.localize('qaap/backgroundJobs/stateLost', '{0} · lost (Qaap restarted)', job.id)
            : phase === 'stopping'
                ? nls.localize('qaap/backgroundJobs/stopping', 'Stopping…')
                : job.kind === 'watch'
                    ? nls.localize('qaap/backgroundJobs/rowWatching', '{0} · watching', job.id)
                    : nls.localize('qaap/backgroundJobs/rowRunning', '{0} · running', job.id);
    if (status && status.textContent !== statusText) {
        status.textContent = statusText;
    }
    status?.classList.toggle('theia-mod-shimmer', !ended);
    const elapsed = line.querySelector<HTMLElement>('.qaap-working-agents-popover-row-elapsed');
    const elapsedText = ended ? '' : formatBackgroundJobElapsed(now - job.startedAt);
    if (elapsed && elapsed.textContent !== elapsedText) {
        elapsed.textContent = elapsedText;
    }
    const button = line.querySelector<HTMLButtonElement>('.theia-mod-stop');
    if (button) {
        button.hidden = ended;
        button.disabled = phase !== 'running';
        button.setAttribute('aria-busy', phase === 'stopping' ? 'true' : 'false');
        const aria = phase === 'running'
            ? nls.localize('qaap/backgroundJobs/stopAria', 'Stop background job {0}', job.id)
            : phase === 'stopping'
                ? nls.localize('qaap/backgroundJobs/stopping', 'Stopping…')
                : statusText;
        button.setAttribute('aria-label', aria);
        button.title = aria;
    }
}

function createPopoverJobLine(doc: Document, jobId: string): HTMLElement {
    const line = doc.createElement('div');
    line.className = `${JOB_LINE_CLASS} ${POPOVER_ROW_CLASS}`;
    line.setAttribute('role', 'listitem');
    line.dataset.jobId = jobId;

    const main = doc.createElement('div');
    main.className = `qaap-working-agents-popover-row-main ${JOB_LINE_CLASS}-main`;
    const icon = doc.createElement('span');
    icon.className = `codicon codicon-loading codicon-modifier-spin ${JOB_LINE_CLASS}-icon qaap-working-agents-popover-row-icon`;
    icon.setAttribute('aria-hidden', 'true');
    const text = doc.createElement('span');
    text.className = 'qaap-working-agents-popover-row-text';
    const title = doc.createElement('span');
    title.className = `qaap-working-agents-popover-row-title ${JOB_LINE_CLASS}-label`;
    const status = doc.createElement('span');
    status.className = 'qaap-working-agents-popover-row-status';
    text.append(title, status);
    const elapsed = doc.createElement('span');
    elapsed.className = 'qaap-working-agents-popover-row-elapsed';
    main.append(icon, text, elapsed);

    const stop = doc.createElement('button');
    stop.type = 'button';
    stop.className = 'qaap-working-agents-popover-stop-one qaap-working-agents-popover-row-stop theia-mod-stop';
    stop.innerHTML = '<span class="codicon codicon-debug-stop" aria-hidden="true"></span>';

    line.append(main, stop);
    return line;
}

function createRow(doc: Document): HTMLElement {
    const row = doc.createElement('div');
    row.className = TRANSCRIPT_BG_JOBS_ROW_CLASS;
    row.setAttribute('role', 'status');
    row.setAttribute('aria-live', 'polite');
    return row;
}

function createJobLine(doc: Document, jobId: string): HTMLElement {
    const line = doc.createElement('div');
    line.className = JOB_LINE_CLASS;
    line.dataset.jobId = jobId;

    const icon = doc.createElement('span');
    icon.className = `codicon codicon-loading codicon-modifier-spin ${JOB_LINE_CLASS}-icon`;
    icon.setAttribute('aria-hidden', 'true');

    const label = doc.createElement('span');
    label.className = `${JOB_LINE_CLASS}-label`;

    const stop = doc.createElement('button');
    stop.type = 'button';
    stop.className = `${JOB_LINE_CLASS}-action theia-mod-stop`;
    stop.textContent = nls.localizeByDefault('Stop');

    line.append(icon, label, stop);
    return line;
}

function wireRowHandlers(row: HTMLElement): void {
    row.addEventListener('click', event => {
        const target = event.target as HTMLElement | null;
        const button = target?.closest<HTMLButtonElement>('.theia-mod-stop');
        const line = button?.closest<HTMLElement>(`.${JOB_LINE_CLASS}`);
        const jobId = line?.dataset.jobId;
        const state = rowStates.get(row);
        if (!button || button.disabled || !jobId || !state) {
            return;
        }
        const conversationId = state.conversationId;
        const key = `${conversationId}:${jobId}`;
        if (state.stopping.has(key)) {
            return;
        }
        state.stopping.add(key);
        renderJobs(row, state);
        const stopFn = state.deps.stopJob ?? stopBackgroundJob;
        const deps = state.deps;
        void stopFn(conversationId, jobId).catch((error: unknown) => {
            state.stopping.delete(key);
            if (row.isConnected && rowStates.get(row) === state) {
                renderJobs(row, state);
            }
            const detail = error instanceof Error && error.message ? error.message : String(error);
            const message = nls.localize('qaap/backgroundJobs/stopFailed', 'Could not stop background job {0}: {1}', jobId, detail);
            if (deps.showError) {
                deps.showError(message);
            } else {
                MobileSnackbar.show(message, { kind: 'warning' });
            }
        });
    });
}

function ensureRefreshTimer(row: HTMLElement, state: JobsRowState): void {
    const view = row.ownerDocument.defaultView;
    if (state.refreshTimer !== undefined || !view) {
        return;
    }
    state.refreshTimer = view.setInterval(() => {
        if (!row.isConnected || rowStates.get(row) !== state) {
            view.clearInterval(state.refreshTimer);
            state.refreshTimer = undefined;
            return;
        }
        renderJobs(row, state);
        // The composer may have remounted its strip since the last sync: put the pill back.
        const composer = resolveComposerMount(state.deps.composerHost);
        if (composer && row.classList.contains(COMPOSER_PANEL_MOD_CLASS)) {
            placeInComposer(row, state, composer);
        }
    }, TRANSCRIPT_BG_JOBS_REFRESH_MS);
}

function removeRow(row: HTMLElement): void {
    const state = rowStates.get(row);
    if (state?.refreshTimer !== undefined) {
        row.ownerDocument.defaultView?.clearInterval(state.refreshTimer);
        state.refreshTimer = undefined;
    }
    removeControl(state);
    rowStates.delete(row);
    row.remove();
}

/** The job list inside the composer control (it lives in the control's expand panel, not under the column). */
function findComposerRow(composer: ComposerMount): HTMLElement | undefined {
    return composer.column.querySelector<HTMLElement>(`.${TRANSCRIPT_BG_JOBS_CONTROL_CLASS} .${TRANSCRIPT_BG_JOBS_ROW_CLASS}`) ?? undefined;
}

function findRow(mountHost: HTMLElement): HTMLElement | undefined {
    return qaapDirectChildByClass(mountHost, TRANSCRIPT_BG_JOBS_ROW_CLASS);
}

function resolveMountHost(chatHost: HTMLElement | undefined): HTMLElement | undefined {
    if (!chatHost) {
        return undefined;
    }
    if (chatHost.classList.contains(REAL_CHAT_CLASS)) {
        return chatHost;
    }
    return chatHost.closest<HTMLElement>(`.${REAL_CHAT_CLASS}`) ?? undefined;
}
