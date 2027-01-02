// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

// Pure conversation mutation helpers extracted from QaapAgentConversationStore.
// These functions operate only on their parameters and do not access instance state.

import { randomUUID } from 'crypto';
import * as path from 'path';
import {
    toConversationSummary,
    type QaapAgentConversation,
    type QaapAgentConversationCwdGroup,
    type QaapAgentConversationEvent,
    type QaapAgentMessage,
    type QaapConversationCheckpoint,
} from '../common/qaap-agent-conversation';
import type { QaapAgentTask } from '../common/qaap-agent-task';
import {
    appendTraceCheckpointEvent,
    appendTraceClosingReportEvent,
    appendTraceRunCancelledEvent,
} from '@theia/qaap-transcript/lib/common/qaap-transcript-trace-lifecycle';
import { formatAgentClosingReport, type QaapAgentClosingReport } from '../common/qaap-agent-closing-report';
import { parseAgentBlockedSignal } from '../common/qaap-agent-default-workflow';
import { isConversationalTurn } from '../common/qaap-agent-conversational-turn';
import {
    detectAgentAuthFailureMode,
    extractAgentAuthLoginChallenge,
    isUnauthenticatedCliDeclaration,
    localizeAgentAuthFailureMessage,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-auth-login';
import {
    detectAgentFailureKind,
    resolveAgentTurnFailureMessage,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-failure-message';
import { extractAgentTurnError } from '@theia/qaap-shared-core/lib/common/qaap-research-agent-log';
import type { QaapAgentStreamAccumulator } from '@theia/qaap-shared-core/lib/common/qaap-cli-transcript-stream';
import type { QaapCliAgUiStreamEmitter } from '@theia/qaap-shared-core/lib/common/qaap-cli-ag-ui-stream';
import { QAAP_HARNESS_ADAPTER_REGISTRY } from './harness/qaap-harness-adapter-registry';
import {
    DEFAULT_QAAP_CONTEXT_WINDOW,
    estimateConversationTokensFromMessages,
    totalTokensFromContextUsage,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-context-usage';
import type { QaapConversationTaskRef } from './qaap-agent-conversation-store-constants';
import type { QaapAgentTaskCancelOptions } from './qaap-agent-task-runner-streaming2';
import type { QaapPersistedWorkflowRun } from './qaap-workflow-run-store';
import { mergeAccumulatorTraceEvents, QaapDispatchUnwrappingStreamAccumulator } from '@theia/qaap-shared-core/lib/common/qaap-cli-transcript-stream';
import { preferTraceFirstAgentMessageStorage, materializeAgentMessageForApi } from '@theia/qaap-shared-core/lib/common/qaap-transcript-trace-backfill';
import {
    computeAgentMessageWireDelta,
    toAgentMessageWirePayload,
    toAgentMessageWireSnapshot,
    type QaapAgentMessageWireSnapshot,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-message-wire-delta';
import {
    compressAgentMessageForWire,
    compressAgentMessageWireDeltaForWire,
} from './qaap-agent-message-wire-compress';
import {
    contextCompactionMessageText as contextCompactionMessageTextHelper,
    readTriedFallbackModels as readTriedFallbackModelsHelper,
    countAutoContinueAttempts as countAutoContinueAttemptsHelper,
} from './qaap-agent-conversation-store-utils';
import {
    autoContinueAllowedForInteraction,
    buildAgentAutoContinuePrompt,
    buildDevPreviewAutoContinueExhaustedReason,
    countTrailingNoProgressAutoContinues,
    isIncompleteAgentTurn,
    QAAP_AGENT_MAX_NO_PROGRESS_AUTO_CONTINUES,
} from '@theia/qaap-transcript/lib/common/qaap-agent-turn-completion';
import { isQuestionOnlyMessage } from '@theia/qaap-transcript/lib/common/qaap-agent-question-turn';
import { messageRequestsDevPreview } from '@theia/qaap-shared-core/lib/common/qaap-transcript-preview-offer';
import { QAAP_AGENT_AUTO_CONTINUE_ENABLED } from './qaap-agent-conversation-store-constants';
import {
    partitionConversationHistory,
    shouldCompressConversationPrompt,
} from '../common/qaap-agent-conversation-prompt';
import type { QaapContextCompaction } from '../common/qaap-agent-conversation';
import {
    QAAP_MAX_TURN_MINUTES_ENV,
    QAAP_TURN_IDLE_MINUTES_ENV,
    buildQaapTurnWatchdogMessage,
    findExpiredStreamingTurns,
    resolveLastTurnActivityMs,
    resolveQaapMaxTurnMinutes,
    resolveQaapTurnIdleMinutes,
    resolveStreamingSinceMs,
    resolveStreamingTurnTaskId,
    type QaapExpiredStreamingTurn,
    type QaapStreamingTurnSnapshot,
    type QaapTurnWatchdogLimits,
} from '../common/qaap-agent-turn-watchdog';
import { QaapTurnWaitLedger, turnWaitKey } from '../common/qaap-turn-wait-ledger';
import { collectSubtasksForLeader } from '../common/qaap-team-mailbox';
import { hasActiveBackgroundJob } from '@theia/qaap-shared-core/lib/common/qaap-agent-background-job';

export function clearRunActive(
    conv: QaapAgentConversation,
    agentMessageId: string | undefined,
): QaapAgentConversation {
    if (!agentMessageId) {
        return conv;
    }
    return {
        ...conv,
        messages: conv.messages.map(message => message.id === agentMessageId && message.role === 'agent'
            ? { ...message, runActive: undefined, runFinishedAt: message.runFinishedAt ?? Date.now() }
            : message),
    };
}

export function appendRunCancelledTrace(
    conv: QaapAgentConversation,
    agentMessageId: string | undefined,
    reason: string,
): QaapAgentConversation {
    if (!agentMessageId) {
        return conv;
    }
    return {
        ...conv,
        messages: conv.messages.map(message => message.id === agentMessageId && message.role === 'agent'
            ? appendTraceRunCancelledEvent(message, { reason })
            : message),
    };
}

/**
 * A Stop that lands before the agent produced any output leaves the cancelled user turn without
 * an agent row to carry the `run_cancelled` marker, so the transcript showed a bare user bubble
 * with no "Turn cancelled." state. Append an empty agent row carrying it — the shape a cancelled
 * streaming reply ends up with — when the conversation still ends on that user turn.
 */
export function appendCancelledTurnPlaceholder(
    conv: QaapAgentConversation,
    userMessageId: string | undefined,
    reason: string,
    now: number = Date.now(),
): { readonly conv: QaapAgentConversation; readonly message?: QaapAgentMessage } {
    const last = conv.messages[conv.messages.length - 1];
    if (!userMessageId || last?.role !== 'user' || last.id !== userMessageId) {
        return { conv };
    }
    const placeholder: QaapAgentMessage = {
        id: randomUUID(),
        role: 'agent',
        content: '',
        createdAt: now,
        runUserMessageId: userMessageId,
        runFinishedAt: now,
    };
    const message = appendTraceRunCancelledEvent(placeholder, { reason, at: now }) as QaapAgentMessage;
    return { conv: { ...conv, messages: [...conv.messages, message] }, message };
}

/**
 * Returns what the agent said it needs when its final message ends with the blocked-signal
 * sentinel (see {@code buildAgentBlockedSignalPromptBlock}), or {@code undefined} otherwise.
 * Checks the streaming agent message when its id is known, else the last agent message; for
 * segment-first agents whose {@code content} is empty, the last text segment is checked.
 */
export function detectAgentBlockedNeed(
    conv: QaapAgentConversation,
    agentMessageId: string | undefined,
): string | undefined {
    const target = (agentMessageId ? conv.messages.find(message => message.id === agentMessageId) : undefined)
        ?? [...conv.messages].reverse().find(message => message.role === 'agent');
    if (!target || target.role !== 'agent') {
        return undefined;
    }
    if (target.content?.trim()) {
        return parseAgentBlockedSignal(target.content);
    }
    const segments = target.segments ?? [];
    for (let i = segments.length - 1; i >= 0; i--) {
        const segment = segments[i];
        if (segment.type === 'text' && segment.content?.trim()) {
            return parseAgentBlockedSignal(segment.content);
        }
    }
    return undefined;
}

/**
 * The task's closing report as one timeline note (see {@code qaap-agent-closing-report.ts}).
 * Falls back to the last message when the streaming agent message id is gone (e.g. the turn was
 * backfilled from the log).
 */
export function appendClosingReportTrace(
    conv: QaapAgentConversation,
    agentMessageId: string | undefined,
    report: QaapAgentClosingReport,
): QaapAgentConversation {
    const targetId = agentMessageId ?? conv.messages[conv.messages.length - 1]?.id;
    if (!targetId) {
        return conv;
    }
    return {
        ...conv,
        messages: conv.messages.map(message => message.id === targetId && message.role === 'agent'
            ? appendTraceClosingReportEvent(message, formatAgentClosingReport(report))
            : message),
    };
}

export function appendCheckpointTrace(
    conv: QaapAgentConversation,
    agentMessageId: string | undefined,
    checkpoint: QaapConversationCheckpoint,
): QaapAgentConversation {
    const targetId = agentMessageId ?? conv.messages[conv.messages.length - 1]?.id;
    if (!targetId) {
        return conv;
    }
    return {
        ...conv,
        messages: conv.messages.map(message => message.id === targetId && message.role === 'agent'
            ? appendTraceCheckpointEvent(message, checkpoint)
            : message),
    };
}

export function appendAgentReply(
    conv: QaapAgentConversation,
    content: string,
    /** The run this reply answers — see {@link QaapAgentMessage.runUserMessageId}. */
    runUserMessageId?: string,
): QaapAgentConversation {
    const message: QaapAgentMessage = {
        id: randomUUID(),
        role: 'agent',
        content,
        createdAt: Date.now(),
        ...(runUserMessageId ? { runUserMessageId } : {}),
    };
    return {
        ...conv,
        status: conv.status === 'failed' ? 'failed' : 'idle',
        updatedAt: message.createdAt,
        messages: [...conv.messages, message],
    };
}

const POST_AGENT_PHASE_LOG_HEADER = /^\[qaap\] (?:Verifying:|Goal loop verifying:|High-risk change|Skipping reviewer |Skipping self-verification)/;
/** A self-verification fix attempt is the agent speaking again: its output is the reply, not a phase. */
const AGENT_OUTPUT_RESUMES_LOG_HEADER = /^\[qaap\] (?:Verification failed\. Starting |Starting attempt )/;
/** An OpenCode stderr line for a side request (session title, summary): never the turn's outcome. */
const SIDE_REQUEST_LOG_LINE = /\bsmall=true\b/;
/**
 * Lines the CLI printed as provider errors on a clean exit. The prefix and the quota phrase ignore case;
 * the ERROR log level is case-sensitive, so prose such as "error handling" never matches it.
 */
const CLEAN_EXIT_ERROR_PREFIX = /^(?:error:|api\s+error\b|unexpected\s+status\b|http\/?[\d.]*\s+\d{3}\b|status(?:\s+code)?:?\s*\d{3}\b)/i;
const CLEAN_EXIT_ERROR_LOG_LEVEL = /^ERROR\b|\blevel=ERROR\b/;
const CLEAN_EXIT_QUOTA_PHRASE = /\bIndividual\s+quota\s+reached\b|\binsufficient[_\s-]?quota\b/i;

/**
 * The agent's own output of a settled turn. Post-agent phases (the verification command, the
 * independent reviewer, skipped-reviewer notes) append their output to the same task log, and the
 * reviewer's plain text is not wrapped in any marker the display filter removes. Lines between a
 * phase header and the next agent-output header are dropped; the lines stay in the task log itself.
 */
export function agentVisibleLog(log: string): string {
    const kept: string[] = [];
    let inPostAgentPhase = false;
    for (const line of log.split('\n')) {
        if (POST_AGENT_PHASE_LOG_HEADER.test(line)) {
            inPostAgentPhase = true;
            continue;
        }
        if (AGENT_OUTPUT_RESUMES_LOG_HEADER.test(line)) {
            inPostAgentPhase = false;
        }
        if (!inPostAgentPhase) {
            kept.push(line);
        }
    }
    return kept.join('\n');
}

/**
 * The live counterpart of {@link agentVisibleLog} for one streamed chunk: drops the lines of a post-agent phase
 * (the reviewer's tool calls and verdict text, the verification command) so they never land in the turn's
 * segments or trace. `inPostAgentPhase` carries the state across chunks; phase headers start their own line.
 */
export function filterPostAgentPhaseChunk(chunk: string, inPostAgentPhase: boolean): { text: string; inPostAgentPhase: boolean } {
    if (!inPostAgentPhase && !chunk.includes('[qaap] ')) {
        return { text: chunk, inPostAgentPhase };
    }
    const kept: string[] = [];
    let state = inPostAgentPhase;
    for (const line of chunk.split('\n')) {
        if (POST_AGENT_PHASE_LOG_HEADER.test(line)) {
            state = true;
            continue;
        }
        if (AGENT_OUTPUT_RESUMES_LOG_HEADER.test(line)) {
            state = false;
        }
        if (!state) {
            kept.push(line);
        }
    }
    return { text: kept.join('\n'), inPostAgentPhase: state };
}

/**
 * Detect CLI blocking failures that exit 0 but must still open an interactive
 * failure dialog in Work Hub chat (Sign-in for auth; Task failed for quota /
 * rate limits). Covers stream-json `is_error:true` and plain-text Antigravity
 * quota lines ("Individual quota reached…").
 *
 * Only the agent's own output is scanned: post-agent phases (verification, the independent
 * reviewer) append to the same task log after the CLI exited and must not fail a delivered turn.
 */
export function resolveCompletedTurnAuthFailureReason(log: string | undefined, agentId?: string): string | undefined {
    const trimmed = agentVisibleLog(log ?? '').trim();
    if (!trimmed) {
        return undefined;
    }
    // A clean exit (exit 0) is a *delivered* turn. It may only be reclassified as an
    // auth/quota failure when the CLI itself DECLARED the failure — never because the
    // raw stdout merely *mentions* auth. The broad session/URL/api-key patterns match
    // file echoes, diffs and the agent's own prose describing login code (e.g. a task
    // that edits `src/auth/login.ts` and writes "OAuth session" / "not logged in" /
    // "user_code"), so scanning the full transcript reclassifies successful turns as a
    // false "Sign in required". The only trustworthy declarations on a clean exit are:
    //   (1) a stream-json `is_error:true` result envelope (extractAgentTurnError), or
    //   (2) for plain-text CLIs, an unmistakable device-code login prompt
    //       (a login URL on a known auth host AND a one-time code).
    const turnError = extractAgentTurnError(trimmed);
    if (turnError) {
        const mode = detectAgentAuthFailureMode(turnError);
        const kind = detectAgentFailureKind(turnError);
        if (mode || kind === 'auth' || kind === 'quota' || kind === 'rate_limit') {
            return resolveAgentTurnFailureMessage(turnError, { state: 'failed', agentId });
        }
    }
    // No structured error envelope: only a genuine device-code login challenge — a login
    // URL on a known auth host *and* a one-time code — is unambiguous enough to fail a
    // clean exit. A bare auth-host link or a loose "not logged in" phrase in prose is not.
    const challenge = extractAgentAuthLoginChallenge(trimmed);
    if (challenge?.url && challenge.userCode) {
        return localizeAgentAuthFailureMessage(challenge);
    }
    // Some CLIs (e.g. Copilot) refuse to run when signed out, printing an unmistakable
    // sign-in instruction to stdout — "No authentication information found … run '/login'
    // … gh auth login" — yet still exit 0, with no stream-json envelope and no device-code
    // URL, so neither branch above catches them and the refusal renders as a normal reply.
    // Only these strong imperative declarations (not a mere mention of auth in prose or tool
    // output) fail an otherwise-delivered turn, so the Work Hub shows the Sign-in card.
    if (isUnauthenticatedCliDeclaration(trimmed)) {
        return localizeAgentAuthFailureMessage({ mode: 'session' });
    }
    // Plain-text quota / rate-limit on a clean exit (e.g. Antigravity "Individual quota
    // reached…"). Only lines the CLI printed as errors may declare it: a successful reply that
    // mentions a quota, or a side request's stderr line (OpenCode's `small=true` session-title call,
    // which fails on the free tier while the turn itself succeeds), is not the turn's outcome.
    // Codex `exec --json` reports a usage limit as a bare `{"type":"error","message":…}` event and
    // still exits 0 without a `turn.failed` envelope; its message counts as a printed error line.
    const providerErrorText = trimmed
        .split('\n')
        .map(line => codexErrorEventMessage(line) ?? line)
        .filter(line => isCleanExitProviderErrorLine(line))
        .join('\n');
    const kind = providerErrorText ? detectAgentFailureKind(providerErrorText) : undefined;
    if (kind === 'quota' || kind === 'rate_limit') {
        return resolveAgentTurnFailureMessage(providerErrorText, { state: 'failed', agentId });
    }
    return undefined;
}

/** `error: <message>` for a Codex JSON `{"type":"error","message":…}` event line, otherwise `undefined`. */
function codexErrorEventMessage(line: string): string | undefined {
    const trimmedLine = line.trim();
    if (!trimmedLine.startsWith('{') || !trimmedLine.includes('"error"')) {
        return undefined;
    }
    try {
        const parsed = JSON.parse(trimmedLine) as { readonly type?: unknown; readonly message?: unknown };
        return parsed && parsed.type === 'error' && typeof parsed.message === 'string' && parsed.message.trim()
            ? `error: ${parsed.message.trim()}`
            : undefined;
    } catch {
        return undefined;
    }
}

function isCleanExitProviderErrorLine(line: string): boolean {
    const trimmedLine = line.trim();
    if (SIDE_REQUEST_LOG_LINE.test(trimmedLine)) {
        return false;
    }
    return CLEAN_EXIT_ERROR_PREFIX.test(trimmedLine)
        || CLEAN_EXIT_ERROR_LOG_LEVEL.test(trimmedLine)
        || CLEAN_EXIT_QUOTA_PHRASE.test(trimmedLine);
}

export function parseStructuredLog(
    agentId: string,
    log: string,
): {
    content: string;
    segments: QaapAgentMessage['segments'];
    traceEvents: QaapAgentMessage['traceEvents'];
} | undefined {
    const parsed = QAAP_HARNESS_ADAPTER_REGISTRY.get(agentId).parseLogForTranscript(agentId, log);
    if (!parsed.segments?.length && !parsed.traceEvents?.length && !parsed.content?.trim()) {
        return undefined;
    }
    return parsed;
}

export function resolveRunAgentMessageId(
    conv: QaapAgentConversation,
    run: { readonly userMessageId: string; readonly agentMessageId?: string },
): string | undefined {
    // From the end, where a running reply is: this is asked on every streamed event.
    if (run.agentMessageId && conv.messages.findLast(message => message.id === run.agentMessageId)) {
        return run.agentMessageId;
    }
    for (let index = conv.messages.length - 1; index >= 0; index--) {
        const message = conv.messages[index];
        if (message.role === 'agent' && message.runUserMessageId === run.userMessageId) {
            return message.id;
        }
    }
    return undefined;
}

// ─── DI-extracted methods (second pass) ──────────────────────────────────────

import { QaapTrackedConversationMap } from './qaap-tracked-conversation-map';

export function listAllGroupedByCwd(
    conversations: Map<string, QaapAgentConversation>,
): QaapAgentConversationCwdGroup[] {
    if (conversations instanceof QaapTrackedConversationMap) {
        const buckets = new Map<string, ReturnType<typeof toConversationSummary>[]>();
        for (const summary of conversations.listSummaries()) {
            const list = buckets.get(summary.cwd);
            if (list) {
                list.push(summary);
            } else {
                buckets.set(summary.cwd, [summary]);
            }
        }
        const groups: QaapAgentConversationCwdGroup[] = [];
        for (const [cwd, list] of buckets) {
            list.sort((a, b) => b.updatedAt - a.updatedAt);
            groups.push({
                cwd,
                projectName: path.basename(cwd) || cwd,
                streamingCount: list.reduce((n, c) => n + (c.status === 'streaming' ? 1 : 0), 0),
                conversations: list,
            });
        }
        groups.sort((a, b) => (b.conversations[0]?.updatedAt ?? 0) - (a.conversations[0]?.updatedAt ?? 0));
        return groups;
    }
    const buckets = new Map<string, QaapAgentConversation[]>();
    for (const conv of conversations.values()) {
        const list = buckets.get(conv.cwd);
        if (list) {
            list.push(conv);
        } else {
            buckets.set(conv.cwd, [conv]);
        }
    }
    const groups: QaapAgentConversationCwdGroup[] = [];
    for (const [cwd, list] of buckets) {
        list.sort((a, b) => b.updatedAt - a.updatedAt);
        groups.push({
            cwd,
            projectName: path.basename(cwd) || cwd,
            streamingCount: list.reduce((n, c) => n + (c.status === 'streaming' ? 1 : 0), 0),
            conversations: list.map(toConversationSummary),
        });
    }
    groups.sort((a, b) => (b.conversations[0]?.updatedAt ?? 0) - (a.conversations[0]?.updatedAt ?? 0));
    return groups;
}

export function hasActiveTaskForUserMessage(
    taskToConversation: Map<string, QaapConversationTaskRef>,
    conversationId: string,
    userMessageId: string,
    exceptTaskId: string,
): boolean {
    for (const [taskId, ref] of taskToConversation) {
        if (taskId !== exceptTaskId
            && ref.conversationId === conversationId
            && ref.userMessageId === userMessageId) {
            return true;
        }
    }
    return false;
}

export function finalizeTurnContextUsage(
    conv: QaapAgentConversation,
    taskId: string,
    agentStreamByTaskId: Map<string, QaapAgentStreamAccumulator>,
): QaapAgentConversation {
    let next = conv;
    const stream = agentStreamByTaskId.get(taskId);
    const turnUsage = stream?.getTurnUsage?.();
    if (turnUsage) {
        next = {
            ...next,
            contextUsage: turnUsage,
            contextUsageEstimated: undefined,
        };
    }
    if (totalTokensFromContextUsage(next.contextUsage) === 0) {
        const estimated = estimateConversationTokensFromMessages(next.messages, next.contextPreamble);
        if (estimated > 0) {
            next = { ...next, contextUsageEstimated: true };
        }
    }
    return {
        ...next,
        contextWindowSize: next.contextWindowSize ?? DEFAULT_QAAP_CONTEXT_WINDOW,
    };
}

export function ensureAgentStream(
    taskId: string,
    agentId: string,
    agentStreamByTaskId: Map<string, QaapAgentStreamAccumulator>,
): QaapAgentStreamAccumulator | undefined {
    let stream = agentStreamByTaskId.get(taskId);
    if (!stream) {
        const created = QAAP_HARNESS_ADAPTER_REGISTRY.get(agentId).createStreamAccumulator(agentId);
        // On-demand Qaap tools: a `qaaq_call` reads as the tool it ran in the transcript (display only).
        stream = created ? new QaapDispatchUnwrappingStreamAccumulator(created) : undefined;
        if (stream) {
            agentStreamByTaskId.set(taskId, stream);
        }
    }
    return stream;
}

export function ensureAgUiStream(
    taskId: string,
    agentId: string,
    agUiStreamByTaskId: Map<string, QaapCliAgUiStreamEmitter>,
): QaapCliAgUiStreamEmitter {
    let emitter = agUiStreamByTaskId.get(taskId);
    if (!emitter) {
        const created = QAAP_HARNESS_ADAPTER_REGISTRY.get(agentId).createAgUiEmitter(agentId);
        if (!created) {
            throw new Error(`No AG-UI CLI stream emitter for agent: ${agentId}`);
        }
        emitter = created;
        agUiStreamByTaskId.set(taskId, emitter);
    }
    return emitter;
}

export function buildContextCompactionSummary(messages: readonly QaapAgentMessage[]): string {
    const lines: string[] = [
        'Automatic context compaction summary. Use this as the authoritative memory for earlier turns.',
    ];
    let lastRole: 'User' | 'Assistant' | undefined;
    for (const message of messages) {
        const body = contextCompactionMessageTextHelper(message);
        if (!body) {
            continue;
        }
        const role = message.role === 'user' ? 'User' : 'Assistant';
        const prefix = role === lastRole ? '-' : `${role}:`;
        lines.push(`${prefix} ${body}`);
        lastRole = role;
        if (lines.join('\n').length > 5_500) {
            lines.push('…');
            break;
        }
    }
    return lines.join('\n');
}

export function countDurableLoopSpawns(
    conv: QaapAgentConversation,
    rootUserMessageId: string,
    record: QaapPersistedWorkflowRun | undefined,
): number {
    const trace = record?.trace ?? [];
    const fallbackTraceCount = trace.filter(entry => entry.outcome === 'retry:model').length;
    const continueTraceCount = trace.filter(entry => entry.outcome === 'continue:auto').length;
    const uniqueTriedModels = new Set(readTriedFallbackModelsHelper(record)).size;
    const fallbackArtifactCount = Math.max(0, uniqueTriedModels - 1);
    const projectedContinueCount = countAutoContinueAttemptsHelper(conv, rootUserMessageId);
    return Math.max(fallbackTraceCount, fallbackArtifactCount)
        + Math.max(continueTraceCount, projectedContinueCount);
}

// ─── DI-extracted methods (third pass) ───────────────────────────────────────

export interface AutoContinueDeps {
    resolveLoopBudgetKey(conv: QaapAgentConversation, userMessageId: string): string;
    countAutoContinueAttempts(conv: QaapAgentConversation, rootUserMessageId: string): number;
    hasLoopSpawnBudget(rootUserMessageId: string): boolean;
    recordLoopSpawn(rootUserMessageId: string): void;
    postAutoContinueMessage(conversationId: string, prompt: string, conv: QaapAgentConversation, rootUserMessageId: string, turnAgentId: string, turnAgentModel: QaapAgentMessage['turnAgentModel']): void;
    reportPreviewBootstrapFailure(conversationId: string, reason: string): void;
}

export function maybeAutoContinueIncompleteTurn(
    conversationId: string,
    conv: QaapAgentConversation,
    userMessageId: string,
    agentMessageId: string | undefined,
    turnAgentId: string | undefined,
    deps: AutoContinueDeps,
): void {
    if (!QAAP_AGENT_AUTO_CONTINUE_ENABLED) {
        return;
    }
    const userMessage = conv.messages.find(message => message.id === userMessageId);
    const agentMessage = agentMessageId
        ? conv.messages.find(message => message.id === agentMessageId)
        : [...conv.messages].reverse().find(message =>
            message.role === 'agent' && message.runUserMessageId === userMessageId
        );
    if (!userMessage || !agentMessage || agentMessage.role !== 'agent' || conv.status !== 'idle') {
        return;
    }
    // A follow-up the user queued while this turn ran is newer intent: posting an autonomous
    // "keep going" turn here would start before the queue drain (it waits a coalesce window) and
    // park the user's message behind a run they never asked for.
    if ((conv.pendingUserMessages?.length ?? 0) > 0) {
        return;
    }
    // A `qaaq-bg` job still runs: the agent ended its turn to wait for it, and the job's end resumes the
    // agent with its result (QaapAgentBackgroundJobService). A textual "keep going" now would race it.
    if (hasActiveBackgroundJob(conv.backgroundJobs)) {
        return;
    }
    // A greeting or thanks is complete by definition: never re-prompt it as an unfinished task.
    if (isConversationalTurn(userMessage.content)) {
        return;
    }
    const resolvedTurnAgentId = turnAgentId ?? userMessage.turnAgentId ?? conv.agentId;
    // Only auto-continue in the fully-autonomous agent contract. plan/ask modes and
    // request-approval / manual-approve turns are deliberate stops the user opted into —
    // re-posting a "keep working" prompt there contradicts the chosen interaction mode.
    if (!autoContinueAllowedForInteraction(conv)) {
        return;
    }
    // Helpers and goal-loop turns answer to their parent or evaluator, not to a person who asked a question.
    // A message sent while the turn ran was injected into it, so it must be a question (or a "thanks") too.
    const acceptAnsweredQuestions = !conv.delegation && userMessage.goalLoopIteration === undefined
        && conv.messages.slice(conv.messages.indexOf(userMessage) + 1)
            .every(message => message.role !== 'user' || isConversationalTurn(message.content) || isQuestionOnlyMessage(message.content));
    if (!isIncompleteAgentTurn(userMessage.content, agentMessage, { acceptAnsweredQuestions })) {
        return;
    }
    // Hard stop for any failure the heuristics do not classify: the agent already answered this many
    // "keep going" prompts in a row without running a tool (or with the same text). Counted from the
    // transcript itself, so it holds even when a prompt lost its chain id and the per-chain budget reset.
    if (countTrailingNoProgressAutoContinues(conv.messages) >= QAAP_AGENT_MAX_NO_PROGRESS_AUTO_CONTINUES) {
        return;
    }
    const rootUserMessageId = deps.resolveLoopBudgetKey(conv, userMessageId);
    const rootUserMessage = conv.messages.find(message => message.id === rootUserMessageId && message.role === 'user') ?? userMessage;
    const attempts = deps.countAutoContinueAttempts(conv, rootUserMessageId);
    if (attempts >= 2 || !deps.hasLoopSpawnBudget(rootUserMessageId)) {
        if (attempts >= 2 && messageRequestsDevPreview(rootUserMessage.content)) {
            deps.reportPreviewBootstrapFailure(conversationId, buildDevPreviewAutoContinueExhaustedReason());
        }
        return;
    }
    deps.recordLoopSpawn(rootUserMessageId);
    try {
        deps.postAutoContinueMessage(
            conversationId,
            buildAgentAutoContinuePrompt(rootUserMessage.content),
            conv,
            rootUserMessageId,
            resolvedTurnAgentId,
            userMessage.turnAgentModel,
        );
    } catch {
        /* turn already replaced or cancelled */
    }
}

// ─── DI-extracted: prepareContextCompactionForTurn (3 this. refs) ────────────

export interface PrepareContextCompactionForTurnDeps {
    conversations: Map<string, QaapAgentConversation>;
    fire(event: QaapAgentConversationEvent): void;
    buildContextCompactionSummary(messages: readonly QaapAgentMessage[]): string;
}

export function prepareContextCompactionForTurn(
    conv: QaapAgentConversation,
    deps: PrepareContextCompactionForTurnDeps,
): QaapAgentConversation {
    if (conv.messages.length < 6 || !shouldCompressConversationPrompt(conv.messages, conv.contextPreamble, conv.contextWindowSize)) {
        return conv;
    }
    const lastUser = conv.messages[conv.messages.length - 1];
    if (lastUser?.role !== 'user') {
        return conv;
    }
    const history = conv.messages.slice(0, -1);
    const { compressed } = partitionConversationHistory(history);
    if (compressed.length === 0) {
        return conv;
    }
    const existing = conv.contextCompaction;
    if (existing?.status === 'complete' && existing.compactedMessageCount >= compressed.length && existing.summary?.trim()) {
        return conv;
    }
    const now = Date.now();
    const running: QaapContextCompaction = {
        status: 'running',
        startedAt: now,
        compactedMessageCount: compressed.length,
        sourceMessageCount: conv.messages.length,
    };
    const withRunning: QaapAgentConversation = {
        ...conv,
        contextCompaction: running,
        updatedAt: now,
    };
    deps.conversations.set(conv.id, withRunning);
    deps.fire({ type: 'updated', conversation: toConversationSummary(withRunning) });

    return {
        ...withRunning,
        contextCompaction: {
            ...running,
            status: 'complete',
            summary: deps.buildContextCompactionSummary(compressed),
            completedAt: Date.now(),
        },
        contextUsageEstimated: true,
        contextWindowSize: conv.contextWindowSize ?? DEFAULT_QAAP_CONTEXT_WINDOW,
        updatedAt: Date.now(),
    };
}

// ─── DI-extracted: sweepZombieStreamingTurns + forceStopZombieTurn ───────────

export interface SweepZombieStreamingTurnsDeps {
    conversations: Map<string, QaapAgentConversation>;
    pendingApprovalSince(conv: QaapAgentConversation, turnStartMs: number): number | undefined;
    /** Approval-wait totals per running turn; the cap counts working time with them. */
    turnWaitLedger: QaapTurnWaitLedger;
    forceStopZombieTurn(turn: QaapExpiredStreamingTurn, limits: QaapTurnWatchdogLimits): boolean;
    getActiveTaskIdsForConversation(conversationId: string): readonly string[];
    interruptStreamingTurnForRestart(conversationId: string, nowMs: number): boolean;
    flushPersist(): void;
}

export function sweepZombieStreamingTurns(
    nowMs: number,
    options: { readonly resetSurvivorsToIdle?: boolean } | undefined,
    deps: SweepZombieStreamingTurnsDeps,
): boolean {
    const limits: QaapTurnWatchdogLimits = {
        idleMinutes: resolveQaapTurnIdleMinutes(process.env[QAAP_TURN_IDLE_MINUTES_ENV]),
        maxTurnMinutes: resolveQaapMaxTurnMinutes(process.env[QAAP_MAX_TURN_MINUTES_ENV]),
    };
    const streaming: QaapStreamingTurnSnapshot[] = [];
    const activeWaitKeys = new Set<string>();
    const iterable = deps.conversations instanceof QaapTrackedConversationMap
        ? deps.conversations.hotValues()
        : deps.conversations.values();
    for (const conv of iterable) {
        if (conv.status !== 'streaming') {
            continue;
        }
        // A turn paused on a pending approval is NOT a zombie — the user is being asked to
        // approve a tool. Pausing it at the watchdog with a misleading timeout
        // message punishes a present user who simply took a while to decide; the task idle-timer
        // already makes the same exception. Pending requests only exist while the runner is up,
        // so a stale post-restart turn (runner empty) is still reset/finalized normally. (REL-5)
        // It is still capped (QAAP_APPROVAL_WAIT_MAX_MINUTES) so an abandoned approval cannot hold
        // a run and its slot forever.
        const streamingSinceMs = resolveStreamingSinceMs(conv);
        if (streamingSinceMs !== undefined) {
            const approvalSinceMs = deps.pendingApprovalSince(conv, streamingSinceMs);
            const waitKey = turnWaitKey(conv.id, resolveStreamingTurnTaskId(conv) ?? '');
            const wait = deps.turnWaitLedger.observe(waitKey, nowMs, approvalSinceMs);
            activeWaitKeys.add(waitKey);
            // The idle clock restarts at the last sweep that saw the approval pending, so the
            // answer does not leave a silent gap that the wait itself caused.
            const activityMs = resolveLastTurnActivityMs(conv);
            streaming.push({
                conversationId: conv.id,
                streamingSinceMs,
                lastActivityMs: wait.lastWaitSeenMs === undefined
                    ? activityMs
                    : Math.max(activityMs ?? streamingSinceMs, wait.lastWaitSeenMs),
                hasLiveTask: deps.getActiveTaskIdsForConversation(conv.id).length > 0,
                approvalSinceMs,
                waitedMs: wait.waitedMs,
            });
        }
    }
    // Turns that ended or changed task leave the ledger, so their waits do not carry over.
    deps.turnWaitLedger.retainOnly(activeWaitKeys);
    const expiredById = new Map(findExpiredStreamingTurns(streaming, nowMs, limits).map(turn => [turn.conversationId, turn]));
    let changed = false;
    for (const turn of streaming) {
        const expired = expiredById.get(turn.conversationId);
        // At startup every surviving turn went quiet because the backend was down: the restart,
        // not the agent's silence, is why it stopped — keep the restart copy for those.
        if (expired && !(options?.resetSurvivorsToIdle && expired.cause === 'idle')) {
            if (deps.forceStopZombieTurn(expired, limits)) {
                changed = true;
            }
        } else if (options?.resetSurvivorsToIdle) {
            // A turn auto-resumed earlier in the same restore now owns a live task, so it is no
            // longer a zombie — leave it running instead of interrupting it. (taskToConversation
            // starts empty on boot, so only just-resumed turns have an entry here.)
            if (deps.getActiveTaskIdsForConversation(turn.conversationId).length > 0) {
                continue;
            }
            if (deps.interruptStreamingTurnForRestart(turn.conversationId, nowMs)) {
                changed = true;
            }
        }
    }
    if (changed) {
        deps.flushPersist();
    }
    return changed;
}

export interface ForceStopZombieTurnDeps {
    conversations: Map<string, QaapAgentConversation>;
    taskToConversation: Map<string, { agentMessageId?: string }>;
    taskRunner: { cancel(taskId: string, options?: QaapAgentTaskCancelOptions): void; list(): readonly QaapAgentTask[] };
    /** See {@link QaapAgentConversationStoreContext.turnWatchdogPausedTaskIds}. */
    turnWatchdogPausedTaskIds: Set<string>;
    appendRunCancelledTrace(conv: QaapAgentConversation, agentMessageId: string | undefined, reason: string): QaapAgentConversation;
    finalizeStreamingAgentMessage(conv: QaapAgentConversation, agentMessageId: string | undefined, reason: string): QaapAgentConversation;
    markTurnFailed(conv: QaapAgentConversation, info: { userMessageId: string; agentMessageId: string | undefined; reason: string }): { conv: QaapAgentConversation; agentMessageId?: string };
    publishFinalizedAgentMessage(conversationId: string, conv: QaapAgentConversation, agentMessageId: string | undefined): void;
    fire(event: QaapAgentConversationEvent): void;
}

/**
 * Pause a turn the watchdog found silent for too long or past the absolute cap: stop its task and
 * record the shared timeout reason, which reads as "Timed out" and offers Continue rather than Retry.
 */
export function forceStopZombieTurn(
    turn: QaapExpiredStreamingTurn,
    limits: QaapTurnWatchdogLimits,
    deps: ForceStopZombieTurnDeps,
): boolean {
    const { conversationId } = turn;
    const conv = deps.conversations.get(conversationId);
    if (!conv || conv.status !== 'streaming') {
        return false;
    }
    const reason = buildQaapTurnWatchdogMessage(turn.cause, limits, turn.limitMinutes);
    const lastUser = [...conv.messages].reverse().find(message => message.role === 'user' && message.taskId);
    const turnRef = lastUser?.taskId ? deps.taskToConversation.get(lastUser.taskId) : undefined;
    if (lastUser?.taskId) {
        // Stop the run as `interrupted`, not `cancelled`: the user did not cancel it, and an
        // interrupted task offers Continue. The marker tells the synchronous settle below that
        // the watchdog owns the reason (it skips the user-cancel trace and model fallback).
        const pausedTaskIds = [lastUser.taskId, ...collectSubtasksForLeader(lastUser.taskId, deps.taskRunner.list())
            .filter(subtask => subtask.state === 'running')
            .map(subtask => subtask.id)];
        for (const taskId of pausedTaskIds) {
            deps.turnWatchdogPausedTaskIds.add(taskId);
            try {
                deps.taskRunner.cancel(taskId, { interrupt: true, pauseCause: { cause: turn.cause, limitMinutes: turn.limitMinutes } });
            } finally {
                deps.turnWatchdogPausedTaskIds.delete(taskId);
            }
        }
    }
    // Re-read: stopping the task above can synchronously settle it through the normal
    // task-outcome path first — our watchdog message below is the one that should stick,
    // so it must be layered on top of the latest state.
    const latest = deps.conversations.get(conversationId) ?? conv;
    const agentMessageId = turnRef?.agentMessageId
        ?? (latest.messages[latest.messages.length - 1]?.role === 'agent'
            ? latest.messages[latest.messages.length - 1].id
            : undefined);
    const withTrace = deps.appendRunCancelledTrace(latest, agentMessageId, reason);
    const finalized = deps.finalizeStreamingAgentMessage(withTrace, agentMessageId, reason);
    const failed = deps.markTurnFailed(finalized, {
        userMessageId: lastUser?.id ?? latest.messages[latest.messages.length - 1]?.id ?? '',
        agentMessageId,
        reason,
    });
    const resolvedAgentMessageId = failed.agentMessageId ?? agentMessageId;
    // A watchdog pause is maintenance, not activity: keep the last real `updatedAt`.
    const next: QaapAgentConversation = { ...failed.conv, updatedAt: latest.updatedAt };
    deps.conversations.set(conversationId, next);
    deps.publishFinalizedAgentMessage(conversationId, next, resolvedAgentMessageId);
    deps.fire({ type: 'updated', conversation: toConversationSummary(next) });
    console.warn(
        `[qaap-agent-conversation-watchdog] paused conversation ${conversationId} (${turn.cause}): `
        + `${turn.elapsedMs}ms streaming, ${turn.idleMs}ms without output `
        + `(idle limit ${limits.idleMinutes}m, max ${limits.maxTurnMinutes}m).`,
    );
    return true;
}

// ─── DI-extracted: applyAccumulatorStructuredOutput (6 this. refs) ────────────

export interface ApplyAccumulatorStructuredOutputDeps {
    conversations: Map<string, QaapAgentConversation>;
    agentStreamByTaskId: Map<string, QaapAgentStreamAccumulator>;
    taskToConversation: Map<string, QaapConversationTaskRef>;
    fireAgentMessageWireUpdate(conversationId: string, cwd: string, agentId: string, message: QaapAgentMessage): void;
    fire(event: QaapAgentConversationEvent): void;
    schedulePersist(): void;
}

export function applyAccumulatorStructuredOutput(
    taskId: string,
    ref: QaapConversationTaskRef,
    agentId: string,
    deps: ApplyAccumulatorStructuredOutputDeps,
): void {
    const conv = deps.conversations.get(ref.conversationId);
    const stream = deps.agentStreamByTaskId.get(taskId);
    if (!conv || !stream) {
        return;
    }
    const segments = [...stream.getSegments()];
    const content = stream.getDisplayText();
    const now = Date.now();
    const existingAgentMessage = ref.agentMessageId
        ? conv.messages.find(message => message.id === ref.agentMessageId)
        : undefined;
    const traceEvents = mergeAccumulatorTraceEvents(existingAgentMessage?.traceEvents, stream);
    if (!content && segments.length === 0 && traceEvents.length === 0) {
        return;
    }
    let agentMessageId = ref.agentMessageId;
    let messages: QaapAgentMessage[];
    if (!agentMessageId) {
        agentMessageId = randomUUID();
        ref.agentMessageId = agentMessageId;
        deps.taskToConversation.set(taskId, ref);
        const message: QaapAgentMessage = preferTraceFirstAgentMessageStorage(materializeAgentMessageForApi({
            id: agentMessageId,
            role: 'agent',
            content: content || '…',
            segments,
            ...(traceEvents ? { traceEvents } : {}),
            createdAt: now,
            /** See the sibling creation site: the run this message belongs to. */
            runUserMessageId: ref.userMessageId,
            /** See the sibling creation site: live-run marker for the per-run stop. */
            runActive: true,
        }));
        messages = [...conv.messages, message];
        deps.fireAgentMessageWireUpdate(conv.id, conv.cwd, agentId, message);
    } else {
        messages = conv.messages.map(message => message.id === agentMessageId
            ? preferTraceFirstAgentMessageStorage(materializeAgentMessageForApi({
                ...message,
                content: content || message.content,
                segments: segments.length > 0 ? segments : message.segments,
                ...(traceEvents ? { traceEvents } : {}),
            }))
            : message
        );
        const updated = messages.find(message => message.id === agentMessageId);
        if (updated) {
            deps.fireAgentMessageWireUpdate(conv.id, conv.cwd, agentId, updated);
        }
    }
    const next: QaapAgentConversation = {
        ...conv,
        status: 'streaming',
        updatedAt: now,
        messages,
        ...(totalTokensFromContextUsage(conv.contextUsage) === 0 ? { contextUsageEstimated: true } : {}),
        contextWindowSize: conv.contextWindowSize ?? DEFAULT_QAAP_CONTEXT_WINDOW,
    };
    deps.conversations.set(conv.id, next);
    deps.fire({ type: 'updated', conversation: toConversationSummary(next) });
    deps.schedulePersist();
}

// ─── DI-extracted: fireAgentMessageWireUpdate (4 this. refs) ─────────────────

export interface FireAgentMessageWireUpdateDeps {
    lastWireMessageById: Map<string, QaapAgentMessageWireSnapshot>;
    stageWireMetricsBaseline(conversationId: string, messageId: string, event: QaapAgentConversationEvent): void;
    fire(event: QaapAgentConversationEvent): void;
}

const LAST_WIRE_MESSAGE_CACHE_LIMIT = 256;

function setBoundedLastWireMessage(
    map: Map<string, QaapAgentMessageWireSnapshot>,
    messageId: string,
    snapshot: QaapAgentMessageWireSnapshot,
): void {
    map.delete(messageId);
    map.set(messageId, snapshot);
    while (map.size > LAST_WIRE_MESSAGE_CACHE_LIMIT) {
        const oldest = map.keys().next().value;
        if (oldest === undefined) {
            break;
        }
        map.delete(oldest);
    }
}

export function fireAgentMessageWireUpdate(
    conversationId: string,
    cwd: string,
    agentId: string,
    message: QaapAgentMessage,
    options: { forceFullMessage?: boolean } | undefined,
    deps: FireAgentMessageWireUpdateDeps,
): void {
    const snapshot = toAgentMessageWireSnapshot(message);
    if (options?.forceFullMessage) {
        setBoundedLastWireMessage(deps.lastWireMessageById, message.id, snapshot);
        const wireMessage = {
            type: 'message' as const,
            conversationId,
            cwd,
            message,
        };
        deps.stageWireMetricsBaseline(conversationId, message.id, wireMessage);
        deps.fire({
            ...wireMessage,
            message: compressAgentMessageForWire(toAgentMessageWirePayload(message)),
        });
        return;
    }
    const previous = deps.lastWireMessageById.get(message.id);
    const delta = computeAgentMessageWireDelta(previous, snapshot, agentId);
    if (delta.kind === 'noop') {
        return;
    }
    setBoundedLastWireMessage(deps.lastWireMessageById, message.id, snapshot);
    if (delta.kind === 'message_start' || delta.kind === 'replace') {
        const wireMessage = {
            type: 'message' as const,
            conversationId,
            cwd,
            message: delta.message,
        };
        deps.stageWireMetricsBaseline(conversationId, message.id, wireMessage);
        deps.fire({
            ...wireMessage,
            message: compressAgentMessageForWire(delta.message),
        });
        return;
    }
    const wireDelta = {
        type: 'message_delta' as const,
        conversationId,
        cwd,
        messageId: message.id,
        delta,
    };
    deps.stageWireMetricsBaseline(conversationId, message.id, wireDelta);
    deps.fire({
        ...wireDelta,
        delta: compressAgentMessageWireDeltaForWire(delta),
    });
}
