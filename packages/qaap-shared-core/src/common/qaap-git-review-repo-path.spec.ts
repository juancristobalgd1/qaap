// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { toGitReviewRepoRelativePath } from './qaap-git-review';

describe('toGitReviewRepoRelativePath', () => {
    const root = '/Users/me/.qaap/workspaces/users/_dev/qa-sandbox/notes-mobile';

    it('strips the repository root from an absolute tool path', () => {
        expect(toGitReviewRepoRelativePath(root, `${root}/server.js`)).to.equal('server.js');
        expect(toGitReviewRepoRelativePath(`${root}/`, `${root}/src/deep/a/b/c.ts`)).to.equal('src/deep/a/b/c.ts');
    });

    it('keeps a repo-relative path (minus a leading ./)', () => {
        expect(toGitReviewRepoRelativePath(root, 'src/f.ts')).to.equal('src/f.ts');
        expect(toGitReviewRepoRelativePath(root, './src/f.ts')).to.equal('src/f.ts');
    });

    it('rejects an absolute path outside the repository, including a sibling with the same prefix', () => {
        expect(toGitReviewRepoRelativePath(root, '/etc/passwd')).to.equal(undefined);
        expect(toGitReviewRepoRelativePath(root, `${root}-other/server.js`)).to.equal(undefined);
        expect(toGitReviewRepoRelativePath(root, root)).to.equal(undefined);
    });

    it('handles Windows paths case-insensitively with either separator', () => {
        expect(toGitReviewRepoRelativePath('C:\\Users\\me\\repo', 'c:\\users\\me\\repo\\src\\f.ts')).to.equal('src/f.ts');
        expect(toGitReviewRepoRelativePath('C:/Users/me/repo', 'D:/other/f.ts')).to.equal(undefined);
    });
});
