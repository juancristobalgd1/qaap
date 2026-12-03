// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Which turns count as "started by a person" for the user's MCP servers marked "always available". The signal is
 * `startedByPerson`, set when the authenticated endpoints create the task; `interactiveQuestions` is cleared at
 * the start of the turn for every harness and policy that cannot show questions, so it must not decide this.
 */

import { expect } from 'chai';
import type { QaapAgentTask, QaapCreateAgentTaskRequest } from '../../common/qaap-agent-task';
import { QaapAgentTaskRunner } from '../qaap-agent-task-runner';
import type { QaapAgentTaskRunnerContext } from '../qaap-agent-task-runner-context';
import { resumeExtracted, retryExtracted } from '../qaap-agent-task-runner-streaming2';
import type { QaapUserMcpAgentService } from './qaap-user-mcp-agent-service';

class TestableRunner extends QaapAgentTaskRunner {
    public agentIdForTest = 'claude';
    public override resolveAgentId(): string {
        return this.agentIdForTest;
    }
}

function createRunner(agentId: string): TestableRunner {
    const runner = Object.create(TestableRunner.prototype) as TestableRunner;
    Object.assign(runner, {
        agentIdForTest: agentId,
        tasks: new Map<string, QaapAgentTask>(),
        queuedCreateRequests: new Map(),
        processes: new Map(),
        maxConcurrentAgents: () => 4,
        ownerAtConcurrencyCap: () => false,
        resolveAgentModelForRequest: () => undefined,
        isDirectory: () => true,
        persist: async () => undefined,
        spawnProcessWhenReady: async () => undefined,
        onDidChangeTaskEmitter: { fire: () => undefined },
    });
    return runner;
}

describe('turns that count as started by a person (user MCP always-available servers)', () => {
    let attendedByTask: Map<string, boolean>;

    const withService = (runner: QaapAgentTaskRunner): QaapAgentTaskRunner => {
        attendedByTask = new Map();
        Object.assign(runner, {
            userMcpAgent: {
                release: () => undefined,
                detachedHint: () => undefined,
                prepareTurn: async (request: { taskId: string; attended: boolean }) => {
                    attendedByTask.set(request.taskId, request.attended);
                    return true;
                },
            } as unknown as QaapUserMcpAgentService,
        });
        return runner;
    };

    /**
     * What `startTaskExtracted` does to the task right before the spawn: `interactiveQuestions` is replaced by whether the
     * gate will show questions, which is false for every harness but Claude Code, and for Claude in full access or plan.
     */
    const asSpawned = (task: QaapAgentTask): QaapAgentTask => ({ ...task, interactiveQuestions: undefined });

    for (const [agentId, extra] of [
        ['codex', {}],
        ['opencode', {}],
        ['pi', {}],
        ['qaiq', {}],
        ['claude', { approvalPolicyId: 'full-access', autoApprove: true }],
        ['claude', { interactionModeId: 'plan' }],
    ] as Array<[string, Partial<QaapCreateAgentTaskRequest>]>) {
        const label = `${agentId}${extra.approvalPolicyId ? ' in full access' : extra.interactionModeId ? ' in plan mode' : ''}`;

        it(`${label}: a turn a person started is attended even though its harness cannot show questions`, async () => {
            const runner = withService(createRunner(agentId));
            const created = runner.create({ prompt: 'do it', cwd: '/repo', interactiveQuestions: true, ...extra }, 'alice');
            expect(created.startedByPerson).to.equal(true);
            const spawned = asSpawned(created);
            expect(spawned.interactiveQuestions, 'the question flag is gone at spawn').to.equal(undefined);
            expect(spawned.startedByPerson, 'the record of who started it is not').to.equal(true);
            await runner.prepareUserMcpTurn(spawned);
            expect(attendedByTask.get(created.id)).to.equal(true);
        });

        it(`${label}: an automatic turn (auto-continue, routine, review) is not attended`, async () => {
            const runner = withService(createRunner(agentId));
            const created = runner.create({ prompt: 'continue', cwd: '/repo', ...extra }, 'alice');
            expect(created.startedByPerson).to.equal(undefined);
            await runner.prepareUserMcpTurn(asSpawned(created));
            expect(attendedByTask.get(created.id)).to.equal(false);
        });
    }

    it('a delegated child never gets the user tools, even when its parent turn was started by a person', async () => {
        const runner = withService(createRunner('codex'));
        const child = runner.create({ prompt: 'sub', cwd: '/repo', interactiveQuestions: true, delegationRole: 'child' }, 'alice');
        await runner.prepareUserMcpTurn(asSpawned(child));
        expect(attendedByTask.has(child.id)).to.equal(false);
    });

    describe('retry and resume keep it', () => {
        const failed = (extra: Partial<QaapAgentTask>): QaapAgentTask =>
            ({ id: 'old', title: 't', command: 'do it', cwd: '/repo', state: 'interrupted', createdAt: 0, agentId: 'codex', ownerLogin: 'alice', ...extra }) as QaapAgentTask;
        const context = (task: QaapAgentTask): { ctx: QaapAgentTaskRunnerContext; requests: QaapCreateAgentTaskRequest[] } => {
            const requests: QaapCreateAgentTaskRequest[] = [];
            const ctx = {
                tasks: new Map([[task.id, task]]),
                resolveTaskAgentId: () => 'codex',
                resumingTaskIds: new Map<string, string>(),
                create: (request: QaapCreateAgentTaskRequest) => {
                    requests.push(request);
                    return { ...task, id: 'new' };
                },
            } as unknown as QaapAgentTaskRunnerContext;
            return { ctx, requests };
        };

        it('rebuilds the request of a person\'s turn as one, although the spawned task lost its question flag', () => {
            const task = failed({ startedByPerson: true, interactiveQuestions: undefined });
            const retry = context(task);
            retryExtracted(retry.ctx, 'old');
            expect(retry.requests[0].interactiveQuestions).to.equal(true);
            const resume = context(task);
            resumeExtracted(resume.ctx, 'old');
            expect(resume.requests[0].interactiveQuestions).to.equal(true);
        });

        it('does not turn an automatic turn into a person\'s', () => {
            const task = failed({});
            const retry = context(task);
            retryExtracted(retry.ctx, 'old');
            expect(retry.requests[0].interactiveQuestions).to.equal(undefined);
            const resume = context(task);
            resumeExtracted(resume.ctx, 'old');
            expect(resume.requests[0].interactiveQuestions).to.equal(undefined);
        });
    });
});
