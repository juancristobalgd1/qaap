// Extracted from qaap-agent-conversation-store.ts
import { hasOpenedThreads, isToldInAnotherConversation } from './qaap-agent-conversation-store-tool-pills2';
import { settlingTaskOutcome } from './qaap-agent-conversation-store-timeline2';
import { isQaapPlanCommand, withoutQaapPlanCommand } from '@theia/qaap-shared-core/lib/common/qaap-plan-command';
import { assertQaapConversationWritableHere } from './qaap-handoff-conversation-guard';
import { isTaskPullRequestFlowActive } from './qaap-task-pull-request-flow';
import { neutralizeQaapAgentMentions } from '../common/qaap-agent-delegation-protocol';
import type { QaapAgentEffortLevel } from '@theia/qaap-shared-core/lib/common/qaap-agent-effort';
import { logTurnCreatedExtracted } from './qaap-agent-turn-create-log';
import type { QaapAgentConversationStoreContext } from './qaap-agent-conversation-store-context';

import { randomUUID } from 'crypto';

import { QAAP_GIT_DEFAULT_TIMEOUT_MS, QaapGitBufferRunResult, QaapGitRunResult, type QaapTurnStartGit, runGitAsync, runGitBufferAsync } from './qaap-agent-conversation-store-git';
import { linkConversationToGitBranch } from './qaap-agent-conversation-store-live-status2';

import * as path from 'path';
import type { QaapLinkedPullRequest } from '@theia/qaap-adapters/lib/common/qaap-github-api-types';

import { isQaapWorkspaceContainerPath, QAAP_CONTAINER_CWD_ERROR } from '@theia/qaap-adapters/lib/common/qaap-workspace-container-path';

import { isGoalLoopActive } from '../common/qaap-agent-goal-loop';
import { QAAP_AGENT_ATTACHMENT_MAX_MESSAGE_BYTES, QAAP_AGENT_ATTACHMENT_MAX_PER_MESSAGE, type QaapAgentAttachmentRef } from '@theia/qaap-shared-core/lib/common/qaap-agent-attachment-contract';
import { QAAP_DEFAULT_DELIVERY_MODE, QaapAgentConversation, QaapAgentConversationStatus, QaapAgentConversationSummary, QaapAgentMessage, QaapCreateAgentConversationRequest, QaapLinkConversationsByBranchRequest, QaapMessageDeliveryMode, QaapPendingUserMessage, toConversationSummary, withJoinedQaapInstructions } from '../common/qaap-agent-conversation';

import { agentSupportsModelPicker, QAIQ_AGENT_ID, SHELL_AGENT_ID } from '@theia/qaap-shared-core/lib/common/qaap-agent-task-client';
import { hasActiveBackgroundJob } from '@theia/qaap-shared-core/lib/common/qaap-agent-background-job';
import { isLastTurnCancelled, withNewConversationMessage } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';

import { DEFAULT_QAAP_CONTEXT_WINDOW } from '@theia/qaap-shared-core/lib/common/qaap-agent-context-usage';

import { localizeAgentFailureMessage, localizeMissingCodingAgentMessage } from '@theia/qaap-shared-core/lib/common/qaap-agent-failure-message';

import { assertAgentAllowedOnHostedRuntime } from '@theia/qaap-shared-core/lib/common/qaap-hosted-agent-auth-policy';

import { qaiqModelSupportsToolCalls } from '@theia/qaap-shared-core/lib/common/qaap-agent-tool-support';

import { patchConversationAutoApprove } from '../common/qaap-agent-conversation-auto-approve';

import { collectSubtasksForLeader } from '../common/qaap-team-mailbox';

import type { QaapAgentTask, QaapCreateAgentTaskRequest } from '../common/qaap-agent-task';

import { QaapAgentConversationSseBatcher } from '../common/qaap-agent-conversation-sse-batcher';

import {
    backfillConversationTraceEvents,
    materializeAgentMessageForCompactApi,
    materializeConversationForApiWithChanges,
} from '@theia/qaap-shared-core/lib/common/qaap-transcript-trace-backfill';
import type { QaapAgentConversationDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';

import { finalizeUnfinishedAgentToolSegments } from '../common/qaap-agent-transcript-segment-finalize';

import { appendCancelledTurnPlaceholder, hasActiveTaskForUserMessage as hasActiveTaskForUserMessageHelper } from './qaap-agent-conversation-store-helpers';

import { allocateQaapWorktreeOrdinal } from './qaap-worktree-ordinal-allocator';
import {
    QAAP_COALESCE_WINDOW_MS,
    QAAP_MAX_BATCH_SIZE,
    QAAP_MAX_PARALLEL_VARIANTS_PER_CONVERSATION,
    type PostUserMessageInternalOptions,
    type QaapConversationTaskRef,
} from './qaap-agent-conversation-store-constants';
import { capturePreTurnCheckpointGate, capturePreTurnCheckpointThenPrepare } from './qaap-agent-conversation-store-pre-turn-checkpoint';
import { combineTurnSpawnGates } from './qaap-agent-conversation-store-attachment-seed';
import { childProcessEnv } from './qaap-child-process-env';
import { qaapMissingCwdError } from './qaap-missing-cwd-error';
import { recordConversationPromptSuggestion } from './qaap-agent-conversation-store-prompt-suggestion';
import { QaapNeutralGit } from './qaap-neutral-git';
import type { QaapSandboxDirectStart } from './qaap-tenant-spawn-service';

/**
 * MUTATING git under the tenant wrapper, run asynchronously so a turn settle / checkpoint never
 * blocks the shared multi-tenant backend event loop. Failures (non-zero exit, spawn error,
 * timeout) resolve with a non-zero / `null` status; this never rejects.
 */
export function mutatingGitExtracted(ctx: QaapAgentConversationStoreContext, cwd: string, args: string[], env?: NodeJS.ProcessEnv,
    timeoutMs: number = QAAP_GIT_DEFAULT_TIMEOUT_MS, input?: string | Buffer): Promise<QaapGitRunResult> {
    try {
        const wrapped = wrapMutatingGit(ctx, cwd, args, env, input !== undefined);
        return runGitAsync(wrapped.file, wrapped.args, { cwd, env: wrapped.env, timeoutMs, maxBuffer: 64 * 1024 * 1024, direct: wrapped.direct, ...(input !== undefined ? { input } : {}) });
    } catch (error) {
        return Promise.resolve({ status: null, stdout: '', stderr: error instanceof Error ? error.message : String(error) });
    }
}

/** {@link mutatingGitExtracted} with stdout kept as the exact bytes git wrote (for patches). */
export function mutatingGitBufferExtracted(ctx: QaapAgentConversationStoreContext, cwd: string, args: string[],
    timeoutMs: number = QAAP_GIT_DEFAULT_TIMEOUT_MS, env?: NodeJS.ProcessEnv, maxBuffer = 64 * 1024 * 1024): Promise<QaapGitBufferRunResult> {
    try {
        const wrapped = wrapMutatingGit(ctx, cwd, args, env);
        return runGitBufferAsync(wrapped.file, wrapped.args, { cwd, env: wrapped.env, timeoutMs, maxBuffer, direct: wrapped.direct });
    } catch (error) {
        return Promise.resolve({ status: null, stdout: Buffer.alloc(0), stderr: error instanceof Error ? error.message : String(error) });
    }
}

interface QaapWrappedMutatingCommand {
    readonly file: string;
    readonly args: string[];
    readonly env: NodeJS.ProcessEnv;
    readonly direct?: Promise<QaapSandboxDirectStart>;
}

/** The tenant-wrapped invocation and environment shared by the mutating git runners. */
function wrapMutatingGit(ctx: QaapAgentConversationStoreContext, cwd: string, args: string[], env?: NodeJS.ProcessEnv, withInput = false): QaapWrappedMutatingCommand {
    // Forward neutralization flags and throwaway GIT_INDEX_FILE into tenant containers / sandboxes:
    // `docker exec` and the task sandbox only pass explicit env entries, so dropping GIT_INDEX_FILE
    // made checkpoint/snapshot `read-tree`/`add -A` mutate the user's real `.git/index`.
    const forwardedEnv: NodeJS.ProcessEnv = { ...(QaapNeutralGit.forwardedEnv(env) ?? {}) };
    if (env?.GIT_INDEX_FILE) {
        forwardedEnv.GIT_INDEX_FILE = env.GIT_INDEX_FILE;
    }
    return wrapMutatingCommand(
        ctx,
        cwd,
        'git',
        ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args],
        Object.keys(forwardedEnv).length > 0 ? forwardedEnv : undefined,
        env,
        withInput,
    );
}

/** Any command under the same tenant wrapper as {@link wrapMutatingGit}: the identity git runs as. */
function wrapMutatingCommand(ctx: QaapAgentConversationStoreContext, cwd: string, file: string, args: readonly string[],
    forwardedEnv: NodeJS.ProcessEnv | undefined, env?: NodeJS.ProcessEnv, withInput = false): QaapWrappedMutatingCommand {
    // In a task sandbox the command runs over the backend's own connection instead of one Node process per command.
    const runEnv = (): NodeJS.ProcessEnv => childProcessEnv({ ...(env ?? process.env), ...ctx.tenantSpawn.tenantHomeEnvOverlay(cwd) });
    if (ctx.tenantSpawn.runsShortCommandsDirectly?.(cwd)) {
        // The environment only serves the exec client process, if it comes to that; read before anything starts.
        const directEnv = runEnv();
        const direct = ctx.tenantSpawn.startInSandboxDirectly(cwd, file, args, forwardedEnv, withInput);
        if (direct) {
            return { file, args: [...args], env: directEnv, direct };
        }
    }
    const wrapped = ctx.tenantSpawn.wrapShellForTenant(cwd, file, args, forwardedEnv);
    return { file: wrapped.file, args: wrapped.args, env: runEnv() };
}

/**
 * Run a non-git helper (`cp`, `rm`) as the identity {@link mutatingGitExtracted} runs git as: the agent uid
 * of a per-tenant backend, a task sandbox or a tenant container. Never rejects; failures are a non-zero status.
 */
export function runMutatingCommandExtracted(ctx: QaapAgentConversationStoreContext, cwd: string, file: string, args: readonly string[],
    timeoutMs: number = QAAP_GIT_DEFAULT_TIMEOUT_MS): Promise<QaapGitRunResult> {
    try {
        const wrapped = wrapMutatingCommand(ctx, cwd, file, args, undefined);
        return runGitAsync(wrapped.file, wrapped.args, { cwd, env: wrapped.env, timeoutMs, maxBuffer: 1024 * 1024, direct: wrapped.direct });
    } catch (error) {
        return Promise.resolve({ status: null, stdout: '', stderr: error instanceof Error ? error.message : String(error) });
    }
}

export function initExtracted(ctx: QaapAgentConversationStoreContext): void {
    ctx.sseBatcher = new QaapAgentConversationSseBatcher(event => {
        // Stamp after coalescing: only events that actually go out get a sequence number.
        const entry = ctx.eventLog.append(event);
        ctx.recordStreamMetrics(event);
        ctx.onDidChangeEmitter.fire(event);
        ctx.onDidChangeStampedEmitter.fire(entry);
    });
    ctx.restoreReady = ctx.restoreFromDisk();
    ctx.taskRunner.onDidChangeTask(event => ctx.onTaskChanged(event));
    // Optional: partial task-runner doubles in specs have no prompt-suggestion event.
    ctx.taskRunner.onDidReceivePromptSuggestion?.(event => recordConversationPromptSuggestion(ctx, event));
    // Let completion pushes deep-link into the conversation session that spawned the task.
    ctx.taskRunner.conversationIdForTask = (taskId: string) => ctx.taskToConversation.get(taskId)?.conversationId;
    // A watcher waits for something outside (a CI run, a deploy), for hours if need be: it takes nothing from the checks.
    ctx.taskRunner.hasBackgroundJobsForTask = (taskId: string) => hasActiveBackgroundJob(
        ctx.conversations.get(ctx.taskToConversation.get(taskId)?.conversationId ?? '')?.backgroundJobs?.filter(job => job.kind !== 'watch'));
    ctx.taskRunner.taskAsksUser = (taskId: string) => settlingTaskOutcome(ctx, taskId)?.then(outcome => outcome === 'blocked', () => false);
    ctx.taskRunner.conversationOpenedThreads = (conversationId: string) => hasOpenedThreads(ctx.conversations, conversationId);
    // The agent prompt says whether Qaap commits this turn (task pull request flow) or the user does.
    ctx.taskRunner.taskPullRequestFlowForTask = (taskId: string) => {
        const conversationId = ctx.taskToConversation.get(taskId)?.conversationId;
        return isTaskPullRequestFlowActive(conversationId ? ctx.conversations.get(conversationId) : undefined);
    };
    // A goal loop sends one push when it ends; per-turn completion pushes stay quiet meanwhile. So do threads and subagents
    // whose end the user hears of in their chat.
    ctx.taskRunner.suppressCompletionPushForConversation = (conversationId: string) =>
        isGoalLoopActive(ctx.conversations.get(conversationId)) || isToldInAnotherConversation(ctx.conversations, conversationId);
    ctx.startTurnWatchdog();
}

export function listExtracted(ctx: QaapAgentConversationStoreContext, cwd: string | undefined): QaapAgentConversationSummary[] {
    const all = typeof ctx.conversations.listSummaries === 'function'
        ? ctx.conversations.listSummaries()
        : [...ctx.conversations.values()].map(toConversationSummary);
    const normalizedTarget = cwd ? normalizeConversationCwd(cwd) : undefined;
    const filtered = normalizedTarget
        ? all.filter(c => normalizeConversationCwd(c.cwd) === normalizedTarget)
        : all;
    return filtered.sort((a, b) => b.updatedAt - a.updatedAt);
}

/** Windows drive-letter casing and slash style must not hide an existing conversation. */
function normalizeConversationCwd(cwd: string): string {
    const resolved = path.resolve(cwd);
    return process.platform === 'win32'
        ? resolved.replace(/[\\/]+/g, '\\').toLowerCase()
        : resolved;
}

export function getExtracted(
    ctx: QaapAgentConversationStoreContext,
    id: string,
    options?: { readonly compact?: boolean },
): QaapAgentConversation | undefined {
    const conv = typeof ctx.conversations.getReadOnly === 'function'
        ? ctx.conversations.getReadOnly(id)
        : ctx.conversations.get(id);
    if (!conv) {
        return undefined;
    }
    // qaap-shared-core's trace-backfill helpers are typed against the client-side
    // QaapAgentConversationDTO, but only ever read/spread `.status` and `.messages`.
    // Persist ONLY the canonical trace-first form (never the API-materialized `segments`
    // projection), otherwise `get()` re-inflates segments that `restoreFromDisk` strips again.
    const { conversation, changed } = backfillConversationTraceEvents(conv as unknown as QaapAgentConversationDTO);
    if (changed) {
        // Persist ONLY the compacted trace-first representation when legacy data genuinely migrated.
        // Never write API-materialized duplicate `segments` back into the store — doing so caused
        // every GET /:id to ping-pong strip→materialize→write→SQLite fsync on read.
        ctx.conversations.set(id, conversation as unknown as QaapAgentConversation);
        ctx.schedulePersist();
    }
    if (options?.compact) {
        let compactChanged = false;
        const compactMessages = conversation.messages.map(message => {
            const projected = materializeAgentMessageForCompactApi(message);
            if (projected !== message) {
                compactChanged = true;
            }
            return projected;
        });
        const compactConversation = compactChanged
            ? { ...conversation, messages: compactMessages }
            : conversation;
        return compactConversation as unknown as QaapAgentConversation;
    }
    const materialized = materializeConversationForApiWithChanges(conversation);
    return materialized.conversation as unknown as QaapAgentConversation;
}

export function getActiveTaskIdForConversationExtracted(ctx: QaapAgentConversationStoreContext, conversationId: string): string | undefined {
    for (const [taskId, ref] of ctx.taskToConversation) {
        if (ref.conversationId === conversationId) {
            return taskId;
        }
    }
    return undefined;
}

export function getActiveTaskIdsForConversationExtracted(ctx: QaapAgentConversationStoreContext, conversationId: string): string[] {
    const taskIds: string[] = [];
    for (const [taskId, ref] of ctx.taskToConversation) {
        if (ref.conversationId === conversationId) {
            taskIds.push(taskId);
        }
    }
    return taskIds;
}

export function hasOtherActiveTaskForConversationExtracted(ctx: QaapAgentConversationStoreContext, conversationId: string, exceptTaskId: string): boolean {
    for (const [taskId, ref] of ctx.taskToConversation) {
        if (ref.conversationId === conversationId && taskId !== exceptTaskId) {
            return true;
        }
    }
    return false;
}

export function hasActiveTaskForUserMessageExtracted(ctx: QaapAgentConversationStoreContext, conversationId: string,
    userMessageId: string,
    exceptTaskId: string, ): boolean {
    return hasActiveTaskForUserMessageHelper(ctx.taskToConversation, conversationId, userMessageId, exceptTaskId);
}

export function settleStatusForRunExtracted(ctx: QaapAgentConversationStoreContext, conversationId: string,
    finishedTaskId: string,
    settled: QaapAgentConversationStatus, ): QaapAgentConversationStatus {
    return ctx.hasOtherActiveTaskForConversation(conversationId, finishedTaskId) ? 'streaming' : settled;
}

export function createExtracted(ctx: QaapAgentConversationStoreContext, request: QaapCreateAgentConversationRequest, ownerLogin?: string): QaapAgentConversation {
    if (ctx.conversationStorageFailure !== undefined) {
        throw new Error(`Conversation storage is unavailable: ${ctx.conversationStorageFailure}`);
    }
    const cwd = path.resolve(request.cwd ?? '');
    if (!path.isAbsolute(cwd) || !ctx.isDirectory(cwd)) {
        throw qaapMissingCwdError(request.cwd);
    }
    // See QaapAgentTaskRunner.create: a container cwd feeds every repository to the agent.
    if (isQaapWorkspaceContainerPath(cwd)) {
        throw new Error(QAAP_CONTAINER_CWD_ERROR);
    }
    const requestedAgent = (request.agent ?? '').trim();
    const seedAgent = requestedAgent || ctx.taskRunner.defaultAgent(ownerLogin);
    // A delegated child's first message is model-written: its `@mentions` never route the turn (see below).
    const firstMessage = request.delegation ? neutralizeQaapAgentMentions((request.message ?? '').trim()) : (request.message ?? '').trim();
    const agentId = firstMessage
        ? ctx.resolveTurnAgent({
            id: '', cwd, agentId: seedAgent, title: '', status: 'idle', createdAt: 0, updatedAt: 0, messages: [],
            ...(request.delegation ? { delegation: request.delegation } : {}),
        }, firstMessage, request.agent)
        : seedAgent;
    if (agentId === QAIQ_AGENT_ID) {
        // The HTTP endpoint performs the same preflight for a clean client error. Keep this
        // second guard for internal callers, retries, and workflow-created conversations.
        ctx.taskRunner.assertQaiqInstalled?.();
    }
    if (agentId === SHELL_AGENT_ID) {
        const explicitShell = ctx.taskRunner.normalizeAgentId(requestedAgent) === SHELL_AGENT_ID
            || (firstMessage ? ctx.extractAgentMentionFromUserMessage(firstMessage) === SHELL_AGENT_ID : false);
        if (!explicitShell) {
            throw new Error(localizeMissingCodingAgentMessage());
        }
    }
    assertAgentAllowedOnHostedRuntime(agentId);
    const now = Date.now();
    const id = randomUUID();
    const titleSeed = (request.title ?? request.message ?? '').trim();
    // Worktree conversations get a stable `<projectName>_<n>` ordinal (the hash dir stays the key).
    const worktreeOrdinal = allocateQaapWorktreeOrdinal(ctx, cwd, request.parallelBaseCwd, ownerLogin);
    const conversation: QaapAgentConversation = {
        id,
        cwd,
        agentId,
        title: ctx.deriveTitle(withoutQaapPlanCommand(titleSeed)) || 'New conversation',
        status: 'idle',
        createdAt: now,
        updatedAt: now,
        messages: [],
        ...(ownerLogin ? { ownerLogin } : {}),
        ...(request.parallelBaseCwd ? { parallelBaseCwd: request.parallelBaseCwd } : {}),
        ...(request.worktreeBranch ? { worktreeBranch: request.worktreeBranch } : {}),
        ...(worktreeOrdinal ? { worktreeOrdinal } : {}),
        ...(request.forkedFromId ? { forkedFromId: request.forkedFromId } : {}),
        ...(request.autoApprove === false ? { autoApprove: false } : {}),
        ...(request.contextPreamble ? { contextPreamble: request.contextPreamble } : {}),
        ...(request.interactionModeId ? { interactionModeId: request.interactionModeId } : {}),
        ...(request.effort ? { effort: request.effort } : {}),
        ...(request.approvalPolicyId ? { approvalPolicyId: request.approvalPolicyId } : {}),
        ...(request.toolApprovalRules ? { toolApprovalRules: request.toolApprovalRules } : {}),
        ...(request.taskPlan ? { taskPlan: request.taskPlan } : {}),
        ...(request.parentConversationId ? { parentConversationId: request.parentConversationId } : {}),
        // Only the side chat origin is kept; the parent is a reference, never a plan-fan-out link.
        ...(request.origin === 'side-chat' ? { origin: 'side-chat' as const } : {}),
        ...(request.origin === 'side-chat' && request.sideChatParentId ? { sideChatParentId: request.sideChatParentId } : {}),
        ...(request.taskPlanSubtaskId ? { taskPlanSubtaskId: request.taskPlanSubtaskId } : {}),
        ...(request.taskPullRequestEnabled === false ? { taskPullRequestEnabled: false } : {}),
        ...(request.delegation ? { delegation: request.delegation } : {}),
        ...(request.externalTask ? { externalTask: request.externalTask } : {}),
        ...(request.openedBy ? { openedBy: request.openedBy } : {}),
        ...(request.openedFromId ? { openedFromId: request.openedFromId } : {}),
        ...(() => {
            const agentModel = request.agentModel ?? request.qaiqModel;
            const fitting = ctx.modelForTurnAgent(agentId, agentModel, ownerLogin);
            return fitting
                ? { agentModel: fitting, qaiqModel: fitting }
                : {};
        })(),
        contextWindowSize: DEFAULT_QAAP_CONTEXT_WINDOW,
    };
    ctx.conversations.set(id, conversation);
    ctx.observability?.recordSessionStarted(conversation);
    ctx.fire({ type: 'created', conversation: toConversationSummary(conversation) });
    void ctx.persist();
    if (request.message?.trim() || request.messageAttachments?.length) {
        ctx.postUserMessage(
            id,
            request.message?.trim() ?? '',
            undefined,
            undefined,
            request.autoApprove === false ? false : request.autoApprove === true ? true : undefined,
            request.interactionModeId,
            request.approvalPolicyId,
            request.toolApprovalRules,
            request.latencyMarks,
            (request.messageContextPreamble || request.delegation || request.interactiveQuestions || request.pluginIds?.length || request.messageAttachments?.length)
                ? {
                    ...(request.messageAttachments?.length ? { attachments: request.messageAttachments } : {}),
                    ...(request.messageContextPreamble ? { contextPreamble: request.messageContextPreamble } : {}),
                    ...(request.delegation ? { noMentionRouting: true } : {}),
                    ...(request.interactiveQuestions ? { interactiveQuestions: true } : {}),
                    ...(request.pluginIds?.length ? { pluginIds: request.pluginIds } : {}),
                }
                : undefined,
        );
        // The planning turn's user message: the plan belongs to it (see buildTaskCreateRequestExtracted).
        const started = ctx.conversations.get(id);
        const firstUser = started?.messages.find(message => message.role === 'user');
        if (started?.taskPlan && !started.taskPlan.sourceMessageId && firstUser) {
            ctx.conversations.set(id, { ...started, taskPlan: { ...started.taskPlan, sourceMessageId: firstUser.id } });
        }
    }
    return ctx.conversations.get(id)!;

    // NOTE: enqueuePendingMessageExtracted and drainPendingMessagesExtracted are defined below
    // and attached to ctx via the store class wrappers.
}

// ─── Delivery mode helpers ────────────────────────────────────────────────────

/**
 * The attachments of a batch of queued messages, merged in queue order without duplicates, as an options fragment
 * (empty when none carry attachments).
 */
export function mergedQueuedAttachments(
    batch: ReadonlyArray<Pick<QaapPendingUserMessage, 'attachments'>>,
): { readonly attachments?: QaapPendingUserMessage['attachments'] } {
    const seen = new Set<string>();
    const merged = batch.flatMap(message => message.attachments ?? []).filter(ref => !seen.has(ref.id) && !!seen.add(ref.id));
    return merged.length ? { attachments: merged } : {};
}

/**
 * How many messages from the front of a queue one merged turn may carry: the distinct attachments of the batch stay
 * within the per-message ref count and the per-message byte total. Always at least 1, because one message is already
 * capped when it is enqueued. The messages past the count stay queued.
 */
export function queuedBatchFitCount(queue: ReadonlyArray<Pick<QaapPendingUserMessage, 'attachments'> & { readonly content?: string }>): number {
    const seen = new Set<string>();
    let refCount = 0;
    let bytes = 0;
    let count = 0;
    for (const message of queue) {
        // A `/plan` message is a turn of its own: merged with others, either it would run them or they would not run.
        if (count > 0 && (isQaapPlanCommand(message.content) || isQaapPlanCommand(queue[count - 1].content))) {
            break;
        }
        const fresh = new Map<string, QaapAgentAttachmentRef>();
        for (const ref of message.attachments ?? []) {
            if (!seen.has(ref.id)) {
                fresh.set(ref.id, ref);
            }
        }
        const freshBytes = [...fresh.values()].reduce((sum, ref) => sum + ref.size, 0);
        if (count > 0 && (refCount + fresh.size > QAAP_AGENT_ATTACHMENT_MAX_PER_MESSAGE || bytes + freshBytes > QAAP_AGENT_ATTACHMENT_MAX_MESSAGE_BYTES)) {
            break;
        }
        for (const id of fresh.keys()) {
            seen.add(id);
        }
        refCount += fresh.size;
        bytes += freshBytes;
        count++;
    }
    return Math.max(1, count);
}

/**
 * Enqueue a user message into the conversation's `pendingUserMessages` queue (delivery mode
 * `'queue'`). The message is accepted immediately (202) and will be drained when the running
 * agent finishes its turn. Multiple queued messages may be batched into a single agent turn.
 *
 * Inspired by Cursor "Send after current message" and Claude Code `pendingMessages`.
 */
export function enqueuePendingMessageExtracted(
    ctx: QaapAgentConversationStoreContext,
    conv: QaapAgentConversation,
    userMessage: QaapAgentMessage,
    turnAgentId?: string,
    sealedTurnModel?: QaapCreateAgentTaskRequest['agentModel'],
    clientMessageId?: string,
): QaapAgentConversation {
    const pending: QaapPendingUserMessage = {
        id: userMessage.id,
        content: userMessage.content,
        createdAt: userMessage.createdAt,
        ...(userMessage.pluginIds?.length ? { pluginIds: userMessage.pluginIds } : {}),
        ...(userMessage.attachments?.length ? { attachments: userMessage.attachments } : {}),
        ...(turnAgentId ? { turnAgentId } : {}),
        ...(sealedTurnModel ? { turnAgentModel: sealedTurnModel } : {}),
        ...(clientMessageId ? { clientMessageId } : {}),
    };
    const next: QaapAgentConversation = {
        ...conv,
        pendingUserMessages: [...(conv.pendingUserMessages ?? []), pending],
        updatedAt: Date.now(),
    };
    ctx.conversations.set(conv.id, next);
    ctx.fire({ type: 'pending-queued', conversationId: conv.id, cwd: conv.cwd, message: pending });
    ctx.fire({ type: 'updated', conversation: toConversationSummary(next) });
    void ctx.persist();
    return next;
}

/**
 * Drain pending user messages from a conversation's queue when an agent turn finishes.
 * If multiple messages are queued, they are batched into a single agent turn (optimization B)
 * to save tokens: one LLM call with the merged content instead of N calls with the full
 * conversation history each.
 *
 * Called from `applyTaskOutcome` after the conversation status settles to `'idle'`.
 * Mid-turn steering uses {@link maybeDrainAtToolRoundBoundaryExtracted} (stdin inject)
 * because this helper refuses to spawn while status is `'streaming'`.
 *
 * If {@link QAAP_COALESCE_WINDOW_MS} > 0, the drain is deferred by that many milliseconds
 * so that messages arriving in quick succession are batched together (optimization C).
 * The timer is per-conversation and cancelable — a new drain request cancels the previous
 * pending one and resets the window.
 */
export function drainPendingMessagesExtracted(ctx: QaapAgentConversationStoreContext, conversationId: string): void {
    const conv = ctx.conversations.get(conversationId) as QaapAgentConversation | undefined;
    if (!conv?.pendingUserMessages?.length || conv.pendingUserMessagesPaused) {
        return;
    }
    // Only drain when the conversation can accept a new turn — 'idle' or 'failed'. If another
    // peer run is still streaming, the queue waits for that run to finish too.
    if (conv.status !== 'idle' && conv.status !== 'failed') {
        return;
    }
    // Optimization C: coalesce window. Defer the drain so messages arriving in quick
    // succession are batched together. The timer is per-conversation and cancelable.
    if (QAAP_COALESCE_WINDOW_MS > 0) {
        // Cancel any pending drain timer for this conversation.
        const existingTimer = ctx.drainTimers?.get(conversationId);
        if (existingTimer !== undefined) {
            clearTimeout(existingTimer);
        }
        if (!ctx.drainTimers) {
            ctx.drainTimers = new Map();
        }
        ctx.drainTimers.set(conversationId, setTimeout(() => {
            ctx.drainTimers?.delete(conversationId);
            drainPendingMessagesNow(ctx, conversationId);
        }, QAAP_COALESCE_WINDOW_MS));
        return;
    }
    drainPendingMessagesNow(ctx, conversationId);
}

/** Immediate drain — bypasses the coalesce window. Used after the timer fires. */
function drainPendingMessagesNow(ctx: QaapAgentConversationStoreContext, conversationId: string): void {
    const conv = ctx.conversations.get(conversationId) as QaapAgentConversation | undefined;
    if (!conv?.pendingUserMessages?.length || conv.pendingUserMessagesPaused) {
        return;
    }
    if (conv.status !== 'idle' && conv.status !== 'failed') {
        return;
    }
    // The batch shrinks until its merged attachments fit one turn; the messages past it stay queued, in order.
    const fit = queuedBatchFitCount(conv.pendingUserMessages.slice(0, QAAP_MAX_BATCH_SIZE));
    const batch = conv.pendingUserMessages.slice(0, fit);
    const remaining = conv.pendingUserMessages.slice(fit);
    // Clear the queue (or leave the overflow) before re-entering postUserMessage, which will
    // set status back to 'streaming' and could otherwise re-enqueue.
    const cleared: QaapAgentConversation = {
        ...conv,
        pendingUserMessages: remaining.length > 0 ? remaining : undefined,
    };
    ctx.conversations.set(conversationId, cleared);
    const drainedMessageIds = batch.map(m => m.id);
    const drainedClientMessageIds = batch
        .map(m => m.clientMessageId)
        .filter((clientId): clientId is string => typeof clientId === 'string' && clientId.length > 0);
    ctx.fire({
        type: 'pending-drained',
        conversationId,
        cwd: conv.cwd,
        drainedCount: batch.length,
        drainedMessageIds,
        ...(drainedClientMessageIds.length > 0 ? { drainedClientMessageIds } : {}),
    });
    ctx.fire({ type: 'updated', conversation: toConversationSummary(cleared) });

    if (batch.length === 1) {
        // Single message: process as a normal turn (no batch metadata needed).
        const msg = batch[0];
        ctx.postUserMessage(
            conversationId,
            msg.content,
            msg.turnAgentId,
            msg.turnAgentModel,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            { clientMessageId: msg.clientMessageId, pluginIds: msg.pluginIds, ...(msg.attachments?.length ? { attachments: msg.attachments } : {}) },
        );
    } else {
        // Multiple messages: batch into a single turn to save tokens.
        // Join with a visual separator so the agent sees them as distinct inputs.
        const mergedContent = batch.map(m => m.content).join('\n\n---\n\n');
        const first = batch[0];
        ctx.postUserMessage(
            conversationId,
            mergedContent,
            first.turnAgentId,
            first.turnAgentModel,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            {
                clientMessageId: first.clientMessageId,
                batchedFromMessageIds: drainedMessageIds,
                ...(drainedClientMessageIds.length > 0 ? { batchedFromClientMessageIds: drainedClientMessageIds } : {}),
                pluginIds: [...new Set(batch.flatMap(message => message.pluginIds ?? []))],
                ...mergedQueuedAttachments(batch),
            },
        );
    }
}

/**
 * Cancel all active tasks for a conversation (delivery mode `'interrupt'`). The running agent
 * is stopped, in-flight tool segments are finalized, and the conversation status is set to
 * `'idle'` so the new message can be processed immediately.
 *
 * Inspired by Cursor "Stop & send" and Codex "Steer".
 */
export function interruptConversationRunsExtracted(ctx: QaapAgentConversationStoreContext, conversationId: string): void {
    const conv = ctx.conversations.get(conversationId) as QaapAgentConversation | undefined;
    if (!conv) {
        return;
    }
    // Cancel every active task linked to this conversation.
    const activeTaskIds = ctx.getActiveTaskIdsForConversation(conversationId);
    for (const taskId of activeTaskIds) {
        try {
            ctx.taskRunner.cancel(taskId);
        } catch {
            // Task may have already exited — ignore.
        }
    }
    // Finalize any in-flight agent message segments so the transcript shows a clean stop.
    const messages = conv.messages.map(m => {
        if (m.role === 'agent' && m.runActive && m.segments) {
            return {
                ...m,
                runActive: false,
                segments: finalizeUnfinishedAgentToolSegments(m.segments, 'Interrupted by user.'),
            };
        }
        if (m.role === 'agent' && m.runActive) {
            return { ...m, runActive: false };
        }
        return m;
    });
    const next: QaapAgentConversation = {
        ...conv,
        messages,
        status: 'idle',
        updatedAt: Date.now(),
    };
    ctx.conversations.set(conversationId, next);
    ctx.fire({ type: 'updated', conversation: toConversationSummary(next) });
    void ctx.persist();
}

/**
 * Remove a single queued message from the conversation's pending queue. Called when the user
 * clicks "Cancel" on a queued message row in the transcript.
 */
export function cancelQueuedMessageExtracted(ctx: QaapAgentConversationStoreContext, conversationId: string, queuedMessageId: string): QaapAgentConversation | undefined {
    const conv = ctx.conversations.get(conversationId) as QaapAgentConversation | undefined;
    if (!conv?.pendingUserMessages?.length) {
        return conv;
    }
    const filtered = conv.pendingUserMessages.filter(m => m.id !== queuedMessageId);
    const next: QaapAgentConversation = {
        ...conv,
        pendingUserMessages: filtered.length > 0 ? filtered : undefined,
        pendingUserMessagesPaused: filtered.length > 0 ? conv.pendingUserMessagesPaused : undefined,
        updatedAt: Date.now(),
    };
    ctx.conversations.set(conversationId, next);
    ctx.fire({ type: 'updated', conversation: toConversationSummary(next) });
    void ctx.persist();
    return next;
}

/**
 * Optimization A: inject queued follow-ups at tool-round boundaries (between tool
 * calls), not just at end of turn. Inspired by Claude Code's `drainPendingMessages()`.
 *
 * Called from `applyAgUiTranscriptEventExtracted` when a `TOOL_CALL_END` or
 * `TOOL_CALL_RESULT` event arrives. The follow-up is written to the live agent's
 * stream-json stdin so the next LLM round sees it. If stdin injection is unavailable
 * (Codex argv prompt, closed pipe, pending approval), the queue stays until the
 * end-of-turn drain.
 *
 * No coalesce delay here: the window is the gap between tools. Waiting
 * {@link QAAP_COALESCE_WINDOW_MS} would miss that round.
 */
export function maybeDrainAtToolRoundBoundaryExtracted(ctx: QaapAgentConversationStoreContext, conversationId: string): void {
    movePendingIntoLiveTurn(ctx, conversationId, (taskId, content) => ctx.taskRunner.injectStdioUserMessage(taskId, content));
}

/** The agent already read these queued messages (they came back with its wait): they belong to the turn that runs. */
export function acceptPendingInLiveTurnExtracted(ctx: QaapAgentConversationStoreContext, conversationId: string, messageIds: readonly string[]): void {
    movePendingIntoLiveTurn(ctx, conversationId, () => true, messageIds);
}

function movePendingIntoLiveTurn(ctx: QaapAgentConversationStoreContext, conversationId: string, deliver: (taskId: string, content: string) => boolean,
    onlyIds?: readonly string[]): void {
    const conv = ctx.conversations.get(conversationId) as QaapAgentConversation | undefined;
    if (!conv?.pendingUserMessages?.length || conv.pendingUserMessagesPaused) {
        return;
    }
    if (conv.status !== 'streaming') {
        return;
    }
    const activeTaskIds = ctx.getActiveTaskIdsForConversation(conversationId) as string[];
    if (activeTaskIds.length !== 1) {
        return;
    }
    const taskId = activeTaskIds[0];
    const batch = onlyIds
        ? conv.pendingUserMessages.filter(message => onlyIds.includes(message.id))
        : conv.pendingUserMessages.slice(0, QAAP_MAX_BATCH_SIZE);
    if (batch.length === 0) {
        return;
    }
    const remaining = conv.pendingUserMessages.filter(message => !batch.includes(message));
    const mergedContent = batch.length === 1
        ? batch[0].content
        : batch.map((message: QaapPendingUserMessage) => message.content).join('\n\n---\n\n');
    // Plugins and attachments need a freshly spawned turn (plugin flags, attachment path lines / --image).
    if (batch.some(message => message.pluginIds?.length || message.attachments?.length)
        || !deliver(taskId, mergedContent)) {
        return;
    }
    const existingTimer = ctx.drainTimers?.get(conversationId);
    if (existingTimer !== undefined) {
        clearTimeout(existingTimer);
        ctx.drainTimers.delete(conversationId);
    }
    const first = batch[0];
    const drainedMessageIds = batch.map((message: QaapPendingUserMessage) => message.id);
    const drainedClientMessageIds = batch
        .map((message: QaapPendingUserMessage) => message.clientMessageId)
        .filter((clientId): clientId is string => typeof clientId === 'string' && clientId.length > 0);
    const startedBy = conv.messages.find(message => message.role === 'user' && message.taskId === taskId);
    const userMessage: QaapAgentMessage = {
        id: batch.length === 1 ? first.id : randomUUID(),
        role: 'user',
        content: mergedContent,
        createdAt: Date.now(),
        taskId,
        ...(startedBy ? { joinedTurnOfMessageId: startedBy.id } : {}),
        ...(first.clientMessageId ? { clientMessageId: first.clientMessageId } : {}),
        ...(first.turnAgentId ? { turnAgentId: first.turnAgentId } : {}),
        ...(first.turnAgentModel ? { turnAgentModel: first.turnAgentModel } : {}),
        ...(batch.length > 1 ? { batchedFromMessageIds: drainedMessageIds } : {}),
        ...(batch.length > 1 && drainedClientMessageIds.length > 0 ? { batchedFromClientMessageIds: drainedClientMessageIds } : {}),
    };
    const next: QaapAgentConversation = {
        ...conv,
        messages: withNewConversationMessage(conv.messages, userMessage),
        pendingUserMessages: remaining.length > 0 ? remaining : undefined,
        updatedAt: Date.now(),
    };
    ctx.conversations.set(conversationId, next);
    ctx.fire({
        type: 'pending-drained',
        conversationId,
        cwd: conv.cwd,
        drainedCount: batch.length,
        drainedMessageIds,
        ...(drainedClientMessageIds.length > 0 ? { drainedClientMessageIds } : {}),
    });
    ctx.fire({ type: 'message', conversationId, cwd: next.cwd, message: userMessage });
    ctx.fire({ type: 'updated', conversation: toConversationSummary(next) });
    void ctx.persist();
}

/**
 * Dispatch a queued message immediately instead of waiting for the agent to finish. The message
 * is removed from the queue and re-posted with the specified delivery mode (typically 'parallel'
 * to spawn a peer run, or 'interrupt' to stop the current agent). Called when the user clicks
 * "Send now" on a queued message row in the transcript.
 */
export function dispatchQueuedMessageExtracted(ctx: QaapAgentConversationStoreContext, conversationId: string, queuedMessageId: string, deliveryMode: QaapMessageDeliveryMode): QaapAgentConversation | undefined {
    const conv = ctx.conversations.get(conversationId) as QaapAgentConversation | undefined;
    if (!conv?.pendingUserMessages?.length) {
        return conv;
    }
    const pending = conv.pendingUserMessages.find(m => m.id === queuedMessageId);
    if (!pending) {
        return conv;
    }
    // Remove from queue first so drainPendingMessages doesn't re-process it.
    const filtered = conv.pendingUserMessages.filter(m => m.id !== queuedMessageId);
    const cleared: QaapAgentConversation = {
        ...conv,
        pendingUserMessages: filtered.length > 0 ? filtered : undefined,
        pendingUserMessagesPaused: filtered.length > 0 ? conv.pendingUserMessagesPaused : undefined,
        updatedAt: Date.now(),
    };
    ctx.conversations.set(conversationId, cleared);
    ctx.fire({ type: 'updated', conversation: toConversationSummary(cleared) });
    void ctx.persist();
    // Re-post the message with the requested delivery mode. An explicit dispatch is not blocked
    // by the Stop pause (postUserMessage does not go through the drain guards).
    return ctx.postUserMessage(
        conversationId,
        pending.content,
        pending.turnAgentId,
        pending.turnAgentModel,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        // Only the user dispatches a queued message explicitly, so they are there to answer questions.
        {
            interactiveQuestions: true,
            pluginIds: pending.pluginIds,
            ...(pending.attachments?.length ? { attachments: pending.attachments } : {}),
            ...(pending.clientMessageId ? { clientMessageId: pending.clientMessageId } : {}),
        },
        deliveryMode,
    );
}

export function postUserMessageExtracted(ctx: QaapAgentConversationStoreContext, id: string,
    content: string,
    agentOverride?: string,
    agentModelOverride?: QaapCreateAgentTaskRequest['agentModel'],
    autoApproveOverride?: boolean,
    interactionModeId?: string,
    approvalPolicyId?: string,
    toolApprovalRules?: QaapCreateAgentConversationRequest['toolApprovalRules'],
    latencyMarks?: QaapCreateAgentConversationRequest['latencyMarks'],
    internal?: PostUserMessageInternalOptions,
    deliveryMode: QaapMessageDeliveryMode = QAAP_DEFAULT_DELIVERY_MODE,
    effort?: QaapAgentEffortLevel, ): QaapAgentConversation {
    if (internal?.noMentionRouting) {
        // Model-written text (a delegated child's prompt, a follow-up with reports): an `@agent` in it must not
        // route the turn. Stored neutralized, so a later drain or retry of the same message cannot route it either.
        content = neutralizeQaapAgentMentions(content);
    }
    let conv = ctx.conversations.get(id);
    if (!conv) {
        throw new Error('Conversation not found.');
    }
    if (isQaapPlanCommand(content)) {
        interactionModeId = 'plan';
    } else if (!interactionModeId && isQaapPlanCommand([...conv.messages].reverse().find(message => message.role === 'user')?.content)) {
        // The command counts for its own message only; a sender that names no mode must not stay in it.
        interactionModeId = 'agent';
    }
    // Desktop ↔ cloud handoff: only the side holding the lease starts turns (doc/qaap-cloud-handoff.md).
    assertQaapConversationWritableHere(conv);
    if (internal?.attachments?.length) {
        // Before the message exists anywhere (queue or transcript): the conversation now holds a reference.
        ctx.bindConversationAttachments?.(id, internal.attachments.map(ref => ref.id));
    }
    if (internal?.clientMessageId) {
        // A queued submission is accepted before it becomes a transcript message. Include the
        // pending queue in the idempotency check so a retry cannot enqueue the same follow-up twice.
        const alreadyAccepted = conv.messages.some(message =>
            message.role === 'user' && (
                message.clientMessageId === internal.clientMessageId
                || message.batchedFromClientMessageIds?.includes(internal.clientMessageId!)
            )
        ) || (conv.pendingUserMessages ?? []).some(message =>
            message.clientMessageId === internal.clientMessageId
        );
        if (alreadyAccepted) {
            return conv;
        }
    }
    const turnAgentOptions = internal?.ignoreMentionRouting ? { ignoreMentionRouting: true } : undefined;
    if (internal?.queueOnly && conv.status !== 'streaming' && (isLastTurnCancelled(conv) || conv.pendingUserMessagesPaused)) {
        // A late mirror of a follow-up queued on the client, arriving after Stop: keep it queued and
        // paused instead of starting a turn on a stopped conversation.
        const turnAgentId = ctx.resolveTurnAgent(conv, content, agentOverride, turnAgentOptions);
        const sealedTurnModel = ctx.modelForTurnAgent(turnAgentId, agentModelOverride, conv.ownerLogin);
        const queued = ctx.enqueuePendingMessage(
            conv,
            {
                id: randomUUID(),
                role: 'user',
                content,
                createdAt: Date.now(),
                ...(internal.clientMessageId ? { clientMessageId: internal.clientMessageId } : {}),
                ...(internal.pluginIds?.length ? { pluginIds: internal.pluginIds } : {}),
                ...(internal.attachments?.length ? { attachments: internal.attachments } : {}),
            },
            turnAgentId,
            sealedTurnModel,
            internal.clientMessageId,
        );
        const paused: QaapAgentConversation = { ...queued, pendingUserMessagesPaused: true };
        ctx.conversations.set(id, paused);
        ctx.fire({ type: 'updated', conversation: toConversationSummary(paused) });
        void ctx.persist();
        return paused;
    }
    if (conv.status === 'streaming') {
        const activeTaskIds = ctx.getActiveTaskIdsForConversation(id);
        if (activeTaskIds.length === 0) {
            // 'streaming' with no live run is a stale turn (backend restart, lost task):
            // recover to idle instead of refusing the message forever.
            conv = { ...conv, status: 'idle', updatedAt: Date.now() };
            ctx.conversations.set(id, conv);
            ctx.fire({ type: 'updated', conversation: toConversationSummary(conv) });
        } else {
            // An agent is running. Route based on the delivery mode:
            //
            // - 'queue' (default): enqueue the message. It will be drained when the agent
            //   finishes. Multiple queued messages may be batched into a single turn.
            //   Inspired by Cursor "Send after current message" and Claude Code
            //   `pendingMessages` (drained at tool-round boundaries).
            //
            // - 'parallel': start a peer run in this conversation. The run limit prevents
            //   unbounded fan-out; messages beyond it stay queued on this conversation.
            //
            // - 'interrupt': cancel the running agent and process the new message
            //   immediately. Inspired by Cursor "Stop & send" and Codex "Steer".
            if (deliveryMode === 'interrupt') {
                ctx.interruptConversationRuns(id);
                conv = ctx.conversations.get(id);
                if (!conv || conv.status !== 'idle') {
                    // Interrupt didn't take effect (edge case) — fall back to queueing.
                    return ctx.enqueuePendingMessage(
                        conv ?? ctx.conversations.get(id)!,
                        {
                            id: randomUUID(),
                            role: 'user',
                            content,
                            createdAt: Date.now(),
                            ...(internal?.clientMessageId ? { clientMessageId: internal.clientMessageId } : {}),
                    ...(internal?.pluginIds?.length ? { pluginIds: internal.pluginIds } : {}),
                    ...(internal?.attachments?.length ? { attachments: internal.attachments } : {}),
                        },
                        ctx.resolveTurnAgent(conv!, content, agentOverride, turnAgentOptions),
                        ctx.modelForTurnAgent(ctx.resolveTurnAgent(conv!, content, agentOverride, turnAgentOptions), agentModelOverride, conv!.ownerLogin),
                        internal?.clientMessageId,
                    );
                }
                // Status is now idle — fall through to normal processing below.
            } else if (deliveryMode === 'parallel') {
                if (activeTaskIds.length >= QAAP_MAX_PARALLEL_VARIANTS_PER_CONVERSATION) {
                    return ctx.enqueuePendingMessage(
                        conv,
                        {
                            id: randomUUID(),
                            role: 'user',
                            content,
                            createdAt: Date.now(),
                            ...(internal?.clientMessageId ? { clientMessageId: internal.clientMessageId } : {}),
                    ...(internal?.pluginIds?.length ? { pluginIds: internal.pluginIds } : {}),
                    ...(internal?.attachments?.length ? { attachments: internal.attachments } : {}),
                        },
                        ctx.resolveTurnAgent(conv, content, agentOverride, turnAgentOptions),
                        ctx.modelForTurnAgent(ctx.resolveTurnAgent(conv, content, agentOverride, turnAgentOptions), agentModelOverride, conv.ownerLogin),
                        internal?.clientMessageId,
                    );
                }
                // Fall through to the normal message/run path so this peer stays in the same
                // conversation transcript and session.
            } else {
                // Default: 'queue' — enqueue the message, don't spawn a peer run.
                const turnAgentId = ctx.resolveTurnAgent(conv, content, agentOverride, turnAgentOptions);
                const sealedTurnModel = ctx.modelForTurnAgent(turnAgentId, agentModelOverride, conv.ownerLogin);
                return ctx.enqueuePendingMessage(
                    conv,
                    {
                        id: randomUUID(),
                        role: 'user',
                        content,
                        createdAt: Date.now(),
                        ...(internal?.clientMessageId ? { clientMessageId: internal.clientMessageId } : {}),
                    ...(internal?.pluginIds?.length ? { pluginIds: internal.pluginIds } : {}),
                    ...(internal?.attachments?.length ? { attachments: internal.attachments } : {}),
                    },
                    turnAgentId,
                    sealedTurnModel,
                    internal?.clientMessageId,
                );
            }
        }
    }
    const turnAgentId = ctx.resolveTurnAgent(conv, content, agentOverride, turnAgentOptions);
    const normalizedTurnAgentId = turnAgentId.trim().toLowerCase();
    const lastModelTurn = [...conv.messages].reverse().find(message =>
        message.role === 'user' && message.turnAgentModel && message.turnAgentId,
    );
    const conversationModelOwner = lastModelTurn?.turnAgentId?.trim().toLowerCase()
        ?? ((conv.agentModel ?? conv.qaiqModel) ? conv.agentId?.trim().toLowerCase() : undefined);
    const conversationModel = conv.agentModel ?? conv.qaiqModel;
    // A stored model that does not belong to the turn's harness (an earlier wrong pick) is dropped too,
    // so it stops propagating to later turns.
    const shouldDropConversationModel = agentSupportsModelPicker(turnAgentId)
        && ((!!conversationModelOwner && conversationModelOwner !== normalizedTurnAgentId)
            || (!!conversationModel && !ctx.modelForTurnAgent(turnAgentId, conversationModel, conv.ownerLogin)));
    const selectedModel = ctx.modelForTurnAgent(turnAgentId, agentModelOverride, conv.ownerLogin);
    const selectedModelPatch = selectedModel
        ? { agentModel: selectedModel, qaiqModel: selectedModel }
        : {};
    const modelPatch = Object.keys(selectedModelPatch).length > 0
        ? selectedModelPatch
        : shouldDropConversationModel
            ? { agentModel: undefined, qaiqModel: undefined }
            : {};
    // The model that will actually drive this turn. Resolved BEFORE the user message is built
    // so the very first SSE frame already carries the provenance the badge renders from:
    // sealing it after `taskRunner.create()` would ship an unsealed frame that the client's
    // replace-by-id merge (`QaapThreadStore.appendLiveMessage`) can never repair on its own.
    const turnModel = modelPatch.agentModel ?? (shouldDropConversationModel ? undefined : conversationModel);
    // Agents without a model picker (shell, native CLIs) run no model of ours, and a model from
    // another harness's catalog is dropped by the task runner — sealing either would badge the turn
    // with a model that never executed. Same guard as buildTaskCreateRequest.
    const sealedTurnModel = ctx.modelForTurnAgent(turnAgentId, turnModel, conv.ownerLogin);
    const userMessage: QaapAgentMessage = {
        id: randomUUID(),
        role: 'user',
        content,
        createdAt: Date.now(),
        ...(internal?.clientMessageId ? { clientMessageId: internal.clientMessageId } : {}),
        ...(internal?.contextPreamble ? { contextPreamble: internal.contextPreamble } : {}),
        ...(internal?.pluginIds?.length ? { pluginIds: internal.pluginIds } : {}),
        ...(internal?.attachments?.length ? { attachments: internal.attachments } : {}),
        turnAgentId,
        ...(sealedTurnModel ? { turnAgentModel: sealedTurnModel } : {}),
        ...(internal?.autoContinueRootMessageId
            ? { autoContinueRootMessageId: internal.autoContinueRootMessageId }
            : {}),
        ...(internal?.visualRepair ? {
            visualRepairRootMessageId: internal.visualRepair.rootUserMessageId,
            visualRepairAttempt: internal.visualRepair.attempt,
            visualRepairSourceAgentMessageId: internal.visualRepair.sourceAgentMessageId,
        } : {}),
        ...(internal?.batchedFromMessageIds ? { batchedFromMessageIds: internal.batchedFromMessageIds } : {}),
        ...(internal?.batchedFromClientMessageIds?.length ? { batchedFromClientMessageIds: internal.batchedFromClientMessageIds } : {}),
        ...(internal?.goalLoopIteration ? { goalLoopIteration: internal.goalLoopIteration } : {}),
        ...(internal?.pullRequestWake ? { pullRequestWake: internal.pullRequestWake } : {}),
        ...(internal?.interactiveQuestions ? { sentByPerson: true } : {}),
        ...(internal?.delegatedFollowUp ? { delegatedFollowUp: true } : {}),
        ...(internal?.retryAttempt && internal.retryAttempt > 1 ? { retryAttempt: internal.retryAttempt } : {}),
    };
    const messages = [...conv.messages, userMessage];
    let next: QaapAgentConversation = {
        ...conv,
        ...patchConversationAutoApprove(conv, autoApproveOverride, approvalPolicyId),
        agentId: turnAgentId,
        title: conv.messages.length === 0 ? ctx.deriveTitle(withoutQaapPlanCommand(content)) : conv.title,
        status: 'streaming',
        updatedAt: Date.now(),
        messages,
        // Posting a new turn implicitly resumes a paused chat.
        paused: undefined,
        // A new turn starts outside verification, and its edits supersede the last cancelled
        // turn's "Discard changes" offer.
        turnPhase: undefined,
        discardCheckpointId: undefined,
        ...modelPatch,
        ...(interactionModeId ? { interactionModeId } : {}),
        ...(effort ? { effort } : {}),
        ...(approvalPolicyId ? { approvalPolicyId } : {}),
        ...(toolApprovalRules ? { toolApprovalRules } : {}),
    };
    ctx.conversations.set(id, next);
    ctx.fire({ type: 'message', conversationId: id, cwd: next.cwd, message: userMessage });
    ctx.recordSubmitLatencyMarks(id, latencyMarks);
    ctx.streamMetrics.recordLatencyMark(id, 'backend_user_message_persisted');
    ctx.fire({ type: 'updated', conversation: toConversationSummary(next) });
    next = ctx.prepareContextCompactionForTurn(next);
    if (ctx.conversations.get(id) !== next) {
        ctx.conversations.set(id, next);
        ctx.fire({ type: 'updated', conversation: toConversationSummary(next) });
    }

    // Pre-spawn gate: models confirmed to lack function calling cannot drive the coding
    // agent — fail the turn typed instead of burning a doomed CLI run.
    if (agentSupportsModelPicker(turnAgentId) && qaiqModelSupportsToolCalls(turnModel?.modelId) === false) {
        return ctx.failTurnBeforeSpawn(id, next, userMessage.id, localizeAgentFailureMessage('tool_unsupported'));
    }
    let task: QaapAgentTask | undefined;
    let turnStartGit: Promise<QaapTurnStartGit> | undefined;
    try {
        if (next.ownerLogin && ctx.billingStore?.getOrCreateAccount) {
            void ctx.billingStore.getOrCreateAccount(next.ownerLogin).catch(() => undefined);
        }
        // Snapshot the worktree BEFORE the agent can write (bounded wait, see
        // capturePreTurnCheckpointGate) so a cancelled turn can later be discarded.
        const checkpointGate = internal?.prepareWorkspace
            ? capturePreTurnCheckpointThenPrepare(ctx, id, next.cwd, userMessage, internal.prepareWorkspace)
            : capturePreTurnCheckpointGate(ctx, id, next.cwd, userMessage);
        // A worktree turn also needs the composer attachments its messages name (bounded, see attachment-seed).
        // Read while the undo copy is taken, and before the agent can commit. Not with a workspace preparation, which may move HEAD.
        turnStartGit = internal?.prepareWorkspace ? undefined : ctx.readTurnStartGit?.(next.cwd);
        const spawnGate = combineTurnSpawnGates(checkpointGate, turnStartGit, ctx.seedWorktreeTurnAttachments?.(next));
        const createRequest = ctx.buildTaskCreateRequest(next, turnAgentId, latencyMarks, userMessage.id);
        task = ctx.taskRunner.create(
            internal?.interactiveQuestions ? { ...createRequest, interactiveQuestions: true } : createRequest,
            next.ownerLogin,
            { spawnGate },
        );
        logTurnCreatedExtracted('render2:send', next.id, userMessage.id, task.id);
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return ctx.failTurnBeforeSpawn(id, next, userMessage.id, message);
    }
    ctx.streamMetrics.recordLatencyMark(id, 'task_created');

    const messagesWithTask = next.messages.map(m => m.id === userMessage.id
        ? {
            ...m,
            taskId: task!.id,
            // `task.agentId` is only resolved asynchronously (spawnProcessWhenReady →
            // buildAgentCommand), so it is always undefined at this synchronous point today;
            // fall back to the id the store itself already resolved for this turn.
            turnAgentId: task!.agentId ?? turnAgentId,
            ...(sealedTurnModel ? { turnAgentModel: sealedTurnModel } : {}),
        }
        : m);
    next = { ...next, messages: messagesWithTask };
    const autoLinked = turnStartGit ? undefined : ctx.tryAutoLinkConversationToGitBranch(next);
    if (autoLinked) {
        next = autoLinked;
    }
    ctx.conversations.set(id, next);
    // Provenance already went out with the first frame; only a task runner that resolved its
    // own agent id synchronously (none does today) can make that frame stale. Re-emit then,
    // and only then, so the common path keeps its single user-message frame.
    const sealedUserMessage = messagesWithTask.find(m => m.id === userMessage.id);
    if (sealedUserMessage && sealedUserMessage.turnAgentId !== userMessage.turnAgentId) {
        ctx.fire({ type: 'message', conversationId: id, cwd: next.cwd, message: sealedUserMessage });
    }
    const taskRef: QaapConversationTaskRef = {
        conversationId: id,
        userMessageId: userMessage.id,
        turnAgentId: task.agentId ?? turnAgentId,
        startSha: turnStartGit ? undefined : ctx.captureGitSha(conv.cwd),
    };
    ctx.taskToConversation.set(task.id, taskRef);
    void turnStartGit?.then(read => applyTurnStartGit(ctx, taskRef, read));
    void ctx.persist();
    return next;
}

/** Records what {@link postUserMessageExtracted} would have read synchronously, on the conversation as it is by now. */
function applyTurnStartGit(ctx: QaapAgentConversationStoreContext, taskRef: QaapConversationTaskRef, read: QaapTurnStartGit): void {
    taskRef.startSha = read.startSha;
    const current = ctx.conversations.get(taskRef.conversationId);
    const linked = current && linkConversationToGitBranch(current, read.repo, read.branch);
    if (linked) {
        // The message already moved `updatedAt`. By now the turn may have been stopped: a late link is not activity.
        const next: QaapAgentConversation = { ...linked, updatedAt: current.updatedAt };
        ctx.conversations.set(next.id, next);
        ctx.fire({ type: 'updated', conversation: toConversationSummary(next) });
        void ctx.persist();
    }
}

export function linkConversationsToPullRequestExtracted(ctx: QaapAgentConversationStoreContext, input: QaapLinkConversationsByBranchRequest): number {
    const link: QaapLinkedPullRequest = {
        owner: input.owner,
        repo: input.repo,
        number: input.number,
        branch: input.branch,
        title: input.title,
    };
    let linked = 0;
    for (const [conversationId, conv] of ctx.conversations) {
        const existing = conv.linkedPullRequest;
        if (existing
            && existing.number === link.number
            && existing.owner.toLowerCase() === link.owner.toLowerCase()
            && existing.repo.toLowerCase() === link.repo.toLowerCase()) {
            continue;
        }
        if (!ctx.cwdMatchesGithubRepo(conv.cwd, link.owner, link.repo)) {
            continue;
        }
        const head = ctx.readGitBranch(conv.cwd);
        if (head && head !== link.branch) {
            continue;
        }
        const next: QaapAgentConversation = {
            ...conv,
            linkedPullRequest: link,
            updatedAt: Date.now(),
        };
        ctx.conversations.set(conversationId, next);
        ctx.fire({ type: 'updated', conversation: toConversationSummary(next) });
        linked++;
    }
    if (linked > 0) {
        void ctx.persist();
    }
    return linked;
}

/** Upper bound a forced retry waits for the cancelled run's agent process to exit. */
export const QAAP_FORCED_RETRY_PROCESS_EXIT_TIMEOUT_MS = 20_000;

export interface QaapConversationRetryOptions {
    /**
     * Retry even while the turn still streams (the stalled-stream banner): cancel the live run(s),
     * wait for the agent process to exit, then re-post the last user message.
     */
    readonly force?: boolean;
    /** Optional explicit harness override for 1-click fallback continuation of a failed turn. */
    readonly agentId?: string;
    /** Optional model override paired with `agentId` (never reuses a previous harness's model). */
    readonly agentModel?: QaapCreateAgentTaskRequest['agentModel'];
}

export async function retryExtracted(ctx: QaapAgentConversationStoreContext, id: string, options?: QaapConversationRetryOptions): Promise<QaapAgentConversation> {
    let conv = ctx.conversations.get(id);
    if (!conv) {
        throw new Error('Conversation not found.');
    }
    assertQaapConversationWritableHere(conv);
    const force = options?.force === true;
    if (conv.status === 'streaming') {
        if (!force) {
            throw new Error('A turn is already in progress for this conversation.');
        }
        const lastUser = [...conv.messages].reverse().find(m => m.role === 'user' && m.taskId);
        const taskIds = [...new Set([
            ...ctx.getActiveTaskIdsForConversation(id),
            ...(lastUser?.taskId ? [lastUser.taskId] : []),
        ])];
        cancelExtracted(ctx, id);
        await (ctx.taskRunner.waitForProcessExit?.(taskIds, QAAP_FORCED_RETRY_PROCESS_EXIT_TIMEOUT_MS) ?? Promise.resolve(true));
        conv = ctx.conversations.get(id);
        if (!conv) {
            throw new Error('Conversation not found.');
        }
        if (conv.status === 'streaming') {
            // A queued message started its own turn after the cancel — do not race it.
            throw new Error('A turn is already in progress for this conversation.');
        }
    }
    // Prefer the last user message explicitly marked as failed. Older persisted conversations
    // can have status `failed` without the per-message error annotation, so fall back to the
    // last user turn when the conversation itself is failed — or, for a forced retry, whatever
    // the last user turn was (it was just cancelled, or the stream was stuck).
    let failedIndex = conv.messages.reduce<number>((last, m, i) => m.role === 'user' && m.error ? i : last, -1);
    const lastUserIndex = conv.messages.reduce<number>((last, m, i) => m.role === 'user' ? i : last, -1);
    if (force && lastUserIndex > failedIndex) {
        failedIndex = lastUserIndex;
    }
    if (failedIndex < 0 && conv.status === 'failed') {
        failedIndex = lastUserIndex;
    }
    if (failedIndex < 0) {
        throw new Error('No failed message to retry.');
    }
    // A message that joined the turn is retried with it: the turn starts at the one it joined.
    const startIndex = conv.messages.findIndex(message => message.id === conv.messages[failedIndex].joinedTurnOfMessageId);
    failedIndex = startIndex < 0 ? failedIndex : startIndex;
    const requestedAgentId = options?.agentId?.trim() || undefined;
    if (requestedAgentId && !ctx.isKnownAgentId(requestedAgentId)) {
        throw new Error(`Unknown agent: ${requestedAgentId}`);
    }
    const failedMessage = conv.messages[failedIndex];
    const previousAgentId = (failedMessage.turnAgentId ?? conv.agentId).trim();
    const switchingAgent = !!requestedAgentId && requestedAgentId.toLowerCase() !== previousAgentId.toLowerCase();
    const targetAgentId = requestedAgentId ?? failedMessage.turnAgentId;
    // Never carry the failed harness's model onto a different harness (e.g. a Claude model onto Codex).
    const targetAgentModel = switchingAgent
        ? options?.agentModel
        : (options?.agentModel ?? failedMessage.turnAgentModel);
    // Trim back to just before the failed turn (also removes any partial agent reply that followed)
    const trimmed: QaapAgentConversation = {
        ...conv,
        status: 'idle',
        messages: conv.messages.slice(0, failedIndex),
        updatedAt: Date.now(),
    };
    ctx.conversations.set(id, trimmed);
    ctx.fire({ type: 'updated', conversation: toConversationSummary(trimmed) });
    // Retry is a recovery action for the failed turn, not a new composer submission. Preserve
    // the execution identity sealed on that user message unless the caller explicitly passed a
    // fallback harness/model override (e.g. 1-click "Continue with <other harness>" on quota limit).
    return ctx.postUserMessage(
        id,
        withJoinedQaapInstructions(conv.messages, failedMessage),
        targetAgentId,
        targetAgentModel,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        {
            retryAttempt: nextRetryAttempt(failedMessage),
            ...(targetAgentId ? { ignoreMentionRouting: true } : {}),
            ...(failedMessage.contextPreamble ? { contextPreamble: failedMessage.contextPreamble } : {}),
            ...(failedMessage.pluginIds?.length ? { pluginIds: failedMessage.pluginIds } : {}),
            ...(failedMessage.attachments?.length ? { attachments: failedMessage.attachments } : {}),
        },
    );
}

/** Attempt number of the retry of `message` (the original attempt counts as 1). */
export function nextRetryAttempt(message: Pick<QaapAgentMessage, 'retryAttempt'>): number {
    return (message.retryAttempt ?? 1) + 1;
}

export function cancelExtracted(ctx: QaapAgentConversationStoreContext, id: string): QaapAgentConversation | undefined {
    const activeTaskCount = ctx.getActiveTaskIdsForConversation(id).length;
    const conv = ctx.conversations.get(id);
    if (!conv) {
        return undefined;
    }
    // Before the idle no-op below: an idle parent can still have delegated children running, and Stop ends them.
    ctx.notifyCancelRequested?.(id);
    // Stop is session-wide: with in-session multitasking there can be several runs streaming
    // at once, and cancelling only the newest would leave the others working behind a UI that
    // says the session is idle. Every live run is cancelled and every open agent message
    // finalized; the last-user-message fallback keeps pre-multitasking conversations working.
    const activeRefs = ctx.getActiveTaskIdsForConversation(id)
        .map(taskId => ({ taskId, ref: ctx.taskToConversation.get(taskId) }));
    // Idempotent: a repeat Stop (the client retries, or the user taps twice) on a conversation with
    // no live run changes nothing; no second "Turn cancelled." trace and no extra 'updated' event.
    // An active goal loop still has to be stopped below, even with no live run. A queue that is not yet
    // paused, or an armed coalesce drain, still needs the Stop below (pause the queue, disarm the drain).
    const hasArmedDrain = ctx.drainTimers?.has(id) ?? false;
    const hasUnpausedQueue = (conv.pendingUserMessages?.length ?? 0) > 0 && !conv.pendingUserMessagesPaused;
    if (activeRefs.length === 0 && conv.status !== 'streaming' && !isGoalLoopActive(conv) && !hasArmedDrain && !hasUnpausedQueue) {
        console.warn(`[qaap-stop] noop conv=${id} status=${conv.status} liveRuns=0 reason=no-live-run`);
        return conv;
    }
    const lastUser = [...conv.messages].reverse().find(m => m.role === 'user' && m.taskId);
    const cancelTaskIds = activeRefs.length > 0
        ? activeRefs.map(entry => entry.taskId)
        : (lastUser?.taskId ? [lastUser.taskId] : []);
    for (const taskId of cancelTaskIds) {
        ctx.taskRunner.cancel(taskId);
        for (const subtask of collectSubtasksForLeader(taskId, ctx.taskRunner.list())) {
            // Queued children must die with Stop All too — otherwise they start
            // after the leader was cancelled and the Working pill comes back.
            if (subtask.state === 'running' || subtask.state === 'queued') {
                ctx.taskRunner.cancel(subtask.id);
            }
        }
    }
    const fallbackAgentMessageId = conv.messages[conv.messages.length - 1]?.role === 'agent'
        ? conv.messages[conv.messages.length - 1].id
        : undefined;
    const agentMessageIds = activeRefs.length > 0
        ? activeRefs.map(entry => entry.ref?.agentMessageId).filter((value): value is string => !!value)
        : [];
    if (agentMessageIds.length === 0 && fallbackAgentMessageId) {
        agentMessageIds.push(fallbackAgentMessageId);
    }
    // Re-read: `taskRunner.cancel` fires the task event synchronously, and its outcome handler may
    // already have written this conversation (both edits below are idempotent on top of it).
    let next = ctx.conversations.get(id) ?? conv;
    for (const messageId of agentMessageIds) {
        next = ctx.appendRunCancelledTrace(next, messageId, 'Turn cancelled.');
        next = ctx.finalizeStreamingAgentMessage(next, messageId, 'Turn cancelled.');
    }
    // Stopped before the agent wrote anything: give the cancelled turn its "Turn cancelled." row.
    let cancelledPlaceholder: QaapAgentMessage | undefined;
    if (agentMessageIds.length === 0 && activeRefs.length > 0) {
        const placed = appendCancelledTurnPlaceholder(next, activeRefs[activeRefs.length - 1].ref?.userMessageId, 'Turn cancelled.');
        next = placed.conv;
        cancelledPlaceholder = placed.message;
    }
    next = { ...next, status: 'idle', updatedAt: Date.now() };
    // Composer Stop ends an "Until done" goal loop too, whatever phase it is in (a loop that
    // is verifying/evaluating has no live task to cancel above).
    const withLoopCancelled = ctx.cancelGoalLoopOnConversation(next, 'Stopped by the user.');
    const goalLoopCancelled = withLoopCancelled !== next;
    next = withLoopCancelled;
    // Stop pauses queued follow-ups instead of delivering them; an armed coalesce drain is disarmed.
    if (next.pendingUserMessages?.length) {
        next = { ...next, pendingUserMessagesPaused: true };
    }
    const armedDrainTimer = ctx.drainTimers?.get(id);
    if (armedDrainTimer !== undefined) {
        clearTimeout(armedDrainTimer);
        ctx.drainTimers.delete(id);
    }
    ctx.conversations.set(id, next);
    for (const messageId of agentMessageIds) {
        ctx.publishFinalizedAgentMessage(id, next, messageId);
    }
    if (cancelledPlaceholder) {
        ctx.fire({ type: 'message', conversationId: id, cwd: next.cwd, message: cancelledPlaceholder });
    }
    if (goalLoopCancelled) {
        ctx.fire({ type: 'goal_loop', conversationId: id, cwd: next.cwd, goalLoop: next.goalLoop });
    }
    console.warn(`[qaap-stop] result conv=${id} active=${activeTaskCount} outcome=cancelled`);
    ctx.fire({ type: 'updated', conversation: toConversationSummary(next) });
    void ctx.persist();
    return next;
}
