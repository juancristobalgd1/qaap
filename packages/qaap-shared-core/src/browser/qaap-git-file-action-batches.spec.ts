// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QAAP_GIT_FILE_ACTION_BATCH_BYTES, splitQaapGitFileActionBatches } from './qaap-git-file-action-batches';

const ROOT = '/workspace/repo';
/** The express.json default of the cloud workspace, which a request body must stay under. */
const BACKEND_JSON_LIMIT = 100 * 1024;

function longPaths(count: number, prefix: string): string[] {
    return Array.from({ length: count }, (_, index) => `packages/a-rather-long-folder-name/${'nested-segment/'.repeat(6)}${prefix}-${index}.ts`);
}

function bodyBytes(files: readonly string[], baseCommit?: string): number {
    return new TextEncoder().encode(JSON.stringify({ root: ROOT, files, ...(baseCommit ? { baseCommit } : {}) })).length;
}

describe('splitQaapGitFileActionBatches', () => {

    it('returns no batch for an empty list', () => {
        expect(splitQaapGitFileActionBatches({ root: ROOT, files: [] })).to.deep.equal([]);
    });

    it('keeps every body under the batch limit, and every path once and in order', () => {
        const files = longPaths(5000, 'file');
        const batches = splitQaapGitFileActionBatches({ root: ROOT, files, baseCommit: 'a'.repeat(40) });

        expect(batches.length).to.be.greaterThan(1);
        for (const batch of batches) {
            expect(bodyBytes(batch, 'a'.repeat(40))).to.be.at.most(QAAP_GIT_FILE_ACTION_BATCH_BYTES);
            expect(bodyBytes(batch, 'a'.repeat(40))).to.be.below(BACKEND_JSON_LIMIT);
        }
        expect(batches.flat()).to.deep.equal(files);
    });

    it('keeps both sides of a listed rename in one batch, wherever the split falls', () => {
        const before = longPaths(600, 'before');
        const after = longPaths(600, 'after');
        const files = [...before, 'renamed/new-name.ts', ...after, 'renamed/old-name.ts'];
        const renamedFrom = new Map([['renamed/new-name.ts', 'renamed/old-name.ts']]);

        const batches = splitQaapGitFileActionBatches({ root: ROOT, files, renamedFrom });

        expect(batches.length).to.be.greaterThan(1);
        const holding = batches.filter(batch => batch.includes('renamed/new-name.ts') || batch.includes('renamed/old-name.ts'));
        expect(holding).to.have.length(1);
        expect(holding[0]).to.include('renamed/new-name.ts');
        expect(holding[0]).to.include('renamed/old-name.ts');
        expect(batches.flat()).to.have.length(files.length);
    });

    it('does not pair a rename whose other side is not listed', () => {
        const files = ['renamed/new-name.ts'];
        const renamedFrom = new Map([['renamed/new-name.ts', 'renamed/old-name.ts']]);

        expect(splitQaapGitFileActionBatches({ root: ROOT, files, renamedFrom })).to.deep.equal([['renamed/new-name.ts']]);
    });

    it('sends a path larger than the limit on its own', () => {
        const huge = `${'x'.repeat(QAAP_GIT_FILE_ACTION_BATCH_BYTES + 10)}.ts`;
        const files = ['small.ts', huge, 'other.ts'];

        expect(splitQaapGitFileActionBatches({ root: ROOT, files })).to.deep.equal([['small.ts'], [huge], ['other.ts']]);
    });
});
