// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { Emitter } from '@theia/core/lib/common/event';
import URI from '@theia/core/lib/common/uri';
import { FileChangesEvent, FileChangeType } from '@theia/filesystem/lib/common/files';
import { Disposable } from '@theia/core/lib/common/disposable';
import { parseReviewGitDirFile, watchReviewRootFileChanges } from './qaap-diff-review-file-watch';

describe('qaap-diff-review — watchReviewRootFileChanges', () => {

    const fire = (emitter: Emitter<FileChangesEvent>, ...uris: string[]): void => {
        emitter.fire(new FileChangesEvent(uris.map(uri => ({ resource: new URI(uri), type: FileChangeType.UPDATED }))));
    };

    it('triggers for changes under the reviewed root only, and stops once disposed', () => {
        const emitter = new Emitter<FileChangesEvent>();
        let calls = 0;
        const watch = watchReviewRootFileChanges({ onDidFilesChange: emitter.event }, 'file:///work/repo', () => { calls++; });
        fire(emitter, 'file:///work/other/a.ts');
        expect(calls).to.equal(0);
        fire(emitter, 'file:///work/other/a.ts', 'file:///work/repo/src/a.ts');
        expect(calls).to.equal(1);
        watch.dispose();
        fire(emitter, 'file:///work/repo/src/a.ts');
        expect(calls).to.equal(1);
    });

    it('is inert without a root', () => {
        const emitter = new Emitter<FileChangesEvent>();
        let calls = 0;
        watchReviewRootFileChanges({ onDidFilesChange: emitter.event }, undefined, () => { calls++; });
        fire(emitter, 'file:///work/repo/src/a.ts');
        expect(calls).to.equal(0);
    });

    const countCalls = (root: string): { count: () => number; fire: (type: FileChangeType, ...uris: string[]) => void } => {
        const emitter = new Emitter<FileChangesEvent>();
        let calls = 0;
        watchReviewRootFileChanges({ onDidFilesChange: emitter.event }, root, () => { calls++; });
        return {
            count: () => calls,
            fire: (type, ...uris) => emitter.fire(new FileChangesEvent(uris.map(uri => ({ resource: new URI(uri), type })))),
        };
    };

    it('ignores what reading the changes writes inside .git (the reload loop)', () => {
        const watch = countCalls('file:///work/repo');
        const noise = [
            'index.lock', 'HEAD.lock', 'packed-refs.lock', 'refs/heads/main.lock', 'qaap-ckpt-1.index', 'qaap-ckpt-1.index.lock',
            'objects/ab/cdef', 'logs/HEAD', 'FETCH_HEAD', 'COMMIT_EDITMSG', 'gc.pid', 'worktrees/task/index', 'modules/lib/index.lock',
        ];
        for (const file of noise) {
            watch.fire(FileChangeType.ADDED, `file:///work/repo/.git/${file}`);
        }
        watch.fire(FileChangeType.UPDATED, 'file:///work/repo/.git');
        expect(watch.count()).to.equal(0);
    });

    it('refreshes on the git state a stage, commit, checkout, merge or fetch writes', () => {
        const state = [
            'index', 'HEAD', 'packed-refs', 'config', 'info/exclude', 'MERGE_HEAD', 'REBASE_HEAD', 'rebase-merge/done',
            'refs/heads/main', 'refs/remotes/origin/main', 'refs/stash', 'modules/lib/HEAD', 'modules/lib/refs/heads/main',
        ];
        for (const file of state) {
            const watch = countCalls('file:///work/repo');
            watch.fire(FileChangeType.UPDATED, `file:///work/repo/.git/${file}`);
            expect(watch.count(), file).to.equal(1);
        }
        const init = countCalls('file:///work/repo');
        init.fire(FileChangeType.ADDED, 'file:///work/repo/.git');
        expect(init.count()).to.equal(1);
        const ignoreRules = countCalls('file:///work/repo');
        ignoreRules.fire(FileChangeType.UPDATED, 'file:///work/repo/.gitignore');
        expect(ignoreRules.count()).to.equal(1);
    });

    it('watches the git directory of a linked worktree, which lives outside the root', async () => {
        const emitter = new Emitter<FileChangesEvent>();
        const watched: string[] = [];
        let disposed = 0;
        let calls = 0;
        const watch = watchReviewRootFileChanges({
            onDidFilesChange: emitter.event,
            read: async () => ({ value: 'gitdir: /work/repo/.git/worktrees/task\n' }),
            watch: (resource, options) => {
                watched.push(`${resource.path.toString()} ${options?.recursive}`);
                return Disposable.create(() => { disposed++; });
            },
        }, 'file:///work/trees/task', () => { calls++; });
        await new Promise(resolve => setTimeout(resolve));
        expect(watched).to.deep.equal([
            '/work/repo/.git/worktrees/task false', '/work/repo/.git false', '/work/repo/.git/refs true',
        ]);
        for (const file of ['worktrees/task/index', 'worktrees/task/HEAD', 'refs/heads/task', 'packed-refs']) {
            fire(emitter, `file:///work/repo/.git/${file}`);
        }
        expect(calls).to.equal(4);
        // The main checkout's index and HEAD, another worktree's, and lock files are not this review's.
        for (const file of ['index', 'HEAD', 'worktrees/other/index', 'worktrees/task/index.lock', 'worktrees/task/logs/HEAD']) {
            fire(emitter, `file:///work/repo/.git/${file}`);
        }
        expect(calls).to.equal(4);
        watch.dispose();
        expect(disposed).to.equal(3);
    });

    it('follows only git directory layouts that git creates', () => {
        const root = new URI('file:///work/repo/sub');
        const parse = (content: string): string | undefined => parseReviewGitDirFile(root, content)?.gitDir.path.toString();
        expect(parse('gitdir: ../.git/modules/sub')).to.equal('/work/repo/.git/modules/sub');
        expect(parse('gitdir: /srv/bare.git/worktrees/x')).to.equal('/srv/bare.git/worktrees/x');
        expect(parse('gitdir: C:/code/repo/.git/worktrees/x')).to.equal('/c:/code/repo/.git/worktrees/x');
        expect(parse('gitdir: /')).to.equal(undefined);
        expect(parse('gitdir: /home/user')).to.equal(undefined);
        expect(parse('gitdir: /home/worktrees/x')).to.equal(undefined);
        expect(parse('gitdir: ../.git/worktrees/../../..')).to.equal(undefined);
        expect(parse('not a pointer')).to.equal(undefined);
    });
});
