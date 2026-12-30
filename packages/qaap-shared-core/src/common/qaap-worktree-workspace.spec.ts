// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { isQaapTaskWorktreeCwd } from './qaap-worktree-workspace';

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
