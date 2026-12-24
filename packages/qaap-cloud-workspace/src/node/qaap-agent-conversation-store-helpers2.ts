// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only With Classpath-exception-2.0
// *****************************************************************************

// Phase 12 extractions from QaapAgentConversationStore.
// Each function receives its dependencies explicitly — no instance state access.

import { isQaapAgentDelegationEnabled } from '../common/qaap-agent-delegation-protocol';
import { randomUUID } from 'crypto';
import {
    withJoinedQaapInstructions,
    toConversationSummary,
    type QaapAgentConversation,
    type QaapAgentConversationEvent,
    type QaapAgentConversationStatus,
    type QaapAgentMessage,
    type QaapCreateAgentConversationRequest,
} from '../common/qaap-agent-conversation';
import type { QaapCreateAgentTaskRequest } from '../common/qaap-agent-task';
import { agentSupportsModelPicker } from '@theia/qaap-shared-core/lib/common/qaap-agent-task-client';
import { formatQaapAgentAttachmentPromptLine, type QaapAgentAttachmentRef } from '@theia/qaap-shared-core/lib/common/qaap-agent-attachment-contract';
import { isExplicitAutoApprovePolicy } from '../common/qaap-agent-auto-approve';
import { pullRequestMergedBasePreamble } from '../common/qaap-pull-request-autofix';
import {
    createComposerGitActionDisplayMarker,
    type ComposerGitActionDisplayMetadata,
} from '@theia/qaap-shared-core/lib/common/qaap-composer-git-action-display';

// ─── Pure: markTurnFailed (0 this. refs) ─────────────────────────────────────

export function markTurnFailed(
    conv: QaapAgentConversation,
    options: {
        readonly userMessageId: string;
        readonly agentMessageId?: string;
        readonly reason: string;
        readonly failureBody?: string;
        readonly status?: QaapAgentConversationStatus;
    },
): { readonly conv: QaapAgentConversation; readonly agentMessageId?: string } {
    let agentMessageId = options.agentMessageId;
    let messages = conv.messages.map(message => message.id === options.userMessageId
        ? { ...message, error: undefined }
        : message
    );
    if (agentMessageId) {
        messages = messages.map(message => message.id === agentMessageId && message.role === 'agent'
            ? {
                ...message,
                error: options.reason,
                content: message.content?.trim()
                    ? message.content
                    : (options.failureBody?.trim() ?? message.content),
            }
            : message
        );
    } else {
        const failureMessage: QaapAgentMessage = {
            id: randomUUID(),
            role: 'agent',
            content: options.failureBody?.trim() ?? '',
            error: options.reason,
            createdAt: Date.now(),
            // A run that died before streaming anything still appends at the end of the
            // array, so the failed turn needs the same explicit link as a streamed one.
            runUserMessageId: options.userMessageId,
        };
        agentMessageId = failureMessage.id;
        messages = [...messages, failureMessage];
    }
    return {
        conv: {
            ...conv,
            status: options.status ?? 'failed',
            updatedAt: Date.now(),
            messages,
        },
        agentMessageId,
    };
}

// ─── DI-extracted: buildTaskCreateRequest (3 this. method calls) ─────────────

export interface BuildTaskCreateRequestDeps {
    stripLeadingAgentMention(content: string): string;
    buildPrompt(conv: QaapAgentConversation, agentId: string): string;
    /** Prompt lines of composer attachments (absolute storage paths). Absent in harnesses without an attachment store. */
    attachmentPromptLines?(refs: readonly QaapAgentAttachmentRef[], ownerLogin: string | undefined): string[];
    /** Absolute storage paths of the agent-readable image attachments whose files exist. */
    attachmentImagePaths?(refs: readonly QaapAgentAttachmentRef[], ownerLogin: string | undefined): string[];
    /** Absolute owner directory of the attachments, a harness's read-only extra directory. */
    attachmentReadDirectory?(ownerLogin: string | undefined): string | undefined;
}

export function buildTaskCreateRequest(
    conv: QaapAgentConversation,
    turnAgentId: string,
    latencyMarks: QaapCreateAgentConversationRequest['latencyMarks'] | undefined,
    turnUserMessageId: string | undefined,
    deps: BuildTaskCreateRequestDeps,
): QaapCreateAgentTaskRequest {
    const startedBy = turnUserMessageId
        ? conv.messages.find(message => message.id === turnUserMessageId && message.role === 'user')
        : undefined;
    const joined = startedBy && conv.messages.some(message => message.joinedTurnOfMessageId === startedBy.id);
    const turnUserMessage = joined ? { ...startedBy, content: withJoinedQaapInstructions(conv.messages, startedBy) } : startedBy;
    // A fallback may be spawned after peer runs appended messages. Build a request-shaped
    // transcript with this run's user turn at the tail; never let an interleaved peer message
    // become the command/latest prompt simply because it is last in the shared array.
    const requestConv = turnUserMessage && (joined || conv.messages[conv.messages.length - 1]?.id !== turnUserMessage.id)
        ? {
            ...conv,
            messages: [
                ...conv.messages.filter(message => message.id !== turnUserMessage.id && message.joinedTurnOfMessageId !== turnUserMessage.id),
                turnUserMessage,
            ],
        }
        : conv;
    const lastUser = requestConv.messages[requestConv.messages.length - 1];
    // A thread with its own worktree runs isolated from the repository's shared working tree (see the task runner).
    const ownWorkingTree = requestConv.worktreeBranch ? { ownWorkingTree: true } : {};
    if (turnAgentId === 'shell') {
        return {
            command: deps.stripLeadingAgentMention(lastUser.content),
            cwd: requestConv.cwd,
            title: requestConv.title,
            ...ownWorkingTree,
        };
    }
    return {
        prompt: deps.buildPrompt(requestConv, turnAgentId),
        agent: turnAgentId,
        cwd: requestConv.cwd,
        title: requestConv.title,
        ...ownWorkingTree,
        // Clean latest user message (mention-stripped) for opt-in relevance retrieval.
        ...(lastUser?.content ? { userQuery: deps.stripLeadingAgentMention(lastUser.content) } : {}),
        ...(lastUser?.pluginIds?.length ? { pluginIds: lastUser.pluginIds } : {}),
        ...(() => {
            const refs = lastUser?.attachments ?? [];
            if (!refs.length) {
                return {};
            }
            const lines = deps.attachmentPromptLines?.(refs, requestConv.ownerLogin) ?? refs.map(ref => formatQaapAgentAttachmentPromptLine(ref, undefined));
            const imagePaths = deps.attachmentImagePaths?.(refs, requestConv.ownerLogin) ?? [];
            const readDirectory = deps.attachmentReadDirectory?.(requestConv.ownerLogin);
            return {
                attachmentPromptLines: lines,
                ...(imagePaths.length ? { imagePaths } : {}),
                ...(readDirectory ? { attachmentReadDirectory: readDirectory } : {}),
            };
        })(),
        ...(requestConv.autoApprove === false && !isExplicitAutoApprovePolicy(requestConv.approvalPolicyId)
            ? { autoApprove: false }
            : {}),
        ...(() => {
            const preamble = [requestConv.contextPreamble, pullRequestMergedBasePreamble(requestConv.taskPullRequest)].filter(Boolean).join('\n\n');
            return preamble ? { contextPreamble: preamble } : {};
        })(),
        ...qaapDelegationRoleFor(requestConv, lastUser?.id),
        ...qaapSecretAttendanceFor(requestConv, lastUser?.id),
        ...(requestConv.interactionModeId ? { interactionModeId: requestConv.interactionModeId } : {}),
        ...(requestConv.effort ? { effort: requestConv.effort } : {}),
        ...(requestConv.approvalPolicyId ? { approvalPolicyId: requestConv.approvalPolicyId } : {}),
        ...(requestConv.toolApprovalRules ? { toolApprovalRules: requestConv.toolApprovalRules } : {}),
        ...(latencyMarks ? { latencyMarks } : {}),
        ...(() => {
            const normalizedTurnAgentId = turnAgentId.trim().toLowerCase();
            const lastModelTurn = [...requestConv.messages].reverse().find(message =>
                message.role === 'user' && message.turnAgentModel && message.turnAgentId,
            );
            const conversationModelOwner = lastModelTurn?.turnAgentId?.trim().toLowerCase()
                ?? ((requestConv.agentModel ?? requestConv.qaiqModel)
                    ? requestConv.agentId?.trim().toLowerCase()
                    : undefined);
            const conversationModel = !conversationModelOwner || conversationModelOwner === normalizedTurnAgentId
                ? requestConv.agentModel ?? requestConv.qaiqModel
                : undefined;
            const agentModel = lastUser?.turnAgentId === turnAgentId
                ? lastUser.turnAgentModel ?? conversationModel
                : conversationModel;
            return agentSupportsModelPicker(turnAgentId) && agentModel
                ? { agentModel, qaiqModel: agentModel }
                : {};
        })(),
    };
}

// ─── DI-extracted: recordGitAction (4 this. method calls) ───────────────────

export interface RecordGitActionDeps {
    getConversation(conversationId: string): QaapAgentConversation | undefined;
    setConversation(conversationId: string, conv: QaapAgentConversation): void;
    fire(event: QaapAgentConversationEvent): void;
    persist(): Promise<void>;
}

/**
 * A client-chosen id may become a stored message id only in this shape (the composer's `pending-git-action-<n>`,
 * UUIDs): bounded and free of anything a renderer or a log could misread. Anything else gets a server UUID.
 */
const APPENDED_GIT_ACTION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

export function recordGitAction(
    conversationId: string,
    metadata: ComposerGitActionDisplayMetadata,
    options: {
        readonly messageId?: string;
        readonly replaceMessageId?: string;
        /** Task baseline returned by the commit this record reports (see `taskBaselineCommit`). */
        readonly baselineCommit?: string;
    },
    deps: RecordGitActionDeps,
): QaapAgentConversation | undefined {
    const conv = deps.getConversation(conversationId);
    if (!conv || !metadata.label.trim()) {
        return undefined;
    }
    const content = createComposerGitActionDisplayMarker(metadata);
    const baselineCommit = metadata.status === 'completed' && options.baselineCommit && /^[0-9a-f]{40,64}$/.test(options.baselineCommit)
        ? { taskBaselineCommit: options.baselineCommit }
        : {};
    const replaceMessageId = options.replaceMessageId?.trim();
    const replaceIndex = replaceMessageId ? conv.messages.findIndex(message => message.id === replaceMessageId) : -1;
    if (replaceIndex >= 0) {
        const replaced: QaapAgentMessage = {
            ...conv.messages[replaceIndex],
            content,
            createdAt: Date.now(),
        };
        const messages = conv.messages.slice();
        messages[replaceIndex] = replaced;
        const next: QaapAgentConversation = {
            ...conv,
            ...baselineCommit,
            updatedAt: Date.now(),
            messages,
        };
        deps.setConversation(conversationId, next);
        deps.fire({ type: 'updated', conversation: toConversationSummary(next) });
        void deps.persist();
        return next;
    }
    // The composer's "running" row only exists in the client (`pending-git-action-…`, never posted), so the
    // completed or failed record usually names a row the server has never seen: append it under that same id,
    // which lets the client's optimistic row and the stored one line up, instead of failing the request.
    const userMessage: QaapAgentMessage = {
        id: options.messageId?.trim() || (replaceMessageId && APPENDED_GIT_ACTION_ID_PATTERN.test(replaceMessageId) ? replaceMessageId : undefined) || randomUUID(),
        role: 'user',
        content,
        createdAt: Date.now(),
    };
    const next: QaapAgentConversation = {
        ...conv,
        ...baselineCommit,
        updatedAt: Date.now(),
        messages: [...conv.messages, userMessage],
    };
    deps.setConversation(conversationId, next);
    deps.fire({ type: 'message', conversationId, cwd: next.cwd, message: userMessage });
    deps.fire({ type: 'updated', conversation: toConversationSummary(next) });
    void deps.persist();
    return next;
}

/**
 * The turn's place in agent delegation, only while the feature is on (off: no field at all). `child` only for the
 * turns the delegation service started (a delegated child's first user message, retried or resumed, and the follow-ups
 * of its parent, which waits for them holding its own slot): a person
 * writing to a child later, or a fork, runs an ordinary turn. `parent`: a top-level conversation's turn. Fan-out
 * subtasks and other conversations with a parent get neither.
 */
export function qaapDelegationRoleFor(conv: QaapAgentConversation, turnUserMessageId: string | undefined): { delegationRole?: 'parent' | 'child' } {
    if (!isQaapAgentDelegationEnabled(process.env)) {
        return {};
    }
    if (conv.delegation) {
        const isFirst = conv.messages.find(message => message.role === 'user')?.id === turnUserMessageId;
        const turn = turnUserMessageId ? conv.messages.find(message => message.id === turnUserMessageId) : undefined;
        return turn && (isFirst || turn.delegatedFollowUp) ? { delegationRole: 'child' } : {};
    }
    return conv.parentConversationId ? {} : { delegationRole: 'parent' };
}

/**
 * The parent task a delegated helper's turn is attended through (`request_secret` for a helper). Only while the
 * delegation feature is on, and only for the turn the delegation service started (`delegationRole: 'child'`). A person
 * typing into the helper's conversation later gets no attendance here: that turn is a top-level attended turn of its own.
 */
export function qaapSecretAttendanceFor(conv: QaapAgentConversation, turnUserMessageId: string | undefined): { secretAttendedViaParentTaskId?: string } {
    if (!isQaapAgentDelegationEnabled(process.env) || qaapDelegationRoleFor(conv, turnUserMessageId).delegationRole !== 'child') {
        return {};
    }
    const viaTaskId = conv.delegation?.secretAttendedViaParentTaskId;
    return viaTaskId ? { secretAttendedViaParentTaskId: viaTaskId } : {};
}
