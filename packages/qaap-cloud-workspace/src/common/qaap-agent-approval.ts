// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { usesInteractiveAgentApprovals } from '@theia/qaap-shared-core/lib/common/qaap-agent-interactive-approvals';
import { QAAP_USER_MCP_APPROVAL_PREFIX, formatQaapUserMcpApprovalDetail } from '@theia/qaap-shared-core/lib/common/qaap-user-mcp-protocol';
import type { QaapAgentConversation, QaapAgentMessageSegment } from './qaap-agent-conversation';
import type { QaapQaiqPendingControlRequest } from './qaap-qaiq-stdio-approvals';
import { QAAP_AGENT_QUESTION_TOOL_NAME, parseAgentQuestionInput, type QaapAgentQuestion, type QaapAgentQuestionAnswer } from './qaap-agent-question';
import { QAAP_AGENT_SECRET_TOOL, type QaapSecretCardDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-secret-protocol';

/** HTTP base path for pending VPS tool / permission approvals. */
export const QAAP_AGENT_APPROVAL_API_PATH = '/qaap/api/agent-approvals';

/**
 * `question`: the agent asked the user multiple-choice questions (answered, never approved). `secret`: the agent asked for
 * a private value (answered with the masked secret card, never approved; its card carries metadata only).
 */
export type QaapAgentApprovalKind = 'tool' | 'prompt' | 'question' | 'secret';

export interface QaapAgentApprovalRequest {
    readonly id: string;
    readonly conversationId: string;
    /**
     * `kind: 'secret'` of a delegated helper only: the parent conversation whose transcript shows the card. The card is
     * still answered by {@link conversationId} (the helper's). Set only when the caller owns both workspaces.
     */
    readonly parentConversationId?: string;
    /**
     * The conversation is a thread, and {@link parentConversationId} is the chat whose agent opened it: any kind of card is
     * shown there too, naming the thread.
     */
    readonly fromThread?: boolean;
    readonly taskId?: string;
    readonly cwd: string;
    readonly agentId: string;
    readonly conversationTitle: string;
    readonly kind: QaapAgentApprovalKind;
    readonly toolName?: string;
    readonly toolUseId?: string;
    /** Short human label, e.g. "Edit src/config/env.ts". */
    readonly summary: string;
    /** Optional monospace detail (tool args or log excerpt). */
    readonly detail?: string;
    /** `kind: 'question'` only: what the agent asks, display-sanitized; render as plain text. */
    readonly questions?: readonly QaapAgentQuestion[];
    /** `kind: 'secret'` only: the masked-input card (metadata; the values are never listed). */
    readonly secret?: QaapSecretCardDTO;
    /**
     * The card may also be answered "Allow for this conversation" (`POST …/:id/approve-conversation`): the backend
     * remembers the approval for the tool's server in this conversation. Set only for asks that can be remembered.
     */
    readonly allowConversation?: boolean;
    readonly createdAt: number;
}

/** Body of `POST {QAAP_AGENT_APPROVAL_API_PATH}/:id/answer`: one answer per question, in order. */
export interface QaapAgentQuestionAnswerRequest {
    readonly answers: readonly QaapAgentQuestionAnswer[];
}

export interface QaapAgentApprovalListResponse {
    readonly approvals: QaapAgentApprovalRequest[];
}

export interface QaapAgentApprovalActionResponse {
    readonly ok: boolean;
    readonly error?: string;
    /** Set when the approval no longer has a running task to answer (the turn ended or was cancelled). */
    readonly expired?: boolean;
}

export function buildToolApprovalId(conversationId: string, toolUseId: string): string {
    return `${conversationId}:tool:${toolUseId}`;
}

export function buildPromptApprovalId(conversationId: string, taskId: string): string {
    return `${conversationId}:prompt:${taskId}`;
}

/** The id of a secret card: the conversation plus the pending request's id (32 hex). */
export function buildSecretApprovalId(conversationId: string, pendingId: string): string {
    return `${conversationId}:secret:${pendingId}`;
}

/**
 * The secret card of a pending `request_secret` call. Only metadata: no value is ever part of it. `parentConversationId`
 * is passed for a delegated helper's card that its parent conversation should show.
 */
export function buildSecretRequestApproval(
    conv: QaapAgentConversation,
    taskId: string,
    pending: {
        readonly id: string;
        readonly label: string;
        readonly reason: string;
        readonly fields: QaapSecretCardDTO['fields'];
        readonly createdAt: number;
        readonly expiresAt: number;
        readonly origin?: 'mcp' | 'cli';
        readonly requester?: { readonly title?: string; readonly agent?: string; readonly branch?: string };
        readonly fromHelper?: boolean;
    },
    parentConversationId?: string,
): QaapAgentApprovalRequest {
    const requester = pending.requester;
    // A helper's card is framed as one whenever it comes from a helper, even when its title sanitizes to nothing.
    const fromHelper = pending.fromHelper === true || parentConversationId !== undefined;
    return {
        id: buildSecretApprovalId(conv.id, pending.id),
        conversationId: conv.id,
        ...(parentConversationId ? { parentConversationId } : {}),
        taskId,
        cwd: conv.cwd,
        agentId: conv.agentId,
        conversationTitle: conv.title,
        kind: 'secret',
        toolName: QAAP_AGENT_SECRET_TOOL,
        summary: pending.label,
        detail: pending.reason,
        secret: {
            label: pending.label,
            reason: pending.reason,
            fields: pending.fields,
            expiresAt: pending.expiresAt,
            ...(requester?.title ? { requesterTitle: requester.title } : {}),
            ...(requester?.title && requester.agent ? { requesterAgent: requester.agent } : {}),
            ...(requester?.title && requester.branch ? { requesterBranch: requester.branch } : {}),
            ...(fromHelper ? { fromHelper: true as const } : {}),
            ...(pending.origin === 'cli' ? { viaCommand: true as const } : {}),
        },
        createdAt: pending.createdAt,
    };
}

export function summarizeToolApproval(toolName: string, args: string): { summary: string; detail?: string } {
    const trimmedArgs = args.trim();
    let summary = toolName;
    try {
        const parsed = JSON.parse(trimmedArgs) as Record<string, unknown>;
        const path = typeof parsed.file_path === 'string'
            ? parsed.file_path
            : typeof parsed.path === 'string'
                ? parsed.path
                : typeof parsed.command === 'string'
                    ? parsed.command
                    : undefined;
        if (path) {
            summary = `${toolName} · ${path}`;
        }
    } catch {
        if (trimmedArgs.length > 0 && trimmedArgs.length <= 120) {
            summary = `${toolName} · ${trimmedArgs}`;
        }
    }
    return {
        summary,
        detail: trimmedArgs.length > 120 ? trimmedArgs.slice(0, 240) : trimmedArgs || undefined,
    };
}

/** Manual approvals apply when the run can pause for tool permission prompts. */
export function usesInteractiveApprovals(conv: QaapAgentConversation): boolean {
    return usesInteractiveAgentApprovals({
        approvalPolicyId: conv.approvalPolicyId,
        autoApprove: conv.autoApprove === false ? false : undefined,
        toolApprovalRules: conv.toolApprovalRules,
        cwd: conv.cwd,
    });
}

export function buildControlRequestApproval(
    conv: QaapAgentConversation,
    taskId: string,
    request: QaapQaiqPendingControlRequest,
    options: { readonly allowConversation?: boolean } = {},
): QaapAgentApprovalRequest {
    const toolUseId = request.toolUseId ?? request.requestId;
    const toolName = request.toolName ?? 'Tool';
    if (toolName === QAAP_AGENT_QUESTION_TOOL_NAME) {
        const parsed = parseAgentQuestionInput(request.toolInput);
        if (parsed.ok) {
            return {
                id: buildToolApprovalId(conv.id, toolUseId),
                conversationId: conv.id,
                taskId,
                cwd: conv.cwd,
                agentId: conv.agentId,
                conversationTitle: conv.title,
                kind: 'question',
                toolName,
                toolUseId,
                summary: parsed.questions[0].header ?? parsed.questions[0].question,
                questions: parsed.questions,
                createdAt: Date.now(),
            };
        }
    }
    // A user MCP call: the summary is the tool's own label (server and tool, cleaned by the backend) and the detail is
    // ALL the arguments. The heuristics below pick `command` / `path` out of the arguments, which the agent chooses,
    // and cut the rest: an approval has to show what will run.
    const { summary, detail } = toolName.startsWith(QAAP_USER_MCP_APPROVAL_PREFIX)
        ? { summary: toolName, detail: formatQaapUserMcpApprovalDetail(request.toolInput) }
        : summarizeToolApproval(toolName, request.toolInput ? JSON.stringify(request.toolInput) : '');
    return {
        id: buildToolApprovalId(conv.id, toolUseId),
        conversationId: conv.id,
        taskId,
        cwd: conv.cwd,
        agentId: conv.agentId,
        conversationTitle: conv.title,
        kind: 'tool',
        toolName,
        toolUseId,
        summary,
        detail,
        ...(options.allowConversation ? { allowConversation: true } : {}),
        createdAt: Date.now(),
    };
}

export function extractPendingToolApprovals(
    conv: QaapAgentConversation,
    taskId: string | undefined,
): QaapAgentApprovalRequest[] {
    if (!usesInteractiveApprovals(conv) || conv.status !== 'streaming') {
        return [];
    }
    const agentMessage = [...conv.messages].reverse().find(message => message.role === 'agent');
    if (!agentMessage?.segments?.length) {
        return [];
    }
    const pending: QaapAgentApprovalRequest[] = [];
    for (const segment of agentMessage.segments) {
        if (!isPendingToolSegment(segment)) {
            continue;
        }
        const { summary, detail } = summarizeToolApproval(segment.name, segment.args);
        pending.push({
            id: buildToolApprovalId(conv.id, segment.toolUseId),
            conversationId: conv.id,
            taskId,
            cwd: conv.cwd,
            agentId: conv.agentId,
            conversationTitle: conv.title,
            kind: 'tool',
            toolName: segment.name,
            toolUseId: segment.toolUseId,
            summary,
            detail,
            createdAt: agentMessage.createdAt,
        });
    }
    return pending;
}

function isPendingToolSegment(segment: QaapAgentMessageSegment): segment is Extract<QaapAgentMessageSegment, { type: 'tool' }> {
    return segment.type === 'tool' && !segment.finished;
}

const LOG_APPROVAL_PATTERNS: readonly RegExp[] = [
    /Do you want to (?:allow|approve|proceed)/i,
    /Allow (?:this )?(?:tool|action|edit|command)/i,
    /Press .* to approve/i,
    /waiting for (?:your )?approval/i,
    /permission prompt/i,
];

export function detectLogApprovalPrompt(logTail: string): { summary: string; detail: string } | undefined {
    const lines = logTail.trim().split('\n').map(line => line.trim()).filter(Boolean);
    const tail = lines.slice(-8);
    for (let i = tail.length - 1; i >= 0; i--) {
        const line = tail[i];
        if (!LOG_APPROVAL_PATTERNS.some(pattern => pattern.test(line))) {
            continue;
        }
        const detail = tail.slice(Math.max(0, i - 1), i + 2).join('\n');
        return {
            summary: line.length > 96 ? `${line.slice(0, 93)}…` : line,
            detail,
        };
    }
    return undefined;
}

export function extractPendingPromptApproval(
    conv: QaapAgentConversation,
    taskId: string | undefined,
    logTail: string | undefined,
): QaapAgentApprovalRequest | undefined {
    if (!usesInteractiveApprovals(conv) || conv.status !== 'streaming' || !taskId || !logTail?.trim()) {
        return undefined;
    }
    const detected = detectLogApprovalPrompt(logTail);
    if (!detected) {
        return undefined;
    }
    return {
        id: buildPromptApprovalId(conv.id, taskId),
        conversationId: conv.id,
        taskId,
        cwd: conv.cwd,
        agentId: conv.agentId,
        conversationTitle: conv.title,
        kind: 'prompt',
        summary: detected.summary,
        detail: detected.detail,
        createdAt: Date.now(),
    };
}
