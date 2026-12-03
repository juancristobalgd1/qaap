// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { QaapAgentApprovalRequestDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-approval-client';
import type { QaapAgentMessageSegmentDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';

/** Pending approval for the open QAIQ transcript (newest first). */
export function resolveTranscriptInlineApproval(
    approvals: readonly QaapAgentApprovalRequestDTO[],
    conversationId: string,
): QaapAgentApprovalRequestDTO | undefined {
    return approvals
        .filter(approval => approval.conversationId === conversationId)
        .sort((a, b) => b.createdAt - a.createdAt)[0];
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
