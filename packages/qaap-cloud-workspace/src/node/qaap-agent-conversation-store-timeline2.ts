// Extracted from qaap-agent-conversation-store.ts
import type { QaapAgentConversationStoreContext } from './qaap-agent-conversation-store-context';

import { randomUUID } from 'crypto';

import * as fs from 'fs';
import * as path from 'path';
import { QAAP_AGENT_CONVERSATION_API_PATH, QaapAgentConversation, QaapAgentConversationTurnPhase, QaapAgentMessage, QaapCreateAgentConversationRequest, toConversationSummary } from '../common/qaap-agent-conversation';

import { usesAgUiCliTranscriptStream, usesStructuredAgentTranscript } from '@theia/qaap-shared-core/lib/common/qaap-agent-task-client';

import { DEFAULT_QAAP_CONTEXT_WINDOW, totalTokensFromContextUsage } from '@theia/qaap-shared-core/lib/common/qaap-agent-context-usage';

import { areAllSubtasksSettled, buildTeamSynthesisUserMessage, collectSubtasksForLeader, countFailedSubtasks, formatSubtaskMailboxMessage } from '../common/qaap-team-mailbox';

import { resolveTaskAgentModel, type QaapAgentTask, type QaapAgentTaskEvent } from '../common/qaap-agent-task';

import { logQaapTurnTiming, QaapConversationStreamMetricsCollector } from '@theia/qaap-shared-core/lib/common/qaap-agent-stream-metrics';

import { preferTraceFirstAgentMessageStorage } from '@theia/qaap-shared-core/lib/common/qaap-transcript-trace-backfill';

import { mergeAccumulatorTraceEvents } from '@theia/qaap-shared-core/lib/common/qaap-cli-transcript-stream';

import { mergeSegmentTraceEvents } from '@theia/qaap-shared-core/lib/common/qaap-transcript-trace-model';

import { agentMessageHasVisualVerificationMarker, buildQaapVisualFlowMarkdown, buildQaapVisualVerificationFailureMarkdown, type QaapPreviewVisualValidationResult, type QaapVisualFlowStepEvidence } from '@theia/qaap-shared-core/lib/common/qaap-visual-verification';

import { type ComposerGitActionDisplayMetadata } from '@theia/qaap-shared-core/lib/common/qaap-composer-git-action-display';

import { conversationUserMessageTaskIds } from './qaap-tracked-conversation-map';
import { filterPostAgentPhaseChunk, parseStructuredLog as parseStructuredLogHelper } from './qaap-agent-conversation-store-helpers';

import { recordGitAction as recordGitActionHelper } from './qaap-agent-conversation-store-helpers2';

import { normalizeQaapAgUiEventType, type QaapAgUiEvent } from '@theia/qaap-shared-core/lib/common/qaap-ag-ui-transcript-adapter';

import { type QaapConversationTaskRef } from './qaap-agent-conversation-store-constants';

export async function recordVisualVerificationFlowExtracted(ctx: QaapAgentConversationStoreContext, conversationId: string,
        steps: readonly { label: string; evidenceId: string; result: QaapPreviewVisualValidationResult }[],
        targetAgentMessageId: string,
        previewUrl?: string, ): Promise<QaapAgentConversation | undefined> {
        const conv = ctx.conversations.get(conversationId);
        if (!conv || steps.length === 0) {
            return undefined;
        }
        const target = ctx.resolveVisualEvidenceTarget(conv, targetAgentMessageId);
        if (!target) {
            return undefined;
        }
        if (agentMessageHasVisualVerificationMarker(target)) {
            return conv;
        }
        if (ctx.visualVerificationInFlight.has(conversationId)) {
            return conv;
        }
        ctx.visualVerificationInFlight.add(conversationId);
        try {
            const directory = ctx.visualEvidenceDirectory(conversationId);
            const evidenceSteps: QaapVisualFlowStepEvidence[] = [];
            for (const step of steps) {
                if (!/^[a-f\d-]{36}$/i.test(step.evidenceId)
                    || !fs.existsSync(path.join(directory, `${step.evidenceId}.png`))) {
                    return undefined;
                }
                evidenceSteps.push({
                    label: step.label,
                    imageUrl: `${QAAP_AGENT_CONVERSATION_API_PATH}/${encodeURIComponent(conversationId)}`
                        + `/visual-verifications/${encodeURIComponent(step.evidenceId)}`,
                    result: step.result,
                });
            }
            const next = ctx.attachVisualVerificationBlock(conv, target, buildQaapVisualFlowMarkdown(evidenceSteps, previewUrl));
            void ctx.sweepUnreferencedVisualEvidence(conversationId).catch(() => undefined);
            return evidenceSteps.some(step => step.result.status === 'failed')
                ? await ctx.continueVisualRepairLoop(conversationId, target.id, { propose: true })
                : next;
        } finally {
            ctx.visualVerificationInFlight.delete(conversationId);
        }
}

export async function recordVisualVerificationFailureExtracted(ctx: QaapAgentConversationStoreContext, conversationId: string,
        reason: string,
        targetAgentMessageId: string,
        retryForCodeChanges: boolean = true, ): Promise<QaapAgentConversation | undefined> {
        const trimmed = reason.trim().slice(0, 500);
        const conv = ctx.conversations.get(conversationId);
        if (!conv || !trimmed) {
            return undefined;
        }
        const target = ctx.resolveVisualEvidenceTarget(conv, targetAgentMessageId);
        if (!target) {
            return undefined;
        }
        if (agentMessageHasVisualVerificationMarker(target) || ctx.visualVerificationInFlight.has(conversationId)) {
            return conv;
        }
        ctx.visualVerificationInFlight.add(conversationId);
        try {
            const next = ctx.attachVisualVerificationBlock(
                conv,
                target,
                buildQaapVisualVerificationFailureMarkdown(trimmed, retryForCodeChanges),
            );
            return retryForCodeChanges
                ? await ctx.continueVisualRepairLoop(conversationId, target.id, { propose: true })
                : next;
        } finally {
            ctx.visualVerificationInFlight.delete(conversationId);
        }
}

export function recordGitActionExtracted(ctx: QaapAgentConversationStoreContext, conversationId: string,
        metadata: ComposerGitActionDisplayMetadata,
        options: {
            readonly messageId?: string;
            readonly replaceMessageId?: string;
            readonly baselineCommit?: string;
        } = {}, ): QaapAgentConversation | undefined {
        return recordGitActionHelper(conversationId, metadata, options, {
            getConversation: id => ctx.conversations.get(id),
            setConversation: (id, c) => ctx.conversations.set(id, c),
            fire: e => ctx.fire(e),
            persist: () => ctx.persist(),
        });
}

export function readVisualVerificationExtracted(ctx: QaapAgentConversationStoreContext, conversationId: string, evidenceId: string): Buffer | undefined {
        if (!ctx.conversations.has(conversationId) || !/^[a-f\d-]{36}$/i.test(evidenceId)) {
            return undefined;
        }
        try {
            return fs.readFileSync(path.join(ctx.visualEvidenceDirectory(conversationId), `${evidenceId}.png`));
        } catch {
            return undefined;
        }
}

/** Outcomes of the tasks whose reply is being stored, by store: what a task ended with is known only then. */
const settlingTasks = new WeakMap<QaapAgentConversationStoreContext, Map<string, Promise<unknown>>>();

function rememberSettlingTask(ctx: QaapAgentConversationStoreContext, taskId: string, outcome: Promise<unknown>): void {
        const settling = settlingTasks.get(ctx) ?? new Map<string, Promise<unknown>>();
        settlingTasks.set(ctx, settling);
        settling.set(taskId, outcome);
        const forget = (): void => { settling.delete(taskId); };
        outcome.then(forget, forget);
}

/** How the turn of a task that just ended is being recorded, while it is. */
export function settlingTaskOutcome(ctx: QaapAgentConversationStoreContext, taskId: string): Promise<unknown> | undefined {
        return settlingTasks.get(ctx)?.get(taskId);
}

export function onTaskChangedExtracted(ctx: QaapAgentConversationStoreContext, event: QaapAgentTaskEvent): void {
        if (event.type === 'reordered') {
            return;
        }
        const ref = ctx.taskToConversation.get(event.task.id);
        if (ref) {
            ctx.recordTaskLatencyMarks(ref.conversationId, event.task);
            if (event.type === 'output') {
                ctx.applyTaskOutput(event.task.id, ref, event.chunk);
                return;
            }
            const task = event.task;
            if (task.state === 'running' || task.state === 'queued') {
                // `created` again when a queued task starts: the wait is over.
                applyTaskTurnPhase(ctx, ref.conversationId, task);
                return; // otherwise only react when the turn settles
            }
            ctx.taskToConversation.delete(task.id);
            clearConversationTurnPhase(ctx, ref.conversationId);
            logQaapTurnTiming({
                conversationId: ref.conversationId,
                agentId: task.agentId,
                modelId: resolveTaskAgentModel(task)?.modelId,
                sentAt: task.createdAt,
                spawnAt: task.latencyMarks?.spawn_start,
                firstOutputAt: task.latencyMarks?.first_stdout_chunk,
                firstAssistantOutputAt: ref.firstAssistantOutputAt,
                latencyMarks: task.latencyMarks,
                endedAt: task.finishedAt ?? Date.now(),
            });
            // The graph settle is DEFERRED until the outcome flow finishes: a retriable failure
            // must become the run's `retry:model` edge (which steals the claim below), never a
            // premature terminal report racing the decision.
            const outcome = ctx.applyTaskOutcome(ref, task);
            rememberSettlingTask(ctx, task.id, outcome);
            void outcome.then(
                outcome => ctx.settleChatTurnRun(task, outcome),
                error => {
                    // Materialization must not strand the control-plane run. Fall back to the raw
                    // task state when an unexpected projection error prevents finer classification.
                    ctx.settleChatTurnRun(task);
                    console.warn('[qaap-agent-conversation-store] failed to apply a task outcome:', error);
                },
            );
            return;
        }
        if (event.type === 'output' || event.type === 'created') {
            return;
        }
        const task = event.task;
        if (!task.parentId || task.state === 'running' || task.state === 'queued') {
            return;
        }
        void ctx.deliverSubtaskMailbox(task);
}

/** Map the runner's wait for a slot, or its live verification phase, onto the conversation (`turnPhase`) and announce it. */
function applyTaskTurnPhase(ctx: QaapAgentConversationStoreContext, conversationId: string, task: QaapAgentTask): void {
    const conv = ctx.conversations.get(conversationId);
    if (!conv) {
        return;
    }
    const turnPhase = resolveConversationTurnPhase(task);
    if (JSON.stringify(turnPhase) === JSON.stringify(conv.turnPhase)) {
        return;
    }
    const next: QaapAgentConversation = { ...conv, turnPhase };
    ctx.conversations.set(conversationId, next);
    ctx.fire({ type: 'updated', conversation: toConversationSummary(next) });
}

/** Drop a stale verification phase once the turn settles (the settle itself fires the update). */
function clearConversationTurnPhase(ctx: QaapAgentConversationStoreContext, conversationId: string): void {
    const conv = ctx.conversations.get(conversationId);
    if (conv?.turnPhase) {
        ctx.conversations.set(conversationId, { ...conv, turnPhase: undefined });
    }
}

/** Conversation-level live phase of a task: waiting for a slot, verifying, or `undefined`. */
export function resolveConversationTurnPhase(task: Pick<QaapAgentTask, 'state' | 'verificationPhase'> & Partial<Pick<QaapAgentTask, 'waitingFor' | 'createdAt'>>): QaapAgentConversationTurnPhase | undefined {
    if (task.state === 'queued') {
        return task.waitingFor && {
            kind: 'waiting', status: 'queued', attempt: 0, maxAttempts: 0, startedAt: task.createdAt ?? 0,
            waitingFor: task.waitingFor.reason, ...(task.waitingFor.limit !== undefined ? { limit: task.waitingFor.limit } : {}),
            ...(task.waitingFor.upgradable ? { upgradable: true } : {}),
        };
    }
    const phase = task.verificationPhase;
    if (task.state !== 'running' || !phase) {
        return undefined;
    }
    return {
        kind: 'verifying',
        status: phase.status,
        attempt: phase.attempt,
        maxAttempts: phase.maxAttempts,
        startedAt: phase.startedAt,
    };
}

export function recordTaskLatencyMarksExtracted(ctx: QaapAgentConversationStoreContext, conversationId: string, task: QaapAgentTask): void {
        for (const [mark, at] of Object.entries(task.latencyMarks ?? {})) {
            ctx.streamMetrics.recordLatencyMark(
                conversationId,
                mark as Parameters<QaapConversationStreamMetricsCollector['recordLatencyMark']>[1],
                at,
            );
        }
}

export function recordSubmitLatencyMarksExtracted(ctx: QaapAgentConversationStoreContext, conversationId: string,
        latencyMarks: QaapCreateAgentConversationRequest['latencyMarks'] | undefined, ): void {
        for (const [mark, at] of Object.entries(latencyMarks ?? {})) {
            if (typeof at !== 'number' || !Number.isFinite(at)) {
                continue;
            }
            ctx.streamMetrics.recordLatencyMark(
                conversationId,
                mark as Parameters<QaapConversationStreamMetricsCollector['recordLatencyMark']>[1],
                at,
            );
        }
}

export async function deliverSubtaskMailboxExtracted(ctx: QaapAgentConversationStoreContext, task: QaapAgentTask): Promise<void> {
        if (ctx.subtaskMailboxDelivered.has(task.id)) {
            return;
        }
        const leaderTaskId = ctx.resolveLeaderTaskId(task);
        const conversationId = leaderTaskId ? ctx.findConversationIdForLeaderTask(leaderTaskId) : undefined;
        if (!conversationId) {
            return;
        }
        const conv = ctx.conversations.get(conversationId);
        if (!conv) {
            return;
        }
        ctx.subtaskMailboxDelivered.add(task.id);
        const detail = await ctx.taskRunner.detail(task.id);
        const log = ctx.filterAgentLogChunk((detail?.log ?? '').trim());
        const leaderUserMessageId = leaderTaskId ? ctx.taskToConversation.get(leaderTaskId)?.userMessageId : undefined;
        const message: QaapAgentMessage = {
            id: randomUUID(),
            role: 'agent',
            content: formatSubtaskMailboxMessage(task, log),
            createdAt: Date.now(),
            // Belongs to the leader's run, which is not necessarily the last user message once a
            // peer run has posted one in the meantime.
            ...(leaderUserMessageId ? { runUserMessageId: leaderUserMessageId } : {}),
        };
        const next: QaapAgentConversation = {
            ...conv,
            messages: [...conv.messages, message],
            updatedAt: Date.now(),
        };
        ctx.conversations.set(conversationId, next);
        ctx.fire({ type: 'message', conversationId, cwd: next.cwd, message });
        ctx.fire({ type: 'updated', conversation: toConversationSummary(next) });
        void ctx.persist();
        if (leaderTaskId) {
            ctx.maybeTriggerTeamSynthesis(leaderTaskId, conversationId);
        }
}

export function resolveLeaderTaskIdExtracted(ctx: QaapAgentConversationStoreContext, task: QaapAgentTask): string | undefined {
        let leaderId = task.parentId;
        if (!leaderId) {
            return undefined;
        }
        const visited = new Set<string>();
        while (leaderId && !visited.has(leaderId)) {
            visited.add(leaderId);
            const parent = ctx.findTaskById(leaderId);
            if (parent?.parentId) {
                leaderId = parent.parentId;
            } else {
                return leaderId;
            }
        }
        return undefined;
}

export function findConversationIdForLeaderTaskExtracted(ctx: QaapAgentConversationStoreContext, leaderTaskId: string): string | undefined {
        const active = ctx.taskToConversation.get(leaderTaskId);
        if (active) {
            return active.conversationId;
        }
        for (const [conversationId, taskIds] of conversationUserMessageTaskIds(ctx.conversations)) {
            if (taskIds.includes(leaderTaskId)) {
                return conversationId;
            }
        }
        return undefined;
}

export function maybeTriggerTeamSynthesisExtracted(ctx: QaapAgentConversationStoreContext, leaderTaskId: string, conversationId: string): void {
        if (ctx.teamSynthesisTriggeredForLeader.has(leaderTaskId)) {
            return;
        }
        const conv = ctx.conversations.get(conversationId);
        if (!conv || conv.paused) {
            return;
        }
        const subtasks = collectSubtasksForLeader(leaderTaskId, ctx.taskRunner.list());
        if (!areAllSubtasksSettled(subtasks)) {
            return;
        }
        if (!subtasks.every(subtask => ctx.subtaskMailboxDelivered.has(subtask.id))) {
            return;
        }
        if (conv.status === 'streaming') {
            ctx.pendingTeamSynthesisForLeader.add(leaderTaskId);
            return;
        }
        ctx.pendingTeamSynthesisForLeader.delete(leaderTaskId);
        ctx.teamSynthesisTriggeredForLeader.add(leaderTaskId);
        const synthesisMessage = buildTeamSynthesisUserMessage(subtasks.length, countFailedSubtasks(subtasks));
        try {
            ctx.postUserMessage(conversationId, synthesisMessage);
        } catch {
            ctx.teamSynthesisTriggeredForLeader.delete(leaderTaskId);
        }
}

export function finishLeaderTurnAndMaybeSynthesizeExtracted(ctx: QaapAgentConversationStoreContext, conversationId: string,
        leaderTaskId: string,
        next: QaapAgentConversation, ): void {
        ctx.conversations.set(conversationId, next);
        ctx.fire({ type: 'updated', conversation: toConversationSummary(next) });
        ctx.flushPersist();
        ctx.pendingTeamSynthesisForLeader.delete(leaderTaskId);
        ctx.maybeTriggerTeamSynthesis(leaderTaskId, conversationId);
}

export function applyTaskOutputExtracted(ctx: QaapAgentConversationStoreContext, taskId: string,
        ref: QaapConversationTaskRef,
        chunk: string, ): void {
        const conv = ctx.conversations.get(ref.conversationId);
        // The reviewer and the verification command stream into the same task log: keep them out of the reply.
        const phase = filterPostAgentPhaseChunk(chunk, ref.inPostAgentPhase === true);
        ref.inPostAgentPhase = phase.inPostAgentPhase;
        const filtered = phase.text ? ctx.filterAgentLogChunk(phase.text) : '';
        if (!conv || !filtered) {
            return;
        }
        const agentId = ref.turnAgentId;
        if (usesAgUiCliTranscriptStream(agentId)) {
            ctx.applyAgUiTaskOutput(taskId, ref, filtered, agentId);
            return;
        }
        const now = Date.now();
        const usesSegmentStream = usesStructuredAgentTranscript(agentId);
        let content: string;
        let segments: QaapAgentMessage['segments'];
        const stream = ctx.ensureAgentStream(taskId, agentId);
        if (stream) {
            stream.push(filtered);
            segments = [...stream.getSegments()];
            content = stream.getDisplayText();
        } else {
            content = filtered;
            segments = undefined;
        }
        const existingAgentMessage = ref.agentMessageId
            ? conv.messages.find(message => message.id === ref.agentMessageId)
            : undefined;
        const traceEvents = usesSegmentStream && stream
            ? mergeAccumulatorTraceEvents(existingAgentMessage?.traceEvents, stream)
            : usesSegmentStream && segments?.length
                ? mergeSegmentTraceEvents(existingAgentMessage?.traceEvents, segments)
                : undefined;
        if (!content && (!segments || segments.length === 0) && !(traceEvents?.length)) {
            return;
        }
        if (ref.firstAssistantOutputAt === undefined) {
            ref.firstAssistantOutputAt = now;
            ctx.streamMetrics.recordLatencyMark(ref.conversationId, 'first_assistant_output', now);
        }
        let agentMessageId = ref.agentMessageId;
        let messages: QaapAgentMessage[];
        if (!agentMessageId) {
            agentMessageId = randomUUID();
            ref.agentMessageId = agentMessageId;
            ctx.taskToConversation.set(taskId, ref);
            const message: QaapAgentMessage = preferTraceFirstAgentMessageStorage({
                id: agentMessageId,
                role: 'agent',
                content: content || '…',
                segments,
                ...(traceEvents ? { traceEvents } : {}),
                createdAt: now,
                // The run that owns this message. Sealed here, at creation, because the append
                // position stops identifying the turn as soon as a peer run interleaves.
                runUserMessageId: ref.userMessageId,
                // Marks the message as the live end of a run. With several agents in one session
                // the conversation status can no longer say which turns are still working, and the
                // per-run stop must only appear on the ones that are.
                runActive: true,
            });
            messages = [...conv.messages, message];
            ctx.fireAgentMessageWireUpdate(conv.id, conv.cwd, agentId, message);
        } else {
            messages = conv.messages.map(message => message.id === agentMessageId
                ? preferTraceFirstAgentMessageStorage({
                    ...message,
                    content: usesSegmentStream ? (content || message.content) : `${message.content}${filtered}`,
                    segments: usesSegmentStream ? (segments ?? message.segments) : undefined,
                    ...(usesSegmentStream && traceEvents ? { traceEvents } : {}),
                })
                : message
            );
            const updated = messages.find(message => message.id === agentMessageId);
            if (updated) {
                ctx.fireAgentMessageWireUpdate(conv.id, conv.cwd, agentId, updated);
            }
        }
        const next: QaapAgentConversation = {
            ...conv,
            status: 'streaming',
            updatedAt: now,
            messages,
            ...(totalTokensFromContextUsage(conv.contextUsage) === 0 ? { contextUsageEstimated: true } : {}),
            contextWindowSize: conv.contextWindowSize ?? DEFAULT_QAAP_CONTEXT_WINDOW,
            providerRetry: stream?.getProviderRetry?.(),
        };
        ctx.conversations.set(conv.id, next);
        ctx.fire({ type: 'updated', conversation: toConversationSummary(next) });
        ctx.schedulePersist();
}

/** AG-UI emitters (one per run) that have produced at least one transcript event. */
const agUiEmittersWithEvents = new WeakSet<object>();

interface CoalesceableAppendDescriptor {
    readonly kind: 'TOOL_CALL_ARGS' | 'TEXT_MESSAGE_CONTENT' | 'REASONING_MESSAGE_CONTENT';
    readonly id: string;
    readonly delta: string;
}

function readEventString(event: QaapAgUiEvent, first: string, second: string): string | undefined {
    const a = event[first];
    if (typeof a === 'string') {
        return a;
    }
    const b = event[second];
    return typeof b === 'string' ? b : undefined;
}

function describeCoalesceableAppend(event: QaapAgUiEvent): CoalesceableAppendDescriptor | undefined {
    const type = normalizeQaapAgUiEventType(event.type);
    if (type === 'TOOL_CALL_ARGS') {
        const id = readEventString(event, 'toolCallId', 'tool_call_id');
        const delta = readEventString(event, 'delta', 'args');
        return id && delta !== undefined ? { kind: 'TOOL_CALL_ARGS', id, delta } : undefined;
    }
    if (type === 'TEXT_MESSAGE_CONTENT') {
        const id = readEventString(event, 'messageId', 'message_id');
        const delta = readEventString(event, 'delta', 'content');
        return id && delta !== undefined ? { kind: 'TEXT_MESSAGE_CONTENT', id, delta } : undefined;
    }
    if (type === 'REASONING_MESSAGE_CONTENT' || type === 'REASONING_MESSAGE_CHUNK') {
        const id = readEventString(event, 'messageId', 'message_id');
        const delta = readEventString(event, 'delta', 'content');
        return id && delta !== undefined ? { kind: 'REASONING_MESSAGE_CONTENT', id, delta } : undefined;
    }
    return undefined;
}

function buildCoalescedAppendEvent(descriptor: CoalesceableAppendDescriptor, delta: string): QaapAgUiEvent {
    if (descriptor.kind === 'TOOL_CALL_ARGS') {
        return { type: 'TOOL_CALL_ARGS', toolCallId: descriptor.id, delta };
    }
    return { type: descriptor.kind, messageId: descriptor.id, delta };
}

/**
 * Coalesces consecutive append-only AG-UI deltas for the same target id within a single stdout
 * chunk so bursty chunks avoid redundant conversation updates and wire-delta emissions while
 * preserving every start/end/result/activity boundary in exact order.
 */
export function coalesceAdjacentAgUiAppendEvents(events: readonly QaapAgUiEvent[]): readonly QaapAgUiEvent[] {
    if (events.length <= 1) {
        return events;
    }
    let out: QaapAgUiEvent[] | undefined;
    let pending: CoalesceableAppendDescriptor | undefined;
    let pendingDelta = '';
    const flushPending = (): void => {
        if (pending && out) {
            out.push(buildCoalescedAppendEvent(pending, pendingDelta));
        }
        pending = undefined;
        pendingDelta = '';
    };
    for (let index = 0; index < events.length; index++) {
        const event = events[index];
        const desc = describeCoalesceableAppend(event);
        if (pending) {
            if (desc && desc.kind === pending.kind && desc.id === pending.id) {
                pendingDelta += desc.delta;
                continue;
            }
            flushPending();
        }
        if (desc && index + 1 < events.length) {
            const nextDesc = describeCoalesceableAppend(events[index + 1]);
            if (nextDesc && nextDesc.kind === desc.kind && nextDesc.id === desc.id) {
                if (!out) {
                    out = events.slice(0, index);
                }
                pending = desc;
                pendingDelta = desc.delta;
                continue;
            }
        }
        if (out) {
            out.push(event);
        }
    }
    flushPending();
    return out ?? events;
}

export function applyAgUiTaskOutputExtracted(ctx: QaapAgentConversationStoreContext, taskId: string,
        ref: QaapConversationTaskRef,
        chunk: string,
        agentId: string, ): void {
        const usageStream = ctx.ensureAgentStream(taskId, agentId);
        // Fed for token usage: its segments are only read by the fallback below and when the turn settles.
        if (usageStream?.ingest) {
            usageStream.ingest(chunk);
        } else {
            usageStream?.push(chunk);
        }
        const emitter = ctx.ensureAgUiStream(taskId, agentId);
        const rawEvents = emitter.push(chunk);
        if (rawEvents.length === 0) {
            // QA-003 fallback: persist the accumulator snapshot only while the AG-UI mapping has
            // produced nothing for this run. Once it has, the trace is AG-UI-owned (`text-1`,
            // `text-2`…); rewriting it with the accumulator's ordinal ids (`text-0`…) on every
            // event-less chunk (a partial line, `system`, an already-streamed `assistant`
            // snapshot) flips the ids under the live wire deltas, the client patches an event
            // that no longer exists and the transcript stops painting until the turn settles.
            if (!agUiEmittersWithEvents.has(emitter)) {
                ctx.applyAccumulatorStructuredOutput(taskId, ref, agentId);
            }
            return;
        }
        agUiEmittersWithEvents.add(emitter);
        if (ref.firstAssistantOutputAt === undefined) {
            const firstAt = Date.now();
            ref.firstAssistantOutputAt = firstAt;
            ctx.streamMetrics.recordLatencyMark(ref.conversationId, 'first_assistant_output', firstAt);
        }
        let conv = ctx.conversations.get(ref.conversationId);
        if (!conv) {
            return;
        }
        const events = coalesceAdjacentAgUiAppendEvents(rawEvents);
        const previousAgentMessageId = ref.agentMessageId;
        for (const event of events) {
            // `ref` is passed (not just its ids) so the event lands on THIS run's agent message
            // and so a message created here is written back onto the ref. Resolving the target
            // from the array tail instead would make every concurrent run of the session
            // converge on whichever agent message happens to be last, merging their output.
            const next = ctx.applyAgUiTranscriptEvent(ref.conversationId, event, ref);
            if (next) {
                conv = next;
            }
        }
        if (ref.agentMessageId !== previousAgentMessageId) {
            ctx.taskToConversation.set(taskId, ref);
        }
}

export function parseStructuredLogExtracted(ctx: QaapAgentConversationStoreContext, agentId: string,
        log: string, ): {
        content: string;
        segments: QaapAgentMessage['segments'];
        traceEvents: QaapAgentMessage['traceEvents'];
    } | undefined {
        return parseStructuredLogHelper(agentId, log);
}
