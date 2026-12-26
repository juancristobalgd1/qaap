// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable, optional } from '@theia/core/shared/inversify';
import {
    QaapGithubAuthGuard,
    type QaapGithubAuthContext,
} from '@theia/qaap-shared-core/lib/node/qaap-github-auth-guard';
import {
    type QaapAgentApprovalActionResponse,
    type QaapAgentApprovalRequest,
    buildControlRequestApproval,
    buildSecretRequestApproval,
    extractPendingPromptApproval,
    extractPendingToolApprovals,
} from '../common/qaap-agent-approval';
import { QAAP_SECRET_ERROR_MESSAGES } from '@theia/qaap-shared-core/lib/common/qaap-agent-secret-protocol';
import { QaapAgentConversationStore } from './qaap-agent-conversation-store';
import { QaapAgentTaskRunner } from './qaap-agent-task-runner';
import { QaapAgentSecretService } from './qaap-agent-secret-service';
import { QaapToolGateAskBroker, type QaapToolGateAskAction } from './qaap-tool-gate-ask-broker';
import type { QaapAgentConversationSummary } from '../common/qaap-agent-conversation';
import type { QaapAgentQuestionAnswer } from '../common/qaap-agent-question';

interface ParsedApprovalId {
    readonly conversationId: string;
    readonly kind: 'tool' | 'prompt' | 'secret';
    readonly taskId?: string;
    readonly toolUseId?: string;
    /** `kind: 'secret'` only: the pending secret request's id. */
    readonly secretId?: string;
}

/** The task and owner a secret card answer is checked against; a failure is the response to send back. */
type SecretTarget =
    | { readonly ok: true; readonly ownerLogin: string; readonly taskId: string; readonly secretId: string }
    | { readonly ok: false; readonly response: QaapAgentApprovalActionResponse };

/** Aggregates pending VPS permission prompts from conversations and task logs. */
@injectable()
export class QaapAgentApprovalStore {

    @inject(QaapAgentConversationStore)
    protected readonly conversationStore: QaapAgentConversationStore;

    @inject(QaapAgentTaskRunner)
    protected readonly taskRunner: QaapAgentTaskRunner;

    @inject(QaapGithubAuthGuard)
    protected readonly auth: QaapGithubAuthGuard;

    /** Asks raised by harness adapters over the HTTP tool gate; they use the same cards as QAIQ. */
    @inject(QaapToolGateAskBroker) @optional()
    protected readonly gateAsks: QaapToolGateAskBroker | undefined;

    /** Private secret requests (`request_secret`); their cards are listed and answered here. */
    @inject(QaapAgentSecretService) @optional()
    protected readonly secretService: QaapAgentSecretService | undefined;

    async list(ctx: QaapGithubAuthContext, cwd: string | undefined): Promise<QaapAgentApprovalRequest[]> {
        await this.conversationStore.whenReady();
        const resolvedCwd = cwd?.trim() ? cwd : undefined;
        const byId = new Map<string, QaapAgentApprovalRequest>();
        const groups = this.conversationStore.listAllGroupedByCwd();
        const chats = this.chatsOfThreads(ctx, groups);
        for (const group of groups) {
            // A thread's cards are also its chat's: they are listed where the chat works.
            const listed = resolvedCwd && group.cwd !== resolvedCwd
                ? group.conversations.filter(summary => chats.get(summary.id)?.cwd === resolvedCwd) : group.conversations;
            if (listed.length === 0) {
                continue;
            }
            // Only expose approvals for workspaces the caller owns — the store aggregates
            // across every tenant, so ownership must gate the per-cwd group here.
            if (!this.auth.ownsWorkspacePath(ctx, group.cwd)) {
                continue;
            }
            for (const summary of listed) {
                const taskId = this.conversationStore.getActiveTaskIdForConversation(summary.id);
                // Approvals only exist for conversations with a running task; skipping idle rows
                // avoids hydrating and materializing the entire conversation history on every poll.
                if (!taskId) {
                    continue;
                }
                const conv = this.conversationStore.get(summary.id);
                if (!conv) {
                    continue;
                }
                // Secret cards carry metadata only; the values exist nowhere but in the secret service until submitted.
                if (taskId && this.secretService) {
                    for (const pending of this.secretService.listPending(taskId)) {
                        const item = buildSecretRequestApproval(conv, taskId, pending);
                        byId.set(item.id, item);
                    }
                }
                // Only advertise approvals the running process can actually answer:
                // QAIQ stdio tasks pause on explicit control requests; legacy stdin
                // tasks accept y/n lines for segment- or log-detected prompts; tasks
                // without an interactive stdin have nothing to approve.
                if (taskId && this.gateAsks) {
                    for (const pending of this.gateAsks.list(taskId)) {
                        const item = buildControlRequestApproval(conv, taskId, pending, {
                            allowConversation: this.gateAsks.allowsConversationScope(taskId, pending.toolUseId ?? pending.requestId),
                        });
                        byId.set(item.id, item);
                    }
                }
                const channel = taskId ? this.taskRunner.getApprovalChannel(taskId) : 'none';
                if (taskId && channel === 'stdin') {
                    // A transcript segment left unfinished by a turn that already ended is an orphan: list it only
                    // while its task still runs, so a card never outlives the task that could answer it.
                    const taskRunning = (await this.taskRunner.detail(taskId))?.state === 'running';
                    if (taskRunning) {
                        for (const item of extractPendingToolApprovals(conv, taskId)) {
                            byId.set(item.id, item);
                        }
                    }
                }
                if (taskId && channel === 'qaiq-stdio') {
                    for (const pending of this.taskRunner.listPendingQaiqControlRequests(taskId)) {
                        const item = buildControlRequestApproval(conv, taskId, pending);
                        byId.set(item.id, item);
                    }
                }
                if (taskId && channel === 'stdin') {
                    const detail = await this.taskRunner.detail(taskId);
                    const prompt = extractPendingPromptApproval(conv, taskId, detail?.log);
                    if (prompt && !byId.has(prompt.id)) {
                        byId.set(prompt.id, prompt);
                    }
                }
            }
        }
        this.listHelperSecretCards(ctx, resolvedCwd, byId);
        return [...byId.values()].map(item => {
            const chat = item.parentConversationId ? undefined : chats.get(item.conversationId);
            return chat ? { ...item, parentConversationId: chat.id, fromThread: true } : item;
        }).sort((a, b) => b.createdAt - a.createdAt);
    }

    /** The chat of each thread, by thread id, for the chats that are still there and in a workspace the caller owns. */
    protected chatsOfThreads(
        ctx: QaapGithubAuthContext, groups: ReturnType<QaapAgentConversationStore['listAllGroupedByCwd']>,
    ): Map<string, QaapAgentConversationSummary> {
        const summaries = groups.flatMap(group => group.conversations);
        const chats = new Map<string, QaapAgentConversationSummary>();
        for (const thread of summaries) {
            const chat = thread.openedFromId ? summaries.find(summary => summary.id === thread.openedFromId) : undefined;
            if (chat && !chat.archived && this.auth.ownsWorkspacePath(ctx, chat.cwd)) {
                chats.set(thread.id, chat);
            }
        }
        return chats;
    }

    /**
     * Adds the secret cards of delegated helpers to their parent's listing, even when the helper's own worktree is another
     * cwd. Listed under the helper's conversation id, so submit and cancel still resolve there; `parentConversationId`
     * lets the parent's transcript show it. Needs the caller to own the helper's and the parent's workspace, and, with a
     * cwd filter, the parent to be in that cwd.
     */
    protected listHelperSecretCards(ctx: QaapGithubAuthContext, resolvedCwd: string | undefined, byId: Map<string, QaapAgentApprovalRequest>): void {
        if (!this.secretService) {
            return;
        }
        const entries = this.secretService.listPendingHelperEntries();
        if (entries.length === 0) {
            return;
        }
        for (const entry of entries) {
            const parent = this.conversationStore.get(entry.parentConversationId);
            if (!parent || (resolvedCwd && parent.cwd !== resolvedCwd)) {
                continue;
            }
            const helper = this.conversationStore.get(entry.conversationId);
            if (!helper || this.conversationStore.getActiveTaskIdForConversation(helper.id) !== entry.taskId) {
                continue;
            }
            if (!this.auth.ownsWorkspacePath(ctx, parent.cwd) || !this.auth.ownsWorkspacePath(ctx, helper.cwd)) {
                continue;
            }
            const item = buildSecretRequestApproval(helper, entry.taskId, entry.summary, parent.id);
            byId.set(item.id, item);
        }
    }

    async approve(ctx: QaapGithubAuthContext, id: string): Promise<QaapAgentApprovalActionResponse> {
        return this.respond(ctx, id, 'approve');
    }

    async reject(ctx: QaapGithubAuthContext, id: string): Promise<QaapAgentApprovalActionResponse> {
        return this.respond(ctx, id, 'reject');
    }

    /**
     * Approve the call and remember the approval for the tool's server in this conversation (see
     * `QaapUserMcpAgentService`). Only asks raised with a conversation scope accept it; the others answer an error,
     * so the decision can never widen what the user was shown.
     */
    async approveConversation(ctx: QaapGithubAuthContext, id: string): Promise<QaapAgentApprovalActionResponse> {
        return this.respond(ctx, id, 'approve-conversation');
    }

    /**
     * Submit the user's values for a secret card. The values go straight to the secret service and are never returned,
     * logged or listed. Same ownership rules as {@link respond}; the owner is the signed-in user.
     */
    async submitSecret(ctx: QaapGithubAuthContext, id: string, body: unknown): Promise<QaapAgentApprovalActionResponse> {
        const target = this.resolveSecretTarget(ctx, id);
        if (!target.ok) {
            return target.response;
        }
        const result = this.secretService?.submit(target.ownerLogin, target.taskId, target.secretId, body);
        if (!result || (!result.ok && result.code === 'expired')) {
            return { ok: false, expired: true, error: QAAP_SECRET_ERROR_MESSAGES.expired };
        }
        return result.ok ? { ok: true } : { ok: false, error: QAAP_SECRET_ERROR_MESSAGES['invalid-request'] };
    }

    /** The user declined a secret card: the agent's request ends as cancelled. */
    async cancelSecret(ctx: QaapGithubAuthContext, id: string): Promise<QaapAgentApprovalActionResponse> {
        const target = this.resolveSecretTarget(ctx, id);
        if (!target.ok) {
            return target.response;
        }
        const cancelled = this.secretService?.cancel(target.ownerLogin, target.taskId, target.secretId) ?? false;
        return cancelled ? { ok: true } : { ok: false, expired: true, error: QAAP_SECRET_ERROR_MESSAGES.expired };
    }

    protected resolveSecretTarget(ctx: QaapGithubAuthContext, id: string): SecretTarget {
        const parsed = this.parseApprovalId(id);
        if (!parsed || parsed.kind !== 'secret' || !parsed.secretId) {
            return { ok: false, response: { ok: false, error: 'Invalid secret id.' } };
        }
        const conv = this.conversationStore.get(parsed.conversationId);
        if (!conv || !this.auth.ownsWorkspacePath(ctx, conv.cwd)) {
            return { ok: false, response: { ok: false, error: 'Conversation not found.' } };
        }
        const ownerLogin = this.auth.resolveUserLogin(ctx);
        const taskId = this.conversationStore.getActiveTaskIdForConversation(parsed.conversationId);
        if (!ownerLogin || !taskId) {
            return { ok: false, response: { ok: false, expired: true, error: QAAP_SECRET_ERROR_MESSAGES.expired } };
        }
        return { ok: true, ownerLogin, taskId, secretId: parsed.secretId };
    }

    protected async respond(ctx: QaapGithubAuthContext, id: string, action: QaapToolGateAskAction): Promise<QaapAgentApprovalActionResponse> {
        const parsed = this.parseApprovalId(id);
        if (!parsed) {
            return { ok: false, error: 'Invalid approval id.' };
        }
        if (parsed.kind === 'secret') {
            return { ok: false, error: 'Use the secret card to answer.' };
        }
        const conv = this.conversationStore.get(parsed.conversationId);
        // Treat a conversation the caller does not own as absent so ownership is not
        // leaked — answering another tenant's prompt must never be possible.
        if (!conv || !this.auth.ownsWorkspacePath(ctx, conv.cwd)) {
            return { ok: false, error: 'Conversation not found.' };
        }
        const taskId = parsed.taskId ?? this.conversationStore.getActiveTaskIdForConversation(parsed.conversationId);
        if (!taskId) {
            return { ok: false, expired: true, error: 'Approval expired.' };
        }
        const task = await this.taskRunner.detail(taskId);
        if (!task || task.state !== 'running') {
            return { ok: false, expired: true, error: 'Approval expired.' };
        }
        // "For this conversation" is only ever the broker's: a QAIQ control request or a stdin prompt has nothing that
        // would remember it, so it must not degrade to a plain approve.
        const sent = this.gateAsks?.respond(taskId, action, parsed.toolUseId)
            || (action !== 'approve-conversation' && this.taskRunner.respondToApprovalPrompt(taskId, action, parsed.toolUseId));
        if (!sent) {
            return {
                ok: false,
                error: action === 'reject'
                    ? 'Could not send rejection to the agent process.'
                    : 'Could not send approval to the agent process.',
            };
        }
        return { ok: true };
    }

    /**
     * Answer an agent's question card. Same ownership rules as {@link respond}; the answers are
     * validated by the runner against the harness's own tool input, never against client data.
     */
    async answer(ctx: QaapGithubAuthContext, id: string, answers: readonly unknown[] | undefined): Promise<QaapAgentApprovalActionResponse> {
        const parsed = this.parseApprovalId(id);
        if (parsed?.kind === 'secret') {
            return { ok: false, error: 'Use the secret card to answer.' };
        }
        if (!parsed || parsed.kind !== 'tool') {
            return { ok: false, error: 'Invalid question id.' };
        }
        const conv = this.conversationStore.get(parsed.conversationId);
        if (!conv || !this.auth.ownsWorkspacePath(ctx, conv.cwd)) {
            return { ok: false, error: 'Conversation not found.' };
        }
        const taskId = this.conversationStore.getActiveTaskIdForConversation(parsed.conversationId);
        if (!taskId) {
            return { ok: false, expired: true, error: 'This question is no longer waiting for an answer.' };
        }
        const task = await this.taskRunner.detail(taskId);
        if (!task || task.state !== 'running') {
            return { ok: false, expired: true, error: 'This question is no longer waiting for an answer.' };
        }
        const result = this.gateAsks?.hasPendingQuestion(taskId, parsed.toolUseId)
            ? this.gateAsks.answerQuestion(taskId, parsed.toolUseId, answers as readonly QaapAgentQuestionAnswer[] | undefined)
            : this.taskRunner.respondToAgentQuestion(taskId, parsed.toolUseId, answers as readonly QaapAgentQuestionAnswer[] | undefined);
        return result.ok ? { ok: true } : { ok: false, error: result.error, ...(result.expired ? { expired: true } : {}) };
    }

    protected parseApprovalId(id: string): ParsedApprovalId | undefined {
        const toolMatch = /^([^:]+):tool:(.+)$/.exec(id);
        if (toolMatch) {
            return { conversationId: toolMatch[1], kind: 'tool', toolUseId: toolMatch[2] };
        }
        const promptMatch = /^([^:]+):prompt:(.+)$/.exec(id);
        if (promptMatch) {
            return { conversationId: promptMatch[1], kind: 'prompt', taskId: promptMatch[2] };
        }
        const secretMatch = /^([^:]+):secret:([0-9a-f]{32})$/.exec(id);
        if (secretMatch) {
            return { conversationId: secretMatch[1], kind: 'secret', secretId: secretMatch[2] };
        }
        return undefined;
    }
}
