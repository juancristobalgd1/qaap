// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/** The command an agent ran, without the shell its harness wraps it in: `/bin/zsh -lc 'git status'` is `git status`. */
export function unwrapShellCommand(cmd: string): string {
    let current = cmd;
    for (let i = 0; i < 4; i++) {
        const envMatch = current.match(/^env(?:\s+\w+=\S+)+\s+([\s\S]*)$/);
        if (envMatch) {
            current = envMatch[1]!.trim();
            continue;
        }
        const shellMatch = current.match(
            /^(?:\/[\w/]*\/)?(?:bash|sh|zsh)(?:\s+-[a-z]+)*\s+(['"])([\s\S]*)\1\s*$/,
        );
        if (shellMatch) {
            current = shellMatch[2]!.trim();
            continue;
        }
        const shellNoQuote = current.match(
            /^(?:\/[\w/]*\/)?(?:bash|sh|zsh)\s+-[a-z]*c\s+([\s\S]*)$/,
        );
        if (shellNoQuote) {
            current = shellNoQuote[1]!.trim().replace(/^['"]|['"]$/g, '');
            continue;
        }
        break;
    }
    return current || cmd;
}
