// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as fs from 'fs';
import * as path from 'path';
import {
    type QaapAgentConversation,
    type QaapAgentMessage,
    type QaapConversationCheckpoint,
    findPreTurnCheckpoint,
    toConversationSummary,
} from '../common/qaap-agent-conversation';
import type { QaapAgentConversationStoreContext } from './qaap-agent-conversation-store-context';

/**
 * How long a turn's agent spawn waits for its pre-turn snapshot. A snapshot that misses the budget
 * is dropped (the agent may already be writing, so it would not be a true "before" state).
 */
export const QAAP_PRE_TURN_CHECKPOINT_BUDGET_MS = 8_000;

/** How long "Discard changes" publication waits for a cancelled turn's process to exit. */
export const QAAP_DISCARD_PROCESS_EXIT_TIMEOUT_MS = 60_000;

/**
 * Start a pre-turn worktree snapshot for `userMessage` and return the gate the task runner awaits
 * before spawning the agent. The gate resolves when the snapshot is recorded, when it fails
 * (non-git workspace, git error) or when {@link QAAP_PRE_TURN_CHECKPOINT_BUDGET_MS} elapses —
 * whichever comes first — and never rejects. A turn that starts without its snapshot in a git project is
 * marked (`undoCopyMissing`), so the person knows its changes cannot be discarded in one step.
 */
export function capturePreTurnCheckpointGate(
    ctx: QaapAgentConversationStoreContext,
    conversationId: string,
    cwd: string,
    userMessage: Pick<QaapAgentMessage, 'id' | 'content'>,
    budgetMs: number = QAAP_PRE_TURN_CHECKPOINT_BUDGET_MS,
): Promise<void> {
    let expired = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const budget = new Promise<void>(resolve => {
        timer = setTimeout(() => {
            expired = true;
            markUndoCopyMissing(ctx, conversationId, userMessage.id);
            resolve();
        }, budgetMs);
    });
    const label = `Before: ${ctx.checkpointLabel(userMessage.content ?? '')}`;
    const recorded = Promise.resolve()
        .then(() => ctx.runSerializedGit(cwd, () => ctx.captureCheckpoint(cwd, conversationId, userMessage.id, label)))
        .catch(() => undefined)
        .then(checkpoint => {
            if (!checkpoint) {
                return expired ? undefined : markUndoCopyMissingInGitProject(ctx, conversationId, cwd, userMessage.id);
            }
            if (expired || !recordPreTurnCheckpoint(ctx, conversationId, { ...checkpoint, kind: 'pre-turn' })) {
                void ctx.runSerializedGit(cwd, () => ctx.discardCheckpointRef(cwd, checkpoint.ref)).catch(() => undefined);
            }
        });
    return Promise.race([recorded, budget]).finally(() => {
        if (timer) {
            clearTimeout(timer);
        }
    });
}

/**
 * Like {@link capturePreTurnCheckpointGate}, then `prepare` writes into the worktree in the same
 * serialized git section (see `PostUserMessageInternalOptions.prepareWorkspace`). No budget: the turn
 * waits. When the checkpoint cannot be recorded or `prepare` fails, the turn's task is cancelled so the
 * agent never runs on a tree that is missing the prepared changes; `prepare` reports its own error.
 */
export function capturePreTurnCheckpointThenPrepare(
    ctx: QaapAgentConversationStoreContext,
    conversationId: string,
    cwd: string,
    userMessage: Pick<QaapAgentMessage, 'id' | 'content'>,
    prepare: (cwd: string, preTurn: QaapConversationCheckpoint) => Promise<void>,
): Promise<void> {
    const label = `Before: ${ctx.checkpointLabel(userMessage.content ?? '')}`;
    return ctx.runSerializedGit(cwd, async () => {
        const checkpoint = await ctx.captureCheckpoint(cwd, conversationId, userMessage.id, label);
        const recorded: QaapConversationCheckpoint | undefined = checkpoint ? { ...checkpoint, kind: 'pre-turn' } : undefined;
        if (!recorded?.commit || !recordPreTurnCheckpoint(ctx, conversationId, recorded)) {
            if (checkpoint) {
                await ctx.discardCheckpointRef(cwd, checkpoint.ref).catch(() => undefined);
            }
            throw new Error('the pre-turn checkpoint could not be recorded');
        }
        await prepare(cwd, recorded);
    }).catch(error => {
        console.warn(`[qaap-agent-conversation] ${conversationId}: workspace preparation failed, cancelling the turn:`, error instanceof Error ? error.message : error);
        for (const [taskId, ref] of ctx.taskToConversation) {
            if (ref.conversationId === conversationId && ref.userMessageId === userMessage.id) {
                ctx.taskRunner.cancel(taskId);
            }
        }
    });
}

/** Records on the turn's user message that it runs without an undo copy, and tells the open transcripts. */
function markUndoCopyMissing(ctx: QaapAgentConversationStoreContext, conversationId: string, userMessageId: string): void {
    const conv = ctx.conversations.get(conversationId);
    const message = conv?.messages.find(entry => entry.id === userMessageId);
    // A plan turn changes nothing, so there is nothing to undo.
    if (!conv || !message || message.undoCopyMissing || conv.interactionModeId === 'plan') {
        return;
    }
    const marked: QaapAgentMessage = { ...message, undoCopyMissing: true };
    ctx.conversations.set(conversationId, { ...conv, messages: conv.messages.map(entry => entry.id === userMessageId ? marked : entry) });
    ctx.fire({ type: 'message', conversationId, cwd: conv.cwd, message: marked });
    void ctx.persist();
}

/** A folder without git never has an undo copy: saying so on every turn would be noise. */
async function markUndoCopyMissingInGitProject(ctx: QaapAgentConversationStoreContext, conversationId: string, cwd: string, userMessageId: string): Promise<void> {
    const inside = await ctx.readGit(cwd, ['rev-parse', '--is-inside-work-tree']).catch(() => undefined);
    // No status, or 126, 127 and 255: git did not run or its answer was lost (see qaap-task-sandbox-exec-client-main.ts).
    const answered = typeof inside?.status === 'number' && ![126, 127, 255].includes(inside.status);
    if (answered ? inside.status === 0 && inside.stdout.trim() === 'true' : hasGitOnDisk(cwd, ctx.tenantSpawn?.resolveTenantRoot?.(cwd))) {
        markUndoCopyMissing(ctx, conversationId, userMessageId);
    }
}

/**
 * Whether `cwd` or a folder above it holds a `.git`: a directory, or the file of a worktree. Like git, it looks up to the root
 * of the disk; in a tenant's tree only below `tenantRoot`, which holds the projects and is not one.
 */
function hasGitOnDisk(cwd: string, tenantRoot: string | undefined): boolean {
    let folder = realPath(cwd);
    const end = tenantRoot && realPath(tenantRoot);
    while (folder !== end) {
        if (fs.existsSync(path.join(folder, '.git'))) {
            return true;
        }
        const parent = path.dirname(folder);
        if (parent === folder) {
            return false;
        }
        folder = parent;
    }
    return false;
}

function realPath(target: string): string {
    try {
        return fs.realpathSync(target);
    } catch {
        return path.resolve(target);
    }
}

/** Append a pre-turn checkpoint when its user message still exists; `false` when it was dropped. */
export { findPreTurnCheckpoint };

export function recordPreTurnCheckpoint(
    ctx: QaapAgentConversationStoreContext,
    conversationId: string,
    checkpoint: QaapConversationCheckpoint,
): boolean {
    const conv = ctx.conversations.get(conversationId);
    if (!conv || !conv.messages.some(message => message.id === checkpoint.messageId)) {
        return false;
    }
    ctx.conversations.set(conversationId, {
        ...conv,
        checkpoints: [...(conv.checkpoints ?? []), checkpoint],
    });
    void ctx.persist();
    return true;
}

/**
 * The checkpoint "Discard changes" may offer for a cancelled run of `userMessageId`: its pre-turn
 * snapshot, but only while that run is still the latest user turn and nothing is streaming.
 */
export function resolveDiscardCheckpointId(
    conv: Pick<QaapAgentConversation, 'checkpoints' | 'messages' | 'status'>,
    userMessageId: string,
): string | undefined {
    if (conv.status === 'streaming') {
        return undefined;
    }
    const lastUser = [...conv.messages].reverse().find(message => message.role === 'user');
    if (lastUser?.id !== userMessageId) {
        return undefined;
    }
    return findPreTurnCheckpoint(conv, userMessageId)?.id;
}

/**
 * After a turn was cancelled, wait for its agent process to exit (a stopping CLI may still flush a
 * write during its graceful-stop window), then publish the pre-turn checkpoint as
 * `discardCheckpointId` so the UI can offer "Discard changes".
 */
export async function publishDiscardCheckpointAfterExit(
    ctx: QaapAgentConversationStoreContext,
    conversationId: string,
    userMessageId: string,
    taskIds: readonly string[],
    timeoutMs: number = QAAP_DISCARD_PROCESS_EXIT_TIMEOUT_MS,
): Promise<void> {
    const exited = await (ctx.taskRunner.waitForProcessExit?.(taskIds, timeoutMs) ?? Promise.resolve(true));
    if (!exited) {
        return;
    }
    const conv = ctx.conversations.get(conversationId);
    if (!conv) {
        return;
    }
    const discardCheckpointId = resolveDiscardCheckpointId(conv, userMessageId);
    if (!discardCheckpointId || conv.discardCheckpointId === discardCheckpointId) {
        return;
    }
    const next: QaapAgentConversation = { ...conv, discardCheckpointId };
    ctx.conversations.set(conversationId, next);
    ctx.fire({ type: 'updated', conversation: toConversationSummary(next) });
    void ctx.persist();
}
