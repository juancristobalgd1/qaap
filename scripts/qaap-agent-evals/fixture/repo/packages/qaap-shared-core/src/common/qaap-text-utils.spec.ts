// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { collapseWhitespace, getPlanLabel, pluralize } from './qaap-text-utils';

describe('qaap-text-utils', () => {

    it('labels plans', () => {
        expect(getPlanLabel('pro')).to.equal('Pro');
    });

    it('pluralizes', () => {
        expect(pluralize(2, 'turn')).to.equal('2 turns');
    });

    it('collapses whitespace', () => {
        expect(collapseWhitespace('  a \n b ')).to.equal('a b');
    });
});
