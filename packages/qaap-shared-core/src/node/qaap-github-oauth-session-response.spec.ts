// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QaapGithubOauthEndpoint } from './qaap-github-oauth-endpoint';

interface SessionEndpoint {
    handleAuthSession(req: unknown, res: { json(body: unknown): void }): void;
}

describe('QaapGithubOauthEndpoint /auth/session response', () => {
    it('does not hand the numeric GitHub account id to the browser', () => {
        const user = { provider: 'github' as const, login: 'alice', name: 'Alice', avatarUrl: 'https://a/b.png', githubId: 321 };
        const endpoint = Object.create(QaapGithubOauthEndpoint.prototype) as QaapGithubOauthEndpoint;
        Object.assign(endpoint, {
            auth: { authenticate: () => ({ kind: 'authenticated', session: { accessToken: 'tok', user }, sessionId: 's1', userLogin: 'alice' }) },
        });
        let body: { signedIn?: boolean; user?: Record<string, unknown> } | undefined;
        (endpoint as unknown as SessionEndpoint).handleAuthSession({ headers: {} }, { json: value => { body = value as typeof body; } });
        expect(body?.signedIn).to.equal(true);
        expect(body?.user).to.deep.equal({ provider: 'github', login: 'alice', name: 'Alice', avatarUrl: 'https://a/b.png' });
        expect(user.githubId).to.equal(321); // the stored session object is untouched
        expect(JSON.stringify(body)).not.to.contain('tok');
    });
});
