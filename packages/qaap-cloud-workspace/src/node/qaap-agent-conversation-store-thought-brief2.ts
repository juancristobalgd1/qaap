// Extracted from qaap-agent-conversation-store.ts
import { formatSlowPersistWriteLog, QAAP_PERSIST_SLOW_WRITE_LOG_MS } from './qaap-agent-conversation-persist-policy';
import { ensureQaapLoopStallMonitor } from './qaap-loop-stall-monitor';
import { logTurnCreatedExtracted } from './qaap-agent-turn-create-log';
import { discoveredFallbackModels, suggestedFallbackModelIds } from './qaap-agent-model-fallback-candidates';
import { localizeAgentTurnRestartInterruptedMessage } from '@theia/qaap-shared-core/lib/common/qaap-agent-failure-message';
import type { QaapAgentConversationStoreContext } from './qaap-agent-conversation-store-context';

import { nls } from '@theia/core/lib/common/nls';

import { randomUUID } from 'crypto';
import * as path from 'path';

import { QaapAgentConversation, QaapAgentMessage, QaapConversationCheckpoint, toConversationSummary } from '../common/qaap-agent-conversation';

import { QAAP_CHAT_TURN_NODE, QAAP_CHAT_TURN_TRIED_MODELS_ARTIFACT, QAAP_CHAT_TURN_WORKFLOW_ID, buildChatTurnWorkflow, resolveChatTurnOutcome, resolveChatTurnRunBudget } from '../common/qaap-chat-turn-workflow';

import type { QaapWorkflowNodeOutcome } from '../common/qaap-workflow-ir';

import { QaapPersistedWorkflowRun } from './qaap-workflow-run-store';

import { resolveTemporaryIndexDir, snapshotWorktreeTree } from '@theia/qaap-shared-core/lib/node/qaap-git-tree-diff';
import { writePendingConversationRows } from './qaap-agent-conversation-store-rows';
import { tenantSnapshotFileOps } from './qaap-agent-conversation-store-snapshot-file-ops';

import type { QaapAgentTask } from '../common/qaap-agent-task';

import { resolveTaskAgentModel } from '../common/qaap-agent-task';

import { agentModelKey, agentTurnQualifiesForModelFallback, resolveAgentModelFallbackReason, resolveNextFallbackAgentModel } from '../common/qaap-agent-model-fallback';

import { countDurableLoopSpawns as countDurableLoopSpawnsHelper } from './qaap-agent-conversation-store-helpers';

import { MAX_RESTART_RESUMES, MAX_LOOP_SPAWNS_PER_USER_MESSAGE } from './qaap-agent-conversation-store-constants';
import { turnSpawnOptions } from './qaap-agent-conversation-store-attachment-seed';

export async function resumeInterruptedTurnViaGraphExtracted(ctx: QaapAgentConversationStoreContext, conv: QaapAgentConversation,
        turnUserMessage: QaapAgentMessage,
        rootUserMessage: QaapAgentMessage,
        turnAgentId: string,
        nowMs: number, ): Promise<boolean> {
        const runs = ctx.workflowRuns!;
        const conversationId = conv.id;
        const userMessageId = turnUserMessage.id;
        const rootUserMessageId = rootUserMessage.id;
        const nextResumeCount = (rootUserMessage.restartResumeCount ?? 0) + 1;
        let record = ctx.findLiveChatTurnRun(conv, rootUserMessageId);
        if (!record) {
            record = await runs.adoptRun(buildChatTurnWorkflow(), {
                cwd: conv.cwd,
                ownerLogin: conv.ownerLogin,
                inputs: { conversationId, rootUserMessageId },
                seedNodeId: QAAP_CHAT_TURN_NODE,
                // The run's ledger carries the ceiling across governance changes: visits = 1 + the
                // resumes the projection already recorded before this run existed.
                seedVisits: 1 + (rootUserMessage.restartResumeCount ?? 0),
                deadExternalId: turnUserMessage.taskId,
                budget: resolveChatTurnRunBudget(MAX_RESTART_RESUMES),
            });
        }
        const nodeId = record.run.active[0] ?? QAAP_CHAT_TURN_NODE;
        // Belt and braces with the projection guard the caller already applied: if the RUN's own
        // ledger says the ceiling is spent, settle its failure edge and hand the conversation to
        // the sweep — never spawn on a counter that disagrees.
        if (Math.max(0, (record.run.visits[nodeId] ?? 1) - 1) >= MAX_RESTART_RESUMES) {
            await runs.report(conv.ownerLogin, record.run.id, nodeId, 'fail').catch(() => undefined);
            return false;
        }
        // THE transition: `turn --resume:restart--> turn`. report() persists the incremented visit
        // and the trace entry before resolving, so the spawn below can never outrun the ledger.
        const advanced = await runs.report(conv.ownerLogin, record.run.id, nodeId, 'resume:restart');
        if (!advanced.dispatch.includes(nodeId)) {
            // The visit backstop refused the re-visit (budget-exhausted): the run is terminal.
            return false;
        }
        // Data plane, mirroring the imperative branch: drop the orphaned partial agent output,
        // clear the dead task link, stamp the projected counter, persist BEFORE spawning.
        const lastMessage = conv.messages[conv.messages.length - 1];
        const agentMessageId = lastMessage?.role === 'agent' ? lastMessage.id : undefined;
        const messages = conv.messages
            .filter(message => message.id !== agentMessageId)
            .map(message => {
                let next = message;
                if (message.id === userMessageId) {
                    next = { ...next, error: undefined, taskId: undefined };
                }
                if (message.id === rootUserMessageId) {
                    next = { ...next, restartResumeCount: nextResumeCount };
                }
                return next;
            });
        // Restart recovery keeps `updatedAt`: the sidebar order must reflect real activity only.
        const resumeConv: QaapAgentConversation = { ...conv, status: 'streaming', updatedAt: conv.updatedAt, messages };
        ctx.conversations.set(conversationId, resumeConv);
        await ctx.persist();
        let spawned: QaapAgentTask;
        try {
            spawned = ctx.taskRunner.create(
                ctx.buildTaskCreateRequest(resumeConv, turnAgentId, undefined, userMessageId),
                resumeConv.ownerLogin,
                turnSpawnOptions(ctx.seedWorktreeTurnAttachments?.(resumeConv)),
            );
            logTurnCreatedExtracted('thought-brief2:resume', resumeConv.id, userMessageId, spawned.id);
        } catch {
            // cwd gone / runner refused: settle the run's failure edge and degrade to the manual
            // "Retry to continue" flow. Ledger and projection both already persisted, so this
            // turn will not be retried automatically again.
            await runs.report(conv.ownerLogin, record.run.id, nodeId, 'fail').catch(() => undefined);
            ctx.interruptStreamingTurnForRestart(conversationId, nowMs);
            return true;
        }
        await runs.attachDispatch(conv.ownerLogin, record.run.id, nodeId, 'agent', spawned.id).catch(() => undefined);
        ctx.chatTurnRunByTask.set(spawned.id, { runId: record.run.id, ownerLogin: conv.ownerLogin, nodeId });
        const messagesWithTask = resumeConv.messages.map(message => message.id === userMessageId
            ? { ...message, taskId: spawned.id, turnAgentId: spawned.agentId ?? turnAgentId }
            : message);
        const nextConv = { ...resumeConv, messages: messagesWithTask };
        ctx.conversations.set(conversationId, nextConv);
        ctx.taskToConversation.set(spawned.id, {
            conversationId,
            userMessageId,
            turnAgentId: spawned.agentId ?? turnAgentId,
        });
        ctx.fire({ type: 'updated', conversation: toConversationSummary(nextConv) });
        void ctx.persist();
        console.warn(
            `[qaap-agent-conversation-resume] auto-resumed conversation ${conversationId} after restart `
            + `via chat-turn run ${record.run.id} (attempt ${nextResumeCount}/${MAX_RESTART_RESUMES}).`,
        );
        return true;
}

export function settleChatTurnRunExtracted(ctx: QaapAgentConversationStoreContext, task: QaapAgentTask, outcome: QaapWorkflowNodeOutcome = resolveChatTurnOutcome(task.state)): void {
        const governed = ctx.chatTurnRunByTask.get(task.id);
        if (!governed) {
            return;
        }
        ctx.chatTurnRunByTask.delete(task.id);
        void ctx.workflowRuns?.report(governed.ownerLogin, governed.runId, governed.nodeId, outcome)
            .catch(error => console.warn('[qaap-agent-conversation-store] failed to settle a chat-turn run:', error));
}

export function findLiveChatTurnRunExtracted(ctx: QaapAgentConversationStoreContext, conv: QaapAgentConversation, rootUserMessageId: string): QaapPersistedWorkflowRun | undefined {
        return ctx.workflowRuns?.listUnfinished(conv.ownerLogin).find(candidate =>
            candidate.def.id === QAAP_CHAT_TURN_WORKFLOW_ID
            && candidate.inputs.conversationId === conv.id
            && candidate.inputs.rootUserMessageId === rootUserMessageId);
}

export function countDurableLoopSpawnsExtracted(ctx: QaapAgentConversationStoreContext, conv: QaapAgentConversation,
        rootUserMessageId: string,
        record: QaapPersistedWorkflowRun | undefined, ): number {
        return countDurableLoopSpawnsHelper(conv, rootUserMessageId, record);
}

export async function maybeRetryTurnWithFallbackModelViaGraphExtracted(ctx: QaapAgentConversationStoreContext, conversationId: string,
        userMessageId: string,
        agentMessageId: string | undefined,
        task: QaapAgentTask,
        conv: QaapAgentConversation,
        agentMessage: QaapAgentMessage | undefined,
        turnAgentId: string,
        startSha?: string, ): Promise<boolean> {
        // Same retriability contract as the imperative branch — see agentTurnQualifiesForModelFallback.
        if (!agentTurnQualifiesForModelFallback(turnAgentId, task, agentMessage)) {
            return false;
        }
        const runs = ctx.workflowRuns!;
        const loopBudgetKey = ctx.resolveLoopBudgetKey(conv, userMessageId);
        let record = ctx.findLiveChatTurnRun(conv, loopBudgetKey);
        // Shared-ceiling parity: the stricter of the run's own trace and the in-memory counter
        // (a turn may have spent spawns imperatively before the flag flip, or via auto-continue).
        const spent = Math.max(
            ctx.countDurableLoopSpawns(conv, loopBudgetKey, record),
            ctx.loopSpawnCountByUserMessage.get(loopBudgetKey) ?? 0,
        );
        if (spent >= MAX_LOOP_SPAWNS_PER_USER_MESSAGE) {
            ctx.modelFallbackTriedByUserMessage.delete(loopBudgetKey);
            return false;
        }
        const turnUserMessage = conv.messages.find(message => message.id === userMessageId && message.role === 'user');
        const currentModel = turnUserMessage?.turnAgentModel
            ?? resolveTaskAgentModel(task)
            ?? (conv.agentId === turnAgentId ? conv.agentModel ?? conv.qaiqModel : undefined);
        // Durable tried-set first; the in-memory map only adds what this process learned before
        // the run existed.
        const tried = new Set<string>([
            ...ctx.readTriedFallbackModels(record),
            ...(ctx.modelFallbackTriedByUserMessage.get(loopBudgetKey) ?? []),
        ]);
        const currentKey = agentModelKey(currentModel);
        if (currentKey) {
            tried.add(currentKey);
        }
        const nextModel = resolveNextFallbackAgentModel(
            turnAgentId, currentModel, tried,
            discoveredFallbackModels(turnAgentId, conv.ownerLogin),
            suggestedFallbackModelIds(turnAgentId, agentMessage),
        );
        if (!nextModel) {
            ctx.modelFallbackTriedByUserMessage.delete(loopBudgetKey);
            return false;
        }
        if (!record) {
            const rootUserMessage = conv.messages.find(message => message.id === loopBudgetKey && message.role === 'user');
            try {
                record = await runs.adoptRun(buildChatTurnWorkflow(), {
                    cwd: conv.cwd,
                    ownerLogin: conv.ownerLogin,
                    inputs: { conversationId, rootUserMessageId: loopBudgetKey },
                    seedNodeId: QAAP_CHAT_TURN_NODE,
                    seedVisits: 1 + (rootUserMessage?.restartResumeCount ?? 0),
                    deadExternalId: task.id,
                    budget: resolveChatTurnRunBudget(MAX_RESTART_RESUMES),
                });
            } catch (error) {
                // Ledger unavailable (owner at the run cap with nothing reapable): the retry is
                // still owed to the user — degrade to the imperative branch rather than dropping it.
                console.warn('[qaap-agent-conversation-fallback] could not adopt a chat-turn run; using the imperative retry:', error);
                return ctx.maybeRetryTurnWithFallbackModel(
                    conversationId, userMessageId, agentMessageId, task, conv, agentMessage, turnAgentId, startSha,
                );
            }
        }
        const nodeId = record.run.active[0] ?? QAAP_CHAT_TURN_NODE;
        const nextKey = agentModelKey(nextModel);
        const triedWithNext = [...tried, ...(nextKey && !tried.has(nextKey) ? [nextKey] : [])];
        let advanced;
        try {
            advanced = await runs.report(
                conv.ownerLogin, record.run.id, nodeId, 'retry:model', undefined,
                { key: QAAP_CHAT_TURN_TRIED_MODELS_ARTIFACT, value: JSON.stringify(triedWithNext) },
                nls.localize('qaap/chatTurn/retryingModel', 'Retrying with the next curated model.'),
            );
        } catch (error) {
            // Preserve the old task's claim so the deferred settle can close this run. A transient
            // ledger failure must not also deny the user the established imperative fallback.
            console.warn('[qaap-agent-conversation-fallback] could not persist the graph retry; using the imperative retry:', error);
            return ctx.maybeRetryTurnWithFallbackModel(
                conversationId, userMessageId, agentMessageId, task, conv, agentMessage, turnAgentId, startSha,
            );
        }
        // The decision is durably the graph's: steal the deferred terminal settle only AFTER the
        // retry edge reached disk, never while a failed report could still need the old claim.
        ctx.chatTurnRunByTask.delete(task.id);
        const fallbackNodeId = advanced.dispatch[0];
        if (!fallbackNodeId) {
            // The visit backstop refused the re-entry; the run is settled and the turn fails normally.
            return false;
        }
        // Data plane, mirroring the imperative branch: drop the partial agent message, re-seal
        // the user message with the next model, spawn, re-link, publish.
        const messages = conv.messages
            .filter(message => message.id !== agentMessageId)
            .map(message => message.id === userMessageId
                ? {
                    ...message,
                    error: undefined,
                    taskId: undefined,
                    turnAgentId,
                    turnAgentModel: nextModel,
                    // The first hop's requested model stays the notice's "from" across a second hop.
                    ...(currentModel ? {
                        fallbackFromModel: message.fallbackFromModel ?? currentModel,
                        fallbackReason: resolveAgentModelFallbackReason(agentMessage),
                    } : {}),
                }
                : message);
        const retryConv: QaapAgentConversation = {
            ...conv,
            status: 'streaming',
            updatedAt: Date.now(),
            messages,
            ...(conv.agentId === turnAgentId ? { agentModel: nextModel, qaiqModel: nextModel } : {}),
        };
        let spawned: QaapAgentTask;
        try {
            spawned = ctx.taskRunner.create(
                ctx.buildTaskCreateRequest(retryConv, turnAgentId, undefined, userMessageId),
                retryConv.ownerLogin,
                turnSpawnOptions(ctx.seedWorktreeTurnAttachments?.(retryConv)),
            );
            logTurnCreatedExtracted('thought-brief2:retry', retryConv.id, userMessageId, spawned.id);
        } catch {
            // Same degradation as the imperative branch (return false → the failure flow marks the
            // turn). Settle the run's failure edge so the ledger never waits on an unstarted node.
            await runs.report(conv.ownerLogin, record.run.id, fallbackNodeId, 'fail').catch(() => undefined);
            return false;
        }
        ctx.recordLoopSpawn(loopBudgetKey);
        ctx.modelFallbackTriedByUserMessage.set(loopBudgetKey, new Set(triedWithNext));
        await runs.attachDispatch(conv.ownerLogin, record.run.id, fallbackNodeId, 'agent', spawned.id).catch(() => undefined);
        ctx.chatTurnRunByTask.set(spawned.id, { runId: record.run.id, ownerLogin: conv.ownerLogin, nodeId: fallbackNodeId });
        const messagesWithTask = retryConv.messages.map(message => message.id === userMessageId
            ? {
                ...message,
                taskId: spawned.id,
                turnAgentId: spawned.agentId ?? turnAgentId,
                turnAgentModel: nextModel,
            }
            : message);
        const nextConv = { ...retryConv, messages: messagesWithTask };
        ctx.conversations.set(conversationId, nextConv);
        // Same SSE contract as the imperative branch: the re-attributed user message is the only
        // carrier of the new provenance for tabs that do not poll.
        const resealedUserMessage = messagesWithTask.find(message => message.id === userMessageId);
        if (resealedUserMessage) {
            ctx.fire({ type: 'message', conversationId, cwd: nextConv.cwd, message: resealedUserMessage });
        }
        ctx.fire({ type: 'updated', conversation: toConversationSummary(nextConv) });
        ctx.taskToConversation.set(spawned.id, {
            conversationId,
            userMessageId,
            turnAgentId: spawned.agentId ?? turnAgentId,
            startSha,
        });
        void ctx.persist();
        console.warn(
            `[qaap-agent-conversation-fallback] retrying turn ${userMessageId} of ${conversationId} `
            + `with the next curated model via chat-turn run ${record.run.id}.`,
        );
        return true;
}

export async function reapOrphanedChatTurnRunsExtracted(ctx: QaapAgentConversationStoreContext): Promise<void> {
        const runs = ctx.workflowRuns;
        if (!runs) {
            return;
        }
        for (const record of runs.listAllUnfinished()) {
            if (record.def.id !== QAAP_CHAT_TURN_WORKFLOW_ID) {
                continue;
            }
            const conversationId = record.inputs.conversationId;
            const conv = conversationId ? ctx.conversations.get(conversationId) : undefined;
            if (conv?.status === 'streaming') {
                continue; // still governed — the resume path owns it
            }
            for (const nodeId of record.run.active) {
                await runs.report(
                    record.ownerLogin, record.run.id, nodeId, 'fail', undefined, undefined,
                    'Conversation settled while the backend was down.',
                ).catch(() => undefined);
            }
        }
}

export function interruptStreamingTurnForRestartExtracted(ctx: QaapAgentConversationStoreContext, conversationId: string, nowMs: number): boolean {
        const conv = ctx.conversations.get(conversationId);
        if (!conv || conv.status !== 'streaming') {
            return false;
        }
        const reason = localizeAgentTurnRestartInterruptedMessage();
        const lastUser = [...conv.messages].reverse().find(message => message.role === 'user');
        const lastMessage = conv.messages[conv.messages.length - 1];
        const agentMessageId = lastMessage?.role === 'agent' ? lastMessage.id : undefined;
        const withTrace = ctx.appendRunCancelledTrace(conv, agentMessageId, reason);
        const finalized = ctx.finalizeStreamingAgentMessage(withTrace, agentMessageId, reason);
        const failed = ctx.markTurnFailed(finalized, {
            userMessageId: lastUser?.id ?? lastMessage?.id ?? '',
            agentMessageId,
            reason,
        });
        // The restart moment goes to `interruptedAt`; `updatedAt` stays on the last real activity.
        ctx.conversations.set(conversationId, { ...failed.conv, updatedAt: conv.updatedAt, interruptedAt: nowMs });
        return true;
}

export async function persistExtracted(ctx: QaapAgentConversationStoreContext): Promise<void> {
    ensureQaapLoopStallMonitor();
    ctx.persistChain = (ctx.persistChain ?? Promise.resolve()).catch(() => undefined).then(async () => {
        try {
            // Writes are skipped until the migration and load finished (see restoreFromDiskExtracted).
            // Pending changes stay in the tracked map and are written by the next persist.
            if (!ctx.conversationRowsReady) {
                return;
            }
            const stats = writePendingConversationRows(ctx);
            if (stats !== undefined) {
                ctx.lastPersistDurationMs = stats.totalMs;
                if (stats.totalMs >= QAAP_PERSIST_SLOW_WRITE_LOG_MS) {
                    console.warn(formatSlowPersistWriteLog(stats));
                }
            }
            ctx.persistFailureLoggedAtMs = 0;
            ctx.conversationWriteFailed = false;
        } catch (error) {
            // Best-effort persistence, but a swallowed error hides disk-full/corruption; surface it
            // at most once a minute so the failure is visible without flooding the log, and on
            // `/qaap/api/health` until a later write succeeds.
            ctx.conversationWriteFailed = true;
            const now = Date.now();
            if (now - ctx.persistFailureLoggedAtMs > 60_000) {
                ctx.persistFailureLoggedAtMs = now;
                console.warn('[qaap-agent-conversation-store] failed to persist conversations:', error);
            }
        }
    });
    return ctx.persistChain;
}

/**
 * Snapshot the current worktree (tracked and untracked) into a git tree through the store's serialized
 * git seam. Single source of truth for pre-turn checkpoints, turn diffs and the changes panel baseline.
 */
export async function snapshotWorktreeTreeForStore(ctx: QaapAgentConversationStoreContext, cwd: string): Promise<string | undefined> {
    // The throwaway index lives in the repository's git directory: the same tenant environment that runs
    // git can remove it, and the real `.git/index` is never a candidate (see assertTemporaryIndexFile).
    const indexDir = await resolveTemporaryIndexDir(cwd, (gitCwd, args) => ctx.readGit(gitCwd, args));
    if (!indexDir) {
        return undefined;
    }
    // Seed the throwaway index from a copy of the worktree's real index (`<git dir>/index`, which is also the
    // per-worktree index of a linked worktree): its stat cache lets `add -A` re-hash only the files that changed
    // instead of every tracked file, which keeps the pre-turn snapshot inside its budget in large repositories.
    // The real index is only copied, never written; when the copy fails the snapshot falls back to `read-tree HEAD`.
    // In a per-tenant backend the git directory belongs to the agent uid: copy and remove through the tenant wrapper.
    return snapshotWorktreeTree(cwd, (gitCwd, args, env, timeoutMs) => ctx.mutatingGit(gitCwd, args, env, timeoutMs), indexDir, path.join(indexDir, 'index'),
        tenantSnapshotFileOps(ctx, cwd));
}

export async function captureCheckpointExtracted(ctx: QaapAgentConversationStoreContext, cwd: string,
        conversationId: string,
        messageId: string,
        label: string,
        stats?: { added: number; removed: number }, reusedTreeId?: string, ): Promise<QaapConversationCheckpoint | undefined> {
        try {
            const treeId = reusedTreeId ?? await snapshotWorktreeTreeForStore(ctx, cwd);
            if (!treeId) {
                return undefined;
            }
            const commitRes = await ctx.mutatingGit(
                cwd,
                ['-c', 'user.email=qaap@local', '-c', 'user.name=qaap', 'commit-tree', treeId, '-m', `qaap checkpoint: ${label}`],
            );
            const commit = commitRes.status === 0 ? commitRes.stdout.trim() : '';
            if (!commit) {
                return undefined;
            }
            const ref = `refs/qaap/checkpoints/${conversationId}/${messageId}-${Date.now()}`;
            await ctx.mutatingGit(cwd, ['update-ref', ref, commit]);
            return { id: randomUUID(), messageId, label, commit, ref, capturedAt: Date.now(), added: stats?.added, removed: stats?.removed };
        } catch {
            return undefined;
        }
}

export async function discardCheckpointRefExtracted(ctx: QaapAgentConversationStoreContext, cwd: string, ref: string): Promise<void> {
    if (!ref.startsWith('refs/qaap/checkpoints/')) {
        return;
    }
    await ctx.mutatingGit(cwd, ['update-ref', '-d', ref]);
}

