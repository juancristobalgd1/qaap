// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { lstatSync, readFileSync } from 'fs';
import * as fs from 'fs/promises';
import * as path from 'path';

/**
 * A linked git worktree (`git worktree add`, Qaap task worktrees, VS Code's "Git: Create Worktree") has a `.git`
 * FILE reading `gitdir: <clone>/.git/worktrees/<id>`; a clone has a `.git` directory. These helpers read that file
 * so a worktree is attributed to the clone it was added from: one repository = one project, wherever its worktrees
 * live. They never throw and never run git.
 */
export namespace QaapLinkedWorktree {

    /** The clone `gitFileContent` (a worktree's `.git` file) points into, or `undefined`. */
    export function sourceFromGitFile(worktreePath: string, gitFileContent: string): string | undefined {
        const gitdir = /^gitdir:\s*(.+)$/m.exec(gitFileContent)?.[1]?.trim();
        if (!gitdir) {
            return undefined;
        }
        const resolved = path.resolve(worktreePath, gitdir).split(path.sep).join('/');
        const marker = resolved.lastIndexOf('/.git/worktrees/');
        return marker > 0 ? resolved.slice(0, marker) : undefined;
    }

    /** Clone a linked worktree was added from, read from its `.git` file; the clone itself may be gone. */
    export async function readSource(worktreePath: string): Promise<string | undefined> {
        const gitFile = path.join(worktreePath, '.git');
        try {
            if (!(await fs.lstat(gitFile)).isFile()) {
                return undefined;
            }
            return sourceFromGitFile(worktreePath, await fs.readFile(gitFile, 'utf8'));
        } catch {
            return undefined;
        }
    }

    /** Synchronous {@link readSource}, for listings that are synchronous already. */
    export function readSourceSync(worktreePath: string): string | undefined {
        const gitFile = path.join(worktreePath, '.git');
        try {
            if (!lstatSync(gitFile).isFile()) {
                return undefined;
            }
            return sourceFromGitFile(worktreePath, readFileSync(gitFile, 'utf8'));
        } catch {
            return undefined;
        }
    }

    /** What `<dir>/.git` is: a clone's directory, a linked worktree's file, or nothing (or unreadable). */
    export function gitEntryKindSync(dir: string): 'directory' | 'file' | undefined {
        try {
            const stat = lstatSync(path.join(dir, '.git'));
            return stat.isDirectory() ? 'directory' : stat.isFile() ? 'file' : undefined;
        } catch {
            return undefined;
        }
    }
}
