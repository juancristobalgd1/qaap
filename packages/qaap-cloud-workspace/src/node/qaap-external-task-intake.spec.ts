// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as http from 'http';
import type { AddressInfo } from 'net';
import { QAAP_TENANT_BACKEND_ASSERTION_HEADER, verifyQaapTenantBackendAssertion } from '@theia/qaap-adapters/lib/common/qaap-tenant-backend-auth';
import type { QaapExternalTaskIntakeRequest, QaapExternalTaskTriggerEvent } from '../common/qaap-external-task';
import {
    isExternalTaskRepositoryAllowed,
    isQaapExternalTasksGithubEnabled,
    QaapExternalTaskIntake,
} from './qaap-external-task-intake';

function event(overrides: Partial<QaapExternalTaskTriggerEvent> = {}): QaapExternalTaskTriggerEvent {
    return {
        source: 'github',
        trigger: 'label',
        deliveryId: 'd1',
        owner: 'acme',
        repo: 'demo',
        repositoryId: 99,
        issueNumber: 7,
        issueUrl: 'https://github.com/acme/demo/issues/7',
        issueTitle: 'Fix it',
        issueBody: 'body',
        issueAuthor: 'Alice',
        requester: 'alice',
        ...overrides,
    };
}

describe('QaapExternalTaskIntake', () => {
    const savedEnv: Record<string, string | undefined> = {};
    const envKeys = ['QAAP_EXTERNAL_TASKS_REPO_ALLOWLIST', 'QAAP_EXTERNAL_TASKS_MAX_PER_HOUR', 'QAAP_EXTERNAL_TASKS_MAX_PER_REPO_HOUR'];
    let verifyCalls: number;
    let verifyResult: any;
    let verifiedTokens: string[];
    let rejectedTokens: string[];
    let sessions: { accessToken: string; user: { provider: string; login: string } }[];
    let launched: QaapExternalTaskIntakeRequest[];
    let intake: QaapExternalTaskIntake;
    let originalInfo: typeof console.info;

    beforeEach(() => {
        for (const key of envKeys) {
            savedEnv[key] = process.env[key];
            delete process.env[key];
        }
        originalInfo = console.info;
        console.info = () => undefined;
        verifyCalls = 0;
        verifyResult = { ok: true };
        verifiedTokens = [];
        rejectedTokens = [];
        sessions = [{ accessToken: 'tok', user: { provider: 'github', login: 'Alice' } }];
        launched = [];
        intake = new QaapExternalTaskIntake();
        const fields = intake as any;
        fields.sessions = {
            listSessionsForLogin: (login: string) => sessions.filter(session => session.user.login.toLowerCase() === login.toLowerCase()),
            markTokenRejected: (token: string) => { rejectedTokens.push(token); },
        };
        fields.github = {
            verify: async (_event: QaapExternalTaskTriggerEvent, token: string) => {
                verifyCalls++;
                verifiedTokens.push(token);
                return typeof verifyResult === 'function' ? verifyResult(token) : verifyResult;
            },
        };
        fields.launcher = { launch: async (request: QaapExternalTaskIntakeRequest) => { launched.push(request); return { status: 'started', conversationId: 'c1' }; } };
        fields.pullRequests = { isTestMode: () => false, resolveOwnerToken: () => undefined };
        fields.docker = undefined;
    });

    it('signs the current plan into the call to a tenant backend, and still calls when the plan is unknown', async () => {
        const secret = 's'.repeat(32);
        const plans: (string | undefined)[] = [];
        const tenant = http.createServer((req, res) => {
            plans.push(verifyQaapTenantBackendAssertion(String(req.headers[QAAP_TENANT_BACKEND_ASSERTION_HEADER]), secret, 'alice')?.planId);
            req.resume().once('end', () => res.end('{}'));
        });
        await new Promise<void>(resolve => tenant.listen(0, '127.0.0.1', resolve));
        try {
            const fields = intake as any;
            fields.docker = {
                isBackendPerTenantEnabled: () => true,
                ensureTenantBackend: async () => ({ host: '127.0.0.1', port: (tenant.address() as AddressInfo).port }),
                getTenantBackendAssertionSecret: () => secret,
            };
            const requester = { login: 'alice', session: sessions[0], token: 'tok' };
            for (const planId of ['free', undefined]) {
                fields.billing = { planToSign: async () => planId, hasCloudAccess: async () => true };
                expect(await fields.dispatch(requester, { event: event() })).to.contain('tenant HTTP 200');
            }
            expect(plans).to.deep.equal(['free', undefined]);
        } finally {
            tenant.closeAllConnections();
            await new Promise(resolve => tenant.close(resolve));
        }
    });

    afterEach(() => {
        console.info = originalInfo;
        for (const key of envKeys) {
            if (savedEnv[key] === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = savedEnv[key];
            }
        }
    });

    it('ignores an unknown requester without verifying or launching', async () => {
        await intake.accept(event({ requester: 'mallory' }));
        expect(verifyCalls).to.equal(0);
        expect(launched).to.have.length(0);
    });

    it('ignores a duplicate delivery', async () => {
        await intake.accept(event());
        const second = await intake.accept(event());
        expect(second).to.equal('duplicate');
        expect(launched).to.have.length(1);
    });

    it('honours the repository allowlist', async () => {
        process.env.QAAP_EXTERNAL_TASKS_REPO_ALLOWLIST = 'other/*';
        await intake.accept(event());
        expect(verifyCalls).to.equal(0);
        expect(launched).to.have.length(0);
    });

    it('rate limits per requester', async () => {
        process.env.QAAP_EXTERNAL_TASKS_MAX_PER_HOUR = '2';
        await intake.accept(event({ deliveryId: 'a' }));
        await intake.accept(event({ deliveryId: 'b' }));
        await intake.accept(event({ deliveryId: 'c' }));
        expect(launched).to.have.length(2);
        expect(verifyCalls).to.equal(2);
    });

    it('launches with the requester login from the session when verified', async () => {
        const outcome = await intake.accept(event());
        expect(outcome).to.contain('dispatched');
        expect(launched).to.have.length(1);
        expect(launched[0].kind).to.equal('launch');
        expect(launched[0].requester).to.equal('Alice');
    });

    it('tells the requester about an actionable refusal', async () => {
        verifyResult = { ok: false, reason: 'untrusted-author' };
        await intake.accept(event());
        expect(launched).to.have.length(1);
        expect(launched[0].kind).to.equal('refused');
        if (launched[0].kind === 'refused') {
            expect(launched[0].reason).to.equal('untrusted-author');
        }
    });

    it('falls through to an older session when GitHub rejects the newest token', async () => {
        sessions = [
            { accessToken: 'revoked', user: { provider: 'github', login: 'Alice' } },
            { accessToken: 'live', user: { provider: 'github', login: 'Alice' } },
        ];
        verifyResult = (token: string) => token === 'live' ? { ok: true } : { ok: false, reason: 'failed', detail: 'Bad credentials', credentialRejected: true };
        const outcome = await intake.accept(event());
        expect(outcome).to.contain('dispatched');
        expect(verifiedTokens).to.deep.equal(['revoked', 'live']);
        expect(rejectedTokens).to.deep.equal(['revoked']);
        expect(launched).to.have.length(1);
    });

    it('tries at most three sessions and stops at a refusal that is not about the token', async () => {
        sessions = ['a', 'b', 'c', 'd'].map(accessToken => ({ accessToken, user: { provider: 'github', login: 'Alice' } }));
        verifyResult = { ok: false, reason: 'failed', detail: 'Bad credentials', credentialRejected: true };
        await intake.accept(event({ deliveryId: 'x' }));
        expect(verifiedTokens).to.deep.equal(['a', 'b', 'c']);
        expect(rejectedTokens).to.deep.equal(['a', 'b', 'c']);
        verifiedTokens = [];
        rejectedTokens = [];
        verifyResult = { ok: false, reason: 'not-confirmed' };
        await intake.accept(event({ deliveryId: 'y' }));
        expect(verifiedTokens).to.deep.equal(['a']);
        expect(rejectedTokens).to.deep.equal([]);
        expect(launched).to.have.length(0);
    });

    it('stays silent when GitHub did not confirm the request', async () => {
        verifyResult = { ok: false, reason: 'not-confirmed' };
        await intake.accept(event());
        expect(launched).to.have.length(0);
    });

    describe('helpers', () => {
        it('isQaapExternalTasksGithubEnabled reads QAAP_EXTERNAL_TASKS_GITHUB', () => {
            expect(isQaapExternalTasksGithubEnabled({})).to.equal(false);
            expect(isQaapExternalTasksGithubEnabled({ QAAP_EXTERNAL_TASKS_GITHUB: '1' })).to.equal(true);
            expect(isQaapExternalTasksGithubEnabled({ QAAP_EXTERNAL_TASKS_GITHUB: 'TRUE' })).to.equal(true);
            expect(isQaapExternalTasksGithubEnabled({ QAAP_EXTERNAL_TASKS_GITHUB: '0' })).to.equal(false);
        });

        it('isExternalTaskRepositoryAllowed matches exact and owner wildcard entries', () => {
            expect(isExternalTaskRepositoryAllowed('acme', 'demo', {})).to.equal(true);
            const env = { QAAP_EXTERNAL_TASKS_REPO_ALLOWLIST: 'Acme/Demo, other/*' };
            expect(isExternalTaskRepositoryAllowed('acme', 'demo', env)).to.equal(true);
            expect(isExternalTaskRepositoryAllowed('acme', 'nope', env)).to.equal(false);
            expect(isExternalTaskRepositoryAllowed('Other', 'anything', env)).to.equal(true);
            expect(isExternalTaskRepositoryAllowed('third', 'x', env)).to.equal(false);
        });
    });
});
