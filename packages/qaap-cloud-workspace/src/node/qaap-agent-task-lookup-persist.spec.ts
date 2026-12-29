// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { collectSubtasksForLeader, isSubtaskOfLeader, type TeamTaskParentRef } from '../common/qaap-team-mailbox';
import type { QaapAgentTask } from '../common/qaap-agent-task';
import { QaapAgentConversationStore } from './qaap-agent-conversation-store';
import { QaapAgentTaskRunner } from './qaap-agent-task-runner';
import type { QaapAgentTaskRunnerContext } from './qaap-agent-task-runner-context';
import { persistExtracted } from './qaap-agent-task-runner-tool-pills2';

function makeTask(id: string, createdAt: number, overrides?: Partial<QaapAgentTask>): QaapAgentTask {
    return {
        id,
        cwd: '/workspace/demo',
        command: `cmd-${id}`,
        title: `Title ${id}`,
        state: 'completed',
        createdAt,
        ...overrides,
    };
}

describe('QaapAgentTaskRunner lookup, subtask collection, and coalesced persist', () => {

    it('QaapAgentConversationStore.findTaskById uses O(1) taskRunner.get without calling list()', () => {
        const runner = Object.create(QaapAgentTaskRunner.prototype) as QaapAgentTaskRunner & { tasks: Map<string, QaapAgentTask> };
        runner.tasks = new Map([
            ['t-1', makeTask('t-1', 100)],
            ['t-2', makeTask('t-2', 200)],
        ]);
        let listCalls = 0;
        runner.list = () => {
            listCalls++;
            return [...runner.tasks.values()];
        };
        const store = Object.create(QaapAgentConversationStore.prototype) as QaapAgentConversationStore & { taskRunner: QaapAgentTaskRunner };
        store.taskRunner = runner;

        expect(store.findTaskById('t-2')?.id).to.equal('t-2');
        expect(store.findTaskById('missing')).to.equal(undefined);
        expect(listCalls).to.equal(0);
    });

    it('collectSubtasksForLeader preserves direct, nested, and cyclic parentId semantics', () => {
        const tasks: TeamTaskParentRef[] = [
            { id: 'leader', state: 'running' },
            { id: 'child-1', parentId: 'leader', state: 'completed' },
            { id: 'grandchild-1', parentId: 'child-1', state: 'failed' },
            { id: 'other-leader', state: 'completed' },
            { id: 'other-child', parentId: 'other-leader', state: 'completed' },
            { id: 'cycle-a', parentId: 'cycle-b', state: 'completed' },
            { id: 'cycle-b', parentId: 'cycle-a', state: 'completed' },
        ];
        expect(collectSubtasksForLeader('leader', tasks).map(t => t.id)).to.deep.equal(['child-1', 'grandchild-1']);
        expect(isSubtaskOfLeader(tasks[2], 'leader', tasks)).to.equal(true);
        expect(isSubtaskOfLeader(tasks[5], 'leader', tasks)).to.equal(false);
    });

    it('persistExtracted coalesces bursts into compact JSON containing the latest state', async () => {
        const task = makeTask('t-live', 1000, { title: 'step-0', state: 'running' });
        const tasks = new Map<string, QaapAgentTask>([['t-live', task]]);
        const ctx = {
            tasks,
            queuedCreateRequests: new Map(),
            recoveryState: 'ready',
            persistChain: Promise.resolve(),
            storageWriteFailed: false,
            drainQueuedTasks: () => undefined,
        } as unknown as QaapAgentTaskRunnerContext;

        const promises: Promise<void>[] = [];
        for (let step = 1; step <= 6; step++) {
            tasks.set('t-live', makeTask('t-live', 1000, { title: `step-${step}`, state: 'running' }));
            promises.push(persistExtracted(ctx));
        }
        // Burst within one tick returns the exact same pending flush promise.
        expect(new Set(promises).size).to.equal(1);
        await Promise.all(promises);

        // A subsequent write after the first flush starts another flush and captures the new state.
        tasks.set('t-live', makeTask('t-live', 1000, { title: 'step-final', state: 'completed' }));
        await persistExtracted(ctx);
        const indexPath = path.join(os.homedir(), '.qaap', 'agent-tasks', 'index.json');
        const raw = fs.readFileSync(indexPath, 'utf8');
        expect(raw).to.not.include('\n  ');
        const parsed = JSON.parse(raw) as { tasks: QaapAgentTask[] };
        expect(parsed.tasks.find(t => t.id === 't-live')?.title).to.equal('step-final');
    });
});
