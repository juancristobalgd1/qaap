// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
import { expect } from 'chai';
import { isQaapTaskWorktreeCwd, readQaapWorktreeOrigin, rememberQaapWorktreeOrigin } from './qaap-worktree-workspace';

describe('isQaapTaskWorktreeCwd', () => {

    it('recognizes a task worktree under any root', () => {
        expect(isQaapTaskWorktreeCwd('/tmp/qaap-worktrees/alice/1a2b3c4d')).to.equal(true);
        expect(isQaapTaskWorktreeCwd('/Users/alice/.qaap/qaap-worktrees/_dev/1a2b3c4d/')).to.equal(true);
    });

    it('does not take a repository clone or the worktrees container for one', () => {
        expect(isQaapTaskWorktreeCwd('/workspace/repos/users/alice/acme/web')).to.equal(false);
        expect(isQaapTaskWorktreeCwd('/tmp/qaap-worktrees/alice')).to.equal(false);
        expect(isQaapTaskWorktreeCwd(undefined)).to.equal(false);
    });
});

describe('worktree origin', () => {

    let disableJSDOM: () => void;

    beforeEach(() => {
        disableJSDOM = enableJSDOM();
        window.sessionStorage.clear();
    });

    afterEach(() => disableJSDOM());

    it('finds the repository of a Windows worktree by its filesystem path and by its URI path', () => {
        rememberQaapWorktreeOrigin('C:\\Users\\a\\.qaap\\qaap-worktrees\\_dev\\abc', 'C:\\repos\\web');
        expect(readQaapWorktreeOrigin('/c:/Users/a/.qaap/qaap-worktrees/_dev/abc')).to.equal('C:\\repos\\web');
        expect(readQaapWorktreeOrigin('/C:/Users/a/.qaap/qaap-worktrees/_dev/abc/')).to.equal('C:\\repos\\web');
        expect(readQaapWorktreeOrigin('/c:/Users/a/.qaap/qaap-worktrees/_dev/other')).to.equal(undefined);
    });
});
