// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QaapGithubOauthEndpoint } from './qaap-github-oauth-endpoint';
import { QaapBackendLifecycle, type QaapBackendLifecycleState } from './qaap-backend-lifecycle';
import { QaapHealthCheckContribution } from './qaap-health-check-contribution';

describe('GET /qaap/api/health', () => {

    function health(
        checks: QaapHealthCheckContribution[],
        query: Record<string, string> = {},
        signedIn = false,
        lifecycleState?: QaapBackendLifecycleState
    ): { status: number; body: Record<string, unknown>; headers: Record<string, string> } {
        const endpoint = Object.create(QaapGithubOauthEndpoint.prototype) as QaapGithubOauthEndpoint;
        Object.assign(endpoint, {
            auth: {
                isSkipAuthEnabled: () => false,
                authenticate: () => (signedIn ? { kind: 'authenticated' } : { kind: 'unauthorized' }),
            },
            healthChecks: { getContributions: () => checks },
            lifecycle: lifecycleState ? { state: lifecycleState } as QaapBackendLifecycle : undefined,
        });
        const reply = { status: 200, body: {} as Record<string, unknown>, headers: {} as Record<string, string> };
        interface FakeResponse { status(code: number): FakeResponse; json(body: Record<string, unknown>): void; setHeader(name: string, value: string): void }
        const res: FakeResponse = {
            setHeader(name: string, value: string): void {
                reply.headers[name] = value;
            },
            status(code: number): FakeResponse {
                reply.status = code;
                return res;
            },
            json(body: Record<string, unknown>): void {
                reply.body = body;
            },
        };
        (endpoint as unknown as { handleHealth(req: object, response: typeof res): void }).handleHealth({ query }, res);
        return reply;
    }

    const storage = (healthy: boolean): QaapHealthCheckContribution => ({
        id: 'agentStorage',
        check: () => ({ healthy, detail: { recovery: healthy ? 'ready' : 'failed' } }),
    });

    it('answers 200 with every check while dependencies are healthy', () => {
        const reply = health([storage(true)]);
        expect(reply.status).to.equal(200);
        expect(reply.body.ok).to.equal(true);
        expect(reply.body.checks).to.deep.equal({ agentStorage: { healthy: true, detail: { recovery: 'ready' } } });
    });

    it('answers 503 when storage is unhealthy, so Docker and the deploy gates notice', () => {
        const reply = health([storage(false)]);
        expect(reply.status).to.equal(503);
        expect(reply.body.ok).to.equal(false);
    });

    it('treats a throwing check as unhealthy and logs the error instead of returning it', () => {
        const originalWarn = console.warn;
        const warnings: string[] = [];
        console.warn = (...args: unknown[]) => { warnings.push(args.join(' ')); };
        try {
            const reply = health([{ id: 'broken', check: () => { throw new Error('SQLITE_IOERR: /data/agents.db'); } }]);
            expect(reply.status).to.equal(503);
            expect(reply.body.checks).to.deep.equal({ broken: { healthy: false } });
            expect(JSON.stringify(reply.body)).to.not.contain('SQLITE_IOERR');
            expect(warnings.join('\n')).to.contain('SQLITE_IOERR: /data/agents.db');
        } finally {
            console.warn = originalWarn;
        }
    });

    it('keeps the liveness probe (tenant wake-up) at 200 regardless of storage', () => {
        const reply = health([storage(false)], { probe: 'liveness' });
        expect(reply.status).to.equal(200);
        expect(reply.body.ok).to.equal(true);
        expect(reply.body.checks).to.equal(undefined);
    });

    it('omits the isolation mode from the anonymous payload and keeps it for a signed-in caller', () => {
        const anonymous = health([storage(true)]);
        expect(anonymous.body).to.not.have.property('backendIsolationMode');
        expect(anonymous.body.skipAuth).to.equal(false);
        expect(anonymous.body.backendIsolationReady).to.be.a('boolean');
        const signed = health([storage(true)], {}, true);
        expect(signed.body).to.have.property('backendIsolationMode');
    });

    describe('?probe=ready', () => {
        it('answers 200 while serving, ignoring an unhealthy dependency', () => {
            const reply = health([storage(false)], { probe: 'ready' }, false, 'serving');
            expect(reply.status).to.equal(200);
            expect(reply.body.ok).to.equal(true);
            expect(reply.body.state).to.equal('serving');
            expect(reply.body).to.have.property('build');
            expect(reply.body.checks).to.equal(undefined);
        });

        for (const state of ['starting', 'stopping'] as const) {
            it(`answers 503 with Retry-After while ${state}`, () => {
                const reply = health([storage(true)], { probe: 'ready' }, false, state);
                expect(reply.status).to.equal(503);
                expect(reply.body.ok).to.equal(false);
                expect(reply.body.state).to.equal(state);
                expect(reply.headers['Retry-After']).to.equal('2');
            });
        }

        it('answers 200 when no lifecycle is bound', () => {
            const reply = health([storage(false)], { probe: 'ready' });
            expect(reply.status).to.equal(200);
            expect(reply.body.ok).to.equal(true);
        });

        it('leaves the default and liveness responses untouched while stopping', () => {
            const def = health([storage(true)], {}, false, 'stopping');
            expect(def.status).to.equal(200);
            expect(def.body.checks).to.deep.equal({ agentStorage: { healthy: true, detail: { recovery: 'ready' } } });
            expect(def.headers).to.deep.equal({});
            const live = health([storage(false)], { probe: 'liveness' }, false, 'stopping');
            expect(live.status).to.equal(200);
            expect(live.body.checks).to.equal(undefined);
            expect(live.headers).to.deep.equal({});
        });
    });
});
