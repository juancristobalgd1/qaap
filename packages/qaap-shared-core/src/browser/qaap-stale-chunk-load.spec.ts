// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { isQaapStaleChunkLoadError, shouldOfferQaapReloadAfterChunkFailure } from './qaap-stale-chunk-load';

describe('stale chunk after a deploy', () => {

    it('recognizes a lazy chunk that failed to load, in every browser', () => {
        expect(isQaapStaleChunkLoadError(new TypeError('Failed to fetch dynamically imported module: https://qaaq.dev/chunk-AB12.js'))).to.equal(true);
        expect(isQaapStaleChunkLoadError(new TypeError('Importing a module script failed.'))).to.equal(true);
        expect(isQaapStaleChunkLoadError(new TypeError('error loading dynamically imported module: https://qaaq.dev/chunk-AB12.js'))).to.equal(true);
        expect(isQaapStaleChunkLoadError({ name: 'ChunkLoadError', message: 'Loading chunk 42 failed.' })).to.equal(true);
        expect(isQaapStaleChunkLoadError('Loading CSS chunk vendors failed')).to.equal(true);
    });

    it('ignores every other error', () => {
        expect(isQaapStaleChunkLoadError(new Error('Network request failed'))).to.equal(false);
        expect(isQaapStaleChunkLoadError(new TypeError('Cannot read properties of undefined'))).to.equal(false);
        expect(isQaapStaleChunkLoadError(undefined)).to.equal(false);
        expect(isQaapStaleChunkLoadError({})).to.equal(false);
    });

    it('offers the reload only for a new serving build, once per build', () => {
        expect(shouldOfferQaapReloadAfterChunkFailure('aaa111', 'bbb222', undefined)).to.equal(true);
        expect(shouldOfferQaapReloadAfterChunkFailure('aaa111', 'bbb222', 'bbb222')).to.equal(false, 'already offered for this build');
        expect(shouldOfferQaapReloadAfterChunkFailure('aaa111', 'ccc333', 'bbb222')).to.equal(true, 'a newer deploy offers again');
        expect(shouldOfferQaapReloadAfterChunkFailure('aaa111', 'aaa111', undefined)).to.equal(false, 'same build: a network blip, not a new version');
        expect(shouldOfferQaapReloadAfterChunkFailure('aaa111', undefined, undefined)).to.equal(false, 'config unreachable');
        expect(shouldOfferQaapReloadAfterChunkFailure(undefined, 'bbb222', undefined)).to.equal(false, 'local dev has no build id');
    });
});
