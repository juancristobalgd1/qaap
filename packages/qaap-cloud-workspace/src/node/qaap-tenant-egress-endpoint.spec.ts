// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { Request, Response } from '@theia/core/shared/express';
import {
    QAAP_TENANT_BACKEND_ASSERTION_HEADER,
    QAAP_TENANT_BACKEND_MODE_ENV,
    QAAP_TENANT_BACKEND_SECRET_ENV,
    QAAP_TENANT_LOGIN_ENV,
    createQaapTenantBackendAssertion,
} from '@theia/qaap-adapters/lib/common/qaap-tenant-backend-auth';
import { QaapSqliteConnectionRegistry } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import { QaapGithubAuthGuard } from '@theia/qaap-shared-core/lib/node/qaap-github-auth-guard';
import { QaapGithubSessionStore } from '@theia/qaap-shared-core/lib/node/qaap-github-session-store';
import { QAAP_TENANT_EGRESS_HOSTS_PATH, QAAP_TENANT_EGRESS_MAX_HOSTS } from '@theia/qaap-shared-core/lib/common/qaap-tenant-egress-client';
import type { QaapDockerOrchestrator } from './qaap-docker-orchestrator';
import { QaapTenantEgressAllowlist } from './qaap-tenant-egress-allowlist';
import { QaapTenantEgressEndpoint } from './qaap-tenant-egress-endpoint';
import { QaapTenantEgressHostValidator } from './qaap-tenant-egress-host-validator';

interface Recorded {
    statusCode: number;
    body: unknown;
}

function fakeResponse(recorded: Recorded): Response {
    const res = {
        set: () => res,
        status: (code: number) => {
            recorded.statusCode = code;
            return res;
        },
        json: (body: unknown) => {
            recorded.body = body;
            return res;
        },
        end: () => res,
    };
    return res as unknown as Response;
}

describe('QaapTenantEgressEndpoint', function (): void {
    this.timeout(15_000);
    const envKeys = [
        'QAAP_TENANT_EGRESS_DATA_ROOT', 'QAAP_TENANT_CONFIG_ROOT', 'QAAP_REPOS_ROOT', 'QAAP_SQLITE_STORE_PATH', 'QAAP_AUTH_STORE_PATH',
        'QAAP_PUBLIC_HOST', QAAP_TENANT_BACKEND_MODE_ENV, QAAP_TENANT_BACKEND_SECRET_ENV, QAAP_TENANT_LOGIN_ENV,
    ] as const;
    const saved: Partial<Record<string, string>> = {};
    let root: string;
    let sessions: QaapGithubSessionStore;
    let endpoint: QaapTenantEgressEndpoint;
    let allowlist: QaapTenantEgressAllowlist;
    let reloads: string[];
    let aliceSession: string;
    let bobSession: string;
    let reloadFails: boolean;

    beforeEach(() => {
        for (const key of envKeys) {
            saved[key] = process.env[key];
        }
        delete process.env.QAAP_SQLITE_STORE_PATH;
        delete process.env.QAAP_PUBLIC_HOST;
        delete process.env[QAAP_TENANT_BACKEND_MODE_ENV];
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-egress-endpoint-'));
        process.env.QAAP_TENANT_EGRESS_DATA_ROOT = root;
        process.env.QAAP_TENANT_CONFIG_ROOT = path.join(root, 'users');
        process.env.QAAP_REPOS_ROOT = path.join(root, 'repos');
        process.env.QAAP_AUTH_STORE_PATH = path.join(root, 'sessions.json');
        sessions = new QaapGithubSessionStore();
        const guard = new QaapGithubAuthGuard();
        Object.assign(guard, { sessions });
        allowlist = new QaapTenantEgressAllowlist();
        reloads = [];
        reloadFails = false;
        const docker = {
            reloadTenantEgressProxy: async (login: string): Promise<boolean> => {
                if (reloadFails) {
                    throw new Error('docker unavailable');
                }
                // The file must already be on disk when Squid is told to read it.
                expect(fs.readFileSync(path.join(allowlist.directoryFor(login), 'domains.txt'), 'utf8')).to.contain('.invalid');
                reloads.push(login);
                return true;
            },
        } as unknown as QaapDockerOrchestrator;
        endpoint = new QaapTenantEgressEndpoint();
        Object.assign(endpoint, { auth: guard, allowlist, validator: new QaapTenantEgressHostValidator(), docker });
        aliceSession = sessions.createSession({ accessToken: 'gh-alice', user: { provider: 'github', login: 'alice', name: 'Alice' } });
        bobSession = sessions.createSession({ accessToken: 'gh-bob', user: { provider: 'github', login: 'bob', name: 'Bob' } });
    });

    afterEach(() => {
        QaapSqliteConnectionRegistry.shared.closeUnder(root);
        fs.rmSync(root, { recursive: true, force: true });
        for (const key of envKeys) {
            if (saved[key] === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = saved[key];
            }
        }
    });

    const cookie = (sessionId: string): Record<string, string> => ({ cookie: `qaap_sid=${encodeURIComponent(sessionId)}` });
    const page = (sessionId: string): Record<string, string> => ({ ...cookie(sessionId), 'sec-fetch-site': 'same-origin' });

    async function call(handler: 'handleList' | 'handleAdd' | 'handleRemove', headers: Record<string, string>, extra: {
        body?: unknown; query?: Record<string, string>; method?: string;
    } = {}): Promise<Recorded> {
        const recorded: Recorded = { statusCode: 200, body: undefined };
        const method = extra.method ?? (handler === 'handleList' ? 'GET' : handler === 'handleAdd' ? 'POST' : 'DELETE');
        const request = { method, headers, body: extra.body, query: extra.query ?? {} } as unknown as Request;
        await endpoint[handler](request, fakeResponse(recorded));
        return recorded;
    }

    it('is served at the documented control-plane path', () => {
        expect(QAAP_TENANT_EGRESS_HOSTS_PATH).to.equal('/qaap/api/tenant/egress/hosts');
        const routes: string[] = [];
        const app = {
            get: (route: string) => routes.push(`GET ${route}`),
            post: (route: string) => routes.push(`POST ${route}`),
            delete: (route: string) => routes.push(`DELETE ${route}`),
        };
        endpoint.configure(app as never);
        expect(routes).to.deep.equal([`GET ${QAAP_TENANT_EGRESS_HOSTS_PATH}`, `POST ${QAAP_TENANT_EGRESS_HOSTS_PATH}`, `DELETE ${QAAP_TENANT_EGRESS_HOSTS_PATH}`]);
    });

    it('answers 401 to a request that carries only the tenant-backend assertion and no user session', async () => {
        const secret = 'x'.repeat(40);
        const assertion = createQaapTenantBackendAssertion({
            tenantLogin: 'alice',
            user: { provider: 'github', login: 'alice', name: 'Alice' },
            githubAccessToken: 'gh-alice',
        }, secret);
        const headers = { [QAAP_TENANT_BACKEND_ASSERTION_HEADER]: assertion, 'content-type': 'application/json' };
        for (const handler of ['handleList', 'handleAdd', 'handleRemove'] as const) {
            const result = await call(handler, headers, { body: { host: 'mcp.example.com' }, query: { host: 'mcp.example.com' } });
            expect(result.statusCode, handler).to.equal(401);
        }
        // A forged cookie of a session the control plane does not know is no session either.
        expect((await call('handleAdd', { ...page('forged'), 'content-type': 'application/json' }, { body: { host: 'mcp.example.com' } })).statusCode).to.equal(401);
        expect(allowlist.list('alice')).to.deep.equal([]);
        expect(reloads).to.deep.equal([]);
    });

    it('answers 404 inside a tenant backend, even to a valid assertion', async () => {
        process.env[QAAP_TENANT_BACKEND_MODE_ENV] = '1';
        process.env[QAAP_TENANT_BACKEND_SECRET_ENV] = 'x'.repeat(40);
        process.env[QAAP_TENANT_LOGIN_ENV] = 'alice';
        const assertion = createQaapTenantBackendAssertion({
            tenantLogin: 'alice',
            user: { provider: 'github', login: 'alice', name: 'Alice' },
            githubAccessToken: 'gh-alice',
        }, process.env[QAAP_TENANT_BACKEND_SECRET_ENV]);
        const headers = { [QAAP_TENANT_BACKEND_ASSERTION_HEADER]: assertion, 'sec-fetch-site': 'same-origin' };
        expect((await call('handleAdd', headers, { body: { host: 'mcp.example.com' } })).statusCode).to.equal(404);
        expect((await call('handleList', headers)).statusCode).to.equal(404);
        expect(allowlist.list('alice')).to.deep.equal([]);
    });

    it('refuses personal API tokens, cross-site and non-JSON mutations (after authentication)', async () => {
        const token = { authorization: 'Bearer qaap_pat_whatever' };
        expect((await call('handleAdd', { ...page(aliceSession), ...token }, { body: { host: 'mcp.example.com' } })).statusCode).to.equal(403);
        expect((await call('handleAdd', { ...cookie(aliceSession), 'sec-fetch-site': 'cross-site' }, { body: { host: 'mcp.example.com' } })).statusCode).to.equal(403);
        // A sibling subdomain (a preview of a user app) is same-site and carries the cookie.
        const sameSite = { ...cookie(aliceSession), 'sec-fetch-site': 'same-site' };
        expect((await call('handleAdd', sameSite, { body: { host: 'mcp.example.com' } })).statusCode).to.equal(403);
        expect((await call('handleRemove', sameSite, { query: { host: 'mcp.example.com' } })).statusCode).to.equal(403);
        // No Sec-Fetch-Site (older Safari): a cross-site form can only send text/plain or urlencoded.
        expect((await call('handleAdd', { ...cookie(aliceSession), 'content-type': 'text/plain' }, { body: { host: 'mcp.example.com' } })).statusCode).to.equal(415);
        expect((await call('handleAdd', cookie(aliceSession), { body: { host: 'mcp.example.com' } })).statusCode).to.equal(415);
        expect(allowlist.list('alice')).to.deep.equal([]);
        const jsonHeaders = { ...cookie(aliceSession), 'content-type': 'application/json; charset=utf-8' };
        expect((await call('handleAdd', jsonHeaders, { body: { host: 'mcp.example.com' } })).statusCode).to.equal(201);
    });

    it('adds a host for the session owner only, writes the file, then signals Squid (HUP path)', async () => {
        const created = await call('handleAdd', page(aliceSession), { body: { host: 'MCP.Api.Wajo.ai', source: 'mcp', login: 'bob' } });
        expect(created.statusCode).to.equal(201);
        expect(created.body).to.deep.include({ host: 'mcp.api.wajo.ai', source: 'mcp', reloaded: true });
        expect(allowlist.list('alice').map(entry => entry.host)).to.deep.equal(['mcp.api.wajo.ai']);
        // The body can not name another tenant.
        expect(allowlist.list('bob')).to.deep.equal([]);
        expect(fs.readFileSync(path.join(allowlist.directoryFor('alice'), 'domains.txt'), 'utf8')).to.equal('.invalid\nmcp.api.wajo.ai\n');
        expect(reloads).to.deep.equal(['alice']);

        const again = await call('handleAdd', page(aliceSession), { body: { host: 'mcp.api.wajo.ai' } });
        expect(again.statusCode).to.equal(200);
        expect(allowlist.list('alice')).to.have.length(1);

        const listed = await call('handleList', cookie(bobSession));
        expect((listed.body as { hosts: unknown[] }).hosts).to.deep.equal([]);
        const own = await call('handleList', cookie(aliceSession));
        expect(own.body).to.deep.include({ max: QAAP_TENANT_EGRESS_MAX_HOSTS });
        expect((own.body as { hosts: Array<{ host: string }> }).hosts.map(entry => entry.host)).to.deep.equal(['mcp.api.wajo.ai']);
    });

    it('rejects an invalid host with a stable code and changes nothing', async () => {
        const cases: Array<[unknown, string]> = [
            ['*.example.com', 'egress-host-wildcard'], ['10.0.0.1', 'egress-host-ip-literal'], ['qaaq.dev', 'egress-host-product-domain'],
            ['api.qaaq.dev', 'egress-host-product-domain'], ['intranet', 'egress-host-single-label'], ['x.internal', 'egress-host-internal'],
            ['https://example.com', 'egress-host-not-a-host'], [undefined, 'egress-host-empty'],
        ];
        for (const [host, code] of cases) {
            const result = await call('handleAdd', page(aliceSession), { body: { host } });
            expect(result.statusCode, String(host)).to.equal(400);
            expect(result.body).to.deep.include({ code });
        }
        expect(allowlist.list('alice')).to.deep.equal([]);
        expect(reloads).to.deep.equal([]);
    });

    it('caps a tenant at 32 hosts with 409', async () => {
        for (let index = 0; index < QAAP_TENANT_EGRESS_MAX_HOSTS; index++) {
            expect((await call('handleAdd', page(aliceSession), { body: { host: `h${index}.example.com` } })).statusCode).to.equal(201);
        }
        const over = await call('handleAdd', page(aliceSession), { body: { host: 'over.example.com' } });
        expect(over.statusCode).to.equal(409);
        expect(over.body).to.deep.include({ code: 'egress-host-limit' });
        expect(allowlist.list('alice')).to.have.length(QAAP_TENANT_EGRESS_MAX_HOSTS);
        expect((await call('handleAdd', page(bobSession), { body: { host: 'over.example.com' } })).statusCode).to.equal(201);
    });

    it('removes a host (query or body), rewrites the file keeping the sentinel and signals Squid', async () => {
        await call('handleAdd', page(aliceSession), { body: { host: 'a.example.com' } });
        await call('handleAdd', page(aliceSession), { body: { host: 'b.example.com' } });
        reloads.length = 0;
        expect((await call('handleRemove', page(aliceSession), { query: { host: 'A.example.com' } })).statusCode).to.equal(200);
        expect(fs.readFileSync(path.join(allowlist.directoryFor('alice'), 'domains.txt'), 'utf8')).to.equal('.invalid\nb.example.com\n');
        expect((await call('handleRemove', page(aliceSession), { body: { host: 'b.example.com' } })).statusCode).to.equal(200);
        expect(fs.readFileSync(path.join(allowlist.directoryFor('alice'), 'domains.txt'), 'utf8')).to.equal('.invalid\n');
        // Idempotent, and another tenant cannot remove it.
        expect((await call('handleRemove', page(aliceSession), { query: { host: 'b.example.com' } })).statusCode).to.equal(200);
        expect(reloads).to.have.length(3);
        await call('handleAdd', page(aliceSession), { body: { host: 'c.example.com' } });
        expect((await call('handleRemove', page(bobSession), { query: { host: 'c.example.com' } })).statusCode).to.equal(200);
        expect(allowlist.list('alice').map(entry => entry.host)).to.deep.equal(['c.example.com']);
        expect((await call('handleRemove', page(aliceSession), { query: { host: '10.0.0.1' } })).statusCode).to.equal(400);
    });

    it('keeps the host when only the signal to Squid fails (the proxy reads the file on its next start)', async () => {
        reloadFails = true;
        const created = await call('handleAdd', page(aliceSession), { body: { host: 'mcp.example.com' } });
        expect(created.statusCode).to.equal(201);
        expect(created.body).to.deep.include({ host: 'mcp.example.com', reloaded: false });
        expect(fs.readFileSync(path.join(allowlist.directoryFor('alice'), 'domains.txt'), 'utf8')).to.contain('mcp.example.com');
        expect(created.body).to.deep.include({ reloadFailed: true });
    });

    it('reports a removal the running proxy could not be told about, so the UI does not claim the host is blocked', async () => {
        await call('handleAdd', page(aliceSession), { body: { host: 'mcp.example.com' } });
        reloadFails = true;
        const removed = await call('handleRemove', page(aliceSession), { query: { host: 'mcp.example.com' } });
        expect(removed.statusCode).to.equal(200);
        expect(removed.body).to.deep.include({ host: 'mcp.example.com', removed: true, reloaded: false, reloadFailed: true });
        expect(fs.readFileSync(path.join(allowlist.directoryFor('alice'), 'domains.txt'), 'utf8')).to.equal('.invalid\n');
        reloadFails = false;
        const again = await call('handleRemove', page(aliceSession), { query: { host: 'mcp.example.com' } });
        expect(again.body).to.deep.include({ removed: false, reloaded: true, reloadFailed: false });
    });
});
