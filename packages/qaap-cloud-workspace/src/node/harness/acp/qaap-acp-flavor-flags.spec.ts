// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    isQaapAcpFlavorEnabled,
    normalizeQaapAcpFlagValue,
    QAAP_ACP_FLAVOR_DEFAULT_ON,
    QAAP_ACP_FLAVOR_FLAGS,
} from './qaap-acp-flavor-flags';

describe('qaap-acp-flavor-flags', () => {

    it('names one kill switch per flavor and defaults Copilot, Grok and Antigravity on, OpenCode off', () => {
        expect(QAAP_ACP_FLAVOR_FLAGS).to.deep.equal({
            opencode: 'QAAP_HARNESS_ACP_OPENCODE',
            copilot: 'QAAP_HARNESS_ACP_COPILOT',
            grok: 'QAAP_HARNESS_ACP_GROK',
            antigravity: 'QAAP_HARNESS_ACP_ANTIGRAVITY',
        });
        expect(QAAP_ACP_FLAVOR_DEFAULT_ON).to.deep.equal({ opencode: false, copilot: true, grok: true, antigravity: true });
    });

    it('normalizes the on and off words case-insensitively and ignores unset or unknown values', () => {
        for (const value of ['1', ' 1 ', 'true', 'TRUE', 'on', 'Yes']) {
            expect(normalizeQaapAcpFlagValue(value), value).to.equal('1');
        }
        for (const value of ['0', ' 0', 'false', 'False', 'OFF', 'no', 'NO ']) {
            expect(normalizeQaapAcpFlagValue(value), value).to.equal('0');
        }
        for (const value of [undefined, '', '   ', 'maybe', '2', '1\nNODE_OPTIONS=--inspect']) {
            expect(normalizeQaapAcpFlagValue(value), String(value)).to.equal(undefined);
        }
    });

    it('turns Copilot, Grok and Antigravity on when unset, and off with the kill switch 0', () => {
        for (const flavor of ['copilot', 'grok', 'antigravity'] as const) {
            expect(isQaapAcpFlavorEnabled(flavor, {}), `${flavor} unset`).to.equal(true);
            expect(isQaapAcpFlavorEnabled(flavor, { [QAAP_ACP_FLAVOR_FLAGS[flavor]]: '0' }), `${flavor} 0`).to.equal(false);
            expect(isQaapAcpFlavorEnabled(flavor, { [QAAP_ACP_FLAVOR_FLAGS[flavor]]: 'off' }), `${flavor} off`).to.equal(false);
            expect(isQaapAcpFlavorEnabled(flavor, { [QAAP_ACP_FLAVOR_FLAGS[flavor]]: 'garbage' }), `${flavor} garbage`).to.equal(true);
        }
    });

    it('keeps OpenCode native when unset and on only with an on word', () => {
        expect(isQaapAcpFlavorEnabled('opencode', {})).to.equal(false);
        expect(isQaapAcpFlavorEnabled('opencode', { QAAP_HARNESS_ACP_OPENCODE: '1' })).to.equal(true);
        expect(isQaapAcpFlavorEnabled('opencode', { QAAP_HARNESS_ACP_OPENCODE: 'yes' })).to.equal(true);
        expect(isQaapAcpFlavorEnabled('opencode', { QAAP_HARNESS_ACP_OPENCODE: '0' })).to.equal(false);
        expect(isQaapAcpFlavorEnabled('opencode', { QAAP_HARNESS_ACP_OPENCODE: 'garbage' })).to.equal(false);
    });

    it('reads only its own flavor flag', () => {
        expect(isQaapAcpFlavorEnabled('copilot', { QAAP_HARNESS_ACP_GROK: '0', QAAP_HARNESS_ACP_OPENCODE: '1' })).to.equal(true);
        expect(isQaapAcpFlavorEnabled('opencode', { QAAP_HARNESS_ACP_COPILOT: '0', QAAP_HARNESS_ACP_GROK: '1' })).to.equal(false);
    });
});
