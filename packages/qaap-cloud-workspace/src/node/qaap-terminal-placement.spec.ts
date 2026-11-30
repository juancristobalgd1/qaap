// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { takeQaapTerminalPlacement } from './qaap-terminal-placement';

describe('takeQaapTerminalPlacement', () => {

    it('returns "tenant" for the exact value and removes the variable from the env', () => {
        const env: NodeJS.ProcessEnv = { PATH: '/usr/bin', QAAP_TERMINAL_PLACEMENT: 'tenant' };
        expect(takeQaapTerminalPlacement(env)).to.equal('tenant');
        expect(env).to.deep.equal({ PATH: '/usr/bin' });
        expect(Object.prototype.hasOwnProperty.call(env, 'QAAP_TERMINAL_PLACEMENT')).to.equal(false);
    });

    it('ignores other values but still removes the variable', () => {
        for (const value of ['Tenant', 'TENANT', ' tenant', 'tenant ', 'sandbox', '', 'true']) {
            const env: NodeJS.ProcessEnv = { QAAP_TERMINAL_PLACEMENT: value };
            expect(takeQaapTerminalPlacement(env), `value ${JSON.stringify(value)}`).to.equal(undefined);
            expect(Object.prototype.hasOwnProperty.call(env, 'QAAP_TERMINAL_PLACEMENT')).to.equal(false);
        }
    });

    it('returns undefined and leaves the env untouched when the variable is absent', () => {
        const env: NodeJS.ProcessEnv = { PATH: '/usr/bin' };
        expect(takeQaapTerminalPlacement(env)).to.equal(undefined);
        expect(env).to.deep.equal({ PATH: '/usr/bin' });
    });

    it('accepts an undefined env', () => {
        expect(takeQaapTerminalPlacement(undefined)).to.equal(undefined);
    });
});
