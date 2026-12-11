// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    canSubmitAddMarketplace,
    checkAddMarketplaceSource,
    firstDroppedLine,
} from './qaap-plugins-add-marketplace-logic';

describe('Add marketplace logic', () => {

    describe('canSubmitAddMarketplace', () => {
        it('needs a non-empty source and the risk box ticked', () => {
            expect(canSubmitAddMarketplace({ source: 'acme/tools', acknowledged: true, busy: false })).to.equal(true);
            expect(canSubmitAddMarketplace({ source: 'acme/tools', acknowledged: false, busy: false })).to.equal(false);
            expect(canSubmitAddMarketplace({ source: '', acknowledged: true, busy: false })).to.equal(false);
            expect(canSubmitAddMarketplace({ source: '   ', acknowledged: true, busy: false })).to.equal(false);
        });

        it('is disabled while a request is in flight', () => {
            expect(canSubmitAddMarketplace({ source: 'acme/tools', acknowledged: true, busy: true })).to.equal(false);
        });
    });

    describe('checkAddMarketplaceSource', () => {
        it('accepts GitHub sources on any backend', () => {
            expect(checkAddMarketplaceSource('https://github.com/acme/tools.git#v2', false)).to.deep.equal({ ok: true, kind: 'github' });
        });

        it('shows the GitHub-only message for other hosts', () => {
            const check = checkAddMarketplaceSource('https://gitlab.com/acme/tools', true);
            expect(check).to.deep.include({ ok: false, message: 'Only GitHub repositories are supported for now.' });
        });

        it('accepts a local directory only where local sources are allowed', () => {
            expect(checkAddMarketplaceSource('/Users/me/plugins', true)).to.deep.equal({ ok: true, kind: 'directory' });
            const hosted = checkAddMarketplaceSource('/Users/me/plugins', false);
            expect(hosted.ok).to.equal(false);
        });

        it('explains a relative path and a bare word', () => {
            expect(checkAddMarketplaceSource('./plugins', true)).to.deep.include({ ok: false });
            expect(checkAddMarketplaceSource('justaword', true)).to.deep.include({ ok: false });
        });
    });

    describe('firstDroppedLine', () => {
        it('takes the first non-comment line of a uri list or text', () => {
            expect(firstDroppedLine('  https://github.com/acme/tools \r\nhttps://other')).to.equal('https://github.com/acme/tools');
            expect(firstDroppedLine('# comment\n/Users/me/plugins')).to.equal('/Users/me/plugins');
            expect(firstDroppedLine('\n  \n')).to.equal(undefined);
        });
    });
});
