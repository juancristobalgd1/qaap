// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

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
 * user writes again (the summary carries jobs stopped since the last user message). Same seam as the PR watch row
 * (`qaap-transcript-pull-request-watch-row.ts`): a sibling of `.theia-mobile-agent-transcript` inside
 * `.theia-mobile-agent-transcript-real-chat`, so message re-renders never wipe it. Elapsed time is computed
 * client-side and refreshed every {@link TRANSCRIPT_BG_JOBS_REFRESH_MS}.
 */

export const TRANSCRIPT_BG_JOBS_ROW_CLASS = 'theia-mobile-transcript-bg-jobs';
export const TRANSCRIPT_BG_JOBS_REFRESH_MS = 15_000;
/** The composer-strip pill that toggles the job list (composer keeps it across pill-host re-renders). */
export const TRANSCRIPT_BG_JOBS_PILL_CLASS = 'theia-mobile-transcript-bg-jobs-pill';
const PILL_LABEL_CLASS = `${TRANSCRIPT_BG_JOBS_PILL_CLASS}-label`;
const PILL_ICON_CLASS = `${TRANSCRIPT_BG_JOBS_PILL_CLASS}-icon`;
/** The job list unfolded from the pill, mounted in the composer column. */
const COMPOSER_PANEL_MOD_CLASS = 'theia-mod-composer-panel';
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
    /** The pill in the composer strip while the list lives in the composer column. */
    pill?: HTMLButtonElement;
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

/** Jobs the row shows: active ones and the stopped trace (the summary already limits traces to the current turn). */
function displayedJobs(source: TranscriptBackgroundJobsSource | undefined): readonly QaapAgentBackgroundJob[] {
    return (source?.backgroundJobs ?? []).filter(job => isBackgroundJobActive(job) || job.state === 'stopped');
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
    const existing = (composer ? findRow(composer.column) : undefined) ?? (chatMountHost ? findRow(chatMountHost) : undefined);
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
        removePill(state);
        row.classList.remove(COMPOSER_PANEL_MOD_CLASS);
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

/** Pill in the composer strip (before View Preview / Run app), list right above the composer inner (below approvals). */
function placeInComposer(row: HTMLElement, state: JobsRowState, composer: ComposerMount): void {
    row.classList.add(COMPOSER_PANEL_MOD_CLASS);
    row.hidden = !state.expanded;
    if (row.parentElement !== composer.column || row.nextElementSibling !== composer.inner) {
        composer.column.insertBefore(row, composer.inner);
    }
    const pillRow = ensureComposerPillRow(composer);
    const pill = state.pill ?? createPill(row);
    state.pill = pill;
    renderPill(pill, state);
    if (pill.parentElement !== pillRow) {
        const nextActions = pillRow.querySelector(':scope > .theia-mobile-sticky-composer-next-actions');
        pillRow.insertBefore(pill, nextActions);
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

function createPill(row: HTMLElement): HTMLButtonElement {
    const doc = row.ownerDocument;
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
    pill.addEventListener('click', () => {
        const state = rowStates.get(row);
        if (!state) {
            return;
        }
        state.expanded = !state.expanded;
        row.hidden = !state.expanded;
        renderPill(pill, state);
    });
    return pill;
}

/** `⟳ npm run compile · 12 min` for one job, `⟳ 2 background jobs · 12 min` for several (oldest elapsed). */
function renderPill(pill: HTMLButtonElement, state: JobsRowState): void {
    const now = state.deps.now?.() ?? Date.now();
    const active = state.jobs.filter(job => job.state !== 'stopped');
    const stopping = active.filter(job => job.state === 'stopping' || state.stopping.has(`${state.conversationId}:${job.id}`));
    let text: string;
    if (active.length === 0) {
        const stopped = state.jobs[state.jobs.length - 1];
        text = state.jobs.length === 1 && stopped
            ? nls.localize('qaap/backgroundJobs/pillStopped', '{0} stopped', stopped.id)
            : nls.localize('qaap/backgroundJobs/pillStoppedMany', '{0} background jobs stopped', String(state.jobs.length));
    } else if (stopping.length === active.length) {
        text = nls.localize('qaap/backgroundJobs/stopping', 'Stopping…');
    } else {
        const oldest = Math.min(...active.map(job => job.startedAt));
        const elapsed = formatBackgroundJobElapsed(now - oldest);
        text = active.length === 1
            ? nls.localize('qaap/backgroundJobs/pillOne', '{0} · {1}', active[0].command, elapsed)
            : nls.localize('qaap/backgroundJobs/pillMany', '{0} background jobs · {1}', String(active.length), elapsed);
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
    pill.classList.toggle('theia-mod-expanded', state.expanded);
    const aria = state.expanded
        ? nls.localize('qaap/backgroundJobs/pillHideAria', 'Hide background jobs: {0}', text)
        : nls.localize('qaap/backgroundJobs/pillShowAria', 'Show background jobs: {0}', text);
    pill.setAttribute('aria-label', aria);
    pill.title = active.length === 1 ? active[0].command : aria;
}

function removePill(state: JobsRowState | undefined): void {
    const pill = state?.pill;
    if (!pill) {
        return;
    }
    state.pill = undefined;
    const host = pill.closest<HTMLElement>(`.${PILL_HOST_CLASS}.${PILLS_ONLY_HOST_CLASS}`);
    pill.remove();
    // A pills-only host this pill alone kept alive goes too (the composer prunes it the same way for Step / Goal).
    if (host && !host.querySelector(`.${PILL_ROW_CLASS} > *`)) {
        host.remove();
    }
}

/**
 * Moves the pill into a composer pill host that replaces `fromHost` (full Changes-row re-render), so the composer
 * strip never drops it between job syncs. Called by the composer next to its Step / Goal pill transfers.
 */
export function transferTranscriptBackgroundJobsPillToHost(fromHost: HTMLElement, toHost: HTMLElement): void {
    const pill = fromHost.querySelector<HTMLElement>(`.${TRANSCRIPT_BG_JOBS_PILL_CLASS}`);
    const toRow = toHost.querySelector<HTMLElement>(`.${PILL_ROW_CLASS}`);
    if (!pill || !toRow) {
        return;
    }
    toRow.insertBefore(pill, toRow.querySelector(':scope > .theia-mobile-sticky-composer-next-actions'));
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
        if (hasRunning || findRow(composer.column) || (mountHost && findRow(mountHost))) {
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
        if (!line) {
            line = createJobLine(doc, job.id);
            row.append(line);
        }
        const phase = job.state === 'stopped'
            ? 'stopped'
            : job.state === 'stopping' || state.stopping.has(`${state.conversationId}:${job.id}`) ? 'stopping' : 'running';
        renderJobLine(line, job, phase, now);
    }
    if (state.pill) {
        renderPill(state.pill, state);
    }
}

function renderJobLine(line: HTMLElement, job: QaapAgentBackgroundJob, phase: 'running' | 'stopping' | 'stopped', now: number): void {
    line.dataset.phase = phase;
    line.classList.toggle(`${JOB_LINE_CLASS}-stopped`, phase === 'stopped');
    const icon = line.querySelector<HTMLElement>(`.${JOB_LINE_CLASS}-icon`);
    const iconClass = phase === 'stopped'
        ? `codicon codicon-circle-slash ${JOB_LINE_CLASS}-icon`
        : `codicon codicon-loading codicon-modifier-spin ${JOB_LINE_CLASS}-icon`;
    if (icon && icon.className !== iconClass) {
        icon.className = iconClass;
    }
    const label = line.querySelector<HTMLElement>(`.${JOB_LINE_CLASS}-label`);
    const text = phase === 'stopped'
        ? nls.localize('qaap/backgroundJobs/stoppedLabel', 'Background job {0} stopped · {1}', job.id, job.command)
        : phase === 'stopping'
            ? nls.localize('qaap/backgroundJobs/stoppingLabel', 'Stopping background job: {0}', job.command)
            : nls.localize('qaap/backgroundJobs/runningLabel', 'Running in the background: {0} · {1}', job.command, formatBackgroundJobElapsed(now - job.startedAt));
    if (label && label.textContent !== text) {
        label.textContent = text;
        label.title = job.command;
    }
    const button = line.querySelector<HTMLButtonElement>('.theia-mod-stop');
    if (button) {
        button.hidden = phase === 'stopped';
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
    removePill(state);
    rowStates.delete(row);
    row.remove();
}

function findRow(mountHost: HTMLElement): HTMLElement | undefined {
    return mountHost.querySelector<HTMLElement>(`:scope > .${TRANSCRIPT_BG_JOBS_ROW_CLASS}`) ?? undefined;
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
