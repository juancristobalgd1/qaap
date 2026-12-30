// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { QaapGitChangedFile } from '@theia/qaap-shared-core/lib/common/qaap-git-review';
import {
    MAX_AUTO_EXPANDED_FILES,
    MAX_AUTO_EXPANDED_LINES,
    reconcileExpandedReviewFiles,
    selectFileAfterRefresh,
    selectFilesWithinExpansionBudget,
} from './qaap-diff-review-select';

function file(path: string, adds = 1, dels = 0): QaapGitChangedFile {
    return { path, status: 'M', adds, dels, staged: false };
}

describe('qaap-diff-review-widget — selectFileAfterRefresh', () => {

    it('returns the selected file when it is still present (diff must reload)', () => {
        const files = [file('src/a.ts'), file('src/b.ts')];
        const next = selectFileAfterRefresh(files, 'src/a.ts');
        expect(next).to.equal('src/a.ts');
    });

    it('returns the selected file even when adds/dels changed (stale-diff regression)', () => {
        const files = [file('src/a.ts', 5, 2), file('src/b.ts')];
        const next = selectFileAfterRefresh(files, 'src/a.ts');
        expect(next).to.equal('src/a.ts');
    });

    it('falls back to the first file when the selected file disappeared', () => {
        const files = [file('src/b.ts'), file('src/c.ts')];
        const next = selectFileAfterRefresh(files, 'src/a.ts');
        expect(next).to.equal('src/b.ts');
    });

    it('returns undefined when the changes list is empty', () => {
        expect(selectFileAfterRefresh([], 'src/a.ts')).to.equal(undefined);
    });

    it('returns the first file when no file was previously selected', () => {
        const files = [file('src/a.ts'), file('src/b.ts')];
        const next = selectFileAfterRefresh(files, undefined);
        expect(next).to.equal('src/a.ts');
    });
});

describe('qaap-diff-review-widget — reconcileExpandedReviewFiles', () => {
    it('expands only the first file on initial load', () => {
        const expanded = new Set<string>();
        reconcileExpandedReviewFiles(expanded, [file('src/a.ts'), file('src/b.ts'), file('src/c.ts')]);
        expect([...expanded]).to.deep.equal(['src/a.ts']);
    });

    it('preserves explicit expansions while pruning files that disappeared', () => {
        const expanded = new Set(['removed.ts', 'src/b.ts', 'src/c.ts']);
        reconcileExpandedReviewFiles(expanded, [file('src/a.ts'), file('src/b.ts'), file('src/c.ts')]);
        expect([...expanded]).to.deep.equal(['src/b.ts', 'src/c.ts']);
    });

    it('does not reopen a file after the user collapsed them all', () => {
        const expanded = new Set<string>();
        reconcileExpandedReviewFiles(expanded, [file('src/a.ts'), file('src/b.ts')], false);
        expect([...expanded]).to.deep.equal([]);
    });
});

describe('qaap-diff-review-widget — selectFilesWithinExpansionBudget', () => {
    it('selects all files in a small diff', () => {
        const files = [file('src/a.ts', 10, 10), file('src/b.ts', 15, 5), file('src/c.ts', 20, 0)];
        expect(selectFilesWithinExpansionBudget(files)).to.deep.equal(['src/a.ts', 'src/b.ts', 'src/c.ts']);
    });

    it('caps a 200x100L diff at the cumulative line budget', () => {
        const files = Array.from({ length: 200 }, (_, i) => file(`src/f-${i}.ts`, 100, 0));
        const selected = selectFilesWithinExpansionBudget(files);
        expect(selected).to.have.length(Math.floor(MAX_AUTO_EXPANDED_LINES / 100));
        expect(selected.length).to.be.at.most(MAX_AUTO_EXPANDED_FILES);
        expect(selected[0]).to.equal('src/f-0.ts');
    });

    it('caps a 20x400L diff at the first file when the second exceeds the line budget', () => {
        const files = Array.from({ length: 20 }, (_, i) => file(`src/f-${i}.ts`, 400, 0));
        expect(selectFilesWithinExpansionBudget(files)).to.deep.equal(['src/f-0.ts']);
    });

    it('caps many tiny files at MAX_AUTO_EXPANDED_FILES', () => {
        const files = Array.from({ length: 25 }, (_, i) => file(`src/f-${i}.ts`, 1, 0));
        expect(selectFilesWithinExpansionBudget(files)).to.have.length(MAX_AUTO_EXPANDED_FILES);
    });

    it('always includes the first file even when it alone exceeds the line budget', () => {
        const files = [file('src/huge.ts', 2000, 500), file('src/small.ts', 5, 0)];
        expect(selectFilesWithinExpansionBudget(files)).to.deep.equal(['src/huge.ts']);
    });

    it('returns an empty list when there are no files', () => {
        expect(selectFilesWithinExpansionBudget([])).to.deep.equal([]);
    });
});
