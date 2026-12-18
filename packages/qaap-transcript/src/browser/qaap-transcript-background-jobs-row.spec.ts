// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import type { QaapAgentBackgroundJob } from '@theia/qaap-shared-core/lib/common/qaap-agent-background-job';
import type { QaapAgentConversationDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import {
    formatBackgroundJobElapsed,
    syncOpenTranscriptBackgroundJobsRow,
    syncTranscriptBackgroundJobsRow,
    transferTranscriptBackgroundJobsPillToHost,
    TRANSCRIPT_BG_JOBS_CONTROL_CLASS,
    TRANSCRIPT_BG_JOBS_PILL_CLASS,
    TRANSCRIPT_BG_JOBS_ROW_CLASS,
} from './qaap-transcript-background-jobs-row';

disableImportJSDOM();

function createRealChatHost(): HTMLElement {
    const host = document.createElement('div');
    host.className = 'theia-mobile-agent-transcript-real-chat';
    const list = document.createElement('div');
    list.className = 'theia-mobile-agent-transcript';
    host.append(list);
    document.body.append(host);
    return host;
}

const NOW = 10_000_000;
const job = (id: string, command: string, minutesAgo: number, state: QaapAgentBackgroundJob['state'] = 'running'): QaapAgentBackgroundJob => ({
    id, command, startedAt: NOW - minutesAgo * 60_000, state, logPath: `/tmp/${id}.log`,
});

describe('syncTranscriptBackgroundJobsRow', () => {
    let disableJSDOM: (() => void) | undefined;
    let host: HTMLElement | undefined;

    before(() => {
        disableJSDOM = enableJSDOM();
    });

    after(() => {
        disableJSDOM?.();
        disableJSDOM = undefined;
    });

    afterEach(() => {
        if (host) {
            // Clearing the row also clears its refresh interval.
            syncTranscriptBackgroundJobsRow(host, { id: 'c1' });
            host.remove();
        }
        host = undefined;
    });

    const lines = (root: HTMLElement): string[] => Array.from(root.querySelectorAll<HTMLElement>(`.${TRANSCRIPT_BG_JOBS_ROW_CLASS}-job-label`))
        .map(label => label.textContent ?? '');

    it('labels a watcher "Watching · <command> · <elapsed>" in the job list, apart from a running job', () => {
        host = createRealChatHost();
        const now = (): number => NOW;
        const watcher: QaapAgentBackgroundJob = { ...job('bg-2', 'gh run watch 42', 4), kind: 'watch' };
        syncTranscriptBackgroundJobsRow(host, { id: 'c1', backgroundJobs: [job('bg-1', 'npm install', 3), watcher] }, { now });
        expect(lines(host)).to.deep.equal(['Running in the background: npm install · 3 min', 'Watching · gh run watch 42 · 4 min']);
    });

    it('mounts one line per running job with elapsed time, updates in place and hides when none run', () => {
        host = createRealChatHost();
        const now = (): number => NOW;
        syncTranscriptBackgroundJobsRow(host, { id: 'c1', backgroundJobs: [job('bg-1', 'npm install', 3), job('bg-2', 'npm test', 0, 'succeeded')] }, { now });
        const row = host.querySelector<HTMLElement>(`:scope > .${TRANSCRIPT_BG_JOBS_ROW_CLASS}`);
        expect(row).to.not.equal(null);
        expect(lines(host)).to.deep.equal(['Running in the background: npm install · 3 min']);
        expect(row?.querySelector('.codicon-loading')).to.not.equal(null);
        expect(row?.querySelector('.theia-mod-stop')?.textContent).to.equal('Stop');

        syncTranscriptBackgroundJobsRow(host, { id: 'c1', backgroundJobs: [job('bg-1', 'npm install', 75), job('bg-3', 'npm run build', 0)] }, { now });
        expect(host.querySelectorAll(`:scope > .${TRANSCRIPT_BG_JOBS_ROW_CLASS}`)).to.have.length(1);
        expect(lines(host)).to.deep.equal(['Running in the background: npm install · 1 h 15 min', 'Running in the background: npm run build · <1 min']);

        syncTranscriptBackgroundJobsRow(host, { id: 'c1', backgroundJobs: [job('bg-1', 'npm install', 80, 'failed')] }, { now });
        expect(host.querySelector(`.${TRANSCRIPT_BG_JOBS_ROW_CLASS}`)).to.equal(null);
        syncTranscriptBackgroundJobsRow(host, { id: 'c1', backgroundJobs: [job('bg-4', 'npm ci', 1)] }, { now });
        syncTranscriptBackgroundJobsRow(host, { id: 'c1' }, { now });
        expect(host.querySelector(`.${TRANSCRIPT_BG_JOBS_ROW_CLASS}`)).to.equal(null);
    });

    const stopButton = (root: HTMLElement, jobId: string): HTMLButtonElement | null =>
        root.querySelector<HTMLButtonElement>(`[data-job-id="${jobId}"] .theia-mod-stop`);

    it('Stop shows "Stopping…" at once with the button disabled and calls stopJob with the conversation and job id', async () => {
        host = createRealChatHost();
        const calls: string[] = [];
        const deps = {
            now: () => NOW,
            stopJob: async (conversationId: string, jobId: string) => {
                calls.push(`${conversationId}/${jobId}`);
                return { id: conversationId } as QaapAgentConversationDTO;
            },
        };
        syncTranscriptBackgroundJobsRow(host, { id: 'c1', backgroundJobs: [job('bg-1', 'npm install', 1), job('bg-2', 'npm test', 1)] }, deps);
        stopButton(host, 'bg-2')?.click();
        stopButton(host, 'bg-2')?.click();
        expect(calls).to.deep.equal(['c1/bg-2']);
        expect(lines(host)).to.deep.equal(['Running in the background: npm install · 1 min', 'Stopping background job: npm test']);
        expect(stopButton(host, 'bg-2')?.disabled).to.equal(true);
        expect(stopButton(host, 'bg-2')?.textContent).to.equal('Stopping…');
        expect(stopButton(host, 'bg-1')?.disabled).to.equal(false);
        await Promise.resolve();
        // A summary tick that still says running keeps the local "Stopping…"; the server's own state then takes over.
        syncTranscriptBackgroundJobsRow(host, { id: 'c1', backgroundJobs: [job('bg-1', 'npm install', 1), job('bg-2', 'npm test', 1)] }, deps);
        expect(stopButton(host, 'bg-2')?.disabled).to.equal(true);
        syncTranscriptBackgroundJobsRow(host, { id: 'c1', backgroundJobs: [job('bg-1', 'npm install', 1), job('bg-2', 'npm test', 1, 'stopping')] }, deps);
        expect(lines(host)[1]).to.equal('Stopping background job: npm test');
    });

    it('leaves a muted "stopped" trace without a Stop button once the job is stopped', () => {
        host = createRealChatHost();
        syncTranscriptBackgroundJobsRow(host, { id: 'c1', backgroundJobs: [{ ...job('bg-3', 'sleep 120', 2, 'stopped'), stoppedBy: 'user', endedAt: NOW }] }, { now: () => NOW });
        const line = host.querySelector<HTMLElement>('[data-job-id="bg-3"]');
        expect(lines(host)).to.deep.equal(['Background job bg-3 stopped · sleep 120']);
        expect(line?.dataset.phase).to.equal('stopped');
        expect(line?.querySelector('.codicon-loading')).to.equal(null);
        expect(stopButton(host, 'bg-3')?.hidden).to.equal(true);
    });

    it('shows a job the backend restart lost as a muted "lost (Qaap restarted)" trace without a Stop button', () => {
        host = createRealChatHost();
        syncTranscriptBackgroundJobsRow(host, { id: 'c1', backgroundJobs: [{ ...job('bg-5', 'npm run deploy', 3, 'lost'), endedAt: NOW }] }, { now: () => NOW });
        const line = host.querySelector<HTMLElement>('[data-job-id="bg-5"]');
        expect(lines(host)).to.deep.equal(['Background job bg-5 lost (Qaap restarted) · npm run deploy']);
        expect(line?.dataset.phase).to.equal('lost');
        expect(line?.querySelector('.codicon-loading')).to.equal(null);
        expect(stopButton(host, 'bg-5')?.hidden).to.equal(true);
    });

    it('restores the job and reports the error when Stop fails', async () => {
        host = createRealChatHost();
        const errors: string[] = [];
        syncTranscriptBackgroundJobsRow(host, { id: 'c1', backgroundJobs: [job('bg-1', 'npm install', 1)] }, {
            now: () => NOW,
            stopJob: async () => { throw new Error('nope'); },
            showError: message => errors.push(message),
        });
        stopButton(host, 'bg-1')?.click();
        expect(stopButton(host, 'bg-1')?.disabled).to.equal(true);
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(errors).to.deep.equal(['Could not stop background job bg-1: nope']);
        expect(lines(host)).to.deep.equal(['Running in the background: npm install · 1 min']);
        expect(stopButton(host, 'bg-1')?.disabled).to.equal(false);
    });

    it('mounts the row for an idle conversation whose transcript rendered after the summary (no summary event needed)', async () => {
        host = createRealChatHost();
        const list = host.querySelector(':scope > .theia-mobile-agent-transcript')!;
        list.remove();
        const summary = { id: 'c1', cwd: '/w', agentId: 'claude', title: 't', status: 'idle', createdAt: 1, updatedAt: 2, messageCount: 1,
            backgroundJobs: [job('bg-2', 'sleep 120', 1)] } as never;
        const openHost = { transcriptOpenSummary: summary, conversations: { threadStore: { getSummary: () => summary } } };
        // First sync: the transcript list does not exist yet, so the row is deferred and then given up.
        syncOpenTranscriptBackgroundJobsRow(openHost, host);
        await new Promise(resolve => setTimeout(resolve, 5));
        expect(host.querySelector(`.${TRANSCRIPT_BG_JOBS_ROW_CLASS}`)).to.equal(null);
        // The transcript renders (replacing children) and the post-render sync mounts the row.
        host.replaceChildren(list);
        syncOpenTranscriptBackgroundJobsRow(openHost, host);
        expect(host.querySelector(`.${TRANSCRIPT_BG_JOBS_ROW_CLASS}`)).to.not.equal(null);
    });

    it('falls back to the open document when the thread store has no summary, narrowing old jobs', () => {
        host = createRealChatHost();
        const document = {
            id: 'c1', cwd: '/w', agentId: 'claude', title: 't', status: 'idle', createdAt: 1, updatedAt: 2,
            messages: [{ id: 'u1', role: 'user', content: 'go', createdAt: NOW - 60_000 }],
            backgroundJobs: [
                { ...job('bg-1', 'old stop', 30, 'stopped'), endedAt: NOW - 20 * 60_000 },
                { ...job('bg-2', 'npm test', 9, 'succeeded'), endedAt: NOW - 1 },
                job('bg-3', 'sleep 120', 0),
            ],
        } as unknown as QaapAgentConversationDTO;
        syncOpenTranscriptBackgroundJobsRow({ transcriptLastConv: document, conversations: { threadStore: { getSummary: () => undefined } } }, host);
        expect(host.querySelectorAll(`.${TRANSCRIPT_BG_JOBS_ROW_CLASS}-job`)).to.have.length(1);
        expect(host.querySelector<HTMLElement>(`.${TRANSCRIPT_BG_JOBS_ROW_CLASS}-job`)?.dataset.jobId).to.equal('bg-3');
    });

    describe('with a sticky composer', () => {
        let composer: HTMLElement | undefined;

        afterEach(() => {
            composer?.remove();
            composer = undefined;
        });

        /** Composer host > column > [approval host] + inner > [pill host with View Preview] + card. */
        function createComposer(withChangesRow: boolean): HTMLElement {
            const root = document.createElement('div');
            root.className = 'theia-mobile-projects-sticky-composer';
            root.innerHTML = '<div class="theia-mobile-projects-sticky-composer-column">'
                + '<div class="theia-mobile-sticky-composer-pending-approval-host">approve?</div>'
                + '<div class="theia-mobile-projects-sticky-composer-inner">'
                + (withChangesRow
                    ? '<div class="theia-mobile-sticky-composer-changes-pill-host"><div class="theia-mobile-sticky-composer-activity-section">'
                    + '<div class="theia-mobile-sticky-composer-changes-pill-row"><div class="theia-mobile-sticky-composer-next-actions">'
                    + '<button>View Preview</button></div></div></div></div>'
                    : '')
                + '<div class="theia-mobile-projects-sticky-composer-card theia-mod-codex"></div>'
                + '</div></div>';
            document.body.append(root);
            return root;
        }

        const pillOf = (root: HTMLElement): HTMLButtonElement | null => root.querySelector<HTMLButtonElement>(`.${TRANSCRIPT_BG_JOBS_PILL_CLASS}`);
        const controlOf = (root: HTMLElement): HTMLElement | null => root.querySelector<HTMLElement>(`.${TRANSCRIPT_BG_JOBS_CONTROL_CLASS}`);
        const pillLabel = (root: HTMLElement): string => pillOf(root)?.querySelector('.theia-mobile-transcript-bg-jobs-pill-label')?.textContent ?? '';

        it('shows one pill control before View Preview, collapsed, and no transcript row', () => {
            host = createRealChatHost();
            composer = createComposer(true);
            syncTranscriptBackgroundJobsRow(host, { id: 'c1', backgroundJobs: [job('bg-1', 'npm run compile', 12)] }, { now: () => NOW, composerHost: composer });
            const control = controlOf(composer)!;
            expect(pillLabel(composer)).to.equal('npm run compile · 12 min');
            expect(control.nextElementSibling?.className).to.equal('theia-mobile-sticky-composer-next-actions');
            expect(pillOf(composer)?.getAttribute('aria-expanded')).to.equal('false');
            expect(control.classList.contains('theia-mod-expanded')).to.equal(false);
            expect(host.querySelector(`.${TRANSCRIPT_BG_JOBS_ROW_CLASS}`)).to.equal(null);
        });

        it('reads a lone watcher in the pill as "Watching · <command> · <elapsed>"', () => {
            host = createRealChatHost();
            composer = createComposer(true);
            syncTranscriptBackgroundJobsRow(host, { id: 'c1', backgroundJobs: [{ ...job('bg-1', 'gh run watch 42', 4), kind: 'watch' }] },
                { now: () => NOW, composerHost: composer });
            expect(pillLabel(composer)).to.equal('Watching · gh run watch 42 · 4 min');
        });

        it('expands in place like the Working pill: header, one row per job with ⏹, minimize and outside tap collapse it', () => {
            host = createRealChatHost();
            composer = createComposer(true);
            syncTranscriptBackgroundJobsRow(host, { id: 'c1', backgroundJobs: [job('bg-1', 'npm install', 3), job('bg-2', 'npm test', 1)] },
                { now: () => NOW, composerHost: composer });
            expect(pillLabel(composer)).to.equal('2 background jobs · 3 min');
            pillOf(composer)!.click();
            const control = controlOf(composer)!;
            expect(control.classList.contains('theia-mod-expanded')).to.equal(true);
            expect(control.querySelector('.qaap-working-agents-expand-clip')?.classList.contains('theia-mod-open')).to.equal(true);
            expect(control.querySelector('.qaap-working-agents-popover-title')?.textContent).to.equal('2 in the background');
            const rows = Array.from(control.querySelectorAll<HTMLElement>('.qaap-working-agents-popover-row'));
            expect(rows.map(row => row.querySelector('.qaap-working-agents-popover-row-title')?.textContent)).to.deep.equal(['npm install', 'npm test']);
            expect(rows.map(row => row.querySelector('.qaap-working-agents-popover-row-elapsed')?.textContent)).to.deep.equal(['3 min', '1 min']);
            expect(control.querySelectorAll('.qaap-working-agents-popover-row-stop.theia-mod-stop')).to.have.length(2);
            control.querySelector<HTMLButtonElement>('.qaap-working-agents-popover-close')!.click();
            expect(control.classList.contains('theia-mod-expanded')).to.equal(false);
            pillOf(composer)!.click();
            expect(control.classList.contains('theia-mod-expanded')).to.equal(true);
            document.body.dispatchEvent(new window.Event('pointerdown', { bubbles: true }));
            expect(control.classList.contains('theia-mod-expanded')).to.equal(false);
        });

        it('Stop on a panel row calls stopJob and marks the row Stopping…', () => {
            host = createRealChatHost();
            composer = createComposer(true);
            const calls: string[] = [];
            syncTranscriptBackgroundJobsRow(host, { id: 'c1', backgroundJobs: [job('bg-1', 'sleep 240', 1)] }, {
                now: () => NOW, composerHost: composer, stopJob: async (conversationId, jobId) => { calls.push(`${conversationId}:${jobId}`); return {} as never; },
            });
            pillOf(composer)!.click();
            const stop = composer.querySelector<HTMLButtonElement>('.qaap-working-agents-popover-row-stop')!;
            stop.click();
            expect(calls).to.deep.equal(['c1:bg-1']);
            expect(stop.disabled).to.equal(true);
            expect(composer.querySelector('.qaap-working-agents-popover-row-status')?.textContent).to.equal('Stopping…');
            expect(pillLabel(composer)).to.equal('Stopping…');
        });

        it('a stopped job keeps its row ("bg-N · stopped") but loses its ⏹', () => {
            host = createRealChatHost();
            composer = createComposer(true);
            syncTranscriptBackgroundJobsRow(host, { id: 'c1', backgroundJobs: [job('bg-3', 'sleep 200', 2, 'stopped'), job('bg-4', 'sleep 300', 2)] },
                { now: () => NOW, composerHost: composer });
            const rows = Array.from(composer.querySelectorAll<HTMLElement>('.qaap-working-agents-popover-row'));
            expect(rows.map(row => row.querySelector('.qaap-working-agents-popover-row-status')?.textContent)).to.deep.equal(['bg-3 · stopped', 'bg-4 · running']);
            const stops = rows.map(row => row.querySelector<HTMLButtonElement>('.qaap-working-agents-popover-row-stop')!);
            expect(stops.map(stop => stop.hidden)).to.deep.equal([true, false]);
            expect(stops[0].getAttribute('aria-label')).to.equal('bg-3 · stopped');
            expect(pillLabel(composer)).to.equal('sleep 300 · 2 min');
        });

        it('does not count a lost job as running: the pill shows the running job, and a lone lost job reads lost', () => {
            host = createRealChatHost();
            composer = createComposer(true);
            syncTranscriptBackgroundJobsRow(host, { id: 'c1', backgroundJobs: [job('bg-5', 'npm ci', 3, 'lost'), job('bg-6', 'npm test', 1)] }, { now: () => NOW, composerHost: composer });
            expect(pillLabel(composer)).to.equal('npm test · 1 min');
            const rows = Array.from(composer.querySelectorAll<HTMLElement>('.qaap-working-agents-popover-row'));
            expect(rows.map(row => row.querySelector('.qaap-working-agents-popover-row-status')?.textContent)).to.deep.equal(['bg-5 · lost (Qaap restarted)', 'bg-6 · running']);
            syncTranscriptBackgroundJobsRow(host, { id: 'c1', backgroundJobs: [{ ...job('bg-5', 'npm ci', 3, 'lost'), endedAt: NOW }] }, { now: () => NOW, composerHost: composer });
            expect(pillLabel(composer)).to.equal('bg-5 · lost (Qaap restarted)');
        });

        it('creates a pills-only strip when there is no Changes row, and removes it with the last job', () => {
            host = createRealChatHost();
            composer = createComposer(false);
            syncTranscriptBackgroundJobsRow(host, { id: 'c1', backgroundJobs: [job('bg-1', 'npm ci', 0)] }, { now: () => NOW, composerHost: composer });
            expect(composer.querySelector('.theia-mobile-sticky-composer-changes-pill-host.theia-mod-working-only')).to.not.equal(null);
            expect(pillLabel(composer)).to.equal('npm ci · <1 min');
            syncTranscriptBackgroundJobsRow(host, { id: 'c1' }, { now: () => NOW, composerHost: composer });
            expect(controlOf(composer)).to.equal(null);
            expect(composer.querySelector('.theia-mobile-sticky-composer-changes-pill-host')).to.equal(null);
        });

        it('keeps the control when the composer replaces its pill host', () => {
            host = createRealChatHost();
            composer = createComposer(true);
            syncTranscriptBackgroundJobsRow(host, { id: 'c1', backgroundJobs: [job('bg-1', 'npm run build', 2)] }, { now: () => NOW, composerHost: composer });
            const oldHost = composer.querySelector<HTMLElement>('.theia-mobile-sticky-composer-changes-pill-host')!;
            const newHost = oldHost.cloneNode(true) as HTMLElement;
            newHost.querySelector(`.${TRANSCRIPT_BG_JOBS_CONTROL_CLASS}`)?.remove();
            transferTranscriptBackgroundJobsPillToHost(oldHost, newHost);
            oldHost.replaceWith(newHost);
            expect(newHost.querySelector(`.${TRANSCRIPT_BG_JOBS_PILL_CLASS}-label`)?.textContent).to.equal('npm run build · 2 min');
        });

        it('says Stopping… on the pill while the only job stops', () => {
            host = createRealChatHost();
            composer = createComposer(true);
            syncTranscriptBackgroundJobsRow(host, { id: 'c1', backgroundJobs: [job('bg-1', 'sleep 120', 1, 'stopping')] }, { now: () => NOW, composerHost: composer });
            expect(pillLabel(composer)).to.equal('Stopping…');
        });
    });

    it('formats elapsed time', () => {
        expect(formatBackgroundJobElapsed(10_000)).to.equal('<1 min');
        expect(formatBackgroundJobElapsed(6 * 60_000)).to.equal('6 min');
        expect(formatBackgroundJobElapsed(125 * 60_000)).to.equal('2 h 05 min');
    });
});
