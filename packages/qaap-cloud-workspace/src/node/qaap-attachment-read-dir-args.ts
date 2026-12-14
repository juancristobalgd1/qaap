// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Harnesses whose CLI has a flag that adds one directory to what the agent may open, verified against the installed
 * CLIs' `--help` output (see the spec). Each flag GRANTS the directory the harness's normal file access; none of
 * them is read-only by itself: the OS keeps the attachment directory read-only (backend-owned, the agent uid holds only
 * r-x / r-- on it, and it only ever contains `<id>.<ext>` files the backend wrote). Wired for turns with attachments.
 *
 * - antigravity (`agy`): `--add-dir  Add a directory to the workspace (repeatable) (default [])`
 * - claude: `--add-dir <directories...>  More directories Claude can access` (variadic)
 * - copilot: `--add-dir <directory>  Allow file access to a directory and load its .github/skills …` (also loads
 *   `.github/agents` from it as trusted configuration)
 * - cursor (`cursor-agent`): `--add-dir <path>  Add an additional workspace root directory`
 *
 * Gemini (`--include-directories`, an array option) and OpenCode (no add-dir flag; `--dir` is the run directory) have
 * no adapter or no flag here.
 */
export const QAAP_ATTACHMENT_READ_DIR_FLAGS = {
    antigravity: '--add-dir',
    claude: '--add-dir',
    copilot: '--add-dir',
    cursor: '--add-dir',
} as const;

export type QaapAttachmentReadDirHarness = keyof typeof QAAP_ATTACHMENT_READ_DIR_FLAGS;

/** The argv that adds one directory for a harness, or `undefined` when the harness has no such flag. */
export function attachmentReadDirectoryArgv(harness: string | undefined, directory: string): readonly string[] | undefined {
    const key = harness?.trim().toLowerCase();
    if (!key || !Object.prototype.hasOwnProperty.call(QAAP_ATTACHMENT_READ_DIR_FLAGS, key)) {
        return undefined;
    }
    return [QAAP_ATTACHMENT_READ_DIR_FLAGS[key as QaapAttachmentReadDirHarness], directory];
}

/**
 * Places the directory flag right after the harness binary, before any other flag, so a variadic option
 * (`claude --add-dir <directories...>`) can only consume that one directory: the next token is always an option, never
 * the stdin prompt `-` or a positional. Returns the command unchanged for a harness without the flag.
 */
export function insertQaapAttachmentReadDirArgs(
    command: string,
    harness: string | undefined,
    directory: string,
    quote: (value: string) => string,
): string {
    const argv = attachmentReadDirectoryArgv(harness, directory);
    if (!argv) {
        return command;
    }
    const head = /^(\s*)('[^']*'|"[^"]*"|\S+)/.exec(command);
    if (!head) {
        return command;
    }
    const insertAt = head[0].length;
    return `${command.slice(0, insertAt)} ${argv[0]} ${quote(argv[1])}${command.slice(insertAt)}`;
}
