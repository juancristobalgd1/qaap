// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * How the harnesses report a tool call the user (or the Qaap Tool Gate) refused: the call never ran. The transcript
 * segment carries only the tool result text (no approval decision, no `is_error`), so the refusal is read from it:
 * - Claude Code's own prompt: "The user doesn't want to proceed with this tool use. The tool use was rejected …".
 * - Tool Gate denials, returned as the PreToolUse hook reason: "The user rejected this tool call.", "Approval timed
 *   out; ask the user again.", "Blocked by a PreToolUse hook: …", "… this tool was blocked.", "This task is
 *   read-only; it may not modify the workspace.".
 * - Codex / other CLIs: "patch rejected by user", "permission denied by the user", "User declined …".
 * - OpenCode (`Error: ` prefixed by the stream parser): "The user rejected permission to use this specific tool call.
 *   …" when a permission prompt is denied, and "The user has specified a rule which prevents you from using this
 *   specific tool call. …" when a `deny` permission rule refused it.
 */
const TOOL_CALL_REJECTION_PATTERNS: readonly RegExp[] = [
    /\btool use was rejected\b/i,
    /\bdoesn['’]?t want to proceed with this tool use\b/i,
    /\brejected (?:this|the) tool call\b/i,
    /\b(?:the )?user (?:rejected|denied|declined)\b/i,
    /\b(?:rejected|denied|declined) by (?:the )?user\b/i,
    /\bpermission (?:to use \S+ )?(?:was |has been )?denied\b/i,
    /\bblocked by a PreToolUse hook\b/i,
    /\b(?:it|this tool|this call|the tool call) was blocked\b/i,
    /\bapproval timed out\b/i,
    /\bmay not modify the workspace\b/i,
    /\bprevents you from using this specific tool call\b/i,
];

/** Whether a tool result says the call was refused (by the user or the Tool Gate) and therefore did not run. */
export function isTranscriptToolCallRejected(result: string | undefined): boolean {
    const text = result?.trim();
    if (!text) {
        return false;
    }
    // Only the first line: every refusal leads with its statement, while a successful edit result goes on to quote
    // the edited source, which may itself say e.g. `throw new Error('Permission denied')`.
    const firstLine = text.split('\n', 1)[0].slice(0, 600);
    return TOOL_CALL_REJECTION_PATTERNS.some(pattern => pattern.test(firstLine));
}

/**
 * Failure statements a file-write tool (Edit, Write, apply_patch, …) leads its result with. Read only from the first
 * line: a successful edit result quotes a snippet of the edited file, which may well say `throw new Error(...)`, so
 * the generic keyword scan (`isAgentToolResultFailure`) would drop real edits.
 */
const WRITE_TOOL_FAILURE_HEAD = new RegExp([
    '^<?tool_use_error>?',
    '^(?:\\w*Error|Fatal|Exception)\\b',
    '\\bString to replace not found\\b',
    '\\bFound \\d+ matches of the string to replace\\b',
    '\\bhas not been read yet\\b',
    '\\bmodified since (?:it was )?(?:last )?read\\b',
    '\\bNo such file or directory\\b',
    '\\b(?:EACCES|EPERM|EROFS|ENOSPC|ENOENT)\\b',
    '\\bPermission denied\\b',
    '\\b(?:apply_patch|patch) (?:verification )?failed\\b',
    '\\bfailed to (?:write|edit|apply|create)\\b',
].join('|'), 'i');

/** Whether a finished file-write tool result reports that the write failed (the file was not changed). */
export function isTranscriptWriteToolFailed(result: string | undefined): boolean {
    const text = result?.trim();
    if (!text) {
        return false;
    }
    if (/tool_use_error|InputValidationError/i.test(text.slice(0, 600))) {
        return true;
    }
    const firstLine = text.split('\n', 1)[0].trim();
    return WRITE_TOOL_FAILURE_HEAD.test(firstLine);
}
