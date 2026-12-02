// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    QaapUserMcpConnectionState,
    QaapUserMcpServerView,
    QaapUserMcpStatus,
    QaapUserMcpStatusDetail,
} from './qaap-user-mcp-protocol';
import { QaapUserMcpView } from './qaap-user-mcp-view';

const view = (state: QaapUserMcpConnectionState, extra: Partial<QaapUserMcpStatus> = {}, oauth = true): QaapUserMcpServerView => ({
    server: {
        id: 'id', alias: 'fo', name: 'Fo', transport: 'http', target: 'https://mcp.api.wajo.ai/fo', headerNames: [], envNames: [],
        ...(oauth ? { oauth: { hasClientSecret: false } } : {}),
        policy: 'ask', attachMode: 'conversation', enabled: true, createdAt: 1, updatedAt: 1,
    },
    status: { id: 'id', state, updatedAt: 1, ...extra },
});

describe('QaapUserMcpView.present', () => {

    it('connected: tone ok, can disconnect and sign out, attachable', () => {
        const presentation = QaapUserMcpView.present(view('connected', { toolCount: 4 }));
        expect(presentation).to.deep.include({ label: 'Connected', tone: 'ok', attachable: true, detail: '4 tools' });
        expect(presentation.actions).to.deep.equal(['disconnect', 'sign-out', 'remove']);
    });

    it('needs sign-in: Connect is offered, the server is not attachable yet', () => {
        const presentation = QaapUserMcpView.present(view('needs-sign-in'));
        expect(presentation).to.deep.include({ label: 'Needs sign-in', tone: 'warning', attachable: false });
        expect(presentation.actions).to.include('connect');
    });

    it('error: shows the (clipped, control-free) reason and offers Connect again', () => {
        const presentation = QaapUserMcpView.present(view('error', { detail: `boom\u0000\n${'x'.repeat(400)}` }));
        expect(presentation.tone).to.equal('error');
        expect(presentation.detail!.length).to.be.at.most(200);
        expect(presentation.detail).to.not.match(/[\u0000-\u001f]/);
        expect(presentation.actions).to.include('connect');
    });

    it('strips direction-control characters from a server\'s error text (no visual spoofing)', () => {
        const presentation = QaapUserMcpView.present(view('error', { detail: 'ok \u202eevil\u202c \u2066x\u2069' }));
        expect(presentation.detail).to.not.match(/[\u202a-\u202e\u2066-\u2069]/);
    });

    it('an expired sign-in says so and offers Connect again', () => {
        const presentation = QaapUserMcpView.present(view('needs-sign-in', { detail: QaapUserMcpStatusDetail.SIGN_IN_EXPIRED }));
        expect(presentation.detail).to.equal('Sign-in expired — try again.');
        expect(presentation.actions).to.include('connect');
    });

    it('a sign-in that is waiting offers Connect (it hands out the page that is still valid) as well as Disconnect', () => {
        const presentation = QaapUserMcpView.present(view('connecting', { detail: QaapUserMcpStatusDetail.AWAITING_SIGN_IN }));
        expect(presentation.actions).to.deep.equal(['connect', 'disconnect', 'remove']);
        expect(QaapUserMcpView.present(view('connecting')).actions).to.deep.equal(['disconnect', 'remove']);
    });

    it('egress blocked: names the host and offers to allow it; says when the server asked for it', () => {
        const own = QaapUserMcpView.present(view('egress-blocked', { detail: QaapUserMcpStatusDetail.egressBlocked('mcp.api.wajo.ai'), blockedHost: 'mcp.api.wajo.ai' }));
        expect(own).to.deep.include({ label: 'Egress blocked', tone: 'error', blockedHost: 'mcp.api.wajo.ai', blockedHostAdvertised: false });
        expect(own.actions).to.include('allow-host');
        expect(own.detail).to.include('mcp.api.wajo.ai');

        const advertised = QaapUserMcpView.present(view('egress-blocked', { blockedHost: 'auth.other.example', blockedHostAdvertised: true }));
        expect(advertised.blockedHostAdvertised).to.equal(true);
    });

    it('egress blocked without a host offers nothing to allow', () => {
        expect(QaapUserMcpView.present(view('egress-blocked')).actions).to.not.include('allow-host');
    });

    it('needs attention (unreadable secrets): only Remove, with a plain explanation', () => {
        const presentation = QaapUserMcpView.present(view('needs-attention', { detail: QaapUserMcpStatusDetail.SECRETS_UNREADABLE }));
        expect(presentation.label).to.equal('Needs attention');
        expect(presentation.actions).to.deep.equal(['remove']);
        expect(presentation.detail).to.include('credentials');
        expect(presentation.attachable).to.equal(false);
    });

    it('local servers are explained for qaaq.dev', () => {
        expect(QaapUserMcpView.present(view('needs-attention', { detail: QaapUserMcpStatusDetail.LOCAL_UNSUPPORTED })).detail).to.include('not available on qaaq.dev');
    });

    it('offers Sign out only for servers that sign in with OAuth', () => {
        expect(QaapUserMcpView.present(view('connected', {}, false)).actions).to.not.include('sign-out');
    });

    it('disabled and disconnected', () => {
        expect(QaapUserMcpView.present(view('disabled'))).to.deep.include({ label: 'Off', attachable: false });
        expect(QaapUserMcpView.present(view('disconnected'))).to.deep.include({ label: 'Not connected', attachable: true });
    });

    it('hostOf returns the host of a URL for display, nothing for garbage', () => {
        expect(QaapUserMcpView.hostOf('https://mcp.api.wajo.ai/fo?x=1')).to.equal('mcp.api.wajo.ai');
        expect(QaapUserMcpView.hostOf('nope')).to.equal(undefined);
    });
});
