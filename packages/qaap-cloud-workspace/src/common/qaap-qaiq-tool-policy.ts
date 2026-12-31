// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * QAIQ is a Claude Code / OpenClaude CLI — not the in-browser Theia {@code Coder} agent.
 * VPS runs expose only the built-in coding tools below; Coder skills, IDE functions, and MCP
 * mounts are never available.
 */

/**
 * Built-in Claude Code tools QAIQ may use on VPS (no delegation, no IDE bridge).
 * Agent is included so the verification subagent can run — all other subagent types
 * are blocked by the subagent policy prompt and isKnownUnavailableSubagentType().
 */
export const QAAP_QAIQ_CORE_CODING_TOOLS = [
    'Read',
    'Write',
    'Edit',
    'Bash',
    'Grep',
    'Glob',
    'NotebookEdit',
    'TodoWrite',
    'Agent',
] as const;

/**
 * Read-only network tools. These do not mutate anything, so they are ALWAYS available — they are
 * intentionally NOT gated behind the "Full access" approval policy. Gating web search behind a
 * policy that also auto-approves every file write and shell command was a dangerous coupling and
 * left the default "Approve for me" policy unable to search the web (the agent would claim it had
 * no internet access). SSRF exposure of these tools is controlled separately at the CLI guardrail.
 */
export const QAAP_QAIQ_NETWORK_TOOLS = ['WebFetch', 'WebSearch'] as const;

/**
 * QAIQ CLI {@code --disallowed-tools} backup list — delegation, skills, plan/worktree noise,
 * and task-board tools that are not part of a single headless coding turn.
 */
export const QAAP_QAIQ_BLOCKED_HEADLESS_TOOLS = [
    'Task',
    'Skill',
    'AskUserQuestion',
    'TaskCreate',
    'TaskGet',
    'TaskUpdate',
    'TaskList',
    'TaskStop',
    'TaskOutput',
    'EnterPlanMode',
    'ExitPlanMode',
    'EnterWorktree',
    'ExitWorktree',
    'Brief',
    'Workflow',
    'TeamCreate',
    'TeamDelete',
].join(',');

const BLOCKED_HEADLESS_TOOL_NAMES = new Set(QAAP_QAIQ_BLOCKED_HEADLESS_TOOLS.split(','));

/** Theia {@code Coder} / Qaap IDE tool ids — hallucinated when the model confuses agents. */
const BLOCKED_THEIA_TOOL_NAMES = new Set([
    'qaap_bootstrap_status',
    'qaap_bootstrap_install',
    'qaap_bootstrap_run_dev',
    'qaap_bootstrap_open_preview',
    'qaap_deploy_vercel',
    'qaap_deploy_cloudflare',
    'context_addFile',
    'context_ListChatContext',
    'context_ResolveChatContext',
    'getFileContent',
    'getWorkspaceFileList',
    'getWorkspaceDirectoryStructure',
    'searchInWorkspace',
    'findFilesByPattern',
    'listTasks',
    'runTask',
    'listLaunchConfigurations',
    'runLaunchConfiguration',
    'stopLaunchConfiguration',
    'getSkillFileContent',
    'todoWrite',
    'userInteraction',
    'createTaskContext',
    'getTaskContext',
    'editTaskContext',
    'listTaskContexts',
    'rewriteTaskContext',
    'launchBrowser',
    'isBrowserRunning',
    'closeBrowser',
    'queryDom',
    'Coder',
]);

/**
 * Tools that can change the workspace, directly or by delegating to a turn that can. Removed from the
 * `--tools` allowlist on a read-only turn — see `qaap-agent-readonly-workspace.ts`. `Agent` is in the
 * list because a subagent inherits the ability to write; leaving it in would reopen the door the
 * other entries close.
 */
const QAAP_QAIQ_WORKSPACE_MUTATING_TOOLS: ReadonlySet<string> = new Set(['Write', 'Edit', 'NotebookEdit', 'Agent']);

export interface QaapQaiqCoreToolsOptions {
    readonly shell?: boolean;
    /**
     * `false` drops every workspace-mutating tool from the allowlist, so the CLI is launched without
     * the ability to edit at all. Combine with `shell: false` — a surviving `Bash` turns the denial
     * into a formality (`echo … > file`).
     */
    readonly write?: boolean;
}

export function resolveQaiqCoreToolNames(options: QaapQaiqCoreToolsOptions = {}): readonly string[] {
    const tools = QAAP_QAIQ_CORE_CODING_TOOLS
        .filter(tool => options.shell !== false || tool !== 'Bash')
        .filter(tool => options.write !== false || !QAAP_QAIQ_WORKSPACE_MUTATING_TOOLS.has(tool));
    // Read-only web tools are always available (see QAAP_QAIQ_NETWORK_TOOLS) — not gated by policy.
    return [...tools, ...QAAP_QAIQ_NETWORK_TOOLS];
}

/** {@code --tools} allowlist injected on every QAIQ VPS launch. */
export function formatQaiqCoreToolsFlag(options: QaapQaiqCoreToolsOptions = {}): string {
    return `--tools ${resolveQaiqCoreToolNames(options).join(',')}`;
}

/**
 * True when the command asks for the CLI's whole built-in tool set (`--tools default`). Claude Code behind the
 * stdio gate uses it as the "shell is allowed by the preset" signal without narrowing the tools it has.
 */
export function commandUsesDefaultToolSet(command: string): boolean {
    return /(?:^|\s)--tools\s+default(?=\s|$)/.test(command);
}

export function parseQaiqCoreTools(command: string): Set<string> | undefined {
    const match = /--tools\s+([^\s-][^\s]*)/.exec(command);
    if (!match?.[1] || match[1] === 'default') {
        return undefined;
    }
    return new Set(match[1].split(',').map(tool => tool.trim()).filter(Boolean));
}

export function isBlockedTheiaTool(toolName: string): boolean {
    const normalized = toolName.trim();
    if (!normalized) {
        return false;
    }
    if (BLOCKED_THEIA_TOOL_NAMES.has(normalized)) {
        return true;
    }
    const lower = normalized.toLowerCase();
    if (lower.startsWith('qaap_') || lower.startsWith('mcp__')) {
        return true;
    }
    return false;
}

export function isBlockedHeadlessTool(toolName: string): boolean {
    const normalized = toolName.trim();
    return BLOCKED_HEADLESS_TOOL_NAMES.has(normalized) || isBlockedTheiaTool(normalized);
}

/** @deprecated Use {@link isBlockedHeadlessTool}. */
export function isBlockedDelegationTool(toolName: string): boolean {
    return isBlockedHeadlessTool(toolName);
}
