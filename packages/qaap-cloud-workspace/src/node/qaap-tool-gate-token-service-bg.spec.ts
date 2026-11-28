// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QaapToolGateTokenService } from './qaap-tool-gate-token-service';

describe('QaapToolGateTokenService bg scope', () => {
    it('issues a bg-only token that authenticates nothing else, and no other token authenticates bg', () => {
        const tokens = new QaapToolGateTokenService();
        const bg = tokens.issueAgentBg('t1', 'alice', '/repo');
        const gate = tokens.issue('t1', 'alice', '/repo');
        const git = tokens.issueAgentGit('t1', 'alice', '/repo');
        const mcp = tokens.issueAgentMcp('t1', 'alice', '/repo', ['delegate', 'preview'])!;

        expect(tokens.authorize(bg, 'bg')).to.deep.include({ ok: true });
        for (const scope of ['gate', 'delegate', 'preview', 'git'] as const) {
            expect(tokens.authorize(bg, scope)).to.deep.equal({ ok: false, reason: 'scope' });
        }
        expect(tokens.resolve(bg)).to.equal(undefined);
        for (const other of [gate, git, mcp.token]) {
            expect(tokens.authorize(other, 'bg')).to.deep.equal({ ok: false, reason: 'scope' });
        }
        expect(tokens.hasScope('t1', 'bg')).to.equal(true);
    });

    it('survives a gate token re-issue, is replaced by a new bg token, and is revoked with the task', () => {
        const tokens = new QaapToolGateTokenService();
        const first = tokens.issueAgentBg('t1', 'alice', '/repo');
        tokens.issue('t1', 'alice', '/repo');
        expect(tokens.authorize(first, 'bg').ok).to.equal(true);

        const second = tokens.issueAgentBg('t1', 'alice', '/repo');
        expect(tokens.authorize(first, 'bg')).to.deep.equal({ ok: false, reason: 'invalid' });
        expect(tokens.authorize(second, 'bg').ok).to.equal(true);

        tokens.revoke('t1');
        expect(tokens.authorize(second, 'bg')).to.deep.equal({ ok: false, reason: 'invalid' });
        expect(tokens.hasScope('t1', 'bg')).to.equal(false);
    });

    it('refuses a bg token presented to another tenant', () => {
        const tokens = new QaapToolGateTokenService();
        const bg = tokens.issueAgentBg('t1', 'alice', '/repo');
        expect(tokens.authorize(bg, 'bg', { expectedOwner: 'bob' })).to.deep.equal({ ok: false, reason: 'owner' });
        expect(tokens.authorize(bg, 'bg', { expectedOwner: 'Alice' }).ok).to.equal(true);
    });
});
