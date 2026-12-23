// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import {
    QAAP_PROJECT_MEMORY_EDIT_MAX_CHARS, QAAP_PROJECT_MEMORY_MAX_CHARS, type QaapProjectMemoryDocument,
} from '@theia/qaap-shared-core/lib/common/qaap-project-memory-protocol';

/** Notes agents leave for later tasks of the same project. */
export const QAAP_PROJECT_MEMORY_RELATIVE_PATH = path.join('.qaap', 'memory.md');
const MAX_FILE_BYTES = 256 * 1024;
/** One task writes a few notes; more than this is not a note. */
const MAX_SAVED_CHARS = 8 * 1024;
const OLDER_NOTES_OMITTED = '(Older notes omitted.)';

/** A regular file of a sane size; an agent can write anything at this path, so a link is never followed. */
function readNotesFile(checkout: string): string | undefined {
    const file = path.join(checkout, QAAP_PROJECT_MEMORY_RELATIVE_PATH);
    try {
        if (!fs.lstatSync(path.dirname(file)).isDirectory()) {
            return undefined;
        }
        const stat = fs.lstatSync(file);
        return stat.isFile() && stat.size <= MAX_FILE_BYTES ? fs.readFileSync(file, 'utf8').trim() || undefined : undefined;
    } catch {
        return undefined;
    }
}

/** One entry per note: a line and the indented lines under it. Headings are not notes. */
function splitNotes(text: string): string[] {
    const notes: string[] = [];
    for (const line of text.split(/\r?\n/)) {
        if (!line.trim() || /^#{1,6}\s/.test(line)) {
            continue;
        }
        if (/^\s{2,}/.test(line) && notes.length > 0) {
            notes[notes.length - 1] += `\n${line.trimEnd()}`;
        } else {
            notes.push(line.trimEnd());
        }
    }
    return notes;
}

const noteKey = (note: string): string => note.replace(/^\s*[-*]\s+/, '').replace(/\s+/g, ' ').trim().toLowerCase();

function notesNotIn(candidate: string, existing: string | undefined): string[] {
    const known = new Set(splitNotes(existing ?? '').map(noteKey));
    return splitNotes(candidate).filter(note => {
        const key = noteKey(note);
        return key !== '' && !known.has(key) && !!known.add(key);
    });
}

/**
 * The project's own checkout when `cwd` is one of its linked worktrees (tasks usually run in one, removed later). The
 * pointer must be mutual, as git keeps it: the task can edit its own `.git` file.
 */
export function resolveMainCheckoutOfWorktree(cwd: string): string | undefined {
    try {
        const pointer = path.join(cwd, '.git');
        if (!fs.lstatSync(pointer).isFile()) {
            return undefined;
        }
        const target = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(pointer, 'utf8'))?.[1];
        const gitDir = target && path.resolve(cwd, target);
        const commonDir = gitDir && path.dirname(path.dirname(gitDir));
        if (!gitDir || !commonDir || path.basename(path.dirname(gitDir)) !== 'worktrees' || path.basename(commonDir) !== '.git') {
            return undefined;
        }
        const back = path.resolve(gitDir, fs.readFileSync(path.join(gitDir, 'gitdir'), 'utf8').trim());
        // `.native`: on Windows only it expands 8.3 short names (`RUNNER~1`), and git writes the long ones.
        return fs.realpathSync.native(back) === fs.realpathSync.native(pointer) ? path.dirname(commonDir) : undefined;
    } catch {
        return undefined;
    }
}

/** The project's notes, newest last. In a worktree, the project's own plus any the task has added. Over the limit the oldest go. */
export function readProjectMemory(cwd: string, maxChars = QAAP_PROJECT_MEMORY_MAX_CHARS): string | undefined {
    const main = resolveMainCheckoutOfWorktree(cwd);
    const own = readNotesFile(cwd);
    const shared = main && readNotesFile(main);
    const added = own && shared ? notesNotIn(own, shared) : [];
    const text = shared ? [shared, ...added].join('\n') : own;
    if (!text || text.length <= maxChars) {
        return text;
    }
    const kept: string[] = [];
    let length = OLDER_NOTES_OMITTED.length;
    for (const note of splitNotes(text).reverse()) {
        length += note.length + 1;
        if (length > maxChars) {
            break;
        }
        kept.unshift(note);
    }
    return kept.length > 0 ? [OLDER_NOTES_OMITTED, ...kept].join('\n') : undefined;
}

/**
 * Copies the notes a task left in its worktree to the project's checkout, where every later task reads them, and removes the
 * worktree's file: it would be lost with the worktree, and an untracked file keeps the worktree from being cleaned up.
 * Returns how many notes were saved. `isTracked` tells whether git tracks the file in a checkout; a tracked file belongs to
 * the repository, so it is left as it is.
 */
export function saveWorktreeProjectMemory(cwd: string, isTracked: (checkout: string) => boolean): number {
    const main = resolveMainCheckoutOfWorktree(cwd);
    const own = main && readNotesFile(cwd);
    if (!main || !own || isTracked(cwd) || isTracked(main)) {
        return 0;
    }
    const directory = path.join(main, path.dirname(QAAP_PROJECT_MEMORY_RELATIVE_PATH));
    const file = path.join(main, QAAP_PROJECT_MEMORY_RELATIVE_PATH);
    try {
        fs.mkdirSync(directory, { recursive: true });
        const exists = fs.existsSync(file);
        const shared = readNotesFile(main);
        if (!fs.lstatSync(directory).isDirectory() || (exists && shared === undefined && fs.lstatSync(file).size > 0)) {
            return 0;
        }
        const added = notesNotIn(own, shared);
        const text = added.join('\n');
        if (text.length > MAX_SAVED_CHARS) {
            return 0;
        }
        if (added.length > 0) {
            const raw = exists ? fs.readFileSync(file, 'utf8') : '';
            // Append only: another task may be adding its own notes.
            fs.appendFileSync(file, `${raw && !raw.endsWith('\n') ? '\n' : ''}${text}\n`);
        }
        fs.unlinkSync(path.join(cwd, QAAP_PROJECT_MEMORY_RELATIVE_PATH));
        return added.length;
    } catch (error) {
        console.warn('[qaap-project-memory] could not save the notes of a task:', error instanceof Error ? error.message : String(error));
        return 0;
    }
}

const revisionOf = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 16);

/** The notes as the editor in Settings shows them: those of the project's own checkout, whole. */
export function readProjectMemoryDocument(cwd: string): QaapProjectMemoryDocument {
    const text = readNotesFile(resolveMainCheckoutOfWorktree(cwd) ?? cwd) ?? '';
    return { text, revision: revisionOf(text) };
}

/** Replaces the notes; `undefined` when they changed since `revision`. Throws when they cannot be written. */
export function writeProjectMemoryDocument(cwd: string, text: string, revision: string): QaapProjectMemoryDocument | undefined {
    const checkout = resolveMainCheckoutOfWorktree(cwd) ?? cwd;
    const file = path.join(checkout, QAAP_PROJECT_MEMORY_RELATIVE_PATH);
    if (readProjectMemoryDocument(checkout).revision !== revision) {
        return undefined;
    }
    const next = text.trim();
    if (next.length > QAAP_PROJECT_MEMORY_EDIT_MAX_CHARS) {
        throw new Error('The notes are too long.');
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const existing = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!fs.lstatSync(path.dirname(file)).isDirectory() || (existing && (!existing.isFile() || existing.size > MAX_FILE_BYTES))) {
        throw new Error('The notes file of this project is not a regular file.');
    }
    if (next) {
        fs.writeFileSync(file, `${next}\n`);
    } else if (existing) {
        fs.unlinkSync(file);
    }
    return { text: next, revision: revisionOf(next) };
}
