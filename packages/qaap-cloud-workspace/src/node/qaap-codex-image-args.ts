// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * The `<binary> exec` head of a `codex exec` command followed by whitespace. The binary is one token: a single- or
 * double-quoted path (a binary override such as `'/opt/my codex/bin/codex'` or `"…/codex"`), or an unquoted word
 * (the default `codex`, or a bare path). Which binary it is does not matter here: the harness kind decides.
 */
const CODEX_EXEC_PATTERN = /(^|\s)((?:'[^']*'|"[^"]*"|[^\s'"]+)\s+exec)(?=\s)/;

/**
 * Codex's native image channel: one `--image <path>` per image attachment of the turn, inserted right after
 * `codex exec`. `-i/--image <FILE>...` takes several values, so a pair placed last would swallow the `-` (stdin
 * prompt) argument; right after `exec` the next token is always another flag (`--json`), which ends the list.
 *
 * Only the `codex exec` form gets them (the legacy `codex -q` template has no such flag), and only for a Codex
 * harness: the caller decides that from the harness adapter, because harness instance ids differ from `codex`.
 * Every harness still gets the path lines in the prompt text.
 *
 * `-i` splits its values on commas, so a path containing a comma cannot be passed this way: that image is skipped
 * with a warning (the path line in the prompt still names it).
 */
export function insertQaapCodexImageArgs(
    command: string,
    isCodexHarness: boolean,
    imagePaths: readonly string[] | undefined,
    quote: (value: string) => string,
): string {
    if (!isCodexHarness || !imagePaths?.length) {
        return command;
    }
    const match = CODEX_EXEC_PATTERN.exec(command);
    if (!match) {
        return command;
    }
    const usable = imagePaths.filter(imagePath => {
        if (imagePath.includes(',')) {
            console.warn('Codex image skipped: its path contains a comma, which codex -i would split into several paths.');
            return false;
        }
        return true;
    });
    if (!usable.length) {
        return command;
    }
    const insertAt = match.index + match[1].length + match[2].length;
    const flags = usable.map(imagePath => ` --image ${quote(imagePath)}`).join('');
    return `${command.slice(0, insertAt)}${flags}${command.slice(insertAt)}`;
}
