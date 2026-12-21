// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    QAAP_AGENT_SIGN_IN_NOTICE_RECENT_USE_MS,
    QaapAgentSignInNoticeHost,
    QaapAgentSignInNoticeSource,
    QaapAgentSignInNotices,
} from './qaap-agent-signin-notice-source';

const NOW = 1_800_000_000_000;

function createHost(overrides: Partial<QaapAgentSignInNoticeHost> & { signedOut?: string[]; notInstalled?: string[] } = {}): QaapAgentSignInNoticeHost & { signedIn: string[] } {
    const signedIn: string[] = [];
    return {
        selectedAgentId: () => undefined,
        conversations: () => [],
        isDisconnected: id => (overrides.signedOut ?? []).includes(id),
        isNotInstalled: id => (overrides.notInstalled ?? []).includes(id),
        labelOf: id => id.toUpperCase(),
        signIn: id => { signedIn.push(id); },
        ...overrides,
        signedIn,
    };
}

describe('QaapAgentSignInNotices', () => {

    it('warns about the selected harness when it is signed out', () => {
        const host = createHost({ selectedAgentId: () => 'Codex', signedOut: ['codex'] });
        const notices = QaapAgentSignInNotices.resolve(host, NOW);
        expect(notices.map(notice => [notice.id, notice.severity])).to.deep.equal([['agent-signin:codex', 'warning']]);
        expect(notices[0].title).to.equal('CODEX is signed out');
        expect(notices[0].action?.label).to.equal('Sign in');
    });

    it('warns about a harness with a recent conversation, not about one used long ago', () => {
        const host = createHost({
            conversations: () => [
                { agentId: 'claude', updatedAt: NOW - 1000 },
                { agentId: 'gemini', updatedAt: NOW - QAAP_AGENT_SIGN_IN_NOTICE_RECENT_USE_MS - 1 },
            ],
            signedOut: ['claude', 'gemini'],
        });
        expect(QaapAgentSignInNotices.resolve(host, NOW).map(notice => notice.id)).to.deep.equal(['agent-signin:claude']);
    });

    it('never warns about a harness the user never used', () => {
        const host = createHost({ signedOut: ['claude', 'codex'] });
        expect(QaapAgentSignInNotices.resolve(host, NOW)).to.deep.equal([]);
    });

    it('does not warn about a harness that is not installed or that is signed in', () => {
        const host = createHost({
            selectedAgentId: () => 'codex',
            conversations: () => [{ agentId: 'claude', updatedAt: NOW }, { agentId: 'opencode', updatedAt: NOW }],
            signedOut: ['codex', 'opencode'],
            notInstalled: ['opencode'],
        });
        expect(QaapAgentSignInNotices.resolve(host, NOW).map(notice => notice.id)).to.deep.equal(['agent-signin:codex']);
    });

    it('lists one notice per signed-out harness, once, and "Sign in" opens the connect dialog of that harness', () => {
        const host = createHost({
            selectedAgentId: () => 'codex',
            conversations: () => [{ agentId: 'codex', updatedAt: NOW }, { agentId: 'claude', updatedAt: NOW }],
            signedOut: ['codex', 'claude'],
        });
        const notices = QaapAgentSignInNotices.resolve(host, NOW);
        expect(notices.map(notice => notice.id)).to.deep.equal(['agent-signin:claude', 'agent-signin:codex']);
        void notices[1].action!.run();
        expect(host.signedIn).to.deep.equal(['codex']);
    });
});

describe('QaapAgentSignInNoticeSource', () => {

    it('fires when the catalog starts or stops saying a used harness is signed out', () => {
        const signedOut = new Set<string>();
        const host = createHost({ selectedAgentId: () => 'codex', isDisconnected: id => signedOut.has(id) });
        const source = new QaapAgentSignInNoticeSource(host, undefined, () => NOW);
        let fired = 0;
        source.onDidChange(() => { fired++; });
        source.poll();
        expect(fired).to.equal(0);
        signedOut.add('codex');
        source.poll();
        expect(fired).to.equal(1);
        expect(source.getNotices()).to.have.length(1);
        source.poll();
        expect(fired).to.equal(1);
        signedOut.clear();
        source.poll();
        expect(fired).to.equal(2);
        expect(source.getNotices()).to.have.length(0);
        source.dispose();
    });
});
