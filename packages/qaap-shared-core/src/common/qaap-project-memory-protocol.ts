// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/** Settings → Memory. `ai-features.*` so the backend reads the person's own choice too. */
export const QAAP_MEMORY_USE_PREF = 'ai-features.projectMemory.use';
export const QAAP_MEMORY_LEARN_PREF = 'ai-features.projectMemory.learn';
export const QAAP_PERSONAL_INSTRUCTIONS_PREF = 'ai-features.personalInstructions';

export const QAAP_PERSONAL_INSTRUCTIONS_MAX_CHARS = 4000;
/** What of a project's notes rides on every prompt (about 1000 tokens). */
export const QAAP_PROJECT_MEMORY_MAX_CHARS = 4000;
/** What the editor accepts. */
export const QAAP_PROJECT_MEMORY_EDIT_MAX_CHARS = 64 * 1024;

export const QAAP_PROJECT_MEMORY_READ_PATH = '/qaap/api/project-memory/read';
export const QAAP_PROJECT_MEMORY_WRITE_PATH = '/qaap/api/project-memory/write';

/** The notes of one project (`.qaap/memory.md` of its own checkout). */
export interface QaapProjectMemoryDocument {
    readonly text: string;
    /** Changes with the text: a save names the version it edited, so it never drops a note an agent added meanwhile. */
    readonly revision: string;
}

/** On unless the person turned it off. */
export function isQaapMemoryPreferenceOn(value: unknown): boolean {
    return value !== false;
}

export function normalizeQaapPersonalInstructions(value: unknown): string | undefined {
    return typeof value === 'string' ? value.trim().slice(0, QAAP_PERSONAL_INSTRUCTIONS_MAX_CHARS) || undefined : undefined;
}
