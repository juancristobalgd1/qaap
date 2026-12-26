// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { randomBytes } from 'crypto';
import { injectable } from '@theia/core/shared/inversify';
import type { QaapQaiqPendingControlRequest } from '../common/qaap-qaiq-stdio-approvals';
import {
    QAAP_AGENT_QUESTION_DISMISSED_MESSAGE,
    QAAP_AGENT_QUESTION_MAX_PER_TURN,
    QAAP_AGENT_QUESTION_TOOL_NAME,
    agentQuestionTimeoutMessage,
    buildAgentQuestionUpdatedInput,
    parseAgentQuestionInput,
    type QaapAgentQuestionAnswer,
} from '../common/qaap-agent-question';

/**
 * `approve-conversation`: approve this call AND remember the approval for the rest of the conversation. Only an ask
 * raised with `conversationScope` can settle with it; the caller that raised the ask is who remembers it.
 */
export type QaapToolGateAskOutcome = 'approve' | 'approve-conversation' | 'reject' | 'ttl' | 'cancelled';

/** What a user can answer a card with. */
export type QaapToolGateAskAction = 'approve' | 'approve-conversation' | 'reject';

export interface QaapToolGateAskOptions {
    /** The ask can be approved "for this conversation" (its caller keeps that grant). */
    readonly conversationScope?: boolean;
}

/** Outcome of {@link QaapToolGateAskBroker.askQuestion}: validated answers, or why the question was not answered. */
export type QaapToolGateQuestionOutcome =
    | {
        readonly ok: true;
        readonly answers: Record<string, string | string[]>;
    }
    | {
        readonly ok: false;
        readonly reason: 'invalid' | 'already-pending' | 'limit-reached' | 'dismissed' | 'ttl' | 'cancelled';
        readonly message: string;
    };

/** Result of submitting the user's choices to a pending broker question card. */
export type QaapToolGateQuestionAnswerResult =
    | { readonly ok: true }
    | { readonly ok: false; readonly expired?: boolean; readonly error: string };

interface PendingAsk {
    readonly request: QaapQaiqPendingControlRequest;
    readonly conversationScope: boolean;
    readonly settle: (outcome: QaapToolGateAskOutcome) => void;
    /** Present only for `askQuestion` entries: validates answers against the stored input and settles the waiter. */
    readonly settleQuestion?: (outcome: QaapToolGateQuestionOutcome) => void;
}

/**
 * Pending "ask" decisions raised by harness adapters over the tool gate and interactive MCP questions
 * (`ask_user_question`). They are surfaced as the same approval/question cards as QAIQ's control requests
 * (the approval store lists {@link list}, approves/dismisses through {@link respond}, and submits question
 * answers through {@link answerQuestion}); only an authenticated response, a TTL or a cancel settles one.
 */
@injectable()
export class QaapToolGateAskBroker {

    protected readonly pending = new Map<string, PendingAsk[]>();
    /** Questions shown to the user per task (capped by QAAP_AGENT_QUESTION_MAX_PER_TURN). */
    protected readonly questionsAskedByTask = new Map<string, number>();

    /**
     * Wait for a human answer. Resolves `ttl` after `ttlMs` (timeout means deny) and `cancelled` when
     * `signal` aborts or the task is cancelled.
     */
    ask(taskId: string, request: QaapQaiqPendingControlRequest, ttlMs: number, signal?: AbortSignal, options: QaapToolGateAskOptions = {}): Promise<QaapToolGateAskOutcome> {
        return new Promise<QaapToolGateAskOutcome>(resolve => {
            let done = false;
            let timer: NodeJS.Timeout | undefined;
            const entry: PendingAsk = { request, conversationScope: options.conversationScope === true, settle: outcome => finish(outcome) };
            const finish = (outcome: QaapToolGateAskOutcome): void => {
                if (done) {
                    return;
                }
                done = true;
                if (timer) {
                    clearTimeout(timer);
                }
                signal?.removeEventListener('abort', onAbort);
                const list = this.pending.get(taskId);
                if (list) {
                    const index = list.indexOf(entry);
                    if (index >= 0) {
                        list.splice(index, 1);
                    }
                    if (!list.length) {
                        this.pending.delete(taskId);
                    }
                }
                resolve(outcome);
            };
            const onAbort = (): void => finish('cancelled');
            if (signal?.aborted) {
                resolve('cancelled');
                return;
            }
            signal?.addEventListener('abort', onAbort, { once: true });
            timer = setTimeout(() => finish('ttl'), ttlMs);
            timer.unref?.();
            const list = this.pending.get(taskId) ?? [];
            list.push(entry);
            this.pending.set(taskId, list);
        });
    }

    /**
     * Park an interactive multiple-choice question for a running task (one open question at a time, capped by
     * {@link QAAP_AGENT_QUESTION_MAX_PER_TURN}) and wait until the user submits validated answers, dismisses the card,
     * the TTL elapses, or the request/task is cancelled.
     */
    askQuestion(
        taskId: string,
        toolInput: Record<string, unknown> | undefined,
        ttlMs: number,
        signal?: AbortSignal,
    ): Promise<QaapToolGateQuestionOutcome> {
        const parsed = parseAgentQuestionInput(toolInput);
        if (!parsed.ok) {
            return Promise.resolve({ ok: false, reason: 'invalid', message: parsed.reason });
        }
        const existing = this.pending.get(taskId) ?? [];
        if (existing.some(entry => entry.request.toolName === QAAP_AGENT_QUESTION_TOOL_NAME)) {
            return Promise.resolve({
                ok: false,
                reason: 'already-pending',
                message: 'A question is already waiting for the user to answer; wait for it instead of asking another.',
            });
        }
        const asked = this.questionsAskedByTask.get(taskId) ?? 0;
        if (asked >= QAAP_AGENT_QUESTION_MAX_PER_TURN) {
            return Promise.resolve({
                ok: false,
                reason: 'limit-reached',
                message: `You have already asked the user ${QAAP_AGENT_QUESTION_MAX_PER_TURN} questions in this turn; `
                    + 'proceed with your best judgment and state any assumptions.',
            });
        }
        if (signal?.aborted) {
            return Promise.resolve({ ok: false, reason: 'cancelled', message: QAAP_AGENT_QUESTION_DISMISSED_MESSAGE });
        }
        this.questionsAskedByTask.set(taskId, asked + 1);
        const id = `q-${randomBytes(12).toString('hex')}`;
        const request: QaapQaiqPendingControlRequest = {
            requestId: id,
            toolUseId: id,
            toolName: QAAP_AGENT_QUESTION_TOOL_NAME,
            toolInput,
        };
        return new Promise<QaapToolGateQuestionOutcome>(resolve => {
            let done = false;
            let timer: NodeJS.Timeout | undefined;
            const finish = (outcome: QaapToolGateQuestionOutcome): void => {
                if (done) {
                    return;
                }
                done = true;
                if (timer) {
                    clearTimeout(timer);
                }
                signal?.removeEventListener('abort', onAbort);
                const list = this.pending.get(taskId);
                if (list) {
                    const index = list.indexOf(entry);
                    if (index >= 0) {
                        list.splice(index, 1);
                    }
                    if (!list.length) {
                        this.pending.delete(taskId);
                    }
                }
                resolve(outcome);
            };
            const entry: PendingAsk = {
                request,
                conversationScope: false,
                settle: outcome => {
                    if (outcome === 'ttl') {
                        finish({ ok: false, reason: 'ttl', message: agentQuestionTimeoutMessage(ttlMs) });
                    } else if (outcome === 'cancelled') {
                        finish({ ok: false, reason: 'cancelled', message: QAAP_AGENT_QUESTION_DISMISSED_MESSAGE });
                    } else {
                        finish({ ok: false, reason: 'dismissed', message: QAAP_AGENT_QUESTION_DISMISSED_MESSAGE });
                    }
                },
                settleQuestion: finish,
            };
            const onAbort = (): void => finish({ ok: false, reason: 'cancelled', message: QAAP_AGENT_QUESTION_DISMISSED_MESSAGE });
            signal?.addEventListener('abort', onAbort, { once: true });
            timer = setTimeout(() => finish({ ok: false, reason: 'ttl', message: agentQuestionTimeoutMessage(ttlMs) }), ttlMs);
            timer.unref?.();
            const list = this.pending.get(taskId) ?? [];
            list.push(entry);
            this.pending.set(taskId, list);
        });
    }

    list(taskId: string): readonly QaapQaiqPendingControlRequest[] {
        return (this.pending.get(taskId) ?? []).map(entry => entry.request);
    }

    count(taskId: string): number {
        return this.pending.get(taskId)?.length ?? 0;
    }

    /** True when a pending interactive question matching `toolUseId` is parked in this broker for `taskId`. */
    hasPendingQuestion(taskId: string, toolUseId: string | undefined): boolean {
        const entry = this.find(taskId, toolUseId);
        return entry?.request.toolName === QAAP_AGENT_QUESTION_TOOL_NAME && typeof entry.settleQuestion === 'function';
    }

    /** Whether the pending ask with this tool-use id (or request id) can be approved for the conversation. */
    allowsConversationScope(taskId: string, toolUseId: string | undefined): boolean {
        return this.find(taskId, toolUseId)?.conversationScope === true;
    }

    /**
     * Answer the ask with this tool-use id (or request id). Returns false when none is pending, when the answer
     * is `approve-conversation` and the ask was not raised with a conversation scope, or when a bare approve is
     * attempted on a pending question card (questions must go through {@link answerQuestion}).
     */
    respond(taskId: string, action: QaapToolGateAskAction, toolUseId: string | undefined): boolean {
        const entry = this.find(taskId, toolUseId);
        if (!entry || (action === 'approve-conversation' && !entry.conversationScope)) {
            return false;
        }
        if (entry.request.toolName === QAAP_AGENT_QUESTION_TOOL_NAME && action !== 'reject') {
            return false;
        }
        entry.settle(action);
        return true;
    }

    /**
     * Validate the user's choices against the server-stored question input and settle a pending question card.
     * Invalid answers leave the question pending so the user can correct them.
     */
    answerQuestion(
        taskId: string,
        toolUseId: string | undefined,
        answers: readonly QaapAgentQuestionAnswer[] | undefined,
    ): QaapToolGateQuestionAnswerResult {
        const entry = this.find(taskId, toolUseId);
        if (!entry || entry.request.toolName !== QAAP_AGENT_QUESTION_TOOL_NAME || !entry.settleQuestion) {
            return { ok: false, expired: true, error: 'This question is no longer waiting for an answer.' };
        }
        const built = buildAgentQuestionUpdatedInput(entry.request.toolInput, answers);
        if (!built.ok) {
            return { ok: false, error: built.reason };
        }
        entry.settleQuestion({
            ok: true,
            answers: built.updatedInput.answers as Record<string, string | string[]>,
        });
        return { ok: true };
    }

    protected find(taskId: string, toolUseId: string | undefined): PendingAsk | undefined {
        return (this.pending.get(taskId) ?? []).find(candidate =>
            toolUseId !== undefined && (candidate.request.toolUseId === toolUseId || candidate.request.requestId === toolUseId));
    }

    /** Deny everything still waiting for a task (task ended or was cancelled). */
    cancelTask(taskId: string): void {
        this.questionsAskedByTask.delete(taskId);
        for (const entry of [...(this.pending.get(taskId) ?? [])]) {
            entry.settle('cancelled');
        }
    }
}
