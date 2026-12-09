// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { isQaapWorktreeConversation } from '@theia/qaap-shared-core/lib/common/qaap-worktree-label';
import { QAAP_COMPOSER_ATTACHMENTS_DIR } from '@theia/qaap-shared-core/lib/common/qaap-composer-attachment-store';
import type { QaapAgentConversation } from '../common/qaap-agent-conversation';
import type { QaapConversationWorktreeService } from './qaap-conversation-worktree';
import type { QaapAgentTaskCreateOptions } from './qaap-agent-task-spawn-gate';

/**
 * How long a worktree turn's spawn waits for its composer attachments to be copied in. A local copy of a few
 * screenshots takes milliseconds and runs alongside the pre-turn snapshot; past the budget the agent starts anyway
 * (the copy keeps going in the background).
 */
export const QAAP_TURN_ATTACHMENT_SEED_BUDGET_MS = 5_000;

const ATTACHMENT_MARKER = `${QAAP_COMPOSER_ATTACHMENTS_DIR}/`;

/**
 * The source project of a conversation that runs in its own worktree: `parallelBaseCwd`, or for a fork without one,
 * its parent's project. Undefined when the conversation runs in the project itself.
 */
export function resolveAttachmentSeedBaseCwd(
    conv: QaapAgentConversation,
    lookup: (conversationId: string) => QaapAgentConversation | undefined,
): string | undefined {
    if (conv.parallelBaseCwd) {
        return isQaapWorktreeConversation(conv) ? conv.parallelBaseCwd : undefined;
    }
    if (!conv.worktreeBranch || !conv.forkedFromId) {
        return undefined;
    }
    const parent = lookup(conv.forkedFromId);
    const base = parent?.parallelBaseCwd ?? parent?.cwd;
    return base && isQaapWorktreeConversation({ cwd: conv.cwd, parallelBaseCwd: base }) ? base : undefined;
}

/**
 * Starts copying the composer attachments the conversation's user messages reference into its worktree (see
 * {@link QaapConversationWorktreeService.seedComposerAttachments}) and returns a spawn gate for the turn, bounded by
 * `budgetMs`, that never rejects. Undefined (no work, no gate) when the conversation has no worktree or no user
 * message mentions `.qaap-attachments/`. Every user message counts, so an attachment from an earlier turn that the
 * agent is asked about again resolves too.
 */
export function seedWorktreeTurnAttachments(
    seeder: Pick<QaapConversationWorktreeService, 'seedComposerAttachments'> | undefined,
    conv: QaapAgentConversation,
    lookup: (conversationId: string) => QaapAgentConversation | undefined,
    budgetMs: number = QAAP_TURN_ATTACHMENT_SEED_BUDGET_MS,
): Promise<void> | undefined {
    if (!seeder) {
        return undefined;
    }
    const texts = conv.messages
        .filter(message => message.role === 'user' && typeof message.content === 'string' && message.content.includes(ATTACHMENT_MARKER))
        .map(message => message.content);
    if (texts.length === 0) {
        return undefined;
    }
    const baseCwd = resolveAttachmentSeedBaseCwd(conv, lookup);
    if (!baseCwd) {
        return undefined;
    }
    const seeded = Promise.resolve()
        .then(() => seeder.seedComposerAttachments(baseCwd, conv.cwd, texts))
        .catch(() => undefined);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const budget = new Promise<void>(resolve => {
        timer = setTimeout(resolve, budgetMs);
    });
    return Promise.race([seeded, budget]).finally(() => {
        if (timer) {
            clearTimeout(timer);
        }
    });
}

/** Task-runner create options carrying `spawnGate`, or undefined when there is no gate. */
export function turnSpawnOptions(spawnGate: Promise<unknown> | undefined): QaapAgentTaskCreateOptions | undefined {
    return spawnGate ? { spawnGate } : undefined;
}

/** One spawn gate that waits for every given gate (each must settle on its own); undefined when there is none. */
export function combineTurnSpawnGates(...gates: ReadonlyArray<Promise<unknown> | undefined>): Promise<unknown> | undefined {
    const present = gates.filter((gate): gate is Promise<unknown> => !!gate);
    if (present.length <= 1) {
        return present[0];
    }
    return Promise.all(present.map(gate => gate.catch(() => undefined)));
}
