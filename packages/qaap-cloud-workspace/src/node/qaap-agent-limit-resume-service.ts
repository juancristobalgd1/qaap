// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable, optional } from '@theia/core/shared/inversify';
import type { BackendApplicationContribution } from '@theia/core/lib/node';
import { QaapBackgroundWorkGate } from '@theia/qaap-shared-core/lib/node/qaap-background-work-gate';
import {
    activeQaapLimitResume, isQaapContinueAfterLimitOn, QAAP_CONTINUE_AFTER_LIMIT_PREF, QAAP_LIMIT_RESUME_AUTO_MAX_MS, resolveQaapLimitResumeAt,
} from '@theia/qaap-shared-core/lib/common/qaap-limit-resume';
import { isGoalLoopStateActive } from '../common/qaap-agent-goal-loop';
import { isQaapPlanCommand } from '@theia/qaap-shared-core/lib/common/qaap-plan-command';
import type { QaapAgentConversation } from '../common/qaap-agent-conversation';
import { QaapAgentConversationStore } from './qaap-agent-conversation-store';
import { conversationHeads } from './qaap-tracked-conversation-map';

const TICK_MS = 60_000;
/** A provider can still refuse in the very minute its limit resets. */
const GRACE_MS = 60_000;
/** Automatic continuations in a row without the person: enough for a night of five-hour windows. */
const MAX_AUTO_ATTEMPTS = 3;
/** Model-facing, so not localized. */
const CONTINUE_PROMPT = 'Continue where you left off. A usage limit ended your previous turn; the changes you already made are still in the project.';

/**
 * Continues a turn that a usage limit ended, when the limit resets. Nothing runs while waiting: the time is stored in the
 * conversation, and a workspace that went to sleep is woken by the control plane ({@link nextWorkAt}, `QaapTenantContainerReaper`).
 */
@injectable()
export class QaapAgentLimitResumeService implements BackendApplicationContribution {

    @inject(QaapAgentConversationStore)
    protected readonly store: QaapAgentConversationStore;

    @inject(QaapBackgroundWorkGate) @optional()
    protected readonly workGate: QaapBackgroundWorkGate | undefined;

    protected timer: NodeJS.Timeout | undefined;
    protected settles: { dispose(): void } | undefined;
    protected ticking = false;

    onStart(): void {
        this.settles = this.store.onDidSettleTurn(settlement => {
            if (settlement.outcome === 'failed') {
                this.scheduleAutomatically(settlement.conversationId);
            }
        });
        this.timer = setInterval(() => { void this.tick(); }, TICK_MS);
        this.timer.unref?.();
    }

    onStop(): void {
        this.settles?.dispose();
        if (this.timer) {
            clearInterval(this.timer);
        }
    }

    /** The person's choice in the conversation: wait for the reset, however far, or do not. Throws when there is no reset to wait for. */
    setByPerson(conversationId: string, enabled: boolean, now = Date.now()): QaapAgentConversation | undefined {
        const conv = this.store.get(conversationId);
        if (!conv) {
            return undefined;
        }
        if (!enabled) {
            return this.store.setLimitResume(conversationId, undefined);
        }
        const next = resolveQaapLimitResumeAt(conv, now);
        if (!next) {
            throw new Error('This task is not waiting for a usage limit.');
        }
        return this.store.setLimitResume(conversationId, { ...next, attempt: 1, byPerson: true });
    }

    /** When this process next has something to continue, for whoever decides to put it to sleep. */
    nextWorkAt(): number | undefined {
        let next: number | undefined;
        for (const conv of conversationHeads(this.store.conversations)) {
            const resume = conv.limitResume;
            if (resume && resume.firedAt === undefined && conv.status === 'failed' && (next === undefined || resume.at < next)) {
                next = resume.at;
            }
        }
        return next === undefined ? undefined : next + GRACE_MS;
    }

    /** One round. Exposed for tests. */
    async tick(now = Date.now()): Promise<void> {
        // A deploy drain or a shutdown starts nothing; what is due now is still due after the restart.
        if (this.ticking || this.workGate?.shouldStartNewWork() === false) {
            return;
        }
        this.ticking = true;
        try {
            const due = [...conversationHeads(this.store.conversations)]
                .filter(conv => conv.limitResume && conv.limitResume.firedAt === undefined && conv.limitResume.at + GRACE_MS <= now)
                .map(conv => conv.id);
            for (const id of due) {
                await this.resume(id, now);
            }
        } finally {
            this.ticking = false;
        }
    }

    protected scheduleAutomatically(conversationId: string, now = Date.now()): void {
        const conv = this.store.get(conversationId);
        const next = conv && resolveQaapLimitResumeAt(conv, now);
        // Helpers belong to the agent that started them, and a goal or a plan has its own runner.
        if (!conv || !next || next.at - now > QAAP_LIMIT_RESUME_AUTO_MAX_MS || conv.delegation || isGoalLoopStateActive(conv.goalLoop) || conv.taskPlan || conv.taskPlanSubtaskId
            || !this.ownerAllows(conv.ownerLogin)) {
            return;
        }
        const previous = conv.limitResume;
        // In a row: the turn that failed now is the one continued last time. A message of the person starts the count again.
        const attempt = previous?.firedAt !== undefined && previous.messageId === next.messageId ? previous.attempt + 1 : 1;
        if (attempt <= MAX_AUTO_ATTEMPTS) {
            this.store.setLimitResume(conversationId, { ...next, attempt });
        }
    }

    protected async resume(conversationId: string, now: number): Promise<void> {
        const conv = this.store.get(conversationId);
        const resume = conv && activeQaapLimitResume(conv);
        if (!conv || !resume || (!resume.byPerson && !this.ownerAllows(conv.ownerLogin))) {
            // The person went on with something else, or switched the automatic waits off meanwhile: the wait is over.
            this.store.setLimitResume(conversationId, undefined);
            return;
        }
        // Before the turn starts, so a crash in between never runs it twice.
        this.store.setLimitResume(conversationId, { ...resume, firedAt: now });
        const failed = conv.messages.find(message => message.id === resume.messageId)!;
        try {
            // A plan is asked for again: "continue" would be a normal message, which leaves Plan mode and may change files.
            if (!isQaapPlanCommand(failed.content) && conv.messages.at(-1)?.segments?.some(segment => segment.type === 'tool')) {
                this.store.postUserMessage(conversationId, CONTINUE_PROMPT, failed.turnAgentId, failed.turnAgentModel, undefined, undefined, undefined, undefined, undefined,
                    { ignoreMentionRouting: true });
            } else {
                await this.store.retry(conversationId);
            }
            const continued = [...this.store.get(conversationId)?.messages ?? []].reverse().find(message => message.role === 'user');
            if (continued) {
                this.store.setLimitResume(conversationId, { ...resume, firedAt: now, messageId: continued.id });
            }
            console.info(`[qaap-limit-resume] continued conversation ${conversationId} after its usage limit reset`);
        } catch (error) {
            // The task moved to another device, or its folder is gone: the failed turn stays as it is.
            console.warn(`[qaap-limit-resume] could not continue conversation ${conversationId}:`, error instanceof Error ? error.message : String(error));
        }
    }

    protected ownerAllows(ownerLogin: string | undefined): boolean {
        try {
            return isQaapContinueAfterLimitOn(this.store.taskRunner.preferenceReaderForOwner(ownerLogin)(QAAP_CONTINUE_AFTER_LIMIT_PREF));
        } catch {
            return true;
        }
    }
}
