// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { parseQaapCoalesceWindowMs, QAAP_COALESCE_WINDOW_DEFAULT_MS } from './qaap-agent-conversation-store-constants';

describe('QAAP coalesce window', () => {

    it('defaults to 300 ms', () => {
        expect(QAAP_COALESCE_WINDOW_DEFAULT_MS).to.equal(300);
        expect(parseQaapCoalesceWindowMs(undefined)).to.equal(300);
    });

    it('falls back to the default for empty, negative or non-numeric overrides', () => {
        expect(parseQaapCoalesceWindowMs('')).to.equal(300);
        expect(parseQaapCoalesceWindowMs('   ')).to.equal(300);
        expect(parseQaapCoalesceWindowMs('-5')).to.equal(300);
        expect(parseQaapCoalesceWindowMs('soon')).to.equal(300);
    });

    it('honours the environment override, including zero to disable the window', () => {
        expect(parseQaapCoalesceWindowMs('150')).to.equal(150);
        expect(parseQaapCoalesceWindowMs(' 0 ')).to.equal(0);
    });
});
