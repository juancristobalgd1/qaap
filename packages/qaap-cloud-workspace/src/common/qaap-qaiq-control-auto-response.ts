// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { QaapBashReadOnlyClassifier } from '@theia/qaap-shared-core/lib/common/qaap-bash-readonly-classifier';
import { findQaiqDestructiveCommandGuardDenial } from './qaap-agent-destructive-command-guard';
import { findQaiqDevServerGuardDenial } from './qaap-agent-dev-server-guard';
import { buildSubagentDeniedMessage, extractRequestedSubagentType, isBlockedHeadlessTool } from './qaap-agent-subagent-policy';
import { commandUsesDefaultToolSet, parseQaiqCoreTools } from './qaap-qaiq-tool-policy';
import type { QaapQaiqPendingControlRequest } from './qaap-qaiq-stdio-approvals';
import { isQaapDelegationToolAutoAllowed } from './qaap-agent-delegation-protocol';
import { isQaapAgentAutomationsToolCall } from '@theia/qaap-shared-core/lib/common/qaap-agent-automations-protocol';
import { isQaapAgentThreadsToolCall } from '@theia/qaap-shared-core/lib/common/qaap-agent-threads-protocol';
import { isQaapAgentPreviewToolCall } from '@theia/qaap-shared-core/lib/common/qaap-agent-preview-protocol';
import { isQaapAgentOfficeToolCall } from '@theia/qaap-shared-core/lib/common/qaap-agent-office-protocol';
import { isQaapAgentVisualToolCall } from '@theia/qaap-shared-core/lib/common/qaap-agent-visual-protocol';
import { isQaapAgentQuestionToolCall } from '@theia/qaap-shared-core/lib/common/qaap-agent-question-protocol';
import { isQaapAgentTerminalToolCall } from '@theia/qaap-shared-core/lib/common/qaap-agent-terminal-protocol';
import { isQaapAgentSecretToolCall } from '@theia/qaap-shared-core/lib/common/qaap-agent-secret-protocol';
import { isQaapUserMcpToolCall } from '@theia/qaap-shared-core/lib/common/qaap-user-mcp-protocol';
import { isQaapAgentMcpCatalogToolCall, resolveQaapAgentMcpDispatchedToolName } from '@theia/qaap-shared-core/lib/common/qaap-agent-mcp-catalog-protocol';

const VERIFICATION_SUBAGENT_TYPE = 'verification';

/** True when the tool call is Agent with a subagent_type other than "verification". */
function isNonVerificationAgentCall(toolName: string, request: QaapQaiqPendingControlRequest): boolean {
    if (toolName.trim() !== 'Agent') {
        return false;
    }
    const subagentType = extractRequestedSubagentType(request.toolInput);
    return subagentType !== VERIFICATION_SUBAGENT_TYPE;
}

export type QaapQaiqControlAutoAction = 'allow' | 'deny' | 'queue';

/** Why a control request was answered without asking; only set for the read-only shell shortcut today. */
export type QaapQaiqControlAutoReason = 'read-only-shell';

export interface QaapQaiqControlAutoDecision {
    readonly action: QaapQaiqControlAutoAction;
    readonly reason?: QaapQaiqControlAutoReason;
    /** Classifier explanation when {@link reason} is `read-only-shell`. */
    readonly detail?: string;
    /** Set when a read-only shell command was NOT auto-approved because of a runtime safety check. */
    readonly readOnlyBlockedReason?: string;
}

export interface QaapQaiqControlAutoOptions {
    /** User preference `ai-features.agentApprovals.autoApproveReadOnlyShell` (default off; only `true` enables it). */
    readonly autoApproveReadOnlyShell?: boolean;
    /** Task working directory; absolute path arguments are read-only only inside it. */
    readonly cwd?: string;
    /**
     * Returns a reason when the effective git config could make git run a program (fsmonitor, pager,
     * external diff/textconv, filters). Required for read-only auto-approval of commands that use git:
     * when absent, such commands fall back to the preset rules.
     */
    readonly checkGitExecConfig?: () => string | undefined;
    /**
     * Returns a reason when any of the classifier's path arguments reaches outside the task cwd once
     * symlinks are resolved. Required when the command has path arguments: when absent, it falls back
     * to the preset rules.
     */
    readonly checkPathsInsideCwd?: (paths: readonly string[]) => string | undefined;
    /**
     * Claude Code keeps its subagents and skills (QAIQ's single-conversation policy does not apply). The runner
     * sets it from the harness id; the tools those subagents run still reach this gate on their own.
     */
    readonly allowSubagentTools?: boolean;
    /**
     * The per-task name of the delegation MCP server the runner wired into this turn (`qaaq_<nonce>`). Exactly its
     * tools run without a card in every approval mode: they only start, wait for or stop child turns, and every tool
     * call of a child goes through the gate under the parent's own approval policy. Unset unless the runner injected it.
     * PreToolUse hooks were already screened before this evaluation (`preToolUseHookGate`), so a hook deny wins.
     */
    readonly delegationServer?: string;
    /** The turn has the `user` toolset (the user's MCP servers): its `u_<alias>__<tool>` tools of {@link delegationServer} pass without a card. */
    readonly userMcpTools?: boolean;
}

const NETWORK_TOOL_NAMES = new Set(['WebSearch', 'WebFetch', 'Fetch']);
const SHELL_TOOL_NAMES = new Set(['Bash', 'Shell', 'ShellCommand', 'run_terminal_cmd']);

function parseAllowedTools(command: string): Set<string> | undefined {
    const match = /--allowed-tools\s+([^\s-][^\s]*)/.exec(command);
    if (!match?.[1]) {
        return undefined;
    }
    return new Set(match[1].split(',').map(tool => tool.trim()).filter(Boolean));
}

function isNetworkTool(toolName: string): boolean {
    return NETWORK_TOOL_NAMES.has(toolName.trim());
}

function isShellTool(toolName: string): boolean {
    return SHELL_TOOL_NAMES.has(toolName.trim());
}

/**
 * Resolve a QAIQ stdio `control_request` against the spawned CLI flags.
 *
 * Tools the policy auto-allows resolve immediately; gated shell/network tools are
 * queued to the approvals UI so the user can grant them mid-turn (the runner applies
 * a grace timeout so an unattended run still finishes). Headless-blocked tools (Agent/Task/Skill/AskUserQuestion)
 * and the dev-server guard auto-deny and can never be approved. The destructive-command guard only
 * blocks AUTO-approval: under request-approval it queues like any shell call, because an explicit
 * human approval is precisely the consent the destructive-command policy asks for.
 */
export function resolveQaiqControlRequestAutoAction(
    command: string,
    autoApprove: boolean | undefined,
    request: QaapQaiqPendingControlRequest,
    options: QaapQaiqControlAutoOptions = {},
): QaapQaiqControlAutoAction {
    return resolveQaiqControlRequestAutoDecision(command, autoApprove, request, options).action;
}

/**
 * {@link resolveQaiqControlRequestAutoAction} plus the reason for an automatic answer, so the runner can
 * record "auto-approved: read-only" for shell commands the read-only classifier proved harmless.
 *
 * Precedence: dev-server deny > destructive guard > core `--tools` allowlist deny > read-only shell
 * auto-approval (when the preference is on, even under request-approval) > the preset rules below.
 */
export function resolveQaiqControlRequestAutoDecision(
    command: string,
    autoApprove: boolean | undefined,
    request: QaapQaiqPendingControlRequest,
    options: QaapQaiqControlAutoOptions = {},
): QaapQaiqControlAutoDecision {
    // Dev servers break the preview even when a human approves them (shell tools time out ~30s),
    // so this guard denies BEFORE the manual-approval queue — it can never be approved.
    if (findQaiqDevServerGuardDenial(request)) {
        return { action: 'deny' };
    }
    // On-demand Qaap tools: the catalog only returns static schemas; a `qaaq_call` of the task's own server is judged as
    // the tool it runs (exactly the direct call's rule).
    const policyToolName = resolveQaapAgentMcpDispatchedToolName(request.toolName, request.toolInput, options.delegationServer) ?? request.toolName;
    if (isQaapAgentMcpCatalogToolCall(request.toolName, options.delegationServer)
        || isQaapDelegationToolAutoAllowed(policyToolName, options.delegationServer, autoApprove)
        || isQaapAgentPreviewToolCall(policyToolName, options.delegationServer)
        || isQaapAgentOfficeToolCall(policyToolName, options.delegationServer)
        // html_render only shows a visual in the chat: no file, network or backend effect, so it never asks.
        || isQaapAgentVisualToolCall(policyToolName, options.delegationServer)
        // ask_user_question only shows the user its question card, which is the user's own decision.
        || isQaapAgentQuestionToolCall(policyToolName, options.delegationServer)
        || isQaapAgentTerminalToolCall(policyToolName, options.delegationServer)
        // request_secret only shows the user its private card, which is the user's own decision.
        || isQaapAgentSecretToolCall(policyToolName, options.delegationServer)
        || isQaapAgentAutomationsToolCall(policyToolName, options.delegationServer)
        // The threads endpoint asks the user itself when a call needs it.
        || isQaapAgentThreadsToolCall(policyToolName, options.delegationServer)
        // The user's MCP tools: the gateway endpoint that runs the call asks the user itself (one decision, no second card).
        || (options.userMcpTools === true && isQaapUserMcpToolCall(policyToolName, options.delegationServer))) {
        return { action: 'allow' };
    }
    const readOnly = classifyReadOnlyShellRequest(command, request, options);
    if (readOnly?.allowed) {
        return { action: 'allow', reason: 'read-only-shell', detail: readOnly.detail };
    }
    return {
        action: resolvePresetAutoAction(command, autoApprove, request, options.cwd, options.allowSubagentTools),
        ...(readOnly ? { readOnlyBlockedReason: readOnly.detail } : {}),
    };
}

/** `cd` / `pushd` / `popd` as a command word (start, or after an operator / opening brace). */
const SHELL_CWD_CHANGE_RE = /(?:^|[\s;&|({])(?:cd|pushd|popd)(?:\s|$|;)/;

/**
 * True when a shell command may move the agent shell's working directory. Agent shells keep their cwd
 * between tool calls, while the read-only classifier resolves paths from the task cwd, so once any
 * command changed directory the runner stops auto-approving for the rest of the run.
 */
export function commandMayChangeShellCwd(command: string | undefined): boolean {
    return !!command && SHELL_CWD_CHANGE_RE.test(command);
}

/**
 * `allowed` when the request is a shell tool call whose command is provably read-only and may skip the
 * approval prompt; `allowed: false` when the command is read-only but a runtime check (git config) vetoed
 * it; `undefined` otherwise. The destructive guard and a core `--tools` allowlist that excludes the shell
 * tool always win over the read-only shortcut.
 */
function classifyReadOnlyShellRequest(
    command: string,
    request: QaapQaiqPendingControlRequest,
    options: QaapQaiqControlAutoOptions,
): { readonly allowed: boolean; readonly detail: string } | undefined {
    if (options.autoApproveReadOnlyShell !== true) {
        return undefined;
    }
    const toolName = request.toolName?.trim() ?? '';
    if (!toolName || !isShellTool(toolName)) {
        return undefined;
    }
    if (findQaiqDestructiveCommandGuardDenial(request, options.cwd)) {
        return undefined;
    }
    const coreTools = parseQaiqCoreTools(command);
    if (coreTools && !coreTools.has(toolName)) {
        return undefined;
    }
    const shellCommand = typeof request.toolInput?.command === 'string' ? request.toolInput.command : undefined;
    const verdict = QaapBashReadOnlyClassifier.classifyCommand(shellCommand, { cwd: options.cwd });
    if (!verdict.readOnly) {
        return undefined;
    }
    if (verdict.commands?.includes('git')) {
        let gitRisk: string | undefined;
        try {
            gitRisk = options.checkGitExecConfig ? options.checkGitExecConfig() : 'git config not verified';
        } catch (error) {
            gitRisk = `git config check failed: ${error instanceof Error ? error.message : String(error)}`;
        }
        if (gitRisk) {
            return { allowed: false, detail: gitRisk };
        }
    }
    if (verdict.paths?.length) {
        let pathRisk: string | undefined;
        try {
            pathRisk = options.checkPathsInsideCwd ? options.checkPathsInsideCwd(verdict.paths) : 'paths not verified';
        } catch (error) {
            pathRisk = `path check failed: ${error instanceof Error ? error.message : String(error)}`;
        }
        if (pathRisk) {
            return { allowed: false, detail: pathRisk };
        }
    }
    return { allowed: true, detail: verdict.reason };
}

function resolvePresetAutoAction(
    command: string,
    autoApprove: boolean | undefined,
    request: QaapQaiqPendingControlRequest,
    cwd: string | undefined,
    allowSubagentTools = false,
): QaapQaiqControlAutoAction {
    if (autoApprove === false) {
        return 'queue';
    }
    // Destructive shell commands (force push, hard reset, rm -rf outside the workspace) are never
    // AUTO-approved. Queue them for the Allow/Deny card (ChatGPT / Claude-style) so the user can
    // explicitly consent. Full-access / bypassPermissions still hard-denies them.
    if (findQaiqDestructiveCommandGuardDenial(request, cwd)) {
        if (/(?:^|\s)--permission-mode\s+bypassPermissions(?:\s|$)/.test(command)) {
            return 'deny';
        }
        return 'queue';
    }
    const toolName = request.toolName?.trim() ?? '';
    // Headless-blocked tools bypass useful stdio control once running — deny even in bypassPermissions.
    if (toolName && !allowSubagentTools && isBlockedHeadlessTool(toolName)) {
        return 'deny';
    }
    // Agent is allowed only for subagent_type="verification"; all other subagent types are denied.
    if (toolName && !allowSubagentTools && isNonVerificationAgentCall(toolName, request)) {
        return 'deny';
    }
    const coreTools = parseQaiqCoreTools(command);
    if (toolName && coreTools && !coreTools.has(toolName)) {
        return 'deny';
    }
    if (/(?:^|\s)--permission-mode\s+bypassPermissions(?:\s|$)/.test(command)) {
        return 'allow';
    }
    if (!toolName) {
        return 'allow';
    }
    // Approve-for-me deliberately omits Bash and Agent from `--allowed-tools` so QAIQ emits a
    // control request and Qaap can apply the guards above. Once those guards pass, the core
    // `--tools` allowlist is the policy signal: safe shell calls and the verification-only
    // subagent must continue immediately instead of entering an approval queue the default UI
    // does not surface.
    if ((isShellTool(toolName) || toolName === 'Agent') && coreTools?.has(toolName)) {
        return 'allow';
    }
    // Claude Code delegates freely; what its subagents run reaches this gate as ordinary tool calls.
    if (allowSubagentTools && (toolName === 'Agent' || toolName === 'Task' || toolName === 'Skill')) {
        return 'allow';
    }
    // Claude Code: `--tools default` keeps every built-in tool and only records that the preset allows shell.
    if (isShellTool(toolName) && commandUsesDefaultToolSet(command)) {
        return 'allow';
    }
    const allowedTools = parseAllowedTools(command);
    if (allowedTools) {
        return allowedTools.has(toolName) ? 'allow' : 'queue';
    }
    if (isNetworkTool(toolName) || isShellTool(toolName)) {
        return 'queue';
    }
    return 'allow';
}

/** Deny guidance for tools that can never be approved mid-turn (headless-blocked tools). */
export function buildQaiqAutoDeniedToolMessage(
    toolName: string,
    toolInput?: Record<string, unknown>,
): string {
    return buildSubagentDeniedMessage(toolName, toolInput);
}

/** Deny guidance when a queued approval expired without a user response. */
export function buildQaiqQueuedApprovalTimeoutMessage(toolName: string): string {
    return `${toolName} was not approved in time under the current approval policy. `
        + 'Continue without it, or tell the user they can enable shell/network access in the '
        + 'composer approval settings or switch to Full access and ask you to retry.';
}
