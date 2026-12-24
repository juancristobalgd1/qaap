// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { resolveRoutineAutoApprove } from '../common/qaap-agent-auto-approve';
import { isUiHiddenVpsAgent } from '@theia/qaap-shared-core/lib/common/qaap-builtin-agents';
import { isQaapAgentTaskFinished, type QaapAgentTaskEvent } from '../common/qaap-agent-task';
import {
    normalizeRoutineRunMode,
    type QaapWorkHubRoutine,
} from '@theia/qaap-shared-core/lib/common/qaap-work-hub-routine';
import { QaapAgentConversationStore } from './qaap-agent-conversation-store';
import { QaapAgentTaskRunner } from './qaap-agent-task-runner';
import { QaapWorkHubRoutineStore } from './qaap-work-hub-routine-store';

@injectable()
export class QaapWorkHubRoutineRunner {

    @inject(QaapWorkHubRoutineStore)
    protected readonly store: QaapWorkHubRoutineStore;

    @inject(QaapAgentTaskRunner)
    protected readonly taskRunner: QaapAgentTaskRunner;

    @inject(QaapAgentConversationStore)
    protected readonly conversationStore: QaapAgentConversationStore;

    /** routine id → task id while we wait for completion */
    protected readonly taskToRoutine = new Map<string, string>();

    @postConstruct()
    protected init(): void {
        this.taskRunner.onDidChangeTask(event => this.onTaskChanged(event));
    }

    runNow(id: string): QaapWorkHubRoutine {
        const routine = this.store.get(id);
        if (!routine) {
            throw new Error('Routine not found.');
        }
        if (routine.lastRunState === 'running' && routine.lastRunTaskId) {
            const existing = this.taskRunner.listForCwd(routine.cwd)
                .find(task => task.id === routine.lastRunTaskId);
            if (existing && !isQaapAgentTaskFinished(existing.state)) {
                return routine;
            }
        }
        try {
            if (normalizeRoutineRunMode(routine.runMode) === 'continue') {
                return this.runViaConversation(routine);
            }
            return this.runViaTask(routine);
        } catch (error) {
            // A routine that did not start has no process behind it: it must not stay 'running'.
            this.store.markRunFinished(id, 'failed');
            throw error;
        }
    }

    /** The routine's harness; a stored retired or hidden pick (e.g. an old `qaiq` seed) runs on the owner's default. */
    protected routineAgent(routine: QaapWorkHubRoutine): string {
        const stored = routine.agent?.trim();
        if (stored && !isUiHiddenVpsAgent(stored)) {
            return stored;
        }
        return this.taskRunner.defaultAgent(routine.ownerLogin);
    }

    /** The picked model, only while the routine still runs on the harness it was picked for. */
    protected routineModel(routine: QaapWorkHubRoutine): { agentModel?: QaapWorkHubRoutine['agentModel'] } {
        const stored = routine.agent?.trim();
        if (!routine.agentModel || !stored || stored !== this.routineAgent(routine)) {
            return {};
        }
        return { agentModel: routine.agentModel };
    }

    protected runViaTask(routine: QaapWorkHubRoutine): QaapWorkHubRoutine {
        const task = this.taskRunner.create({
            cwd: routine.cwd,
            prompt: routine.prompt,
            agent: this.routineAgent(routine),
            ...this.routineModel(routine),
            title: routine.title,
            autoApprove: resolveRoutineAutoApprove(routine.autoApprove),
        }, routine.ownerLogin);
        this.taskToRoutine.set(task.id, routine.id);
        this.taskRunner.automationTaskIds?.add(task.id);
        const updated = this.store.markRunStarted(routine.id, task.id);
        return updated ?? routine;
    }

    protected runViaConversation(routine: QaapWorkHubRoutine): QaapWorkHubRoutine {
        const agent = this.routineAgent(routine);
        let conversationId: string | undefined;
        let taskId: string | undefined;

        if (routine.lastRunConversationId) {
            const existing = this.conversationStore.get(routine.lastRunConversationId);
            if (existing
                && existing.cwd === routine.cwd
                && existing.status !== 'streaming') {
                const routineAutoApprove = routine.autoApprove === false ? false : true;
                const conv = this.conversationStore.postUserMessage(
                    existing.id,
                    routine.prompt,
                    agent,
                    this.routineModel(routine).agentModel,
                    routineAutoApprove,
                );
                conversationId = conv.id;
                taskId = [...conv.messages].reverse().find(m => m.role === 'user' && m.taskId)?.taskId;
            }
        }

        if (!conversationId || !taskId) {
            const conv = this.conversationStore.create({
                cwd: routine.cwd,
                agent,
                ...this.routineModel(routine),
                title: routine.title,
                message: routine.prompt,
                ...(routine.autoApprove === false ? { autoApprove: false } : {}),
            }, routine.ownerLogin);
            conversationId = conv.id;
            taskId = conv.messages.find(m => m.role === 'user' && m.taskId)?.taskId;
        }

        if (!taskId) {
            throw new Error('Failed to start routine conversation turn.');
        }
        this.taskToRoutine.set(taskId, routine.id);
        this.taskRunner.automationTaskIds?.add(taskId);
        const updated = this.store.markRunStarted(routine.id, taskId, conversationId);
        return updated ?? routine;
    }

    protected onTaskChanged(event: QaapAgentTaskEvent): void {
        const routineId = this.taskToRoutine.get(event.task.id);
        if (!routineId) {
            return;
        }
        if (!isQaapAgentTaskFinished(event.task.state)) {
            return;
        }
        this.taskToRoutine.delete(event.task.id);
        const state = event.task.state === 'completed' ? 'completed' : 'failed';
        this.store.markRunFinished(routineId, state);
    }
}
