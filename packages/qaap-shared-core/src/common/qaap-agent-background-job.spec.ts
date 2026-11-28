// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    retainBackgroundJobs,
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
