// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/** `codex exec` (optionally a path to the binary) followed by whitespace: where native image flags go. */
const CODEX_EXEC_PATTERN = /(^|\s)((?:\S*\/)?codex(?:\.exe|\.cmd)?\s+exec)(?=\s)/;

/**
 * Codex's native image channel: one `--image <path>` per image attachment of the turn, inserted right after
 * `codex exec`. `-i/--image <FILE>...` takes several values, so a pair placed last would swallow the `-` (stdin
 * prompt) argument; right after `exec` the next token is always another flag (`--json`), which ends the list.
 *
 * Only the `codex exec` form gets them (the legacy `codex -q` template has no such flag), and only for the Codex
 * agent. Every harness still gets the path lines in the prompt text.
 */
export function insertQaapCodexImageArgs(
    command: string,
    agentId: string | undefined,
    imagePaths: readonly string[] | undefined,
    quote: (value: string) => string,
): string {
    if (agentId?.trim().toLowerCase() !== 'codex' || !imagePaths?.length) {
        return command;
    }
    const match = CODEX_EXEC_PATTERN.exec(command);
    if (!match) {
        return command;
    }
    const insertAt = match.index + match[1].length + match[2].length;
    const flags = imagePaths.map(imagePath => ` --image ${quote(imagePath)}`).join('');
    return `${command.slice(0, insertAt)}${flags}${command.slice(insertAt)}`;
}
