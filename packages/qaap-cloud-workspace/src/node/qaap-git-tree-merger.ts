// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { QaapGitBufferRunResult, QaapGitRunResult } from './qaap-agent-conversation-store-git';

/** The store's hardened git runner (`QaapAgentConversationStore.mutatingGit`): tenant-wrapped, env and stdin aware. */
export type QaapGitTreeMergeRunner = (cwd: string, args: string[], env?: NodeJS.ProcessEnv, timeoutMs?: number, input?: string | Buffer) => Promise<QaapGitRunResult>;

/**
 * Like {@link QaapGitTreeMergeRunner} with stdout as the exact bytes git wrote (`QaapAgentConversationStore.mutatingGitBuffer`,
 * argument order adapted by the caller). A patch carries file content, which is not necessarily UTF-8.
 */
export type QaapGitTreeMergeBufferRunner = (cwd: string, args: string[], env?: NodeJS.ProcessEnv, timeoutMs?: number) => Promise<QaapGitBufferRunResult>;

/** The outcome of a three-way merge of trees: the merged tree, or the paths that could not be merged. */
export type QaapGitTreeMergeResult =
    | { readonly kind: 'merged'; readonly tree: string }
    | { readonly kind: 'conflict'; readonly conflicts: readonly string[] };

interface UnmergedEntry {
    readonly mode: string;
    readonly sha: string;
}

const OBJECT_ID = /^[0-9a-f]{40,64}$/;
const REGULAR_FILE_MODES = new Set(['100644', '100755']);

/**
 * Three-way merge of trees (`base`, `ours`, `theirs`) without touching the work tree or the real index.
 *
 * `git merge-tree --write-tree --merge-base=<base> <ours> <theirs>` does it in one call, but `--merge-base`
 * only exists since git 2.40 and Debian bookworm ships 2.39: there the call fails with
 * "unknown option --merge-base". Support is probed once (`merge-tree -h` lists `--[no-]merge-base`) and remembered;
 * older gits take the plumbing path: `read-tree -m --aggressive` into a throwaway index resolves everything
 * both sides did not touch, the files both sides edited are merged by applying the base→ours patch onto the
 * theirs blob with `apply --cached --3way` (the same xdiff three-way merge, no file ever written: the tenant's
 * git may run in another container or uid than the backend), and `write-tree` writes the result. Same tree
 * as merge-tree for changes without renames; a file one side renamed and the other edited is reported as a
 * conflict, where merge-ort follows the rename.
 */
export class QaapGitTreeMerger {

    /** Whether the git that runs here understands `merge-tree --merge-base`; undefined until probed. */
    protected mergeBaseSupport: boolean | undefined;

    constructor(protected readonly run: QaapGitTreeMergeRunner, protected readonly runBuffer: QaapGitTreeMergeBufferRunner) { }

    async merge(cwd: string, base: string, ours: string, theirs: string): Promise<QaapGitTreeMergeResult> {
        if (await this.supportsMergeBase(cwd)) {
            const native = await this.mergeNative(cwd, base, ours, theirs);
            if (native) {
                return native;
            }
        }
        return this.mergeWithIndex(cwd, base, ours, theirs);
    }

    /** `tree` with `files` as `source` has them (absent when it has not). Only a throwaway index is written. */
    async withFilesOf(cwd: string, tree: string, source: string, files: readonly string[]): Promise<string> {
        const indexFile = await this.scratchIndexPath(cwd);
        const env: NodeJS.ProcessEnv = { ...process.env, GIT_INDEX_FILE: indexFile };
        const git = async (args: string[], input?: string): Promise<string> => {
            const result = await this.run(cwd, args, env, undefined, input);
            if (result.status !== 0) {
                throw new Error(`git ${args.find(arg => !arg.startsWith('-')) ?? ''} failed: ${(result.stderr || result.stdout).trim().slice(0, 300)}`);
            }
            return result.stdout;
        };
        try {
            await git(['read-tree', tree]);
            const entries = (await git(['--literal-pathspecs', 'ls-tree', '-r', '-z', '--full-tree', source, '--', ...files])).split('\0')
                .map(entry => /^(\d+) \w+ ([0-9a-f]+)\t([\s\S]+)$/.exec(entry)).filter((entry): entry is RegExpExecArray => !!entry);
            await git(['update-index', '-z', '--index-info'], [
                ...files.map(file => `0 ${'0'.repeat(40)}\t${file}\0`),
                ...entries.map(entry => `${entry[1]} ${entry[2]}\t${entry[3]}\0`),
            ].join(''));
            return (await git(['write-tree'])).trim();
        } finally {
            this.removeQuietly(indexFile);
        }
    }

    /** True when `merge-tree` accepts `--merge-base` (git >= 2.40). The answer is probed once and cached. */
    protected async supportsMergeBase(cwd: string): Promise<boolean> {
        if (this.mergeBaseSupport === undefined) {
            const usage = await this.run(cwd, ['merge-tree', '-h']);
            // `-h` prints the usage and exits 129; a run that never started says nothing about the option.
            if (usage.status === null) {
                return false;
            }
            // git 2.40+ lists it as `--[no-]merge-base <commit>`; 2.38/2.39 have no such line.
            this.mergeBaseSupport = /merge-base/.test(`${usage.stdout}\n${usage.stderr}`);
        }
        return this.mergeBaseSupport;
    }

    /** `undefined` when this git turned out not to support `--merge-base` after all (the probe is then corrected). */
    protected async mergeNative(cwd: string, base: string, ours: string, theirs: string): Promise<QaapGitTreeMergeResult | undefined> {
        const merged = await this.run(cwd, ['merge-tree', '--write-tree', `--merge-base=${base}`, ours, theirs]);
        if (merged.status === 1) {
            return { kind: 'conflict', conflicts: this.parseConflicts(merged.stdout) };
        }
        const tree = merged.stdout.split('\n')[0]?.trim();
        if (merged.status === 0 && OBJECT_ID.test(tree ?? '')) {
            return { kind: 'merged', tree: tree! };
        }
        if (/unknown option|unrecognized argument/i.test(`${merged.stderr}\n${merged.stdout}`) && /merge-base/.test(`${merged.stderr}\n${merged.stdout}`)) {
            this.mergeBaseSupport = false;
            return undefined;
        }
        throw new Error(`git merge-tree failed: ${(merged.stderr || merged.stdout).trim().slice(0, 300)}`);
    }

    /**
     * The conflicting paths of a `merge-tree` run. The unmerged entries it lists after the tree id (`<mode> <oid> <stage>\t<path>`)
     * name them exactly; the `CONFLICT (...)` messages only when there are none, as their wording ends differently per
     * conflict kind and git version ("... left in tree.").
     */
    parseConflicts(stdout: string): string[] {
        const lines = stdout.split('\n').slice(1);
        const fromEntries = lines.map(line => /^\d+ [0-9a-f]+ \d\t(.+)$/.exec(line)?.[1]).filter((file): file is string => !!file);
        const files = fromEntries.length > 0
            ? fromEntries
            : lines.map(line => /^CONFLICT \([^)]*\): .* in (.+)$/.exec(line.trim())?.[1]).filter((file): file is string => !!file);
        return [...new Set(files)];
    }

    protected async mergeWithIndex(cwd: string, base: string, ours: string, theirs: string): Promise<QaapGitTreeMergeResult> {
        const indexFile = await this.scratchIndexPath(cwd);
        const env: NodeJS.ProcessEnv = { ...process.env, GIT_INDEX_FILE: indexFile };
        const git = async (args: string[], input?: string): Promise<string> => {
            const result = await this.run(cwd, args, env, undefined, input);
            if (result.status !== 0) {
                throw new Error(`git ${args.find(arg => !arg.startsWith('-')) ?? ''} failed: ${(result.stderr || result.stdout).trim().slice(0, 300)}`);
            }
            return result.stdout;
        };
        try {
            await git(['read-tree', '-m', '--aggressive', base, ours, theirs]);
            const unmerged = this.parseUnmerged(await git(['ls-files', '-u', '-z']));
            const conflicts: string[] = [];
            const resolved: string[] = [];
            for (const [file, stages] of unmerged) {
                const entry = await this.resolveEntry(cwd, file, stages, base, ours, indexFile);
                if (!entry) {
                    conflicts.push(file);
                    continue;
                }
                resolved.push(`${entry.mode} ${entry.sha}\t${file}\0`);
            }
            if (conflicts.length > 0) {
                return { kind: 'conflict', conflicts };
            }
            if (resolved.length > 0) {
                // `--index-info` at stage 0 replaces the unmerged stages of those paths.
                await git(['update-index', '-z', '--index-info'], resolved.join(''));
            }
            const tree = (await git(['write-tree'])).trim();
            if (!OBJECT_ID.test(tree)) {
                throw new Error(`git write-tree returned ${tree.slice(0, 80)}`);
            }
            return { kind: 'merged', tree };
        } finally {
            this.removeQuietly(indexFile);
            this.removeQuietly(`${indexFile}.content`);
        }
    }

    /** A throwaway index inside the git directory (a new file: the real index is never read or written). */
    protected async scratchIndexPath(cwd: string): Promise<string> {
        const top = await this.run(cwd, ['rev-parse', '--show-toplevel']);
        const topDir = top.stdout.trim();
        if (top.status !== 0 || !topDir) {
            throw new Error(`git rev-parse failed: ${top.stderr.trim().slice(0, 300)}`);
        }
        const relative = await this.run(topDir, ['rev-parse', '--git-path', `qaap-merge-${randomUUID()}.index`]);
        if (relative.status !== 0 || !relative.stdout.trim()) {
            throw new Error(`git rev-parse failed: ${relative.stderr.trim().slice(0, 300)}`);
        }
        return path.resolve(topDir, relative.stdout.trim());
    }

    /** `ls-files -u -z` as path → stages (1 base, 2 ours, 3 theirs). */
    protected parseUnmerged(output: string): Map<string, Map<number, UnmergedEntry>> {
        const files = new Map<string, Map<number, UnmergedEntry>>();
        for (const record of output.split('\0')) {
            const match = /^(\d+) ([0-9a-f]+) (\d)\t([\s\S]+)$/.exec(record);
            if (!match) {
                continue;
            }
            const stages = files.get(match[4]) ?? new Map<number, UnmergedEntry>();
            stages.set(Number(match[3]), { mode: match[1], sha: match[2] });
            files.set(match[4], stages);
        }
        return files;
    }

    /** What `merge-one-file` would do for a path both sides changed; `undefined` when it is a conflict. */
    protected async resolveEntry(cwd: string, file: string, stages: ReadonlyMap<number, UnmergedEntry>, base: string, ours: string,
        indexFile: string): Promise<UnmergedEntry | undefined> {
        const baseEntry = stages.get(1);
        const oursEntry = stages.get(2);
        const theirsEntry = stages.get(3);
        // Added on both sides with different content, or modified on one side and deleted on the other.
        if (!baseEntry || !oursEntry || !theirsEntry) {
            return undefined;
        }
        const mode = oursEntry.mode === theirsEntry.mode ? oursEntry.mode
            : oursEntry.mode === baseEntry.mode ? theirsEntry.mode
                : theirsEntry.mode === baseEntry.mode ? oursEntry.mode
                    : undefined;
        if (!mode) {
            return undefined;
        }
        if (oursEntry.sha === theirsEntry.sha || theirsEntry.sha === baseEntry.sha) {
            return { mode, sha: oursEntry.sha };
        }
        if (oursEntry.sha === baseEntry.sha) {
            return { mode, sha: theirsEntry.sha };
        }
        if (![oursEntry.mode, theirsEntry.mode, baseEntry.mode].every(entryMode => REGULAR_FILE_MODES.has(entryMode))) {
            return undefined; // symlinks and submodules have no content merge
        }
        const sha = await this.mergeContent(cwd, file, base, ours, baseEntry, theirsEntry, `${indexFile}.content`);
        return sha ? { mode, sha } : undefined;
    }

    /**
     * The blob of `file` with the base→ours change applied onto the theirs blob, or `undefined` on conflict.
     * `git apply --3way --cached` falls back to the three-way merge of the blobs the patch names when the
     * patch itself does not fit, and with `--cached` it only touches the (scratch) index.
     */
    protected async mergeContent(cwd: string, file: string, base: string, ours: string, baseEntry: UnmergedEntry, theirsEntry: UnmergedEntry,
        indexFile: string): Promise<string | undefined> {
        // Bytes, not a string: decoding a Latin-1 line as UTF-8 would put U+FFFD in the patch and `apply` would not fit it.
        const diff = await this.runBuffer(cwd, ['--literal-pathspecs', 'diff-tree', '-p', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--full-index', '--binary',
            '--src-prefix=a/', '--dst-prefix=b/', base, ours, '--', file]);
        if (diff.status !== 0 || diff.stdout.length === 0) {
            throw new Error(`git diff-tree failed: ${(diff.stderr || 'empty patch').trim().slice(0, 300)}`);
        }
        const env: NodeJS.ProcessEnv = { ...process.env, GIT_INDEX_FILE: indexFile };
        // The base mode, so the patch's "old mode" always matches; the merged mode is decided by the caller.
        const seeded = await this.run(cwd, ['update-index', '--add', '--cacheinfo', baseEntry.mode, theirsEntry.sha, file], env);
        if (seeded.status !== 0) {
            throw new Error(`git update-index failed: ${(seeded.stderr || seeded.stdout).trim().slice(0, 300)}`);
        }
        const applied = await this.run(cwd, ['apply', '--cached', '--3way', '--whitespace=nowarn'], env, undefined, diff.stdout);
        if (applied.status === null) {
            throw new Error(`git apply failed: ${applied.stderr.trim().slice(0, 300)}`);
        }
        if (applied.status !== 0) {
            return undefined;
        }
        const entry = await this.run(cwd, ['--literal-pathspecs', 'ls-files', '-s', '-z', '--', file], env);
        const match = /^\d+ ([0-9a-f]+) 0\t/.exec(entry.stdout);
        if (entry.status !== 0 || !match || !OBJECT_ID.test(match[1])) {
            return undefined;
        }
        return match[1];
    }

    protected removeQuietly(indexFile: string): void {
        for (const file of [indexFile, `${indexFile}.lock`]) {
            try {
                fs.rmSync(file, { force: true });
            } catch {
                // Tenant-owned and harmless if left behind: the name is unique.
            }
        }
    }
}
