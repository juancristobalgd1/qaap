// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { QaapAgentApprovalPolicyId } from '@theia/qaap-shared-core/lib/common/qaap-sticky-composer-approval-policy';
import {
    formatQaiqInteractionFlags,
    qaiqCommandUsesInteractionFlags,
    type QaapQaiqInteractionFlagOptions,
} from '@theia/qaap-shared-core/lib/common/qaap-qaiq-interaction-flags';
import {
    applyAutoApproveToCommand,
    commandHasAutoApproveFlags,
} from './qaap-agent-auto-approve';
import { QAAP_QAIQ_BLOCKED_HEADLESS_TOOLS } from './qaap-agent-subagent-policy';
import { formatReadOnlyFlagsForAgent } from './qaap-agent-readonly-workspace';
import { maskShellQuotedText, rewriteUnquotedShellText } from './qaap-shell-quoted-text';
import {
    formatQaiqCoreToolsFlag,
} from './qaap-qaiq-tool-policy';
import type { QaapAgentToolApprovalRules } from './qaap-agent-conversation';

export type { QaapAgentToolApprovalRules };

export const DEFAULT_APPROVE_FOR_ME_TOOL_RULES: QaapAgentToolApprovalRules = {
    shell: true,
    network: false,
};

export interface QaapAgentApprovalFlagOptions {
    readonly agentId: string | undefined;
    readonly approvalPolicyId?: QaapAgentApprovalPolicyId;
    readonly autoApprove?: boolean;
    readonly interactionModeId?: string;
    readonly toolApprovalRules?: QaapAgentToolApprovalRules;
    /** Detected modern Codex CLI capability; older versions use the legacy approval flag. */
    readonly codexSupportsApproveForMe?: boolean;
    /**
     * The agent runs inside the per-task sandbox container (QAAP_TASK_SANDBOX). Codex's own Linux sandbox
     * (bubblewrap, needs user namespaces) cannot start there, so its flags turn it off: the container isolates
     * and the Tool Gate hook still approves every tool call. Never widens `full-access` (already unsandboxed).
     */
    readonly codexOwnSandboxOff?: boolean;
    /**
     * The detected Codex CLI lists `untrusted` among its `--ask-for-approval` values. Codex 0.163 and later reject
     * it (only `on-request` and `never` remain), so anything but a positive detection gets `on-request`.
     * See {@link codexHelpListsApprovalPolicy}.
     */
    readonly codexAcceptsUntrustedApproval?: boolean;
    /**
     * The turn must not modify its working directory (a workflow node with `isolation: 'cwd-readonly'`
     * — an explorer, a judge). Overrides every approval preset: an approval policy decides who says
     * yes to a write, read-only decides that no write is on the menu at all.
     * See `qaap-agent-readonly-workspace.ts` for what each backend can actually enforce.
     */
    readonly readOnlyWorkspace?: boolean;
    /**
     * The turn runs behind the stdio control gate (`--permission-prompt-tool stdio`). Claude Code then gets the
     * same flag set as QAIQ, so Bash and the unlisted tools reach the gate instead of being pre-approved by an
     * `--allowed-tools Bash` rule (which would also skip the destructive-command guard).
     */
    readonly stdioGated?: boolean;
}

export function resolveEffectiveToolApprovalRules(
    policyId: QaapAgentApprovalPolicyId | undefined,
    rules: QaapAgentToolApprovalRules | undefined,
): QaapAgentToolApprovalRules | undefined {
    const policy = policyId ?? 'approve-for-me';
    if (policy === 'request-approval') {
        return { shell: false, network: false };
    }
    if (policy === 'full-access') {
        return { shell: true, network: true };
    }
    return {
        shell: rules?.shell ?? DEFAULT_APPROVE_FOR_ME_TOOL_RULES.shell,
        network: rules?.network ?? DEFAULT_APPROVE_FOR_ME_TOOL_RULES.network,
    };
}

/** Whether the VPS task should stay interactive (stdin y/n) for this preset. */
export function shouldUseInteractiveAgentApprovals(options: QaapAgentApprovalFlagOptions): boolean {
    return options.autoApprove === false || options.approvalPolicyId === 'request-approval';
}

/**
 * QAIQ stdio control is also used by approve-for-me. Safe tools are answered automatically, while
 * destructive shell commands are rejected by Qaap before the CLI can execute them. Full access is
 * the only explicit preset that keeps the CLI's unconditional bypass mode.
 */
export function shouldUseQaiqStdioApprovals(options: QaapAgentApprovalFlagOptions): boolean {
    return options.approvalPolicyId !== 'full-access';
}

/**
 * Infer the agent id from the command's leading executable. Anchored to the start of the (trimmed)
 * command — the executable is always the first token in every built-in template — so a quoted prompt
 * argument that happens to mention another agent's name (e.g. workflow instructions describing
 * subagent types) can never be mistaken for the invoked CLI. Only used as a fallback when
 * {@link QaapAgentApprovalFlagOptions.agentId} is not supplied, e.g. legacy persisted tasks.
 */
function inferAgentIdFromCommand(command: string): string | undefined {
    // Custom provider templates commonly prefix the real CLI with POSIX environment assignments.
    // Peel those assignments only for executable identification; the command itself stays intact.
    const trimmed = command.trimStart().replace(
        /^(?:env\s+)?(?:[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|[^\s]+)\s+)+/,
        '',
    );
    if (/^(?:qaiq|openclaude)\b/.test(trimmed)) {
        return 'qaiq';
    }
    if (/^claude\b/.test(trimmed)) {
        return 'claude';
    }
    if (/^codex\b/.test(trimmed)) {
        return 'codex';
    }
    if (/^opencode(?:\s+run)?\b/.test(trimmed)) {
        return 'opencode';
    }
    return undefined;
}

export function resolveApprovalAgentId(command: string, agentId: string | undefined): string | undefined {
    const requested = agentId?.trim().toLowerCase();
    if (requested === 'openclaude') {
        return 'qaiq';
    }
    if (requested === 'qaiq' || requested === 'claude' || requested === 'codex' || requested === 'opencode') {
        return requested;
    }
    if (requested === 'shell') {
        return undefined;
    }
    // Custom ids such as `qaiq-gemini` describe a model/provider, not a different permission
    // protocol. Identify the actual leading executable so they receive the same safety policy.
    return inferAgentIdFromCommand(command);
}

/**
 * Apply composer approval presets to an agent command. Replaces the old binary auto-approve injection
 * so {@code approve-for-me} can auto-approve edits while still prompting for shell/network when configured.
 *
 * QAIQ approve-for-me runs keep Bash behind stdio control so Qaap can auto-answer safe requests
 * and hard-deny destructive commands. Only explicit full-access uses the unconditional bypass.
 *
 * Dispatch is by {@code options.agentId} whenever it is known — never by scanning the command text, which
 * also contains the (quoted) prompt and can otherwise mention another agent's name and misroute the whole
 * command to the wrong CLI's flags. Command-text sniffing via {@link inferAgentIdFromCommand} is only a
 * fallback for legacy persisted tasks that predate {@code agentId} being recorded.
 */
export function applyAgentApprovalPolicyToCommand(
    command: string,
    options: QaapAgentApprovalFlagOptions,
): string {
    if (options.readOnlyWorkspace) {
        return applyReadOnlyWorkspaceToCommand(command, options.agentId);
    }
    if (shouldUseInteractiveAgentApprovals(options)) {
        return stripNonInteractiveApprovalFlags(command, options.agentId);
    }
    if (commandHasAutoApproveFlags(command) && options.approvalPolicyId === 'full-access') {
        return command;
    }
    const agentId = options.agentId?.trim().toLowerCase();
    const policyId = options.approvalPolicyId ?? 'approve-for-me';
    const rules = resolveEffectiveToolApprovalRules(policyId, options.toolApprovalRules);
    const effectiveId = resolveApprovalAgentId(command, agentId);
    if (effectiveId === 'qaiq') {
        return applyQaiqApprovalFlags(command, options, policyId, rules);
    }
    if (effectiveId === 'claude') {
        return options.stdioGated && policyId !== 'full-access'
            ? applyGatedClaudeApprovalFlags(command, policyId, rules)
            : applyClaudeApprovalFlags(command, policyId, rules);
    }
    if (effectiveId === 'codex') {
        return applyCodexApprovalFlags(
            command,
            policyId,
            rules,
            options.codexSupportsApproveForMe,
            options.codexOwnSandboxOff,
            options.codexAcceptsUntrustedApproval,
        );
    }
    if (effectiveId === 'opencode') {
        return applyOpencodeApprovalFlags(command, policyId, rules);
    }
    if (policyId === 'full-access' || rules?.network) {
        return applyAutoApproveToCommand(command, agentId);
    }
    return command;
}

/**
 * Replace this backend's approval flags with its read-only flags. The strip step is load-bearing: a
 * template that already carries `--dangerously-skip-permissions` / `--full-auto` would otherwise sit
 * next to the restriction and win.
 *
 * A backend with no read-only mechanism gets its command back untouched. That is not silent failure —
 * `resolveAgentReadOnlyEnforcement` reports `'none'` for the same agent id, and the caller (the
 * workflow adapter, the task runner) is responsible for routing away from it and recording what it got.
 */
export function applyReadOnlyWorkspaceToCommand(command: string, agentId: string | undefined): string {
    const effectiveId = resolveApprovalAgentId(command, agentId);
    if (effectiveId === 'opencode') {
        return stripFlagTokens(command, ['--dangerously-skip-permissions', '--auto', '--yolo']);
    }
    const flags = formatReadOnlyFlagsForAgent(effectiveId);
    if (!flags) {
        return command;
    }
    if (effectiveId === 'qaiq' || effectiveId === 'openclaude') {
        return injectAfterPattern(stripQaiqPermissionFlags(command), /\b(qaiq|openclaude)\b/, flags);
    }
    if (effectiveId === 'claude') {
        return injectAfterExecutable(stripClaudeApprovalFlags(command), 'claude', flags);
    }
    if (effectiveId === 'codex') {
        return injectAfterExecutable(stripCodexApprovalFlags(command), 'codex', flags);
    }
    return command;
}

function applyQaiqApprovalFlags(
    command: string,
    options: QaapAgentApprovalFlagOptions,
    policyId: QaapAgentApprovalPolicyId,
    rules: QaapAgentToolApprovalRules | undefined,
): string {
    const withoutLegacy = stripQaiqPermissionFlags(command);
    let next: string;
    if (policyId === 'approve-for-me' && rules) {
        next = injectAfterPattern(withoutLegacy, /\b(qaiq|openclaude)\b/, formatQaiqApproveForMeFlags(rules));
    } else {
        const qaiqOptions: QaapQaiqInteractionFlagOptions = {
            interactionModeId: options.interactionModeId,
            approvalPolicyId: policyId,
            autoApprove: true,
        };
        const flags = formatQaiqInteractionFlags(qaiqOptions);
        next = flags
            ? injectAfterPattern(withoutLegacy, /\b(qaiq|openclaude)\b/, flags)
            : withoutLegacy;
    }
    return ensureQaiqCoreTools(ensureQaiqBlockedHeadlessTools(next), policyId, rules);
}

/**
 * Claude Code behind the stdio gate: QAIQ's permission flags (QAIQ is a Claude Code fork, the flags are the same).
 * Never a bypass flag, whatever the network rule says: bypass mode would skip `can_use_tool` entirely.
 */
function applyGatedClaudeApprovalFlags(
    command: string,
    policyId: QaapAgentApprovalPolicyId,
    rules: QaapAgentToolApprovalRules | undefined,
): string {
    const withoutLegacy = stripQaiqPermissionFlags(command);
    const claude = /\bclaude\b/;
    const withPolicy = policyId === 'approve-for-me' && rules
        ? injectAfterPattern(withoutLegacy, claude, formatQaiqApproveForMeFlags(rules))
        : injectAfterPattern(withoutLegacy, claude, '--permission-mode default');
    // Unlike QAIQ, Claude keeps its whole tool set (subagents, skills): the CLI sends a subagent's own tool calls
    // through the same permission prompt tool, so they still reach the gate (checked against claude 2.1.312).
    // `--tools default` only tells the preset that shell is allowed once the guards pass.
    const shellAllowed = policyId === 'approve-for-me' && rules?.shell !== false;
    return shellAllowed ? injectAfterPattern(withPolicy, claude, '--tools default') : withPolicy;
}

function ensureQaiqCoreTools(
    command: string,
    policyId: QaapAgentApprovalPolicyId,
    rules: QaapAgentToolApprovalRules | undefined,
    executable: RegExp = /\b(qaiq|openclaude)\b/,
): string {
    // Read-only web tools (WebSearch/WebFetch) are always in the allowlist now — no `network` gate.
    const shell = policyId !== 'request-approval' && rules?.shell !== false;
    const flag = formatQaiqCoreToolsFlag({ shell });
    // Only the CLI's own `--tools` counts: a prompt quoting `--tools Bash` is neither the flag nor rewritten.
    return rewriteUnquotedShellText(command, unquoted => {
        const existing = /--tools\s+[^\s-][^\s]*/.exec(unquoted);
        if (existing) {
            return unquoted.replace(existing[0], flag);
        }
        return injectAfterPattern(unquoted, executable, flag);
    });
}

function formatQaiqApproveForMeFlags(_rules: QaapAgentToolApprovalRules): string {
    // Bash deliberately stays out of the CLI allowlist. It remains available through `--tools`, but
    // every invocation produces a stdio control request so Qaap can auto-approve safe commands and
    // hard-deny global process kills/destructive operations. Agent follows the same path so only the
    // verification subagent type can be approved by the backend policy.
    return '--permission-mode default '
        + '--allowed-tools Read,Write,Edit,Grep,Glob,NotebookEdit,TodoWrite,WebFetch,WebSearch';
}

function ensureQaiqBlockedHeadlessTools(command: string, executable: RegExp = /\b(qaiq|openclaude)\b/): string {
    return rewriteUnquotedShellText(command, unquoted => mergeQaiqBlockedHeadlessTools(unquoted, executable));
}

function mergeQaiqBlockedHeadlessTools(command: string, executable: RegExp): string {
    const required = QAAP_QAIQ_BLOCKED_HEADLESS_TOOLS.split(',');
    const match = /--disallowed-tools\s+([^\s-][^\s]*)/.exec(command);
    if (!match) {
        return injectAfterPattern(command, executable, `--disallowed-tools ${QAAP_QAIQ_BLOCKED_HEADLESS_TOOLS}`);
    }
    const existing = new Set(match[1].split(',').map(tool => tool.trim()).filter(Boolean));
    let changed = false;
    for (const tool of required) {
        if (!existing.has(tool)) {
            existing.add(tool);
            changed = true;
        }
    }
    if (!changed) {
        return command;
    }
    return command.replace(match[0], `--disallowed-tools ${[...existing].join(',')}`);
}

function applyClaudeApprovalFlags(
    command: string,
    policyId: QaapAgentApprovalPolicyId,
    rules: QaapAgentToolApprovalRules | undefined,
): string {
    const next = stripClaudeApprovalFlags(command);
    if (policyId === 'full-access' || rules?.network) {
        return injectAfterExecutable(next, 'claude', '--dangerously-skip-permissions');
    }
    if (policyId === 'approve-for-me' && rules?.shell) {
        return injectAfterExecutable(next, 'claude', '--permission-mode default --allowed-tools Edit Write NotebookEdit Bash');
    }
    if (policyId === 'approve-for-me') {
        return injectAfterExecutable(next, 'claude', '--permission-mode acceptEdits');
    }
    return injectAfterExecutable(next, 'claude', '--permission-mode default');
}

/**
 * Whether a Codex CLI's `--help` text lists `policy` as a value of `--ask-for-approval`. Clap prints the values as
 * `- value: description` items under the option (`[possible values: a, b]` inline on the option line is accepted
 * too). Only that block counts, so a description that merely mentions the word does not match. Empty or
 * unrecognized help returns false.
 */
export function codexHelpListsApprovalPolicy(help: string, policy: string): boolean {
    const lines = help.split(/\r?\n/);
    const start = lines.findIndex(line => /^\s*(?:-\w,\s+)?--ask-for-approval\s+</.test(line));
    if (start < 0) {
        return false;
    }
    const item = new RegExp(`^\\s*-\\s+${policy}\\s*:`);
    const inline = new RegExp(`possible values:[^\\]]*\\b${policy}\\b`);
    for (let index = start; index < lines.length; index++) {
        if (index > start && /^ {2,}-{1,2}[A-Za-z]/.test(lines[index])) {
            // The next option starts here; the values of `--ask-for-approval` are above it.
            break;
        }
        if (item.test(lines[index]) || inline.test(lines[index])) {
            return true;
        }
    }
    return false;
}

function applyCodexApprovalFlags(
    command: string,
    policyId: QaapAgentApprovalPolicyId,
    rules: QaapAgentToolApprovalRules | undefined,
    codexSupportsApproveForMe: boolean | undefined,
    ownSandboxOff?: boolean,
    codexAcceptsUntrustedApproval?: boolean,
): string {
    const next = stripCodexApprovalFlags(command);
    if (policyId === 'full-access' || rules?.network) {
        return injectAfterExecutable(next, 'codex', '--dangerously-bypass-approvals-and-sandbox');
    }
    if (policyId === 'approve-for-me' && rules?.shell) {
        // `--approve-for-me` reviews inside the workspace-write sandbox, so the container case uses the explicit flags.
        // `untrusted` (run trusted commands, ask for the rest) only exists in CLIs older than 0.163; newer ones offer
        // `on-request`, which keeps the Qaap Tool Gate hook as the approver of every shell call (see the container branch).
        const approvalPolicy = codexAcceptsUntrustedApproval ? 'untrusted' : 'on-request';
        const flags = codexSupportsApproveForMe && !ownSandboxOff
            ? '--approve-for-me'
            : `--sandbox ${ownSandboxOff ? 'danger-full-access' : 'workspace-write'} --ask-for-approval ${approvalPolicy}`;
        return injectAfterExecutable(next, 'codex', flags);
    }
    if (policyId === 'approve-for-me') {
        // `--full-auto` implies the workspace-write sandbox: same approval policy, no own sandbox.
        return injectAfterExecutable(next, 'codex', ownSandboxOff
            ? '--sandbox danger-full-access --ask-for-approval on-request'
            : '--full-auto');
    }
    return next;
}

function applyOpencodeApprovalFlags(
    command: string,
    policyId: QaapAgentApprovalPolicyId,
    rules: QaapAgentToolApprovalRules | undefined,
): string {
    const next = stripFlagToken(command, '--dangerously-skip-permissions');
    if (policyId === 'full-access' || rules?.network || rules?.shell) {
        return injectAfterPattern(next, /\bopencode(?:\s+run)?\b/, '--dangerously-skip-permissions');
    }
    return next;
}

/**
 * Value for the `OPENCODE_PERMISSION` env var (merged last over OpenCode's agent permissions) of an
 * OpenCode task, or `undefined` when the run is meant to be ungated.
 *
 * OpenCode's built-in ruleset is `{"*": "allow"}`: omitting `--dangerously-skip-permissions` gates
 * nothing, so a "Request approval" run executed `bash`/`edit` freely. Headless `opencode run`
 * auto-rejects every `ask` (there is no stdio approval channel), so `ask` here means "denied and
 * reported", never "silently executed".
 *
 * - Command carries the skip/auto flag (full access, approve-for-me with shell/network) → ungated.
 * - `autoApprove === false` (Request approval) → edits, shell and network all gated.
 * - Otherwise (approve-for-me without shell/network rules) → edits and shell allowed, network gated.
 */
export function resolveOpencodePermissionEnv(options: {
    readonly command: string;
    readonly agentId?: string;
    readonly autoApprove?: boolean;
    readonly readOnlyWorkspace?: boolean;
}): string | undefined {
    if (resolveApprovalAgentId(options.command, options.agentId) !== 'opencode') {
        return undefined;
    }
    if (options.readOnlyWorkspace) {
        return JSON.stringify({
            '*': 'deny',
            read: 'allow',
            glob: 'allow',
            grep: 'allow',
            list: 'allow',
            webfetch: 'allow',
            websearch: 'allow',
            lsp: 'allow',
            question: 'allow',
        });
    }
    // Only the CLI's own arguments count: the shell-quoted prompt may legitimately contain
    // ` --yolo ` (pasted text, issue bodies) and must never ungate an explicitly chosen policy.
    if (/(?:^|\s)--(?:dangerously-skip-permissions|auto|yolo)(?=\s|$)/.test(maskShellQuotedText(options.command))) {
        return undefined;
    }
    // Approve for me lets the agent approve its own workspace edits and shell commands (parity with
    // Codex `--full-auto`); headless `opencode run` rejects every `ask`, so gating bash here made
    // every OpenCode shell step fail. Only network tools stay gated until a network rule allows them.
    const network = { webfetch: 'ask', websearch: 'ask' };
    return JSON.stringify(options.autoApprove === false ? { edit: 'ask', bash: 'ask', ...network } : network);
}

function stripNonInteractiveApprovalFlags(command: string, agentId: string | undefined): string {
    const effectiveId = resolveApprovalAgentId(command, agentId);
    if (effectiveId === 'qaiq') {
        if (qaiqCommandUsesInteractionFlags(maskShellQuotedText(command))) {
            return injectAfterPattern(
                stripFlagToken(command, '--dangerously-skip-permissions'),
                /\b(qaiq|openclaude)\b/,
                '--permission-mode default',
            );
        }
        return command;
    }
    if (effectiveId === 'claude') {
        return injectAfterExecutable(stripClaudeApprovalFlags(command), 'claude', '--permission-mode default');
    }
    if (effectiveId === 'codex') {
        return stripCodexApprovalFlags(command);
    }
    if (effectiveId === 'opencode') {
        // Headless `opencode run` auto-rejects gated permissions without YOLO; still strip the
        // template skip flag so Request approval is not silently Full access.
        return stripFlagTokens(command, ['--dangerously-skip-permissions', '--auto', '--yolo']);
    }
    return command;
}

function stripClaudeApprovalFlags(command: string): string {
    return stripFlagTokens(command, [
        '--dangerously-skip-permissions',
        /--permission-mode\s+(?:default|acceptEdits|bypassPermissions|plan|dontAsk)\b/g,
        /--allowed-tools\s+[^\s]+(?:\s+[^\s-][^\s]*)*/g,
        /--disallowed-tools\s+[^\s]+(?:\s+[^\s-][^\s]*)*/g,
    ]);
}

function stripQaiqPermissionFlags(command: string): string {
    return stripFlagTokens(command, [
        '--dangerously-skip-permissions',
        /--permission-mode\s+(?:default|acceptEdits|bypassPermissions|plan|dontAsk)\b/g,
        /--allowed-tools\s+[^\s-][^\s]*/g,
        /--disallowed-tools\s+[^\s-][^\s]*/g,
        /--tools\s+[^\s-][^\s]*/g,
    ]);
}

function stripCodexApprovalFlags(command: string): string {
    return stripFlagTokens(command, [
        '--full-auto',
        '--dangerously-bypass-approvals-and-sandbox',
        '--yolo',
        /--sandbox\s+(?:read-only|workspace-write|danger-full-access)\b/g,
        /--ask-for-approval\s+(?:untrusted|on-request|never|unless-trusted)\b/g,
    ]);
}

function stripFlagToken(command: string, flag: string): string {
    return stripFlagTokens(command, [flag]);
}

/**
 * Remove CLI flags (exact tokens or flag-with-value patterns) from the command's unquoted text only.
 * The shell-quoted prompt may legitimately contain the same tokens, runs of spaces or newlines, and
 * must reach the CLI byte-for-byte.
 */
function stripFlagTokens(command: string, patterns: Array<string | RegExp>): string {
    return rewriteUnquotedShellText(command, unquoted => {
        let next = unquoted;
        for (const pattern of patterns) {
            const regex = typeof pattern === 'string'
                ? new RegExp(`(?:^|\\s)${escapeRegExp(pattern)}(?=\\s|$)`, 'g')
                : pattern;
            next = next.replace(regex, ' ').replace(/\s{2,}/g, ' ').trim();
        }
        return next;
    });
}

function injectAfterExecutable(command: string, executable: string, flag: string): string {
    return injectAfterPattern(command, new RegExp(`\\b${escapeRegExp(executable)}\\b`), flag);
}

function injectAfterPattern(command: string, executablePattern: RegExp, flag: string): string {
    const match = executablePattern.exec(command);
    if (!match || match.index === undefined) {
        return command;
    }
    const insertAt = match.index + match[0].length;
    return `${command.slice(0, insertAt)} ${flag}${command.slice(insertAt)}`;
}

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
