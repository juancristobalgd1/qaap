// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { QaapAgentApprovalRequestDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-approval-client';
import type { QaapAgentMessageSegmentDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { traceEventsToSegments, type QaapTranscriptTraceEventDTO } from '@theia/qaap-shared-core/lib/common/qaap-transcript-trace-model';

/**
 * Pending approval for the open QAIQ transcript (newest first). A delegated helper's `request_secret` card carries the
 * helper's `conversationId` and the parent's `parentConversationId`, so the parent's transcript shows it too.
 */
export function resolveTranscriptInlineApproval(
    approvals: readonly QaapAgentApprovalRequestDTO[],
    conversationId: string,
): QaapAgentApprovalRequestDTO | undefined {
    const isFromThread = (approval: QaapAgentApprovalRequestDTO): boolean => !!approval.fromThread && approval.conversationId !== conversationId;
    return approvals
        .filter(approval => approval.conversationId === conversationId || approval.parentConversationId === conversationId)
        // A thread works on its own, so it waits behind what keeps this conversation from going on.
        .sort((a, b) => Number(isFromThread(a)) - Number(isFromThread(b)) || b.createdAt - a.createdAt)[0];
}

/** The actual pending approval for one tool call, if the backend reported one. */
export function findTranscriptToolApproval(
    approvals: readonly QaapAgentApprovalRequestDTO[],
    conversationId: string,
    toolUseId: string,
): QaapAgentApprovalRequestDTO | undefined {
    return approvals.find(approval =>
        approval.kind === 'tool'
        && approval.conversationId === conversationId
        && approval.toolUseId === toolUseId,
    );
}

export function isPendingTranscriptToolSegment(
    segment: QaapAgentMessageSegmentDTO,
): segment is Extract<QaapAgentMessageSegmentDTO, { type: 'tool' }> {
    return segment.type === 'tool' && !segment.finished;
}

/**
 * The cwd the transcript approval poll must ask the backend for. The backend lists approvals per
 * conversation cwd, and a Work Hub task runs in a worktree whose cwd differs from the project root,
 * so the open conversation's own cwd wins; the project root is only a fallback for a conversation
 * that carries none.
 */
export function resolveTranscriptApprovalQueryCwd(
    conversationCwd: string | undefined,
    summaryCwd: string | undefined,
    projectCwd: string | undefined,
): string | undefined {
    return [conversationCwd, summaryCwd, projectCwd].find(cwd => !!cwd?.trim());
}

/** `request_secret` of a Qaaq MCP server, whatever prefix the harness gives it (`mcp__qaaq_…__`, `qaaq_….`, …). */
const SECRET_REQUEST_TOOL_NAME = /(?:^|[^A-Za-z0-9])request_secret$/;

/** `ask_user_question` (MCP) or `AskUserQuestion` (native stdio), whatever prefix the harness gives it. */
const QUESTION_REQUEST_TOOL_NAME = /(?:^|[^A-Za-z0-9])(?:ask_user_question|AskUserQuestion)$/;

interface PendingToolMessage {
    readonly role: string;
    readonly segments?: readonly QaapAgentMessageSegmentDTO[];
    readonly traceEvents?: readonly QaapTranscriptTraceEventDTO[];
}

function conversationAwaitsPendingTool(
    conv: { readonly status?: string; readonly messages?: readonly PendingToolMessage[] } | undefined,
    pattern: RegExp,
): boolean {
    if (!conv || conv.status !== 'streaming' || !conv.messages?.length) {
        return false;
    }
    for (let index = conv.messages.length - 1; index >= 0; index--) {
        const message = conv.messages[index];
        if (message.role !== 'agent') {
            return false;
        }
        const segments = message.segments?.length
            ? message.segments
            : message.traceEvents?.length
                ? traceEventsToSegments(message.traceEvents)
                : undefined;
        if (segments?.some(segment => isPendingTranscriptToolSegment(segment) && pattern.test(segment.name))) {
            return true;
        }
    }
    return false;
}

/**
 * Whether the conversation's latest agent message is waiting on an unfinished `request_secret` call. Such a call parks
 * until the user answers its private card, so the approval poll must run even in autonomous / full-access mode, where
 * it otherwise stays off (that mode has no tool approvals to show).
 */
export function conversationAwaitsSecretCard(
    conv: { readonly status?: string; readonly messages?: readonly PendingToolMessage[] } | undefined,
): boolean {
    return conversationAwaitsPendingTool(conv, SECRET_REQUEST_TOOL_NAME);
}

/**
 * Whether the conversation's latest agent message is waiting on an unfinished `ask_user_question` / `AskUserQuestion`
 * call. Like `request_secret`, it blocks until the user submits or dismisses the question card, so the approval poll
 * must run even in autonomous / full-access mode.
 */
export function conversationAwaitsQuestionCard(
    conv: { readonly status?: string; readonly messages?: readonly PendingToolMessage[] } | undefined,
): boolean {
    return conversationAwaitsPendingTool(conv, QUESTION_REQUEST_TOOL_NAME);
}
