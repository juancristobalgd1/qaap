// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import { QaapGitTreeMerger } from './qaap-git-tree-merger';

/** A file both sides changed in the same place. */
export interface QaapBaseMergeConflict {
    readonly path: string;
    readonly mode: string;
    /** The blobs of the pull request's side and of the base's. */
    readonly ours: string;
    readonly theirs: string;
}

export type QaapBaseMergeAttempt =
    | { readonly kind: 'merged'; readonly tree: string }
    /** `tree` has everything Git could merge, and the conflicting files with its markers. */
    | { readonly kind: 'conflict'; readonly tree: string; readonly conflicts: readonly QaapBaseMergeConflict[] }
    /** Not something an edit of the file can settle: deleted on one side, a binary, a link, too large. */
    | { readonly kind: 'unsupported'; readonly files: readonly string[]; readonly tooMany?: boolean };

/** `unresolved`: markers are left, or a file is gone. `stale`: the pull request changed one of these files meanwhile. */
export type QaapBaseMergeResolution =
    | { readonly kind: 'merged'; readonly tree: string; readonly settled: readonly string[] }
    | { readonly kind: 'unresolved'; readonly files: readonly string[] }
    | { readonly kind: 'stale' };

const MAX_FILES = 20;
const MAX_FILE_BYTES = 1024 * 1024;
const REGULAR_FILE_MODES: ReadonlySet<string> = new Set(['100644', '100755']);
const OBJECT_ID = /^[0-9a-f]{40,64}$/;
const CONFLICT_MARKER = /^(<{7}|>{7})( |\r?$)/m;
/** Lines of Git that text can also have of its own (`=======` underlines a title): left over only when neither side had one. */
const AMBIGUOUS_MARKERS: readonly RegExp[] = [/^={7}\r?$/m, /^\|{7}( |\r?$)/m];
/** In the folder of the files to settle: no attribute of the repository for its own path may change them (line endings, LFS). */
const RAW_ATTRIBUTES = '* -text -eol -filter -ident -working-tree-encoding\n';
const ATTRIBUTES_FILE = '.gitattributes';
/** Names that cannot be written as they are in a message to the agent. */
// eslint-disable-next-line no-control-regex
const UNQUOTABLE_NAME = /[\u0000-\u001f\u007f`]|\s{2}|^\s|\s$/;

/**
 * Merges the base branch into a pull request in a way that lets an agent settle the conflicts and nothing else. Git merges all
 * it can; only the files it cannot are written, with their markers, to a folder of their own. What the agent leaves there is
 * joined to Git's own merge of everything else, so no edit of its workspace, and no mistake, can undo work of the base branch
 * outside those files. All of it runs as the tenant's git, which is also who reads and writes the folder.
 */
export class QaapPullRequestBaseMerger extends QaapGitTreeMerger {

    /** Merges commit `theirs` into commit `ours` from their real merge base, without touching the work tree. */
    async attempt(cwd: string, ours: string, theirs: string): Promise<QaapBaseMergeAttempt> {
        const merged = await this.run(cwd, ['merge-tree', '--write-tree', '--no-messages', '-z', ours, theirs]);
        const [tree, ...entries] = merged.stdout.split('\0');
        if ((merged.status !== 0 && merged.status !== 1) || !OBJECT_ID.test(tree)) {
            const reason = (merged.stderr || merged.stdout).trim();
            throw new Error(/^usage:|unknown option|not a git command/m.test(reason)
                ? nls.localize('qaap/prConflict/oldGit', 'merging needs Git 2.38 or later on this computer.')
                : `git merge-tree failed: ${reason.slice(0, 300)}`);
        }
        if (merged.status === 0) {
            return { kind: 'merged', tree };
        }
        const unmerged = this.parseUnmerged(entries.join('\0'));
        const conflicts: QaapBaseMergeConflict[] = [];
        const unsupported: string[] = [];
        for (const [file, stages] of unmerged) {
            const own = stages.get(2);
            const other = stages.get(3);
            const editable = !!own && !!other && own.mode === other.mode && REGULAR_FILE_MODES.has(own.mode) && !UNQUOTABLE_NAME.test(file)
                && file !== ATTRIBUTES_FILE && !file.endsWith(`/${ATTRIBUTES_FILE}`)
                && CONFLICT_MARKER.test(await this.readText(cwd, `${tree}:${file}`) ?? '');
            if (editable) {
                conflicts.push({ path: file, mode: own.mode, ours: own.sha, theirs: other.sha });
            } else {
                unsupported.push(file);
            }
        }
        if (unsupported.length > 0 || conflicts.length === 0) {
            return { kind: 'unsupported', files: unsupported };
        }
        return conflicts.length > MAX_FILES
            ? { kind: 'unsupported', files: conflicts.map(conflict => conflict.path), tooMany: true }
            : { kind: 'conflict', tree, conflicts };
    }

    /**
     * Writes the conflicting files under `directory` (relative to the top of the repository), replacing what was there. They are
     * entries of an index at that very place, not of a `--prefix`: Git follows links in a prefix, and refuses them in a path.
     */
    async write(cwd: string, attempt: { readonly tree: string; readonly conflicts: readonly QaapBaseMergeConflict[] }, directory: string): Promise<void> {
        const top = await this.topLevel(cwd);
        await this.clear(cwd, directory);
        await this.withIndex(cwd, async env => {
            const attributes = `${directory}/${ATTRIBUTES_FILE}`;
            const raw = (await this.expect(top, ['hash-object', '-w', '--stdin'], env, RAW_ATTRIBUTES)).trim();
            const entries = [`100644 ${raw}\t${attributes}\0`];
            for (const { path, mode } of attempt.conflicts) {
                const blob = (await this.expect(top, ['rev-parse', '--verify', `${attempt.tree}:${path}`])).trim();
                entries.push(`${mode} ${blob}\t${directory}/${path}\0`);
            }
            await this.expect(top, ['update-index', '-z', '--index-info'], env, entries.join(''));
            // First, as it rules how the others are written.
            await this.expect(top, ['checkout-index', '-z', '--stdin'], env, `${attributes}\0`);
            await this.expect(top, ['checkout-index', '-z', '--stdin'], env, attempt.conflicts.map(({ path }) => `${directory}/${path}\0`).join(''));
        });
    }

    /** Joins the files settled under `directory` to the merge of `ours` and `theirs`. `prepared` is what {@link write} wrote. */
    async resolve(cwd: string, ours: string, theirs: string, prepared: string, directory: string): Promise<QaapBaseMergeResolution> {
        const [current, before] = [await this.attempt(cwd, ours, theirs), ours === prepared ? undefined : await this.attempt(cwd, prepared, theirs)];
        if (current.kind === 'merged') {
            return { ...current, settled: [] };
        }
        const print = (attempt: QaapBaseMergeAttempt): string => attempt.kind === 'conflict' ? JSON.stringify(attempt.conflicts) : attempt.kind;
        if (current.kind !== 'conflict' || before && print(before) !== print(current)) {
            return { kind: 'stale' };
        }
        const top = await this.topLevel(cwd);
        const settled: string[] = [];
        const unresolved: string[] = [];
        for (const { path, mode, ours: own, theirs: other } of current.conflicts) {
            const file = `${directory}/${path}`;
            const hashed = await this.plainBlob(top, file) ? await this.run(top, ['hash-object', '-w', '--no-filters', '--', file]) : undefined;
            const blob = hashed?.status === 0 ? hashed.stdout.trim() : undefined;
            const text = blob && await this.readText(top, blob);
            if (text === undefined || CONFLICT_MARKER.test(text) || await this.hasLeftover(top, text, own, other)) {
                unresolved.push(path);
            } else {
                settled.push(`${mode} ${blob}\t${path}\0`);
            }
        }
        if (unresolved.length > 0) {
            return { kind: 'unresolved', files: unresolved };
        }
        return this.withIndex(cwd, async env => {
            await this.expect(top, ['read-tree', current.tree], env);
            await this.expect(top, ['update-index', '-z', '--index-info'], env, settled.join(''));
            const tree = (await this.expect(top, ['write-tree'], env)).trim();
            if (!OBJECT_ID.test(tree)) {
                throw new Error(`git write-tree returned ${tree.slice(0, 80)}`);
            }
            return { kind: 'merged', tree, settled: current.conflicts.map(({ path }) => path) };
        });
    }

    /**
     * Gives the workspace what was settled of `files`, so that the next edits there start from what the pull request has. The
     * workspace may differ from `from` (the pull request before the merge): its own edits stay, merged with the settled text.
     * Returns the files where that is not possible, left as they are.
     */
    async bringIn(cwd: string, from: string, merged: string, files: readonly string[]): Promise<string[]> {
        const top = await this.topLevel(cwd);
        const left: string[] = [];
        const wanted: string[] = [];
        const entries: string[] = [];
        for (const file of files) {
            const [base, settled] = [await this.entryOf(top, from, file), await this.entryOf(top, merged, file)];
            const own = await this.plainBlob(top, file);
            if (!base || !settled || !own) {
                left.push(file);
                continue;
            }
            const alone = await this.mergeWithIndex(top, await this.treeOf(top, [`${base}\t${file}\0`]),
                await this.treeOf(top, [`${settled.split(' ')[0]} ${own}\t${file}\0`]), await this.treeOf(top, [`${settled}\t${file}\0`]));
            const result = alone.kind === 'merged' ? await this.entryOf(top, alone.tree, file) : undefined;
            if (!result) {
                left.push(file);
            } else {
                wanted.push(file);
                entries.push(`${result}\t${file}\0`);
            }
        }
        if (wanted.length > 0) {
            await this.withIndex(top, async env => {
                await this.expect(top, ['update-index', '-z', '--index-info'], env, entries.join(''));
                await this.expect(top, ['checkout-index', '--force', '-z', '--stdin'], env, wanted.map(file => `${file}\0`).join(''));
            });
        }
        return left;
    }

    /** `<mode> <blob>` of a file in a commit or tree. */
    protected async entryOf(top: string, tree: string, file: string): Promise<string | undefined> {
        const listed = await this.run(top, ['--literal-pathspecs', 'ls-tree', '-z', tree, '--', file]);
        const match = /^(\d+) blob ([0-9a-f]+)\t/.exec(listed.stdout);
        return listed.status === 0 && match && REGULAR_FILE_MODES.has(match[1]) ? `${match[1]} ${match[2]}` : undefined;
    }

    protected treeOf(top: string, entries: readonly string[]): Promise<string> {
        return this.withIndex(top, async env => {
            await this.expect(top, ['update-index', '-z', '--index-info'], env, entries.join(''));
            return (await this.expect(top, ['write-tree'], env)).trim();
        });
    }

    protected async hasLeftover(top: string, text: string, ours: string, theirs: string): Promise<boolean> {
        const suspects = AMBIGUOUS_MARKERS.filter(marker => marker.test(text));
        if (suspects.length === 0) {
            return false;
        }
        const sides = [await this.readText(top, ours) ?? '', await this.readText(top, theirs) ?? ''];
        return suspects.some(marker => !sides.some(side => marker.test(side)));
    }

    /** Removes the folder of {@link write}. It is never tracked, so `git clean` as the tenant may take it. */
    async clear(cwd: string, directory: string): Promise<void> {
        await this.run(await this.topLevel(cwd), ['clean', '-ffdxq', '--', `${directory}/`]);
    }

    /**
     * The blob of `file`, when it is a file and not a link, nor under one: what one points to is not of this repository. Taken
     * through an index, by the tenant's git: it refuses links in a path, and applies the filters that wrote the file there.
     */
    protected plainBlob(top: string, file: string): Promise<string | undefined> {
        return this.withIndex(top, async env => {
            const added = await this.run(top, ['update-index', '--add', '-z', '--stdin'], env, undefined, `${file}\0`);
            const listed = await this.run(top, ['ls-files', '-s', '-z'], env);
            return added.status === 0 && listed.status === 0 ? /^100(?:644|755) ([0-9a-f]+) /.exec(listed.stdout)?.[1] : undefined;
        });
    }

    /** The text of a blob, or `undefined` when it is gone, too large or not text. */
    protected async readText(cwd: string, object: string): Promise<string | undefined> {
        const size = await this.run(cwd, ['cat-file', '-s', object]);
        if (size.status !== 0 || !(Number(size.stdout.trim()) <= MAX_FILE_BYTES)) {
            return undefined;
        }
        const blob = await this.run(cwd, ['cat-file', 'blob', object]);
        return blob.status === 0 && !blob.stdout.includes('\0') ? blob.stdout : undefined;
    }

    protected async topLevel(cwd: string): Promise<string> {
        return (await this.expect(cwd, ['rev-parse', '--show-toplevel'])).trim();
    }

    protected async withIndex<T>(cwd: string, job: (env: NodeJS.ProcessEnv) => Promise<T>): Promise<T> {
        const index = await this.scratchIndexPath(cwd);
        try {
            return await job({ ...process.env, GIT_INDEX_FILE: index });
        } finally {
            this.removeQuietly(index);
        }
    }

    protected async expect(cwd: string, args: string[], env?: NodeJS.ProcessEnv, input?: string): Promise<string> {
        const result = await this.run(cwd, args, env, undefined, input);
        if (result.status !== 0) {
            throw new Error(`git ${args[0]} failed: ${(result.stderr || result.stdout).trim().slice(0, 300)}`);
        }
        return result.stdout;
    }
}
