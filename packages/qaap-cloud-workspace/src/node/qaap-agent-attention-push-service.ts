// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import type { BackendApplicationContribution } from '@theia/core/lib/node';
import { inject, injectable, optional } from '@theia/core/shared/inversify';
import { QAAP_AGENT_QUESTION_TOOL_NAME } from '../common/qaap-agent-question';
import type { QaapAgentTask } from '../common/qaap-agent-task';
import { QaapAgentSecretService } from './qaap-agent-secret-service';
import { QaapAgentTaskRunner } from './qaap-agent-task-runner';
import { QaapToolGateAskBroker } from './qaap-tool-gate-ask-broker';
import { QaapWebPushService } from './qaap-web-push-service';

const CHECK_INTERVAL_MS = 5_000;

/**
 * Tells the user that an agent stopped to wait for them: a question, a permission or a private value. The open page
 * cannot do it with the phone locked, and the turn gives up after a while.
 *
 * It looks at what is waiting instead of hooking every place that can start to wait, and speaks only about what is
 * still waiting at the next look: somebody answering on screen gets no notification.
 */
@injectable()
export class QaapAgentAttentionPushService implements BackendApplicationContribution {

    @inject(QaapAgentTaskRunner)
    protected readonly tasks: QaapAgentTaskRunner;

    @inject(QaapWebPushService)
    protected readonly push: QaapWebPushService;

    @inject(QaapToolGateAskBroker) @optional()
    protected readonly asks: QaapToolGateAskBroker | undefined;

    @inject(QaapAgentSecretService) @optional()
    protected readonly secrets: QaapAgentSecretService | undefined;

    protected timer: NodeJS.Timeout | undefined;
    /** Waiting requests by id: `false` when first seen, `true` once notified. */
    protected waiting = new Map<string, boolean>();

    onStart(): void {
        this.timer = setInterval(() => {
            try {
                this.check();
            } catch (error) {
                console.warn('[qaap-attention-push] could not look for waiting agents:', error instanceof Error ? error.message : String(error));
            }
        }, CHECK_INTERVAL_MS);
        this.timer.unref?.();
    }

    onStop(): void {
        clearInterval(this.timer);
        this.timer = undefined;
    }

    check(): void {
        const next = new Map<string, boolean>();
        for (const task of this.tasks.list()) {
            if (task.state !== 'running') {
                continue;
            }
            for (const request of this.requestsOf(task.id)) {
                const id = `${task.id}:${request.id}`;
                const seen = this.waiting.get(id);
                if (seen === false) {
                    this.notify(task, request.question);
                }
                next.set(id, seen !== undefined);
            }
        }
        this.waiting = next;
    }

    protected requestsOf(taskId: string): Array<{ readonly id: string; readonly question: boolean }> {
        return [
            ...[...this.tasks.listPendingQaiqControlRequests(taskId), ...this.asks?.list(taskId) ?? []]
                .map(request => ({ id: request.requestId, question: request.toolName === QAAP_AGENT_QUESTION_TOOL_NAME })),
            ...(this.secrets?.listPending(taskId) ?? []).map(request => ({ id: request.id, question: true })),
        ];
    }

    protected notify(task: QaapAgentTask, question: boolean): void {
        const conversationId = this.tasks.conversationIdForTask?.(task.id);
        this.push.notify({
            title: question
                ? nls.localize('theia/qaap/attentionPush/questionTitle', 'An agent has a question for you')
                : nls.localize('theia/qaap/attentionPush/permissionTitle', 'An agent needs your permission'),
            // The task's own title: what it asks can hold code, paths or data that a locked screen would show.
            body: nls.localize('theia/qaap/attentionPush/body', '{0} is waiting for you.', task.title.length > 80 ? `${task.title.slice(0, 77)}…` : task.title),
            // The same tag as the open page's notification, so both show as one.
            tag: 'qaap-agent-confirm',
            kind: 'attention',
            route: 'conversation',
            conversationId,
            cwd: task.cwd,
            ...(task.ownerLogin ? { userLogin: task.ownerLogin } : {}),
        }).catch(error => console.warn('[qaap-attention-push] push failed:', error instanceof Error ? error.message : String(error)));
    }
}
