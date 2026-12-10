// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/** One file of a Codex `file_change` item (`@openai/codex-sdk` `FileUpdateChange`). */
export interface QaapCodexFileUpdateChange {
    readonly path?: string;
    readonly kind?: string;
}

/** A file a Codex patch touched, as the transcript's Edit tool args carry it. */
export interface QaapCodexToolFileChange {
    readonly path: string;
    /** `add` | `delete` | `update`. */
    readonly kind: string;
}

/**
 * Tool args for a Codex `file_change` / `apply_patch` item. They keep the patched paths: without them the chat could
 * only show a turn's line totals ("Changes this turn +25 −9") instead of the files-changed card. A single file also
 * sets `path`, the key every other harness's Edit / Write args use; several files go in `changes`.
 */
export function buildQaapCodexFileChangeToolArgs(itemType: string, changes: readonly QaapCodexFileUpdateChange[] | undefined): string | undefined {
    const files: QaapCodexToolFileChange[] = [];
    for (const change of changes ?? []) {
        const path = typeof change?.path === 'string' ? change.path.trim() : '';
        if (path) {
            files.push({ path, kind: typeof change.kind === 'string' && change.kind ? change.kind : 'update' });
        }
    }
    if (files.length === 0) {
        return undefined;
    }
    return files.length === 1
        ? JSON.stringify({ type: itemType, path: files[0].path, kind: files[0].kind })
        : JSON.stringify({ type: itemType, changes: files });
}
