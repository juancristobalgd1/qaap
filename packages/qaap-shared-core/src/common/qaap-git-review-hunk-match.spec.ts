// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { findGitHunkIndexByChanges, gitHunkChangeLines, gitHunkPatchLines } from './qaap-git-review';

describe('qaap-git-review hunk matching by content', () => {
    const diff = [
        'diff --git a/f.txt b/f.txt',
        '--- a/f.txt',
        '+++ b/f.txt',
        '@@ -1,3 +1,4 @@',
        ' line1',
        '+TOP',
        ' line2',
        '@@ -10,3 +11,4 @@',
        ' line10',
        '-old',
        '+BOTTOM',
        ' line12',
        '',
    ].join('\n');

    it('finds the hunk whose +/- lines match, whatever its header numbers', () => {
        expect(findGitHunkIndexByChanges(diff, ['+TOP'])).to.equal(0);
        expect(findGitHunkIndexByChanges(diff, ['-old', '+BOTTOM'])).to.equal(1);
    });

    it('answers -1 when no hunk matches exactly (or nothing was asked)', () => {
        expect(findGitHunkIndexByChanges(diff, ['+BOTTOM'])).to.equal(-1);
        expect(findGitHunkIndexByChanges(diff, [])).to.equal(-1);
        expect(findGitHunkIndexByChanges('', ['+TOP'])).to.equal(-1);
    });

    it('disambiguates hunks with identical changes by their context, and refuses when still ambiguous', () => {
        const twin = ['--- a/f', '+++ b/f', '@@ -1,2 +1,3 @@', ' a', '+X', ' b', '@@ -9,2 +10,3 @@', ' y', '+X', ' z', ''].join('\n');
        expect(findGitHunkIndexByChanges(twin, ['+X'])).to.equal(-1);
        expect(findGitHunkIndexByChanges(twin, ['+X'], [' y', '+X', ' z'])).to.equal(1);
        expect(findGitHunkIndexByChanges(twin, ['+X'], [' q', '+X', ' r'])).to.equal(-1);
    });

    it('keeps +++ / --- content lines inside a hunk', () => {
        const triple = ['--- a/f', '+++ b/f', '@@ -1,2 +1,2 @@', ' a', '----', '+++i;', ''].join('\n');
        expect(findGitHunkIndexByChanges(triple, ['----', '+++i;'])).to.equal(0);
        expect(gitHunkPatchLines({ lines: [{ type: 'ctx', text: 'a' }, { type: 'add', text: '++i;' }] })).to.deep.equal([' a', '+++i;']);
    });

    it('lists a hunk\'s changed lines with their +/- prefix, context left out', () => {
        expect(gitHunkChangeLines({
            lines: [{ type: 'ctx', text: 'a' }, { type: 'del', text: 'old' }, { type: 'add', text: 'new' }],
        })).to.deep.equal(['-old', '+new']);
    });
});
