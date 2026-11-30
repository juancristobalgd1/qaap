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
 * Compact status row at the end of the open conversation's transcript while `qaaq-bg` background jobs run
 * (`Running in the background: npm install · 3 min · Stop`, one line per job). A stop shows `Stopping…` at once
 * (button disabled) and, once the process is gone, a muted `Background job bg-3 stopped` trace that stays until the
 * user writes again (the summary carries jobs stopped since the last user message). Same seam as the PR watch row
 * (`qaap-transcript-pull-request-watch-row.ts`): a sibling of `.theia-mobile-agent-transcript` inside
 * `.theia-mobile-agent-transcript-real-chat`, so message re-renders never wipe it. Elapsed time is computed
 * client-side and refreshed every {@link TRANSCRIPT_BG_JOBS_REFRESH_MS}.
 */

export const TRANSCRIPT_BG_JOBS_ROW_CLASS = 'theia-mobile-transcript-bg-jobs';
export const TRANSCRIPT_BG_JOBS_REFRESH_MS = 15_000;
const REAL_CHAT_CLASS = 'theia-mobile-agent-transcript-real-chat';
const JOB_LINE_CLASS = `${TRANSCRIPT_BG_JOBS_ROW_CLASS}-job`;

export interface TranscriptBackgroundJobsSource {
    readonly id: string;
    readonly backgroundJobs?: readonly QaapAgentBackgroundJob[];
}

export interface TranscriptBackgroundJobsRowDeps {
    readonly stopJob?: (conversationId: string, jobId: string) => Promise<QaapAgentConversationDTO>;
    readonly showError?: (message: string) => void;
    readonly now?: () => number;
}

export interface TranscriptBackgroundJobsHost {
    readonly transcriptOpenSummary?: QaapAgentConversationSummaryDTO;
    /** The open conversation document: the fallback source when the thread store has no summary for it. */
    readonly transcriptLastConv?: QaapAgentConversationDTO;
    readonly conversations?: { readonly threadStore: { getSummary(id: string): QaapAgentConversationSummaryDTO | undefined } };
}

interface JobsRowState {
    conversationId: string;
    jobs: readonly QaapAgentBackgroundJob[];
    deps: TranscriptBackgroundJobsRowDeps;
    /** `${conversationId}:${jobId}` shown as stopping while their DELETE is in flight (before the server says so). */
    readonly stopping: Set<string>;
    refreshTimer?: number;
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

/** Shows, updates or removes the background-jobs row in `chatHost`. Renders while a job runs or was just stopped. */
export function syncTranscriptBackgroundJobsRow(
    chatHost: HTMLElement | undefined,
    source: TranscriptBackgroundJobsSource | undefined,
    deps: TranscriptBackgroundJobsRowDeps = {},
): void {
    const mountHost = resolveMountHost(chatHost);
    if (!mountHost) {
        return;
    }
    const existing = findRow(mountHost);
    const running = displayedJobs(source);
    if (!source || running.length === 0) {
        if (existing) {
            removeRow(existing);
        }
        return;
    }
    let row = existing;
    let state = row ? rowStates.get(row) : undefined;
    if (!row || !state) {
        row = createRow(mountHost.ownerDocument);
        state = { conversationId: source.id, jobs: running, deps, stopping: new Set() };
        rowStates.set(row, state);
        wireRowHandlers(row);
    }
    if (state.conversationId !== source.id) {
        state.stopping.clear();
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
    if (row.parentElement !== mountHost) {
        mountHost.append(row);
    }
    ensureRefreshTimer(row, state);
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
    row.hidden = state.jobs.length === 0;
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
    }, TRANSCRIPT_BG_JOBS_REFRESH_MS);
}

function removeRow(row: HTMLElement): void {
    const state = rowStates.get(row);
    if (state?.refreshTimer !== undefined) {
        row.ownerDocument.defaultView?.clearInterval(state.refreshTimer);
        state.refreshTimer = undefined;
    }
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
