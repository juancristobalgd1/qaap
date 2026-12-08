// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { Request, Response } from '@theia/core/shared/express';
import { QaapGithubOauthEndpoint } from './qaap-github-oauth-endpoint';

describe('GitHub sign-in return_to (desktop link page)', () => {
    const envKeys = ['QAAP_GITHUB_CLIENT_ID', 'QAAP_GITHUB_CLIENT_SECRET', 'QAAP_OAUTH_PUBLIC_URL'] as const;
    const saved: Partial<Record<typeof envKeys[number], string>> = {};

    before(() => {
        for (const key of envKeys) {
            saved[key] = process.env[key];
        }
        process.env.QAAP_GITHUB_CLIENT_ID = 'client';
        process.env.QAAP_GITHUB_CLIENT_SECRET = 'secret';
        process.env.QAAP_OAUTH_PUBLIC_URL = 'https://qaaq.test';
    });
    after(() => {
        for (const key of envKeys) {
            if (saved[key] === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = saved[key];
            }
        }
    });

    const start = (returnTo: string | undefined): { cookie?: string; redirect?: string } => {
        const endpoint = new QaapGithubOauthEndpoint();
        Object.assign(endpoint, { sessions: { createOAuthState: () => 'state-1' } });
        const result: { cookie?: string; redirect?: string } = {};
        const res = {
            setHeader: (name: string, value: string) => {
                if (name === 'Set-Cookie') {
                    result.cookie = value;
                }
            },
            redirect: (_status: number, target: string) => {
                result.redirect = target;
            },
        } as unknown as Response;
        endpoint['handleOAuthStart']({ query: returnTo === undefined ? {} : { return_to: returnTo }, headers: {} } as unknown as Request, res);
        return result;
    };

    it('remembers the link page in a short-lived cookie scoped to the OAuth paths', () => {
        const result = start('/qaap/handoff/link?code=BCDF-GHJK');
        expect(result.redirect).to.match(/^https:\/\/github\.com\/login\/oauth\/authorize\?/);
        expect(result.cookie).to.equal(`qaap_oauth_return=${encodeURIComponent('/qaap/handoff/link?code=BCDF-GHJK')}; Path=/qaap/oauth; HttpOnly; SameSite=Lax; Secure; Max-Age=600`);
    });

    it('ignores any other destination', () => {
        expect(start('https://evil.test/').cookie).to.equal(undefined);
        expect(start('//evil.test/qaap/handoff/link').cookie).to.equal(undefined);
        expect(start(undefined).cookie).to.equal(undefined);
    });

    it('re-validates the cookie on the way back', () => {
        const endpoint = new QaapGithubOauthEndpoint();
        const read = (cookie: string): string | undefined => endpoint['readOAuthReturnTo']({ headers: { cookie } } as unknown as Request);
        expect(read(`a=b; qaap_oauth_return=${encodeURIComponent('/qaap/handoff/link?code=bcdf-ghjk')}`)).to.equal('/qaap/handoff/link?code=BCDF-GHJK');
        expect(read(`qaap_oauth_return=${encodeURIComponent('https://evil.test')}`)).to.equal(undefined);
        expect(read('qaap_oauth_return=%E0%A4%A')).to.equal(undefined);
        expect(read('other=1')).to.equal(undefined);
    });
});
