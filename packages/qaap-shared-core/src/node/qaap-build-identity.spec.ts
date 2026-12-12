// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { resolveQaapBuildIdentity } from './qaap-build-identity';

describe('Qaap build identity', () => {
    it('prefers the image-baked commit over a conflicting runtime override', () => {
        expect(resolveQaapBuildIdentity('abcdef123456', '111111111111')).to.equal('abcdef123456');
    });

    it('supports runtime identity for development and older images', () => {
        expect(resolveQaapBuildIdentity(undefined, 'abcdef123456')).to.equal('abcdef123456');
    });

    it('rejects empty or non-commit identity values', () => {
        expect(resolveQaapBuildIdentity('wrong', 'also-wrong')).to.equal(undefined);
        expect(resolveQaapBuildIdentity(undefined, '  ')).to.equal(undefined);
    });
});
