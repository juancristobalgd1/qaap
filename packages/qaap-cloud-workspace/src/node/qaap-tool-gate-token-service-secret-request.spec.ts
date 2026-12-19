// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QaapToolGateTokenService } from './qaap-tool-gate-token-service';

describe('QaapToolGateTokenService secret-consume token with canRequest', () => {

    it('by default the CLI token holds only secret-consume, so it cannot park a request', () => {
        const tokens = new QaapToolGateTokenService();
        const consume = tokens.issueAgentSecretConsume('t1', 'alice', '/repo')!;
        expect(tokens.authorize(consume.token, 'secret-consume').ok).to.equal(true);
        const request = tokens.authorize(consume.token, 'secret');
        expect(request.ok).to.equal(false);
        expect((request as { reason: string }).reason).to.equal('scope');
    });

    it('with canRequest the same token also authorizes the secret scope, and still no other scope', () => {
        const tokens = new QaapToolGateTokenService();
        const both = tokens.issueAgentSecretConsume('t1', 'alice', '/repo', { canRequest: true })!;
        expect(tokens.authorize(both.token, 'secret').ok).to.equal(true);
        expect(tokens.authorize(both.token, 'secret-consume').ok).to.equal(true);
        expect(tokens.authorize(both.token, 'gate').ok).to.equal(false);
        expect(tokens.hasAgentSecretConsume('t1')).to.equal(true);
    });
});
