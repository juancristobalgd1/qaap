// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { maskShellQuotedText } from './qaap-shell-quoted-text';

/** Agent id for the built-in QAIQ runner (matches {@link QAIQ_AGENT_ID} in the task runner). */
export const QAAP_QAIQ_AGENT_ID = 'qaiq';

/** {@code agy} and the Docker {@code antigravity} alias — use {@code --dangerously-skip-permissions}. */
const AGY_STYLE_ANTIGRAVITY_CLI_PATTERN = /\b(agy|antigravity)\b/;
/** Legacy Google Gemini CLI — uses {@code --approval-mode=yolo}. */
const GEMINI_CLI_PATTERN = /\bgemini\b/;

/**
 * Whether a background agent task should bypass CLI permission prompts.
 *
 * Background tasks are always non-interactive subprocesses — without auto-approve,
 * Claude Code / Codex hang waiting for TTY input. Default is on; set
 * `QAAP_AGENT_AUTO_APPROVE=0` on the server to opt out globally.
 */
export function resolveAgentAutoApprove(explicit?: boolean): boolean {
    if (explicit === false) {
        return false;
    }
    if (explicit === true) {
        return true;
    }
    const env = process.env.QAAP_AGENT_AUTO_APPROVE?.trim().toLowerCase();
    if (env === '0' || env === 'false' || env === 'no') {
        return false;
    }
    return true;
}

/** True for an explicit approval policy that decides auto-approve itself (not `request-approval`). */
export function isExplicitAutoApprovePolicy(policyId: string | undefined): boolean {
    return policyId === 'approve-for-me' || policyId === 'full-access';
}

/**
 * Auto-approve for a task from its explicit approval policy. An explicit `request-approval` always asks, and an
 * inherited `true` never weakens it. An explicit `approve-for-me` or `full-access` decides for itself: a stale
 * inherited `false` (an earlier turn in the same conversation) is ignored, but QAAP_AGENT_AUTO_APPROVE=0 still wins.
 * Without an explicit policy the inherited value decides, as before.
 */
export function resolveTaskAutoApproveFromPolicy(policyId: string | undefined, inherited: boolean | undefined): boolean {
    if (policyId === 'request-approval') {
        return false;
    }
    if (isExplicitAutoApprovePolicy(policyId)) {
        return resolveAgentAutoApprove(undefined);
    }
    return resolveAgentAutoApprove(inherited);
}

/** Routines are unattended by definition — only an explicit `false` disables YOLO. */
export function resolveRoutineAutoApprove(explicit?: boolean): boolean {
    return explicit !== false;
}

/** Per-conversation YOLO — same default as routines (`undefined` means on). */
export function resolveConversationAutoApprove(explicit?: boolean): boolean {
    return explicit !== false;
}

export function commandHasAutoApproveFlags(command: string): boolean {
    // Only the CLI's own arguments count: a shell-quoted prompt mentioning `--force` / `--yolo` must not
    // make the caller believe the flag is already there and skip injecting it.
    const unquoted = maskShellQuotedText(command);
    return /--dangerously-skip-permissions\b/.test(unquoted)
        || /--permission-mode\s+(?:bypassPermissions|dontAsk|acceptEdits)\b/.test(unquoted)
        || /--full-auto\b/.test(unquoted)
        || /--approval-mode\s+full-auto\b/.test(unquoted)
        || /--auto-edit\b/.test(unquoted)
        || /--dangerously-auto-approve-everything\b/.test(unquoted)
        || /--yes-always\b/.test(unquoted)
        || /--always-approve\b/.test(unquoted)
        // `--force` / `--yolo` cannot use a leading `\b`: `-` is a non-word char,
        // so `\b--force` never matches `cursor-agent -p --force …`.
        || /(?:^|\s)--force(?:\s|$)/.test(unquoted)
        || /(?:^|\s)--yolo(?:\s|$)/.test(unquoted)
        || /(?:^|\s)-yolo(?:\s|$)/.test(unquoted)
        || /--approval-mode(?:=|\s+)yolo\b/.test(unquoted)
        || /--allow-all\b/.test(unquoted)
        || /--autopilot\b/.test(unquoted);
}

/**
 * Codex flags for an unattended run: the workspace-write sandbox with `on-request` approvals. This is the explicit form of
 * the retired `--full-auto` (Codex 0.172 rejects that flag). `on-request` is also what `applyCodexApprovalFlags` emits.
 */
const CODEX_UNATTENDED_FLAGS = '--sandbox workspace-write --ask-for-approval on-request';

/**
 * Inject CLI flags so a background agent run does not block on permission prompts.
 * No-op when the command already carries an auto-approve flag.
 *
 * Dispatch is by {@code agentId} whenever it is known. The regex chain below is only a fallback for
 * legacy callers that don't pass {@code agentId} — it is anchored to the start of the (trimmed) command,
 * since the executable is always the first token, so it cannot be fooled by another agent's name showing
 * up later in a quoted prompt argument.
 */
export function applyAutoApproveToCommand(command: string, agentId: string | undefined): string {
    const id = agentId?.trim().toLowerCase();
    const leading = command.trimStart();
    const isCursor = id === 'cursor'
        || /^cursor-agent\b/.test(leading)
        || (/^agent\b/.test(leading) && /(?:^|\s)(?:-p|--print|--force|--yolo|--trust)\b/.test(leading));
    if (commandHasAutoApproveFlags(command)) {
        if (isCursor) {
            return applyCursorUnattendedFlags(command, /^\s*agent\b/.test(command) ? 'agent' : 'cursor-agent');
        }
        return command;
    }
    if (id === 'claude') {
        return injectAfterExecutable(command, 'claude', '--dangerously-skip-permissions');
    }
    if (id === 'codex') {
        return injectAfterExecutable(command, 'codex', CODEX_UNATTENDED_FLAGS);
    }
    if (id === QAAP_QAIQ_AGENT_ID || id === 'openclaude') {
        return injectAfterPattern(command, /\b(qaiq|openclaude)\b/, '--dangerously-skip-permissions');
    }
    if (id === 'grok') {
        return injectAfterExecutable(command, 'grok', '--always-approve');
    }
    if (id === 'opencode') {
        return injectAfterPattern(command, /\bopencode(?:\s+run)?\b/, '--dangerously-skip-permissions');
    }
    if (id === 'hermes') {
        return injectAfterExecutable(command, 'hermes', '--yolo');
    }
    if (id === 'cursor') {
        const exe = /^\s*agent\b/.test(command) ? 'agent' : 'cursor-agent';
        return applyCursorUnattendedFlags(command, exe);
    }
    if (id === 'antigravity') {
        return applyAntigravityAutoApprove(command);
    }
    if (id === 'copilot') {
        return injectAfterExecutable(command, 'copilot', '--autopilot --yolo --max-autopilot-continues 20');
    }
    if (id === 'qwen') {
        if (hasYoloApprovalMode(command)) {
            return command;
        }
        if (hasHeadlessPromptFlag(command)) {
            return injectAfterHeadlessPromptFlag(command, '--approval-mode yolo');
        }
        return injectAfterExecutable(command, 'qwen', '-p --approval-mode yolo');
    }
    if (/^claude\b/.test(leading)) {
        return injectAfterExecutable(command, 'claude', '--dangerously-skip-permissions');
    }
    if (/^codex\b/.test(leading)) {
        return injectAfterExecutable(command, 'codex', CODEX_UNATTENDED_FLAGS);
    }
    if (/^(?:qaiq|openclaude)\b/.test(leading)) {
        return injectAfterPattern(command, /\b(qaiq|openclaude)\b/, '--dangerously-skip-permissions');
    }
    if (/^opencode(?:\s+run)?\b/.test(leading)) {
        return injectAfterPattern(command, /\bopencode(?:\s+run)?\b/, '--dangerously-skip-permissions');
    }
    if (/^hermes\b/.test(leading)) {
        return injectAfterExecutable(command, 'hermes', '--yolo');
    }
    if (/^cursor-agent\b/.test(leading) || (/^agent\b/.test(leading) && /(?:^|\s)(?:-p|--print|--force|--yolo|--trust)\b/.test(leading))) {
        return applyCursorUnattendedFlags(command, /^agent\b/.test(leading) ? 'agent' : 'cursor-agent');
    }
    if (/^(?:agy|antigravity|gemini)\b/.test(leading) && !commandHasAutoApproveFlags(command)) {
        return applyAntigravityAutoApprove(command);
    }
    if (/^copilot\b/.test(leading) && !commandHasAutoApproveFlags(command)) {
        return injectAfterExecutable(command, 'copilot', '--autopilot --yolo --max-autopilot-continues 20');
    }
    if (/^qwen\b/.test(leading) && !commandHasAutoApproveFlags(command)) {
        if (hasHeadlessPromptFlag(command)) {
            return injectAfterHeadlessPromptFlag(command, '--approval-mode yolo');
        }
        return injectAfterExecutable(command, 'qwen', '-p --approval-mode yolo');
    }
    if (/^grok\b/.test(leading) && !commandHasAutoApproveFlags(command)) {
        return injectAfterExecutable(command, 'grok', '--always-approve');
    }
    return command;
}

function resolveAntigravityCliKind(command: string): 'agy' | 'gemini' | undefined {
    const unquoted = maskShellQuotedText(command);
    if (AGY_STYLE_ANTIGRAVITY_CLI_PATTERN.test(unquoted)) {
        return 'agy';
    }
    if (GEMINI_CLI_PATTERN.test(unquoted)) {
        return 'gemini';
    }
    return undefined;
}

/**
 * agy/antigravity accept {@code --dangerously-skip-permissions}; gemini uses {@code --approval-mode=yolo}.
 */
function applyAntigravityAutoApprove(command: string): string {
    const kind = resolveAntigravityCliKind(command);
    if (!kind) {
        return command;
    }
    if (kind === 'agy') {
        if (/--dangerously-skip-permissions\b/.test(maskShellQuotedText(command))) {
            return command;
        }
        const flag = '--dangerously-skip-permissions';
        if (hasHeadlessPromptFlag(command)) {
            return injectAfterPattern(command, AGY_STYLE_ANTIGRAVITY_CLI_PATTERN, flag);
        }
        return injectAfterPattern(command, AGY_STYLE_ANTIGRAVITY_CLI_PATTERN, `${flag} -p`);
    }
    if (hasYoloApprovalMode(command)) {
        return command;
    }
    const flag = '--approval-mode=yolo';
    if (hasHeadlessPromptFlag(command)) {
        return injectAfterPattern(command, GEMINI_CLI_PATTERN, flag);
    }
    return injectAfterPattern(command, GEMINI_CLI_PATTERN, `${flag} -p`);
}

/** Qwen / Gemini YOLO approval mode, read from the CLI's own arguments only. */
function hasYoloApprovalMode(command: string): boolean {
    const unquoted = maskShellQuotedText(command);
    return /--approval-mode(?:=|\s+)yolo\b/.test(unquoted) || /\b-y\b/.test(unquoted);
}

function hasHeadlessPromptFlag(command: string): boolean {
    const unquoted = maskShellQuotedText(command);
    return /(?:^|\s)-p(?:\s|=|$)/.test(unquoted) || /(?:^|\s)--prompt(?:\s|=|$)/.test(unquoted);
}

function injectAfterHeadlessPromptFlag(command: string, flag: string): string {
    // The mask keeps offsets, so indexes found there are valid in the original command.
    const unquoted = maskShellQuotedText(command);
    const shortPrompt = /(?:^|\s)-p(?=\s)/.exec(unquoted);
    if (shortPrompt && shortPrompt.index !== undefined) {
        const insertAt = shortPrompt.index + shortPrompt[0].length;
        return `${command.slice(0, insertAt)} ${flag}${command.slice(insertAt)}`;
    }
    const longPrompt = /(?:^|\s)--prompt(?=\s|=)/.exec(unquoted);
    if (longPrompt && longPrompt.index !== undefined) {
        const insertAt = longPrompt.index + longPrompt[0].length;
        return `${command.slice(0, insertAt)} ${flag}${command.slice(insertAt)}`;
    }
    return command;
}

/** Cursor hangs on workspace-trust and MCP prompts unless these flags are present. */
function applyCursorUnattendedFlags(command: string, executable: string): string {
    let next = commandHasAutoApproveFlags(command)
        ? command
        : injectAfterExecutable(command, executable, '-p --force');
    if (!/(?:^|\s)--trust(?:\s|$)/.test(maskShellQuotedText(next))) {
        next = injectAfterExecutable(next, executable, '--trust');
    }
    if (!/(?:^|\s)--approve-mcps(?:\s|$)/.test(maskShellQuotedText(next))) {
        next = injectAfterExecutable(next, executable, '--approve-mcps');
    }
    return next;
}

function injectAfterExecutable(command: string, executable: string, flag: string): string {
    const pattern = new RegExp(`\\b${escapeRegExp(executable)}\\b`);
    return injectAfterPattern(command, pattern, flag);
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
