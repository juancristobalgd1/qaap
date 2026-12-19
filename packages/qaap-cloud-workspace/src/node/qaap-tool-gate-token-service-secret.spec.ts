// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QaapToolGateTokenService } from './qaap-tool-gate-token-service';

describe('QaapToolGateTokenService secret scopes', () => {

    it('grants the secret scope through the MCP token, and only there', () => {
        const tokens = new QaapToolGateTokenService();
        const mcp = tokens.issueAgentMcp('t1', 'alice', '/repo', ['secret'])!;
        expect(tokens.authorize(mcp.token, 'secret', { expectedOwner: 'alice' }).ok).to.equal(true);
        expect(tokens.authorize(mcp.token, 'secret-consume')).to.deep.equal({ ok: false, reason: 'scope' });
        expect(tokens.authorize(mcp.token, 'gate')).to.deep.equal({ ok: false, reason: 'scope' });
        expect(tokens.resolve(mcp.token)).to.equal(undefined);
    });

    it('keeps the secret scope when it is combined with other MCP scopes', () => {
        const tokens = new QaapToolGateTokenService();
        const mcp = tokens.issueAgentMcp('t1', 'alice', '/repo', ['preview', 'secret'])!;
        expect(tokens.authorize(mcp.token, 'secret').ok).to.equal(true);
        expect(tokens.authorize(mcp.token, 'preview').ok).to.equal(true);
    });

    it('is not limited by delegation depth, unlike the delegate scope', () => {
        const tokens = new QaapToolGateTokenService();
        expect(tokens.issueAgentMcp('t1', 'alice', '/repo', ['delegate'], 99)).to.equal(undefined);
        expect(tokens.issueAgentMcp('t1', 'alice', '/repo', ['secret'], 99)).to.not.equal(undefined);
    });

    it('issues a secret-consume-only token that authenticates nothing else', () => {
        const tokens = new QaapToolGateTokenService();
        const consume = tokens.issueAgentSecretConsume('t1', 'alice', '/repo')!;
        expect(consume.token).to.match(/^[0-9a-f]{64}$/);
        expect(tokens.authorize(consume.token, 'secret-consume', { expectedOwner: 'alice' }).ok).to.equal(true);
        expect(tokens.authorize(consume.token, 'secret')).to.deep.equal({ ok: false, reason: 'scope' });
        expect(tokens.authorize(consume.token, 'bg')).to.deep.equal({ ok: false, reason: 'scope' });
        expect(tokens.resolve(consume.token)).to.equal(undefined);
        expect(tokens.hasScope('t1', 'secret-consume')).to.equal(true);
    });

    it('refuses a secret-consume token presented to another tenant', () => {
        const tokens = new QaapToolGateTokenService();
        const consume = tokens.issueAgentSecretConsume('t1', 'alice', '/repo')!;
        expect(tokens.authorize(consume.token, 'secret-consume', { expectedOwner: 'bob' })).to.deep.equal({ ok: false, reason: 'owner' });
    });

    it('replaces the secret-consume token on re-issue, survives a gate token re-issue, and is revoked with the task', () => {
        const tokens = new QaapToolGateTokenService();
        const first = tokens.issueAgentSecretConsume('t1', 'alice', '/repo')!.token;
        tokens.issue('t1', 'alice', '/repo');
        expect(tokens.authorize(first, 'secret-consume').ok).to.equal(true);

        const second = tokens.issueAgentSecretConsume('t1', 'alice', '/repo')!.token;
        expect(tokens.authorize(first, 'secret-consume')).to.deep.equal({ ok: false, reason: 'invalid' });
        expect(tokens.authorize(second, 'secret-consume').ok).to.equal(true);

        tokens.revoke('t1');
        expect(tokens.authorize(second, 'secret-consume')).to.deep.equal({ ok: false, reason: 'invalid' });
        expect(tokens.hasScope('t1', 'secret-consume')).to.equal(false);
    });

    it('does not let the secret-consume token of one task authenticate another', () => {
        const tokens = new QaapToolGateTokenService();
        tokens.issueAgentSecretConsume('t1', 'alice', '/repo');
        tokens.issueAgentSecretConsume('t2', 'alice', '/repo');
        tokens.revoke('t2');
        expect(tokens.hasScope('t1', 'secret-consume')).to.equal(true);
        expect(tokens.hasScope('t2', 'secret-consume')).to.equal(false);
    });

    it('reports a live secret-consume token for its task only, and none once revoked', () => {
        const tokens = new QaapToolGateTokenService();
        expect(tokens.hasAgentSecretConsume('t1')).to.equal(false);
        tokens.issueAgentSecretConsume('t1', 'alice', '/repo');
        expect(tokens.hasAgentSecretConsume('t1')).to.equal(true);
        expect(tokens.hasAgentSecretConsume('t2')).to.equal(false);
        // An MCP token alone is not a consume token.
        tokens.issueAgentMcp('t2', 'alice', '/repo', ['secret']);
        expect(tokens.hasAgentSecretConsume('t2')).to.equal(false);
        tokens.revoke('t1');
        expect(tokens.hasAgentSecretConsume('t1')).to.equal(false);
    });
});
