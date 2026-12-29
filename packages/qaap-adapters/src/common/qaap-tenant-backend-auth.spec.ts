// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    createQaapTenantBackendAssertion,
    isQaapTenantBackendMode,
    QAAP_TENANT_BACKEND_MODE_ENV,
    verifyQaapTenantBackendAssertion,
} from './qaap-tenant-backend-auth';
import { isQaapTenantBackendMode as isTenantBackendModeFromPureModule } from './qaap-tenant-backend-mode';
import { QaapAuthSessionUser } from './qaap-github-api-types';

describe('Qaap tenant backend assertions', () => {
    const secret = 'tenant-backend-test-secret-012345678901234567890';
    const user = { provider: 'github' as const, login: 'alice', name: 'Alice' };

    it('binds the signed assertion to its tenant and expires it', () => {
        const token = createQaapTenantBackendAssertion({
            tenantLogin: 'alice',
            user,
            githubAccessToken: 'github-secret',
        }, secret, 10_000);
        expect(verifyQaapTenantBackendAssertion(token, secret, 'alice', 10_001)?.tenantLogin).to.equal('alice');
        expect(verifyQaapTenantBackendAssertion(token, secret, 'bob', 10_001)).to.equal(undefined);
        expect(verifyQaapTenantBackendAssertion(token, secret, 'alice', 40_001)).to.equal(undefined);
    });

    it('rejects tampering and unusable secrets', () => {
        const token = createQaapTenantBackendAssertion({
            tenantLogin: 'alice',
            user,
            githubAccessToken: 'github-secret',
        }, secret, 10_000);
        const [body, signature] = token.split('.');
        expect(verifyQaapTenantBackendAssertion(`${body}.${signature}x`, secret, 'alice', 10_001)).to.equal(undefined);
        expect(verifyQaapTenantBackendAssertion(token, 'short', 'alice', 10_001)).to.equal(undefined);
    });
    it('carries a signed handoff purpose only when the control plane sets it', () => {
        const plain = createQaapTenantBackendAssertion({ tenantLogin: 'alice', user, githubAccessToken: 'gh' }, secret, 10_000);
        const handoff = createQaapTenantBackendAssertion({ tenantLogin: 'alice', user, githubAccessToken: 'gh', purpose: 'handoff' }, secret, 10_000);
        expect(verifyQaapTenantBackendAssertion(plain, secret, 'alice', 10_001)?.purpose).to.equal(undefined);
        expect(verifyQaapTenantBackendAssertion(handoff, secret, 'alice', 10_001)?.purpose).to.equal('handoff');
        // Adding the claim to a plain assertion breaks its signature.
        const [body, signature] = plain.split('.');
        const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url').toString('utf8')), purpose: 'handoff' })).toString('base64url');
        expect(verifyQaapTenantBackendAssertion(`${forged}.${signature}`, secret, 'alice', 10_001)).to.equal(undefined);
    });

    describe('GitHub account id', () => {
        const withId = { ...user, githubId: 4242 };
        const create = (u: QaapAuthSessionUser): string => createQaapTenantBackendAssertion({
            tenantLogin: 'alice', user: u, githubAccessToken: 'github-secret',
        }, secret, 10_000);
        const forge = (token: string, mutate: (body: { user: Record<string, unknown> }) => void): string => {
            const [body, signature] = token.split('.');
            const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
            mutate(parsed);
            return `${Buffer.from(JSON.stringify(parsed), 'utf8').toString('base64url')}.${signature}`;
        };

        it('carries githubId inside the signed payload', () => {
            const verified = verifyQaapTenantBackendAssertion(create(withId), secret, 'alice', 10_001);
            expect(verified?.user.githubId).to.equal(4242);
            expect(QaapAuthSessionUser.stableGithubId(verified?.user)).to.equal(4242);
        });

        it('rejects an assertion whose githubId was changed after signing', () => {
            const forged = forge(create(withId), body => { body.user.githubId = 1; });
            expect(verifyQaapTenantBackendAssertion(forged, secret, 'alice', 10_001)).to.equal(undefined);
        });

        it('rejects an assertion with a githubId added after signing', () => {
            const forged = forge(create(user), body => { body.user.githubId = 1; });
            expect(verifyQaapTenantBackendAssertion(forged, secret, 'alice', 10_001)).to.equal(undefined);
        });

        it('carries the billing plan signed, and refuses one changed afterwards', () => {
            const token = createQaapTenantBackendAssertion({ tenantLogin: 'alice', user, githubAccessToken: 'gho_test', planId: 'starter' }, secret, 10_000);
            expect(verifyQaapTenantBackendAssertion(token, secret, 'alice', 10_001)?.planId).to.equal('starter');
            const forged = forge(token, body => { (body as unknown as { planId: string }).planId = 'pro'; });
            expect(verifyQaapTenantBackendAssertion(forged, secret, 'alice', 10_001)).to.equal(undefined);
            expect(verifyQaapTenantBackendAssertion(create(user), secret, 'alice', 10_001)).not.to.have.property('planId');
        });

        it('works without a githubId in both directions', () => {
            const verified = verifyQaapTenantBackendAssertion(create(user), secret, 'alice', 10_001);
            expect(verified?.user.login).to.equal('alice');
            expect(verified?.user.githubId).to.equal(undefined);
            expect('githubId' in (verified?.user ?? {})).to.equal(false);
            expect(QaapAuthSessionUser.stableGithubId(verified?.user)).to.equal(undefined);
        });

        it('drops an invalid githubId instead of carrying it', () => {
            for (const bad of [0, -3, 1.5, Number.MAX_SAFE_INTEGER + 2, '42' as unknown as number, Number.NaN]) {
                const verified = verifyQaapTenantBackendAssertion(create({ ...user, githubId: bad }), secret, 'alice', 10_001);
                expect(verified?.user.githubId, String(bad)).to.equal(undefined);
            }
        });
    });

    it('re-exports isQaapTenantBackendMode from the crypto-free qaap-tenant-backend-mode module', () => {
        expect(isQaapTenantBackendMode).to.equal(isTenantBackendModeFromPureModule);
        expect(isQaapTenantBackendMode({ [QAAP_TENANT_BACKEND_MODE_ENV]: '1' })).to.equal(true);
        expect(isQaapTenantBackendMode({ [QAAP_TENANT_BACKEND_MODE_ENV]: 'true' })).to.equal(true);
        expect(isQaapTenantBackendMode({ [QAAP_TENANT_BACKEND_MODE_ENV]: '0' })).to.equal(false);
        expect(isQaapTenantBackendMode({})).to.equal(false);
    });
});
