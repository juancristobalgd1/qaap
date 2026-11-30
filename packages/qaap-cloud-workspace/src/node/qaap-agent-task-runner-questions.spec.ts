// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { QaapAgentTask } from '../common/qaap-agent-task';
import type { QaapQaiqPendingControlRequest } from '../common/qaap-qaiq-stdio-approvals';
import type { QaapAgentTaskRunnerContext } from './qaap-agent-task-runner-context';
import {
    clearQueuedApprovalTimerExtracted,
    clearQueuedApprovalTimersExtracted,
    findPendingControlRequestEntryExtracted,
    queueAgentQuestionRequest,
    respondToAgentQuestionExtracted,
    respondToApprovalPromptExtracted,
} from './qaap-agent-task-runner-timeline2';

const QUESTION_INPUT = {
    questions: [{
        header: 'Deploy',
        question: 'Apply the migration?',
        multiSelect: false,
        options: [{ label: 'Yes (Recommended)' }, { label: 'Only commit' }],
    }],
};

function request(id: string, input: Record<string, unknown> = QUESTION_INPUT): QaapQaiqPendingControlRequest {
    return { requestId: `req-${id}`, toolUseId: `tool-${id}`, toolName: 'AskUserQuestion', toolInput: input };
}

/** Minimal runner context: the fields the question functions touch, plus the stdin lines written. */
function fakeContext(task: Partial<QaapAgentTask>): { ctx: QaapAgentTaskRunnerContext; written: Record<string, unknown>[]; log: string[] } {
    const written: Record<string, unknown>[] = [];
    const log: string[] = [];
    const fullTask: QaapAgentTask = { id: 't1', title: 't', command: 'claude', cwd: '/repo', state: 'running', createdAt: 0, agentId: 'claude', ...task };
    const ctx = {
        tasks: new Map([[fullTask.id, fullTask]]),
        pendingQaiqControlRequests: new Map<string, QaapQaiqPendingControlRequest[]>(),
        queuedApprovalTimers: new Map<string, Map<string, NodeJS.Timeout>>(),
        qaiqStdioTasks: new Set([fullTask.id]),
        stdinInteractiveTasks: new Set<string>(),
        processes: new Map([[fullTask.id, { stdin: { write: (line: string) => written.push(JSON.parse(line)) } }]]),
        observability: undefined,
    } as unknown as QaapAgentTaskRunnerContext;
    Object.assign(ctx, {
        findPendingControlRequestEntry: (pending: QaapQaiqPendingControlRequest[], id?: string) => findPendingControlRequestEntryExtracted(ctx, pending, id),
        clearQueuedApprovalTimer: (taskId: string, requestId: string) => clearQueuedApprovalTimerExtracted(ctx, taskId, requestId),
    });
    return { ctx, written, log };
}

function responseOf(line: Record<string, unknown>): Record<string, unknown> {
    return (line.response as { response: Record<string, unknown> }).response;
}

describe('qaap agent task runner: AskUserQuestion', () => {

    const logStream = (log: string[]) => ({ write: (chunk: string) => log.push(chunk) }) as never;

    it('denies a question at once when the turn is not attended', () => {
        const { ctx, written, log } = fakeContext({});
        expect(queueAgentQuestionRequest(ctx, 't1', request('a'), 0, logStream(log))).to.equal(false);
        expect(ctx.pendingQaiqControlRequests.get('t1') ?? []).to.have.length(0);
        expect(responseOf(written[0])).to.deep.include({ behavior: 'deny' });
        expect(String(responseOf(written[0]).message)).to.match(/not available in this run/);
    });

    it('queues an attended question and delivers the validated answers as updatedInput', () => {
        const { ctx, written, log } = fakeContext({ interactiveQuestions: true });
        expect(queueAgentQuestionRequest(ctx, 't1', request('a'), 0, logStream(log))).to.equal(true);
        expect(ctx.pendingQaiqControlRequests.get('t1')).to.have.length(1);
        expect(written).to.have.length(0);

        const result = respondToAgentQuestionExtracted(ctx, 't1', 'tool-a', [{ selected: ['Only commit'] }]);
        expect(result).to.deep.equal({ ok: true });
        const response = responseOf(written[0]);
        expect(response.behavior).to.equal('allow');
        expect((response.updatedInput as { answers: unknown }).answers).to.deep.equal({ 'Apply the migration?': 'Only commit' });
        expect(ctx.pendingQaiqControlRequests.get('t1')).to.have.length(0);
        expect(ctx.queuedApprovalTimers.get('t1')?.size ?? 0).to.equal(0);
        // A second answer (another tab) finds nothing to answer.
        expect(respondToAgentQuestionExtracted(ctx, 't1', 'tool-a', [{ selected: ['Only commit'] }])).to.deep.include({ ok: false, expired: true });
        clearQueuedApprovalTimersExtracted(ctx, 't1');
    });

    it('keeps the question pending when the answer is invalid', () => {
        const { ctx, written, log } = fakeContext({ interactiveQuestions: true });
        queueAgentQuestionRequest(ctx, 't1', request('a'), 0, logStream(log));
        expect(respondToAgentQuestionExtracted(ctx, 't1', 'tool-a', [{ selected: ['rm -rf /'] }])).to.deep.include({ ok: false });
        expect(written).to.have.length(0);
        expect(ctx.pendingQaiqControlRequests.get('t1')).to.have.length(1);
        clearQueuedApprovalTimersExtracted(ctx, 't1');
    });

    it('allows one open question at a time and caps questions per turn', () => {
        const { ctx, written, log } = fakeContext({ interactiveQuestions: true });
        expect(queueAgentQuestionRequest(ctx, 't1', request('a'), 0, logStream(log))).to.equal(true);
        expect(queueAgentQuestionRequest(ctx, 't1', request('b'), 1, logStream(log))).to.equal(false);
        expect(String(responseOf(written[0]).message)).to.match(/already waiting/);
        clearQueuedApprovalTimersExtracted(ctx, 't1');
        ctx.pendingQaiqControlRequests.set('t1', []);
        expect(queueAgentQuestionRequest(ctx, 't1', request('c'), 5, logStream(log))).to.equal(false);
        expect(String(responseOf(written[1]).message)).to.match(/already asked the user 5 questions/);
    });

    it('denies a malformed question with the reason', () => {
        const { ctx, written, log } = fakeContext({ interactiveQuestions: true });
        expect(queueAgentQuestionRequest(ctx, 't1', request('a', { questions: [] }), 0, logStream(log))).to.equal(false);
        expect(String(responseOf(written[0]).message)).to.match(/non-empty "questions"/);
    });

    it('never runs a question through a bare Allow, and Dismiss tells the agent to proceed', () => {
        const { ctx, written, log } = fakeContext({ interactiveQuestions: true });
        queueAgentQuestionRequest(ctx, 't1', request('a'), 0, logStream(log));
        expect(respondToApprovalPromptExtracted(ctx, 't1', 'approve', 'tool-a')).to.equal(false);
        expect(written).to.have.length(0);
        Object.assign(ctx, { clearQueuedApprovalTimer: (taskId: string, requestId: string) => clearQueuedApprovalTimerExtracted(ctx, taskId, requestId) });
        expect(respondToApprovalPromptExtracted(ctx, 't1', 'reject', 'tool-a')).to.equal(true);
        expect(responseOf(written[0]).behavior).to.equal('deny');
        expect(String(responseOf(written[0]).message)).to.match(/dismissed the question/);
        clearQueuedApprovalTimersExtracted(ctx, 't1');
    });
});
