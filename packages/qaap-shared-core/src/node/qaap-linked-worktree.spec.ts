// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { QaapLinkedWorktree } from './qaap-linked-worktree';

describe('QaapLinkedWorktree', () => {
    let root: string;
    let clone: string;

    beforeEach(() => {
        root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-linked-worktree-')));
        clone = path.join(root, 'acme', 'web');
        fs.mkdirSync(path.join(clone, '.git', 'worktrees', 'wt'), { recursive: true });
    });

    afterEach(() => {
        fs.rmSync(root, { recursive: true, force: true });
    });

    const posix = (value: string): string => value.split(path.sep).join('/');

    it('reads the source clone of a linked worktree from its .git file (absolute or relative gitdir)', async () => {
        const sibling = path.join(root, 'acme', 'QA-R4-pr');
        fs.mkdirSync(sibling, { recursive: true });
        fs.writeFileSync(path.join(sibling, '.git'), `gitdir: ${path.join(clone, '.git', 'worktrees', 'wt')}\n`);
        expect(QaapLinkedWorktree.readSourceSync(sibling)).to.equal(posix(clone));
        expect(await QaapLinkedWorktree.readSource(sibling)).to.equal(posix(clone));
        expect(QaapLinkedWorktree.gitEntryKindSync(sibling)).to.equal('file');

        const nested = path.join(root, 'acme', 'web.worktrees', 'wt');
        fs.mkdirSync(nested, { recursive: true });
        fs.writeFileSync(path.join(nested, '.git'), 'gitdir: ../../web/.git/worktrees/wt\n');
        expect(QaapLinkedWorktree.readSourceSync(nested)).to.equal(posix(clone));
    });

    it('answers undefined, never throws, for a clone, a missing folder or a .git file of another kind', async () => {
        expect(QaapLinkedWorktree.readSourceSync(clone)).to.equal(undefined);
        expect(QaapLinkedWorktree.gitEntryKindSync(clone)).to.equal('directory');
        expect(QaapLinkedWorktree.readSourceSync(path.join(root, 'missing'))).to.equal(undefined);
        expect(await QaapLinkedWorktree.readSource(path.join(root, 'missing'))).to.equal(undefined);
        expect(QaapLinkedWorktree.gitEntryKindSync(path.join(root, 'missing'))).to.equal(undefined);
        const submodule = path.join(root, 'sub');
        fs.mkdirSync(submodule);
        fs.writeFileSync(path.join(submodule, '.git'), `gitdir: ${path.join(clone, '.git', 'modules', 'sub')}\n`);
        expect(QaapLinkedWorktree.readSourceSync(submodule)).to.equal(undefined);
    });
});
