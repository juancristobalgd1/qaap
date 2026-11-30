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

    it('formats elapsed time', () => {
        expect(formatBackgroundJobElapsed(10_000)).to.equal('<1 min');
        expect(formatBackgroundJobElapsed(6 * 60_000)).to.equal('6 min');
        expect(formatBackgroundJobElapsed(125 * 60_000)).to.equal('2 h 05 min');
    });
});
