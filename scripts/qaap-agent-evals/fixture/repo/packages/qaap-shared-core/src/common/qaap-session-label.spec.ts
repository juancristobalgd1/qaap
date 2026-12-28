// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { formatSessionLabel } from './qaap-session-label';

describe('formatSessionLabel', () => {

    it('keeps short titles untouched', () => {
        expect(formatSessionLabel('  Fix login  ', 20)).to.equal('Fix login');
    });

    it('never returns more than maxLength characters', () => {
        const label = formatSessionLabel('Refactor the composer toolbar', 10);
        expect(label.length).to.be.at.most(10);
        expect(label.startsWith('Refactor')).to.equal(true);
    });
});
