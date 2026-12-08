// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { Request, Response } from '@theia/core/shared/express';
import { QaapGithubOauthEndpoint } from './qaap-github-oauth-endpoint';
import { QaapOAuthStateBinding } from './qaap-oauth-state-binding';

interface StartResult {
    cookies: string[];
    redirect?: string;
}

interface CallbackResult {
    cookies: string[];
    redirect?: string;
}

describe('GitHub sign-in: state bound to the browser, and return_to (desktop link page)', () => {
    const envKeys = ['QAAP_GITHUB_CLIENT_ID', 'QAAP_GITHUB_CLIENT_SECRET', 'QAAP_OAUTH_PUBLIC_URL'] as const;
    const saved: Partial<Record<typeof envKeys[number], string>> = {};
    let consumed: string[];
    let signedIn: number;
    let quietError: typeof console.error;
    let previousFetch: typeof fetch;

    before(() => {
        for (const key of envKeys) {
            saved[key] = process.env[key];
        }
        process.env.QAAP_GITHUB_CLIENT_ID = 'client';
        process.env.QAAP_GITHUB_CLIENT_SECRET = 'secret';
        process.env.QAAP_OAUTH_PUBLIC_URL = 'https://qaaq.test';
        quietError = console.error;
        console.error = () => undefined;
        previousFetch = globalThis.fetch;
        // The code exchange: GitHub's token endpoint answers a token (the user lookup is stubbed on the endpoint).
        globalThis.fetch = (async () => new Response(JSON.stringify({ access_token: 'gho_test' }), {
            status: 200, headers: { 'content-type': 'application/json' },
        })) as typeof fetch;
    });
    after(() => {
        globalThis.fetch = previousFetch;
        console.error = quietError;
        for (const key of envKeys) {
            if (saved[key] === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = saved[key];
            }
        }
    });

    const createEndpoint = (): QaapGithubOauthEndpoint => {
        consumed = [];
        signedIn = 0;
        const endpoint = new QaapGithubOauthEndpoint();
        Object.assign(endpoint, {
            sessions: {
                createOAuthState: () => 'state-1',
                consumeOAuthState: (state: string | undefined) => {
                    consumed.push(state ?? '');
                    return state === 'state-1' || state === 'state-2';
                },
            },
            auth: { logSecurityEvent: () => undefined },
        });
        // No GitHub user lookup in this spec: the session is what the callback does with it.
        Object.assign(endpoint, {
            createGithubSession: async () => {
                signedIn++;
                return 'session-1';
            },
        });
        return endpoint;
    };

    const start = (query: Record<string, string>, host = 'qaaq.test'): StartResult => {
        const result: StartResult = { cookies: [] };
        const res = {
            setHeader: (name: string, value: string | string[]) => {
                if (name === 'Set-Cookie') {
                    result.cookies = Array.isArray(value) ? value : [value];
                }
            },
            redirect: (_status: number, target: string) => {
                result.redirect = target;
            },
        } as unknown as Response;
        createEndpoint()['handleOAuthStart']({ query, headers: { host } } as unknown as Request, res);
        return result;
    };

    const callback = async (endpoint: QaapGithubOauthEndpoint, state: string, cookie?: string): Promise<CallbackResult> => {
        const result: CallbackResult = { cookies: [] };
        const res = {
            setHeader: (name: string, value: string) => {
                if (name === 'Set-Cookie') {
                    result.cookies.push(value);
                }
            },
            append: (name: string, value: string) => {
                if (name === 'Set-Cookie') {
                    result.cookies.push(value);
                }
            },
            redirect: (_status: number, target: string) => {
                result.redirect = target;
            },
        } as unknown as Response;
        await endpoint['handleOAuthCallback']({ query: { code: 'code-1', state }, headers: cookie ? { cookie } : {} } as unknown as Request, res);
        return result;
    };

    const bindingCookie = (state: string): string => QaapOAuthStateBinding.setCookie(state, true).split(';')[0];

    it('binds the state to the browser with a __Host- cookie holding its hash', () => {
        const result = start({});
        expect(result.redirect).to.match(/^https:\/\/github\.com\/login\/oauth\/authorize\?.*state=state-1/);
        const [binding] = result.cookies;
        expect(binding).to.match(/^__Host-qaap_oauth=[0-9a-f]{64}; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=900$/);
        expect(binding).to.not.contain('state-1');
    });

    it('uses a path-scoped cookie over plain http', () => {
        expect(QaapOAuthStateBinding.setCookie('s', false)).to.match(/^qaap_oauth_state=[0-9a-f]{64}; Path=\/qaap\/oauth; HttpOnly; SameSite=Lax; Max-Age=900$/);
    });

    it('accepts the callback from the browser that started it', async () => {
        const endpoint = createEndpoint();
        const result = await callback(endpoint, 'state-1', `other=1; ${bindingCookie('state-1')}`);
        expect(signedIn).to.equal(1);
        expect(result.redirect).to.contain('qaap_oauth=github');
        expect(result.cookies[0]).to.contain('qaap_sid=session-1');
        expect(result.cookies).to.include(QaapOAuthStateBinding.clearCookie(true));
    });

    it('rejects a callback without the binding cookie (login CSRF) and leaves the state alone', async () => {
        const endpoint = createEndpoint();
        const result = await callback(endpoint, 'state-1');
        expect(result.redirect).to.contain('qaap_oauth_reason=state_lost');
        expect(signedIn).to.equal(0);
        expect(consumed).to.deep.equal([]);
        expect(result.cookies.join()).to.not.contain('qaap_sid=');
    });

    it('rejects a callback whose cookie belongs to another state', async () => {
        const endpoint = createEndpoint();
        const result = await callback(endpoint, 'state-1', bindingCookie('state-2'));
        expect(result.redirect).to.contain('qaap_oauth_reason=state_lost');
        expect(signedIn).to.equal(0);
        const garbage = await callback(endpoint, 'state-1', '__Host-qaap_oauth=not-a-hash');
        expect(garbage.redirect).to.contain('qaap_oauth_reason=state_lost');
    });

    it('moves a sign-in started on another host to the public host first, once', () => {
        const moved = start({ return_to: '/qaap/handoff/link' }, 'alias.example');
        expect(moved.redirect).to.equal(`https://qaaq.test/qaap/oauth/github/start?canonical=1&return_to=${encodeURIComponent('/qaap/handoff/link')}`);
        expect(moved.cookies).to.deep.equal([]);
        // A proxy that rewrites Host does not loop.
        const again = start({ canonical: '1' }, 'internal:3000');
        expect(again.redirect).to.match(/^https:\/\/github\.com\/login\/oauth\/authorize\?/);
    });

    it('remembers the link page in a short-lived cookie scoped to the OAuth paths', () => {
        const result = start({ return_to: '/qaap/handoff/link?code=BCDF-GHJK' });
        expect(result.cookies[1]).to.equal(`qaap_oauth_return=${encodeURIComponent('/qaap/handoff/link?code=BCDF-GHJK')}; Path=/qaap/oauth; HttpOnly; SameSite=Lax; Secure; Max-Age=600`);
    });

    it('ignores any other destination', () => {
        expect(start({ return_to: 'https://evil.test/' }).cookies).to.have.length(1);
        expect(start({ return_to: '//evil.test/qaap/handoff/link' }).cookies).to.have.length(1);
        expect(start({}).cookies).to.have.length(1);
    });

    it('returns to the link page after a bound sign-in', async () => {
        const endpoint = createEndpoint();
        const result = await callback(endpoint, 'state-1',
            `${bindingCookie('state-1')}; qaap_oauth_return=${encodeURIComponent('/qaap/handoff/link?code=BCDF-GHJK')}`);
        expect(result.redirect).to.equal('https://qaaq.test/qaap/handoff/link?code=BCDF-GHJK');
    });

    it('re-validates the return cookie on the way back', () => {
        const endpoint = new QaapGithubOauthEndpoint();
        const read = (cookie: string): string | undefined => endpoint['readOAuthReturnTo']({ headers: { cookie } } as unknown as Request);
        expect(read(`a=b; qaap_oauth_return=${encodeURIComponent('/qaap/handoff/link?code=bcdf-ghjk')}`)).to.equal('/qaap/handoff/link?code=BCDF-GHJK');
        expect(read(`qaap_oauth_return=${encodeURIComponent('https://evil.test')}`)).to.equal(undefined);
        expect(read('qaap_oauth_return=%E0%A4%A')).to.equal(undefined);
        expect(read('other=1')).to.equal(undefined);
    });
});
