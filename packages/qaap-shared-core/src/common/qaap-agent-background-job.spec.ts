// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    buildBackgroundJobResumePrompt,
    hasActiveBackgroundJob,
    isBackgroundJobResumePrompt,
    parseBackgroundJobResumePrompt,
    QAAP_AGENT_BG_RESUME_MARKER,
    retainBackgroundJobs,
    summarizeDisplayedBackgroundJobs,
    summarizeRunningBackgroundJobs,
    truncateBackgroundJobCommand,
    type QaapAgentBackgroundJob,
} from './qaap-agent-background-job';
import { computeSummaryChangedFields } from './qaap-conversation-change';
import { conversationToSummary, stopBackgroundJob, type QaapAgentConversationSummaryDTO } from './qaap-agent-conversation-client';

const job = (id: string, state: QaapAgentBackgroundJob['state']): QaapAgentBackgroundJob => ({
    id, command: `cmd ${id}`, startedAt: 1, state, logPath: `/tmp/${id}.log`,
});

describe('qaap-agent-background-job', () => {
    it('summarizes only the running jobs, omitting the field when none run', () => {
        expect(summarizeRunningBackgroundJobs([job('bg-1', 'succeeded'), job('bg-2', 'running')])?.map(j => j.id)).to.deep.equal(['bg-2']);
        expect(summarizeRunningBackgroundJobs([job('bg-1', 'failed')])).to.equal(undefined);
        expect(summarizeRunningBackgroundJobs(undefined)).to.equal(undefined);
    });

    it('keeps running jobs and drops the oldest finished ones beyond ten', () => {
        const jobs = [job('bg-1', 'running'), ...Array.from({ length: 11 }, (_, i) => job(`bg-${i + 2}`, 'succeeded'))];
        const kept = retainBackgroundJobs(jobs);
        expect(kept).to.have.length(10);
        expect(kept[0].id).to.equal('bg-1');
        expect(kept[1].id).to.equal('bg-4');
    });

    it('treats a stopping job as active: summarized, retained and blocking', () => {
        expect(summarizeRunningBackgroundJobs([job('bg-1', 'stopping')])?.map(j => j.id)).to.deep.equal(['bg-1']);
        expect(hasActiveBackgroundJob([job('bg-1', 'stopping')])).to.equal(true);
        expect(hasActiveBackgroundJob([job('bg-1', 'stopped')])).to.equal(false);
        const jobs = [job('bg-1', 'stopping'), ...Array.from({ length: 11 }, (_, i) => job(`bg-${i + 2}`, 'failed'))];
        expect(retainBackgroundJobs(jobs)[0].id).to.equal('bg-1');
    });

    it('shows jobs stopped since the last user message as a trace, and only those', () => {
        const stopped = (id: string, endedAt: number): QaapAgentBackgroundJob => ({ ...job(id, 'stopped'), endedAt, stoppedBy: 'user' });
        const shown = summarizeDisplayedBackgroundJobs([stopped('bg-1', 5), stopped('bg-2', 20), job('bg-3', 'running'), { ...job('bg-4', 'succeeded'), endedAt: 30 }], 10);
        expect(shown?.map(j => j.id)).to.deep.equal(['bg-2', 'bg-3']);
        expect(summarizeDisplayedBackgroundJobs([stopped('bg-1', 5)], 10)).to.equal(undefined);
    });

    it('carries a just-stopped job on the client summary until the user writes again', () => {
        const base = { id: 'c1', cwd: '/w', agentId: 'claude', title: 't', status: 'idle', createdAt: 1, updatedAt: 2 };
        const stoppedJob = { ...job('bg-3', 'stopped'), endedAt: 50, stoppedBy: 'user' as const };
        const before = conversationToSummary({ ...base, messages: [{ id: 'u1', role: 'user', content: 'go', createdAt: 10 }], backgroundJobs: [stoppedJob] } as never);
        expect(before.backgroundJobs?.map(j => j.state)).to.deep.equal(['stopped']);
        const after = conversationToSummary({
            ...base,
            messages: [{ id: 'u1', role: 'user', content: 'go', createdAt: 10 }, { id: 'u2', role: 'user', content: 'next', createdAt: 60 }],
            backgroundJobs: [stoppedJob],
        } as never);
        expect('backgroundJobs' in after).to.equal(false);
    });

    it('builds a resume prompt without the log path and parses it back for the transcript event', () => {
        const prompt = buildBackgroundJobResumePrompt([
            { id: 'bg-1', command: 'npm  install', outcome: 'exit 0', duration: 'less than a minute', logTail: 'added 3 packages\n```oops' },
            { id: 'bg-2', command: 'npm test', outcome: 'exit 1', duration: '3 min', logTail: '' },
        ]);
        expect(prompt.startsWith(QAAP_AGENT_BG_RESUME_MARKER)).to.equal(true);
        expect(prompt).to.contain('qaaq-bg logs bg-1').and.contain('do not repeat your previous summary');
        expect(prompt).not.to.contain('.qaap-bg');
        expect(isBackgroundJobResumePrompt(prompt)).to.equal(true);
        expect(parseBackgroundJobResumePrompt(prompt)).to.deep.equal([
            { id: 'bg-1', outcome: 'exit 0', duration: 'less than a minute', command: 'npm install', logTail: 'added 3 packages\n\'\'\'oops' },
            { id: 'bg-2', outcome: 'exit 1', duration: '3 min', command: 'npm test', logTail: '' },
        ]);
        expect(parseBackgroundJobResumePrompt('hello')).to.equal(undefined);
    });

    it('truncates long commands to one line', () => {
        expect(truncateBackgroundJobCommand('npm  install\n  --no-audit')).to.equal('npm install --no-audit');
        expect(truncateBackgroundJobCommand('x'.repeat(500))).to.have.length(200);
    });

    it('carries running jobs on the client summary and reports the field as changed when a job ends', () => {
        const base = {
            id: 'c1', cwd: '/w', agentId: 'claude', title: 't', status: 'settled', createdAt: 1, updatedAt: 2, messages: [],
        };
        const running = conversationToSummary({ ...base, backgroundJobs: [job('bg-1', 'running')] } as never);
        expect(running.backgroundJobs?.map(j => j.id)).to.deep.equal(['bg-1']);
        const done = conversationToSummary({ ...base, backgroundJobs: [job('bg-1', 'succeeded')] } as never);
        expect('backgroundJobs' in done).to.equal(false);
        expect(computeSummaryChangedFields(running as QaapAgentConversationSummaryDTO, done)).to.include('backgroundJobs');
    });

    it('stops a job with DELETE on the conversation background-jobs route', async () => {
        const originalFetch = globalThis.fetch;
        const calls: Array<{ url: string; method?: string }> = [];
        globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
            calls.push({ url: String(input), method: init?.method });
            return new Response(JSON.stringify({ id: 'c 1' }), { status: 200 });
        }) as typeof fetch;
        try {
            const conv = await stopBackgroundJob('c 1', 'bg-2');
            expect(conv.id).to.equal('c 1');
            expect(calls).to.deep.equal([{ url: '/qaap/api/agent-conversations/c%201/background-jobs/bg-2', method: 'DELETE' }]);
        } finally {
            globalThis.fetch = originalFetch;
        }
    });
});
