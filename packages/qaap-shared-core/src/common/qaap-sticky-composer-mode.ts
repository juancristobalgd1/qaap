// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { ChatMode } from '@theia/ai-chat/lib/common/chat-agents';
import { ChatAgentService } from '@theia/ai-chat/lib/common/chat-agent-service';
import { nls } from '@theia/core/lib/common/nls';
import { hashString } from './qaap-agent-task-client';

const SELECTED_MODE_STORAGE_KEY = 'qaap.mobile.projects.selectedMode';

/** QAIQ interaction modes — Build executes; Plan drafts only. */
export const QAAP_BACKEND_INTERACTION_MODES: readonly ChatMode[] = [
    {
        id: 'agent',
        name: nls.localize('qaap/mobileProjects/modeAgent', 'Build'),
        isDefault: true,
    },
    {
        id: 'plan',
        name: nls.localize('qaap/mobileProjects/modePlan', 'Plan'),
    },
];

export type QaapComposerInteractionModeId = 'agent' | 'plan';

export function scopedModeStorageKey(cwd: string): string {
    return `${SELECTED_MODE_STORAGE_KEY}.${hashString(cwd)}`;
}

export function readStoredComposerMode(cwd: string | undefined): string | undefined {
    if (!cwd) {
        return undefined;
    }
    try {
        return window.localStorage.getItem(scopedModeStorageKey(cwd)) ?? undefined;
    } catch {
        return undefined;
    }
}

export function writeStoredComposerMode(cwd: string | undefined, modeId: string): void {
    if (!cwd) {
        return;
    }
    try {
        window.localStorage.setItem(scopedModeStorageKey(cwd), modeId);
    } catch {
        /* session-only */
    }
}

export function defaultComposerModeId(modes: readonly ChatMode[]): string {
    return modes.find(mode => mode.isDefault)?.id ?? modes[0]?.id ?? 'agent';
}

export function resolveComposerModeLabel(modes: readonly ChatMode[], modeId: string | undefined): string {
    const resolved = modes.find(mode => mode.id === modeId);
    return resolved?.name ?? modes[0]?.name ?? modeId ?? '';
}

export function reconcileComposerModeId(
    current: string | undefined,
    modes: readonly ChatMode[],
    cwd: string | undefined,
): string {
    const stored = readStoredComposerMode(cwd);
    if (stored && modes.some(mode => mode.id === stored)) {
        return stored;
    }
    const ids = new Set(modes.map(mode => mode.id));
    if (current && ids.has(current)) {
        return current;
    }
    return defaultComposerModeId(modes);
}

/** Modes shown in the Qaap mobile composer — always QAIQ product modes. */
export function resolveStickyComposerModes(
    _pinnedAgentId: string | undefined,
    _chatAgentService: ChatAgentService | undefined,
): readonly ChatMode[] {
    return QAAP_BACKEND_INTERACTION_MODES;
}

export function describeComposerInteractionMode(modeId: string | undefined, agentLabel?: string): string | undefined {
    if (!modeId || modeId === 'agent') {
        return undefined;
    }
    if (modeId === 'plan') {
        const selectedAgent = agentLabel?.trim()
            || nls.localize('qaap/mobileProjects/selectedComposerAgent', 'The selected agent');
        return nls.localize(
            'qaap/mobileProjects/modePlanActive',
            'Plan mode — {0} will draft a plan only. No edits or commands until you switch to Build.',
            selectedAgent,
        );
    }
    return undefined;
}

export function applyBackendInteractionModeToPrompt(prompt: string, _modeId: string | undefined): string {
    // The mode is sent separately as interactionModeId. Keep the user message intact so it is
    // recorded and titled from what the user actually typed; the backend adds the mode instruction
    // to the agent's hidden context and enforces its tool policy.
    return prompt;
}

/**
 * The hidden plan-mode instruction. `shell`: the harness reads files through its shell (Codex has no read or search
 * tool), so it is told which commands work; forbidding the shell made it plan without seeing the code.
 */
export function resolveBackendInteractionModeSystemInstruction(modeId: string | undefined, options: { readonly shell?: boolean } = {}): string | undefined {
    if (modeId?.trim().toLowerCase() !== 'plan') {
        return undefined;
    }
    if (options.shell) {
        return nls.localize(
            'qaap/mobileProjects/planModeShellSystemInstruction',
            'The user selected Plan mode. Provide a concise Markdown plan with goals, steps, risks, and open questions. '
            + 'Do not modify files. Read the code first: use the shell only for commands that read, such as rg, grep, ls, find, cat, sed -n, git log and git diff, '
            + 'with paths inside the project and without variables, command substitution or output redirection. Any other command is refused.',
        );
    }
    return nls.localize(
        'qaap/mobileProjects/planModeSystemInstruction',
        'The user selected Plan mode. Provide a concise Markdown plan with goals, steps, risks, and open questions. '
        + 'Do not modify files or run shell commands. Use only read-only inspection tools when needed.',
    );
}
