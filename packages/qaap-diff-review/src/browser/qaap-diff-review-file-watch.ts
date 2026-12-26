// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { Disposable, DisposableCollection } from '@theia/core/lib/common/disposable';
import type { Event } from '@theia/core/lib/common/event';
import URI from '@theia/core/lib/common/uri';
import { FileChangeType, type FileChange, type FileChangesEvent, type WatchOptions } from '@theia/filesystem/lib/common/files';

/** The file-service members the watch needs; `read` and `watch` reach the git directory of a linked worktree. */
export interface QaapReviewWatchFiles {
    readonly onDidFilesChange: Event<FileChangesEvent>;
    read?(resource: URI): Promise<{ readonly value: string }>;
    watch?(resource: URI, options?: WatchOptions): Disposable;
}

/**
 * The files of a git directory whose change alters what the review shows: the index, HEAD, refs, config, excludes and
 * the state of a merge or rebase. Everything else git writes there (lock files, the review's own throwaway indexes,
 * objects, reflogs, FETCH_HEAD) is noise: reading the changes creates some of it, so refreshing on it loops forever.
 */
const GIT_STATE_FILE = /^(?:modules\/.+?\/)??(?:index|HEAD|packed-refs|config|MERGE_HEAD|CHERRY_PICK_HEAD|REVERT_HEAD|REBASE_HEAD|info\/exclude|(?:refs|reftable|rebase-merge|rebase-apply|sequencer)(?:\/.*)?)$/;
/** The same for the directory linked worktrees share: its index and HEAD belong to the main checkout. */
const SHARED_GIT_STATE_FILE = /^(?:packed-refs|config|info\/exclude|(?:refs|reftable)(?:\/.*)?)$/;

function isGitStateFile(pattern: RegExp, relative: string): boolean {
    return !relative.endsWith('.lock') && pattern.test(relative);
}

/** Whether a change under the reviewed root can alter the review. */
function isWorktreeChange(root: URI, change: FileChange): boolean {
    const relative = root.relative(change.resource)?.toString();
    if (relative === undefined) {
        return false;
    }
    const segments = relative.split('/');
    const dotGit = segments.indexOf('.git');
    if (dotGit < 0) {
        return true;
    }
    if (dotGit === segments.length - 1) {
        // The `.git` directory is reported as updated whenever git writes inside it; only `git init` or removal matter.
        return change.type !== FileChangeType.UPDATED;
    }
    return isGitStateFile(GIT_STATE_FILE, segments.slice(dotGit + 1).join('/'));
}

interface QaapLinkedGitDir {
    readonly gitDir: URI;
    /** Directory shared with the other worktrees; the git directory itself for a submodule. */
    readonly commonDir: URI;
}

/**
 * The git directory a `.git` *file* points to. Only the two layouts git creates are accepted
 * (`<repo>.git/worktrees/<name>` and `.git/modules/<name>`): the file lives in an agent-writable tree and must not
 * be able to make the browser watch an arbitrary directory.
 */
export function parseReviewGitDirFile(root: URI, content: string): QaapLinkedGitDir | undefined {
    const target = /^gitdir: *(.+?)\s*$/m.exec(content)?.[1];
    if (!target) {
        return undefined;
    }
    // git writes a Windows path as `C:/…`, which is absolute although it has no leading slash.
    const absolute = /^[A-Za-z]:\//.test(target) ? `/${target}` : target;
    const gitDir = (absolute.startsWith('/') ? root.withPath(absolute) : root.resolve(absolute)).normalizePath();
    const parent = gitDir.parent;
    if (parent.path.base === 'worktrees' && parent.parent.path.base.endsWith('.git')) {
        return { gitDir, commonDir: parent.parent };
    }
    return gitDir.path.toString().includes('/.git/modules/') ? { gitDir, commonDir: gitDir } : undefined;
}

/**
 * Calls `onChange` for every file-change event that can alter the review of `rootUri`: a working-tree file, or git
 * state (stage, commit, checkout, fetch), also when the git directory lives outside the root (a linked worktree).
 * The Changes review uses it as its refresh trigger when no SCM provider tracks the repository (the mobile entry
 * has no git plugin, so `ScmService.repositories` stays empty there).
 */
export function watchReviewRootFileChanges(
    fileService: QaapReviewWatchFiles,
    rootUri: string | undefined,
    onChange: () => void,
): Disposable {
    if (!rootUri) {
        return Disposable.NULL;
    }
    const root = new URI(rootUri);
    const toDispose = new DisposableCollection();
    let linked: QaapLinkedGitDir | undefined;
    const isGitDirChange = (resource: URI): boolean => {
        if (!linked) {
            return false;
        }
        const own = linked.gitDir.relative(resource)?.toString();
        if (own !== undefined) {
            return isGitStateFile(GIT_STATE_FILE, own);
        }
        const shared = linked.commonDir.relative(resource)?.toString();
        return shared !== undefined && isGitStateFile(SHARED_GIT_STATE_FILE, shared);
    };
    toDispose.push(fileService.onDidFilesChange(event => {
        if (event.changes.some(change => isWorktreeChange(root, change) || isGitDirChange(change.resource))) {
            onChange();
        }
    }));
    let disposed = false;
    toDispose.push(Disposable.create(() => { disposed = true; }));
    // Reading `.git` fails when it is a directory: a plain checkout, whose git files are under the root.
    fileService.read?.(root.resolve('.git')).then(({ value }) => {
        linked = parseReviewGitDirFile(root, value);
        if (!linked || disposed || !fileService.watch) {
            return;
        }
        const { gitDir, commonDir } = linked;
        toDispose.push(fileService.watch(gitDir, { recursive: false, excludes: [] }));
        if (commonDir !== gitDir) {
            toDispose.push(fileService.watch(commonDir, { recursive: false, excludes: [] }));
        }
        toDispose.push(fileService.watch(commonDir.resolve('refs'), { recursive: true, excludes: [] }));
    }).catch(() => undefined);
    return toDispose;
}
