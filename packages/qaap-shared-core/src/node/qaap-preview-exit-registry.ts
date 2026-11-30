// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/** How a supervised preview process ended, as far as the backend knows. */
export interface QaapPreviewExitRecord {
    readonly exitCode?: number;
    readonly signal?: string;
}

/** Most recent exits kept for the reaper's log; older entries are dropped first. */
const QAAP_PREVIEW_EXIT_REGISTRY_MAX_ENTRIES = 256;

/**
 * Exit status per preview id. The supervisor (qaap-cloud-workspace) writes it when a dev server exits, and the
 * port reaper (qaap-shared-core) reads it for its `reaped stopped process` log. Shared-core cannot import the
 * supervisor, so this small bounded map is the seam between the two. It holds no output and no environment.
 */
const exits = new Map<string, QaapPreviewExitRecord>();

export function rememberQaapPreviewExit(previewId: string, exit: QaapPreviewExitRecord): void {
    exits.delete(previewId);
    exits.set(previewId, exit);
    while (exits.size > QAAP_PREVIEW_EXIT_REGISTRY_MAX_ENTRIES) {
        const oldest = exits.keys().next().value;
        if (oldest === undefined) {
            break;
        }
        exits.delete(oldest);
    }
}

/** The recorded exit of `previewId`, or undefined when no supervised process of that id has exited. */
export function qaapPreviewExitOf(previewId: string): QaapPreviewExitRecord | undefined {
    return exits.get(previewId);
}
