// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Read-only workspace enforcement for a dispatched agent turn.
 *
 * A workflow node that declares `isolation: 'cwd-readonly'` (an explorer, a judge) must not be able
 * to modify the repository it is reading. Before this module that constraint existed only as English
 * inside the prompt, and it was violated in practice: a judge turn emitted four `Write` calls, one of
 * them into `src/auth/session.ts`. A judge that can edit what it reviews does not produce an
 * independent verdict, it produces a self-certification.
 *
 * The guarantee is per backend, and this module is deliberately explicit about how strong it is:
 *
 * - `'sandbox'` — the CLI runs under an OS-level read-only sandbox (Codex `--sandbox read-only`).
 *   Every write path is closed, including writes attempted from a shell command. Complete.
 *   Codex's sandbox cannot start inside our own (a container without user namespaces, the desktop Seatbelt profile):
 *   there every command would fail, reads included, so Codex runs without it and is held by the gate instead.
 * - `'tool-deny'` — the CLI is launched without any workspace-mutating tool: the write tools are
 *   removed from the tool set (Claude-family `--disallowed-tools`, QAIQ `--tools` allowlist) AND the
 *   shell is removed with them (OpenCode receives an environment permission deny list), because
 *   leaving a shell in place makes the denial trivially bypassable with a `>` redirect. Complete at
 *   the CLI layer, but it is the CLI enforcing its own contract rather than the kernel enforcing it.
 * - `'none'` — the backend exposes no mechanism we can verify (Grok `--always-approve`, Copilot
 *   `--yolo`, Qwen `--approval-mode yolo`, Goose, Hermes, Cursor, Kimi, OpenClaw, Antigravity, and
 *   any operator-defined `QAAP_AGENT_COMMANDS` entry). Nothing is injected and nothing is claimed.
 *
 * Callers route AWAY from `'none'` backends for read-only nodes ({@link canEnforceReadOnlyWorkspace})
 * and record what they actually got, so a partial guarantee stays visible instead of being disguised
 * as a full one.
 */

import { QAAP_QAIQ_BLOCKED_HEADLESS_TOOLS, formatQaiqCoreToolsFlag } from './qaap-qaiq-tool-policy';

/** How strongly a backend can be held to "do not modify the workspace". */
export type QaapAgentReadOnlyEnforcement =
    /** OS-level sandbox: writes fail even from a shell command. */
    | 'sandbox'
    /** The CLI is launched without write tools and without a shell. */
    | 'tool-deny'
    /**
     * Every tool call of the CLI is sent to the Qaap gate first (Pi's `-e` extension, Codex's hook). The gate denies
     * write and edit tools, and any shell command it cannot verify as read-only, when the task is read-only.
     */
    | 'gate'
    /** No verified mechanism — the turn is unrestricted and must be reported as such. */
    | 'none';

const ENFORCEMENT_BY_AGENT: Readonly<Record<string, QaapAgentReadOnlyEnforcement>> = {
    codex: 'sandbox',
    claude: 'tool-deny',
    qaiq: 'tool-deny',
    opencode: 'tool-deny',
    // Legacy binary name for the same CLI, still accepted by the runner's detection.
    openclaude: 'tool-deny',
    pi: 'gate',
};

/** Plan-mode instruction for a Pi turn: the gate enforces the read-only part, this tells Pi what a plan is. */
export const QAAP_PI_PLAN_MODE_INSTRUCTION = [
    '[QAAP plan mode]',
    'This turn is read-only. Explore with read, grep, find and ls. Do not write or edit files, and do not run shell commands that change anything.',
    'Reply with the plan: what you will change, file by file, how you will verify it, and what you will not do. Keep it under 20 lines.',
].join('\n');

/** Prepends the plan-mode instruction to a Pi prompt in plan mode; every other turn is returned unchanged. */
export function withPiPlanModeInstruction(prompt: string, agentId: string | undefined, interactionModeId: string | undefined): string {
    const plan = interactionModeId?.trim().toLowerCase() === 'plan';
    return plan && agentId?.trim().toLowerCase() === 'pi' ? `${QAAP_PI_PLAN_MODE_INSTRUCTION}\n\n${prompt}` : prompt;
}

/** Codex enforces read-only in the kernel sandbox; `never` keeps the headless run from stalling. */
export const QAAP_READONLY_CODEX_FLAGS = '--sandbox read-only --ask-for-approval never';

/** Codex where its own sandbox cannot start: only valid while the Qaap gate decides every tool call. */
export const QAAP_READONLY_GATED_CODEX_FLAGS = '--sandbox danger-full-access --ask-for-approval never';

/**
 * Claude Code: the write tools and the shell are denied outright, and the surviving read tools are
 * pre-approved so a `--print` run does not stall on a permission prompt it cannot answer.
 */
export const QAAP_READONLY_CLAUDE_FLAGS =
    '--permission-mode default'
    + ' --allowed-tools Read Grep Glob WebFetch WebSearch'
    + ' --disallowed-tools Edit Write MultiEdit NotebookEdit Bash';

/** Write / delegation tools removed from the QAIQ launch on a read-only turn. */
export const QAAP_QAIQ_READONLY_DENIED_TOOLS = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Bash', 'Agent'] as const;

/**
 * QAIQ: the `--tools` allowlist is the restriction (the CLI never receives a write tool), the
 * `--disallowed-tools` list is the backstop, and `--dangerously-skip-permissions` only keeps the
 * surviving read tools from pausing for an approval nobody is there to give.
 */
export function formatQaiqReadOnlyFlags(): string {
    const denied = [...QAAP_QAIQ_BLOCKED_HEADLESS_TOOLS.split(','), ...QAAP_QAIQ_READONLY_DENIED_TOOLS];
    return '--dangerously-skip-permissions'
        + ` ${formatQaiqCoreToolsFlag({ shell: false, write: false })}`
        + ` --disallowed-tools ${[...new Set(denied)].join(',')}`;
}

export function resolveAgentReadOnlyEnforcement(agentId: string | undefined): QaapAgentReadOnlyEnforcement {
    const normalized = agentId?.trim().toLowerCase();
    return (normalized && ENFORCEMENT_BY_AGENT[normalized]) || 'none';
}

/** True when a read-only turn dispatched to this backend is actually restricted, not just asked to behave. */
export function canEnforceReadOnlyWorkspace(agentId: string | undefined): boolean {
    return resolveAgentReadOnlyEnforcement(agentId) !== 'none';
}

/**
 * The CLI flags that make a turn read-only for this backend, or `undefined` when the backend has no
 * mechanism. Returning `undefined` rather than a best-effort string is the point: the caller has to
 * decide what to do about an unenforceable turn instead of shipping a flag that proves nothing.
 */
export function formatReadOnlyFlagsForAgent(agentId: string | undefined): string | undefined {
    switch (resolveAgentReadOnlyEnforcement(agentId)) {
        case 'sandbox':
            return QAAP_READONLY_CODEX_FLAGS;
        case 'gate':
            // No CLI flags: the gate that every call already passes through is the mechanism.
            return '';
        case 'tool-deny':
            switch (agentId?.trim().toLowerCase()) {
                case 'claude':
                    return QAAP_READONLY_CLAUDE_FLAGS;
                case 'opencode':
                    // OPENCODE_PERMISSION is set by the task runner. Strip YOLO on the command
                    // line below; the environment deny-list removes shell and edit tools.
                    return undefined;
                default:
                    return formatQaiqReadOnlyFlags();
            }
        default:
            return undefined;
    }
}
