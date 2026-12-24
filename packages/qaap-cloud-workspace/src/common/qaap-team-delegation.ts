// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { QaapTeammate } from '@theia/qaap-shared-core/lib/common/qaap-team-mention';

const SHELL_AGENT_ID = 'shell';

/**
 * What the agent that answers has to know about the others the user named in the message: who they are for `qaaq_delegate`, and
 * that they work with it, each on a part of its own.
 */
export function buildNamedTeamPromptBlock(team: readonly QaapTeammate[], available = true): string {
    if (!available) {
        return `[Your team for this message]\nThe user named other agents in the message (${team.map(({ label }) => label).join(', ')}), and none can be started from here: `
            + 'subagents are off in Settings, or this agent cannot start them. Say so first, do only the part asked of you, and never speak for them.';
    }
    const seen = new Set<string>();
    const members = team.filter(({ agentId, model }) => {
        const key = `${agentId}/${model?.modelId ?? ''}`;
        return !seen.has(key) && !!seen.add(key);
    });
    return [
        '[Your team for this message]',
        'The user named other agents in the message. They work with you in this conversation, and you lead. Start each one with the qaaq_delegate tool:',
        ...members.map(({ label, agentId, model }) => `- "${label}": agent "${agentId}"${model ? `, model "${model.modelId}"` : ''}`),
        'Give each exactly the part the user asked of it. It does not see this conversation: put the request, the paths and what it must report into its prompt. '
        + 'Use isolation "readonly" for one that only looks, reviews or measures ("worktree" if that is refused), and "worktree" for one that changes files.',
        'Start parts that do not depend on each other at the same time, and do your own meanwhile. When one needs the result of another, wait for it and pass it on. '
        + 'The same agent can have several parts. Never do a teammate\'s part yourself, nor give the same part to two, unless the user asks for that.',
        'Then collect the results with qaaq_task_wait, bring in the changes with qaaq_child_apply, check that they fit together, and tell the user what each one did, by the name above. '
        + 'Qaap itself moves a subagent to another model when its own fails: its status then shows that model, and nothing is wrong. '
        + 'If one cannot start, say which and why: do not replace it with another, nor with an agent of your own.',
    ].join('\n');
}

/**
 * Prompt block injected into leader agent turns so they can fan out work via the `qaap-task`
 * helper — a lightweight alternative to AionUi's full ACP orchestration layer.
 */
export function buildTeamDelegationPromptBlock(availableAgentIds: readonly string[]): string {
    const agents = availableAgentIds.filter(id => id !== SHELL_AGENT_ID);
    const agentHint = agents.length > 0
        ? `Available --agent values: ${agents.join(', ')}.`
        : '';
    return [
        '[Team delegation — qaap-task]',
        'You are the leader for this turn. To delegate independent sub-tasks to background agents, run:',
        '  qaap-task [--agent <id>] "<prompt>"',
        'Sub-tasks run detached on the VPS; parentId is set automatically. The command prints the new task id and exits (fire-and-forget).',
        'Use delegation for parallelizable work only — keep sequential steps in this turn.',
        'For a broad audit or review spanning 3+ independent areas, spawn 2-4 disjoint READ-ONLY sub-tasks instead of serially scanning the whole repository. Put "READ-ONLY; do not modify files" in every audit sub-task prompt.',
        'Do not repeat a delegated scope locally and do not claim a sub-task finding before its mailbox result arrives. Qaap automatically starts a synthesis turn after every sub-task settles.',
        'When sub-tasks finish, their stdout is stored server-side; mention spawned task ids in your reply.',
        agentHint,
    ].filter(Boolean).join('\n');
}

/** Append the team-delegation block to an agent prompt (no-op for shell commands). */
export function appendTeamDelegationToPrompt(
    prompt: string,
    turnAgentId: string,
    availableAgentIds: readonly string[],
): string {
    if (turnAgentId === SHELL_AGENT_ID) {
        return prompt;
    }
    const block = buildTeamDelegationPromptBlock(availableAgentIds);
    return `${block}\n\n---\n\n${prompt}`;
}
