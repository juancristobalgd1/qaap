// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { QaapWorkHubRoutine } from '@theia/qaap-shared-core/lib/common/qaap-work-hub-routine';
import { QaapWorkHubRoutineRunner } from './qaap-work-hub-routine-runner';

const ROUTINE: QaapWorkHubRoutine = {
    id: 'routine-1',
    ownerLogin: 'alice',
    title: 'Nightly checks',
    prompt: 'Run the checks',
    cwd: '/repo',
    agent: 'qaiq',
    trigger: 'interval',
    intervalHours: 24,
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
};

describe('QaapWorkHubRoutineRunner ownership', () => {
    it('propagates the routine owner to a fresh background task', () => {
        let ownerLogin: string | undefined;
        const runner = Object.create(QaapWorkHubRoutineRunner.prototype) as QaapWorkHubRoutineRunner;
        Object.assign(runner, {
            taskToRoutine: new Map(),
            store: {
                get: () => ROUTINE,
                markRunStarted: () => ROUTINE,
            },
            taskRunner: {
                defaultAgent: () => 'qaiq',
                create: (_request: unknown, owner: string | undefined) => {
                    ownerLogin = owner;
                    return { id: 'task-1' };
                },
            },
        });

        runner.runNow(ROUTINE.id);
        expect(ownerLogin).to.equal('alice');
    });

    it('propagates the routine owner when a new continuation conversation is needed', () => {
        let ownerLogin: string | undefined;
        const routine = { ...ROUTINE, runMode: 'continue' as const };
        const runner = Object.create(QaapWorkHubRoutineRunner.prototype) as QaapWorkHubRoutineRunner;
        Object.assign(runner, {
            taskToRoutine: new Map(),
            store: {
                get: () => routine,
                markRunStarted: () => routine,
            },
            taskRunner: { defaultAgent: () => 'qaiq' },
            conversationStore: {
                create: (_request: unknown, owner: string | undefined) => {
                    ownerLogin = owner;
                    return {
                        id: 'conversation-1',
                        messages: [{ role: 'user', taskId: 'task-1' }],
                    };
                },
            },
        });

        runner.runNow(routine.id);
        expect(ownerLogin).to.equal('alice');
    });

    it('resolves the default agent for the routine owner when the routine has no agent', () => {
        const defaultAgentOwners: Array<string | undefined> = [];
        let createdAgent: string | undefined;
        const routine = { ...ROUTINE, agent: undefined };
        const runner = Object.create(QaapWorkHubRoutineRunner.prototype) as QaapWorkHubRoutineRunner;
        Object.assign(runner, {
            taskToRoutine: new Map(),
            store: {
                get: () => routine,
                markRunStarted: () => routine,
            },
            taskRunner: {
                defaultAgent: (owner?: string) => {
                    defaultAgentOwners.push(owner);
                    return 'opencode';
                },
                create: (request: { agent?: string }) => {
                    createdAgent = request.agent;
                    return { id: 'task-1' };
                },
            },
        });

        runner.runNow(routine.id);
        expect(defaultAgentOwners).to.deep.equal(['alice']);
        expect(createdAgent).to.equal('opencode');
    });

    it('resolves the default agent for the routine owner in continuation mode', () => {
        const defaultAgentOwners: Array<string | undefined> = [];
        let createdAgent: string | undefined;
        const routine = { ...ROUTINE, agent: undefined, runMode: 'continue' as const };
        const runner = Object.create(QaapWorkHubRoutineRunner.prototype) as QaapWorkHubRoutineRunner;
        Object.assign(runner, {
            taskToRoutine: new Map(),
            store: {
                get: () => routine,
                markRunStarted: () => routine,
            },
            taskRunner: {
                defaultAgent: (owner?: string) => {
                    defaultAgentOwners.push(owner);
                    return 'opencode';
                },
            },
            conversationStore: {
                create: (request: { agent?: string }) => {
                    createdAgent = request.agent;
                    return {
                        id: 'conversation-1',
                        messages: [{ role: 'user', taskId: 'task-1' }],
                    };
                },
            },
        });

        runner.runNow(routine.id);
        expect(defaultAgentOwners).to.deep.equal(['alice']);
        expect(createdAgent).to.equal('opencode');
    });

    it('marks the routine failed when it cannot start, so it never stays running', () => {
        const marked: Array<{ id: string; state: string }> = [];
        const runner = Object.create(QaapWorkHubRoutineRunner.prototype) as QaapWorkHubRoutineRunner;
        Object.assign(runner, {
            taskToRoutine: new Map(),
            store: {
                get: () => ROUTINE,
                markRunStarted: () => ROUTINE,
                markRunFinished: (id: string, state: string) => marked.push({ id, state }),
            },
            taskRunner: {
                defaultAgent: () => 'qaiq',
                create: () => {
                    throw new Error('no harness available');
                },
            },
        });

        expect(() => runner.runNow(ROUTINE.id)).to.throw('no harness available');
        expect(marked).to.deep.equal([{ id: ROUTINE.id, state: 'failed' }]);
    });

    it('runs on the picked model while the routine keeps the harness it was picked for', () => {
        const model = { provider: 'anthropic' as const, vendor: 'anthropic', modelId: 'claude-opus' };
        const requests: Array<Record<string, unknown>> = [];
        const run = (routine: QaapWorkHubRoutine): void => {
            const runner = Object.create(QaapWorkHubRoutineRunner.prototype) as QaapWorkHubRoutineRunner;
            Object.assign(runner, {
                taskToRoutine: new Map(),
                store: { get: () => routine, markRunStarted: () => routine },
                taskRunner: {
                    defaultAgent: () => 'codex',
                    create: (request: Record<string, unknown>) => {
                        requests.push(request);
                        return { id: 'task-1' };
                    },
                },
            });
            runner.runNow(routine.id);
        };
        run({ ...ROUTINE, agent: 'claude', agentModel: model });
        // A retired harness falls back to the owner's default: the model picked for it does not apply there.
        run({ ...ROUTINE, agent: 'qaiq', agentModel: model });
        expect(requests.map(request => [request.agent, request.agentModel])).to.deep.equal([['claude', model], ['codex', undefined]]);
    });
});
