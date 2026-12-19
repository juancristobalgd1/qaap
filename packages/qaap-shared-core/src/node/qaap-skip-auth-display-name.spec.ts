// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { resolveQaapSkipAuthDisplayName } from './qaap-skip-auth-display-name';

describe('qaap-skip-auth-display-name', () => {
    it('shows the OS account name on the desktop app', () => {
        expect(resolveQaapSkipAuthDisplayName(true, 'jc')).to.equal('jc');
    });

    it('trims the OS account name on the desktop app', () => {
        expect(resolveQaapSkipAuthDisplayName(true, '  jc  ')).to.equal('jc');
    });

    it('falls back to "You" on the desktop app when there is no usable OS name', () => {
        expect(resolveQaapSkipAuthDisplayName(true, undefined)).to.equal('You');
        expect(resolveQaapSkipAuthDisplayName(true, '')).to.equal('You');
        expect(resolveQaapSkipAuthDisplayName(true, '   ')).to.equal('You');
    });

    it('keeps "Dev User" outside the desktop app whatever the OS name is', () => {
        expect(resolveQaapSkipAuthDisplayName(false, 'jc')).to.equal('Dev User');
        expect(resolveQaapSkipAuthDisplayName(false, undefined)).to.equal('Dev User');
    });
});
