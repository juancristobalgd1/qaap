// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * The block that carries the note about the user's MCP servers this turn does not get, for the turn's system preamble.
 * The preamble is part of the prompt every harness receives (argv, prompt file, stdin or plain), so the note reaches
 * them all. `undefined` or blank means no block.
 */
export function formatQaapUserMcpDetachedHintNote(hint: string | undefined): string | undefined {
    const note = hint?.trim();
    return note ? `[Qaap note] ${note}` : undefined;
}
