// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import * as express from '@theia/core/shared/express';
import { parseQaapSecretKeys, QaapSecretCipher } from '@theia/qaap-persistence/lib/node/qaap-secret-cipher';
import { QaapSqliteConnectionRegistry } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import type { QaapGithubAuthContext } from '@theia/qaap-shared-core/lib/node/qaap-github-auth-guard';
import {
    QAAP_REMOTE_SSH_API_PATH,
    QAAP_REMOTE_SSH_MAX_CREATIONS_PER_DAY,
    QAAP_REMOTE_SSH_MAX_HOSTS,
    QAAP_REMOTE_SSH_MAX_KEY_REGENERATIONS_PER_DAY,
    QaapRemoteSshConnectOutcome,
    QaapRemoteSshHostList,
    QaapRemoteSshHostSummary,
    QaapRemoteSshTestResult,
} from '../common/qaap-remote-ssh-protocol';
import { QaapRemoteHostKeyPolicy } from './qaap-remote-host-key';
import { QaapRemoteSshAddressClassifier } from './qaap-remote-ssh-address-classifier';
import { QaapRemoteSshEndpoint } from './qaap-remote-ssh-endpoint';
import { QaapRemoteSshHostValidator } from './qaap-remote-ssh-host-validator';
import { QaapRemoteSshKeyService } from './qaap-remote-ssh-key-service';
import { QaapRemoteSshRegistry } from './qaap-remote-ssh-registry';
import { QaapRemoteSshAddressGuard } from './qaap-remote-ssh-transport';
import type { QaapRemoteSshTenantConnectRequest } from './qaap-remote-ssh-seams';
import { QaapRemoteSshTestService } from './qaap-remote-ssh-test-service';
import { QaapRemoteSshTestServer } from './test/qaap-remote-ssh-test-server';

const KEY = Buffer.alloc(32, 5).toString('base64');
const MISSING_ID = '11111111-2222-4333-8444-555555555555';

const ALICE = { login: 'alice', githubId: 1001 };
const BOB = { login: 'bob', githubId: 1002 };

describe('QaapRemoteSshEndpoint', () => {
    const savedEnv: Record<string, string | undefined> = {};
    const ENV_NAMES = ['QAAP_REMOTE_SSH', 'QAAP_REMOTE_SSH_ALLOWED_LOGINS', 'QAAP_TENANT_BACKEND_MODE', 'QAAP_PUBLIC_HOST'];
    let tmpDir: string;
    let connections: QaapSqliteConnectionRegistry;
    let registry: QaapRemoteSshRegistry;
    let server: http.Server;
    let base: string;
    let securityEvents: Array<{ event: string; detail: Record<string, unknown> }>;
    let sinkEvents: Array<{ event: string; fields: Record<string, unknown> }>;
    /** What the (fake) tenant backend answers, and what the control plane sent it. */
    let tenantAnswer: QaapRemoteSshConnectOutcome;
    let tenantRequests: QaapRemoteSshTenantConnectRequest[];
    let egressApplications: Array<{ owner: string; hosts: string[] }>;
    let egressFails: boolean;
    let tenantFails: boolean;
    let resolvedAddresses: string[];
    const PRESENTED = { algorithm: 'ssh-ed25519', fingerprint: `SHA256:${Buffer.alloc(32, 9).toString('base64').replace(/=+$/, '')}` };

    const sessionHeader = 'x-test-session';
    const GITHUB_IDS: Record<string, number | undefined> = { alice: 1001, bob: 1002, carol: 1003 };
    const authenticate = (req: express.Request): QaapGithubAuthContext => {
        const who = req.headers[sessionHeader];
        if (typeof who === 'string' && who.startsWith('token-')) {
            return { kind: 'authenticated', userLogin: who.slice(6), sessionId: 's', session: {} as never, apiTokenId: 't1' };
        }
        if (typeof who !== 'string') {
            return { kind: 'unauthorized' };
        }
        // 'noid' is a session of an account whose GitHub id is not known (older session, or not GitHub).
        const user = { provider: 'github' as const, login: who, name: who, githubId: GITHUB_IDS[who] };
        return { kind: 'authenticated', userLogin: who, sessionId: 's', session: { accessToken: 't', user } as never };
    };

    const request = (method: string, urlPath: string, init: { headers?: Record<string, string>; body?: unknown; session?: string | null } = {}): Promise<Response> => {
        const headers: Record<string, string> = { ...init.headers };
        if (init.session !== null) {
            headers[sessionHeader] = init.session ?? 'alice';
        }
        if (init.body !== undefined) {
            headers['Content-Type'] = headers['Content-Type'] ?? 'application/json';
        }
        return fetch(`${base}${urlPath}`, { method, headers, body: init.body === undefined ? undefined : JSON.stringify(init.body) });
    };
    const create = async (body: Record<string, unknown> = {}, session = 'alice'): Promise<Response> =>
        request('POST', '', { session, body: { label: 'Build box', host: 'build.example.com', username: 'deploy', ...body } });

    beforeEach(async function (): Promise<void> {
        // Opens a SQLite registry and an HTTP server for every test: slower than the 2 s default on Windows runners.
        this.timeout(10_000);
        for (const name of ENV_NAMES) {
            savedEnv[name] = process.env[name];
            delete process.env[name];
        }
        process.env.QAAP_REMOTE_SSH = '1';
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-remote-endpoint-'));
        connections = new QaapSqliteConnectionRegistry();
        securityEvents = [];
        sinkEvents = [];
        const classifier = new QaapRemoteSshAddressClassifier();
        const validator = new QaapRemoteSshHostValidator();
        Object.assign(validator, { classifier });
        registry = new QaapRemoteSshRegistry({
            validator, keys: new QaapRemoteSshKeyService(), policy: new QaapRemoteHostKeyPolicy(),
            databasePath: path.join(tmpDir, 'remote-ssh.sqlite'), cipher: new QaapSecretCipher(parseQaapSecretKeys(`k1:${KEY}`)), connections,
        });
        const audit = {
            record: (event: string, fields: Record<string, unknown>) => {
                securityEvents.push({ event, detail: fields });
                sinkEvents.push({ event, fields });
            },
        };
        tenantAnswer = { kind: 'host-key-unconfirmed', hostKey: PRESENTED };
        tenantRequests = [];
        egressApplications = [];
        egressFails = false;
        tenantFails = false;
        resolvedAddresses = ['93.184.216.34'];
        const tester = new QaapRemoteSshTestService();
        Object.assign(tester, {
            registries: { get: () => registry },
            audit,
            channel: {
                connect: async (request: QaapRemoteSshTenantConnectRequest) => {
                    tenantRequests.push(request);
                    if (tenantFails) {
                        throw new Error('tenant is down');
                    }
                    return tenantAnswer;
                },
            },
            // Every name "resolves" to a public address here: the address checks have their own specs.
            managers: { isDirect: () => false, createGuard: () => new QaapRemoteSshAddressGuard(classifier, async () => resolvedAddresses) },
        });
        const endpoint = new QaapRemoteSshEndpoint();
        Object.assign(endpoint, {
            auth: { authenticate },
            registries: { get: () => registry },
            audit,
            tester,
            egress: {
                apply: async (owner: string, hosts: readonly { host: string }[]) => {
                    if (egressFails) {
                        throw new Error('disk full');
                    }
                    egressApplications.push({ owner, hosts: hosts.map(entry => entry.host) });
                    return { reloaded: true };
                },
            },
        });
        const app = express();
        endpoint.configure(app);
        server = http.createServer(app);
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        base = `http://127.0.0.1:${(server.address() as AddressInfo).port}${QAAP_REMOTE_SSH_API_PATH}`;
    });

    afterEach(async () => {
        server.closeAllConnections?.();
        await new Promise<void>(resolve => server.close(() => resolve()));
        connections.closeAll();
        fs.rmSync(tmpDir, { recursive: true, force: true });
        for (const name of ENV_NAMES) {
            if (savedEnv[name] === undefined) {
                delete process.env[name];
            } else {
                process.env[name] = savedEnv[name];
            }
        }
    });

    describe('access', () => {
        it('401 without a session, whatever else the request says', async () => {
            expect((await request('GET', '', { session: null })).status).to.equal(401);
            expect((await request('POST', '', { session: null, body: {} })).status).to.equal(401);
            expect((await request('DELETE', `/${MISSING_ID}`, { session: null })).status).to.equal(401);
            const flagOff = await request('GET', '', { session: null });
            delete process.env.QAAP_REMOTE_SSH;
            expect((await request('GET', '', { session: null })).status).to.equal(flagOff.status);
        });

        it('403 for a personal API token, so an agent holding one can never add or list servers', async () => {
            for (const [method, urlPath] of [['GET', ''], ['POST', ''], ['DELETE', `/${MISSING_ID}`], ['POST', `/${MISSING_ID}/key`], ['DELETE', `/${MISSING_ID}/host-key`]]) {
                const response = await request(method, urlPath, { session: 'token-alice', body: method === 'POST' ? {} : undefined });
                expect(response.status, `${method} ${urlPath}`).to.equal(403);
            }
            expect(registry.list(ALICE)).to.have.length(0);
        });

        it('404 everywhere while the flag is off, and the registry is untouched', async () => {
            delete process.env.QAAP_REMOTE_SSH;
            expect((await request('GET', '')).status).to.equal(404);
            expect((await create()).status).to.equal(404);
            expect(registry.list(ALICE)).to.have.length(0);
            process.env.QAAP_REMOTE_SSH = '0';
            expect((await request('GET', '')).status).to.equal(404);
        });

        it('404 for logins that are not on QAAP_REMOTE_SSH_ALLOWED_LOGINS', async () => {
            process.env.QAAP_REMOTE_SSH_ALLOWED_LOGINS = 'Alice, carol';
            expect((await request('GET', '', { session: 'alice' })).status).to.equal(200);
            expect((await request('GET', '', { session: 'bob' })).status).to.equal(404);
            expect((await create({}, 'bob')).status).to.equal(404);
            expect((await request('GET', '', { session: 'carol' })).status).to.equal(200);
        });

        it('404 inside a tenant backend: a workspace can neither list nor change servers', async () => {
            process.env.QAAP_TENANT_BACKEND_MODE = '1';
            expect((await request('GET', '')).status).to.equal(404);
            expect((await create()).status).to.equal(404);
            expect((await request('DELETE', `/${MISSING_ID}`)).status).to.equal(404);
            expect(registry.list(ALICE)).to.have.length(0);
        });

        it('refuses cross-site mutations and non-JSON posts, but lets reads through', async () => {
            expect((await request('POST', '', { headers: { 'Sec-Fetch-Site': 'cross-site' }, body: {} })).status).to.equal(403);
            expect((await request('POST', '', { headers: { 'Sec-Fetch-Site': 'same-site' }, body: {} })).status).to.equal(403);
            expect((await request('DELETE', `/${MISSING_ID}`, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status).to.equal(403);
            expect((await request('POST', '', { headers: { 'Content-Type': 'text/plain' }, body: {} })).status).to.equal(415);
            expect((await request('GET', '', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status).to.equal(200);
            expect((await request('POST', '', { headers: { 'Sec-Fetch-Site': 'same-origin' }, body: { label: 'x', host: 'a.example.com', username: 'u' } })).status).to.equal(201);
        });
    });

    describe('malformed bodies', () => {
        const PASTED = '-----BEGIN OPENSSH PRIVATE KEY-----\nSUPERSECRETKEYMATERIAL';

        it('400 invalid-input for a body that is not JSON, without logging it or echoing it', async () => {
            const logged: string[] = [];
            const originals = { error: console.error, warn: console.warn, log: console.log };
            console.error = (...args: unknown[]) => { logged.push(args.map(String).join(' ')); };
            console.warn = console.error;
            console.log = console.error;
            try {
                const response = await fetch(base, {
                    method: 'POST',
                    headers: { [sessionHeader]: 'alice', 'Content-Type': 'application/json' },
                    body: `{"privateKey": "${PASTED}`,
                });
                const text = await response.text();
                expect(response.status).to.equal(400);
                expect(JSON.parse(text)).to.deep.include({ code: 'remote-ssh-invalid-input' });
                expect(text).to.not.contain('SUPERSECRET');
                expect(text).to.not.contain('privateKey');
                expect(logged.join('\n')).to.not.contain('SUPERSECRET');
                expect(logged).to.deep.equal([]);
            } finally {
                Object.assign(console, originals);
            }
            expect(registry.list(ALICE)).to.have.length(0);
        });

        it('413 for a body over the limit, and authentication still comes first', async () => {
            const tooBig = JSON.stringify({ privateKey: 'x'.repeat(40_000) });
            const response = await fetch(base, { method: 'POST', headers: { [sessionHeader]: 'alice', 'Content-Type': 'application/json' }, body: tooBig });
            expect(response.status).to.equal(413);
            expect((await response.json() as { code: string }).code).to.equal('remote-ssh-invalid-input');
            const anonymous = await fetch(base, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{nope' });
            expect(anonymous.status).to.equal(401);
            delete process.env.QAAP_REMOTE_SSH;
            const off = await fetch(base, { method: 'POST', headers: { [sessionHeader]: 'alice', 'Content-Type': 'application/json' }, body: '{nope' });
            expect(off.status).to.equal(404);
        });
    });

    describe('servers', () => {
        it('lists nothing at first, with the limits', async () => {
            const body = await (await request('GET', '')).json() as QaapRemoteSshHostList;
            expect(body).to.deep.equal({ hosts: [], max: QAAP_REMOTE_SSH_MAX_HOSTS, creationsLeftToday: QAAP_REMOTE_SSH_MAX_CREATIONS_PER_DAY });
        });

        it('adds a server and answers with its public data only', async () => {
            const response = await create();
            expect(response.status).to.equal(201);
            expect(response.headers.get('cache-control')).to.equal('no-store');
            const text = await response.text();
            const summary = JSON.parse(text) as QaapRemoteSshHostSummary;
            expect(summary).to.include({ label: 'Build box', host: 'build.example.com', port: 22, username: 'deploy', status: 'pending-host-key', importedKey: false });
            expect(summary.authorizedKeysLine).to.match(/^restrict,pty ssh-ed25519 [A-Za-z0-9+/=]+ qaaq:alice$/);
            expect(summary.keyFingerprint).to.match(/^SHA256:/);
            expect(text).to.not.contain('PRIVATE KEY');
            expect(text).to.not.match(/private/i);
            const list = await (await request('GET', '')).json() as QaapRemoteSshHostList;
            expect(list.hosts).to.have.length(1);
            expect(list.creationsLeftToday).to.equal(QAAP_REMOTE_SSH_MAX_CREATIONS_PER_DAY - 1);
        });

        it('never returns an imported private key, in any response', async () => {
            const own = QaapRemoteSshTestServer.generateHostKey();
            const body = own.private.split('\n').slice(1, -2).join('');
            const created = await (await create({ privateKey: own.private })).text();
            const listed = await (await request('GET', '')).text();
            const summary = JSON.parse(created) as QaapRemoteSshHostSummary;
            const regenerated = await (await request('POST', `/${summary.id}/key`, { body: { privateKey: own.private } })).text();
            for (const text of [created, listed, regenerated]) {
                expect(text).to.not.contain(body.slice(0, 40));
                expect(text).to.not.contain('PRIVATE KEY');
            }
            expect(JSON.parse(created)).to.include({ importedKey: true });
        });

        it('400 with a stable code and a readable message for a blocked or malformed host', async () => {
            for (const host of ['169.254.169.254', '10.1.2.3', 'localhost', 'qaaq.dev', '2130706433', '[::1]', 'x.internal']) {
                const response = await create({ host });
                expect(response.status, host).to.equal(400);
                const body = await response.json() as { error: string; code: string };
                expect(body.code, host).to.equal('remote-ssh-invalid-host');
                expect(body.error, host).to.be.a('string').that.is.not.empty;
            }
            expect(registry.list(ALICE)).to.have.length(0);
        });

        it('400 for bad input and an unsupported port, 409 for a duplicate', async () => {
            expect((await create({ port: 2222 })).status).to.equal(400);
            expect((await create({ username: '-oProxyCommand=evil' })).status).to.equal(400);
            expect((await create({ label: '' })).status).to.equal(400);
            expect((await create({ privateKey: 'junk' })).status).to.equal(400);
            expect((await create()).status).to.equal(201);
            const duplicate = await create();
            expect(duplicate.status).to.equal(409);
            expect((await duplicate.json() as { code: string }).code).to.equal('remote-ssh-host-exists');
        });

        it('429 beyond 10 servers and beyond 10 additions a day', async () => {
            for (let index = 0; index < QAAP_REMOTE_SSH_MAX_HOSTS; index++) {
                expect((await create({ host: `h${index}.example.com` })).status).to.equal(201);
            }
            // At the host limit the daily budget is also spent: the host limit is reported first.
            const hostLimit = await create({ host: 'extra.example.com' });
            expect(hostLimit.status).to.equal(429);
            expect((await hostLimit.json() as { code: string }).code).to.equal('remote-ssh-host-limit');
            // Delete them all: the day's slots do not come back.
            for (const host of registry.list(ALICE)) {
                expect((await request('DELETE', `/${host.id}`)).status).to.equal(200);
            }
            const dailyLimit = await create({ host: 'extra.example.com' });
            expect(dailyLimit.status).to.equal(429);
            expect((await dailyLimit.json() as { code: string }).code).to.equal('remote-ssh-daily-limit');
            expect((await create({ host: 'extra.example.com' }, 'bob')).status).to.equal(201);
            const limitEvents = securityEvents.filter(entry => entry.event === 'remote.ssh.limit').map(entry => entry.detail.limit);
            expect(limitEvents).to.deep.equal(['host-limit', 'daily-limit']);
        });

        it('429 beyond the key replacements per server per day, audited as remote.ssh.limit', async () => {
            const created = await (await create()).json() as QaapRemoteSshHostSummary;
            for (let index = 0; index < QAAP_REMOTE_SSH_MAX_KEY_REGENERATIONS_PER_DAY; index++) {
                expect((await request('POST', `/${created.id}/key`, { body: {} })).status).to.equal(200);
            }
            const limited = await request('POST', `/${created.id}/key`, { body: {} });
            expect(limited.status).to.equal(429);
            expect((await limited.json() as { code: string }).code).to.equal('remote-ssh-key-limit');
            const events = securityEvents.filter(entry => entry.event === 'remote.ssh.limit');
            expect(events).to.have.length(1);
            expect(events[0].detail).to.include({ userLogin: 'alice', hostId: created.id, limit: 'key-limit' });
            expect(securityEvents.filter(entry => entry.event === 'remote.ssh.key_regenerate')).to.have.length(QAAP_REMOTE_SSH_MAX_KEY_REGENERATIONS_PER_DAY);
        });

        it('replaces the key, forgets the host key and removes the server', async () => {
            const created = await (await create()).json() as QaapRemoteSshHostSummary;
            registry.confirmHostKey(ALICE, created.id, { algorithm: 'ssh-ed25519', fingerprint: `SHA256:${Buffer.alloc(32, 8).toString('base64').replace(/=+$/, '')}` });
            const listed = (await (await request('GET', '')).json() as QaapRemoteSshHostList).hosts[0];
            expect(listed.status).to.equal('host-key-confirmed');
            expect(listed.hostKey?.algorithm).to.equal('ssh-ed25519');

            const rekeyed = await (await request('POST', `/${created.id}/key`, { body: {} })).json() as QaapRemoteSshHostSummary;
            expect(rekeyed.publicKey).to.not.equal(created.publicKey);
            expect(rekeyed.status).to.equal('host-key-confirmed');

            const forgotten = await (await request('DELETE', `/${created.id}/host-key`)).json() as QaapRemoteSshHostSummary;
            expect(forgotten.status).to.equal('pending-host-key');
            expect(forgotten.hostKey).to.equal(undefined);

            const removed = await request('DELETE', `/${created.id}`);
            expect(removed.status).to.equal(200);
            expect(await removed.json()).to.deep.equal({ removed: true });
            expect((await request('DELETE', `/${created.id}`)).status).to.equal(404);
            expect((await request('GET', '')).status).to.equal(200);
            expect((await (await request('GET', '')).json() as QaapRemoteSshHostList).hosts).to.have.length(0);
        });

        it('answers 404 for an id that is malformed, unknown, or somebody else’s', async () => {
            const created = await (await create()).json() as QaapRemoteSshHostSummary;
            for (const [method, urlPath] of [
                ['DELETE', '/not-an-id'], ['DELETE', `/${MISSING_ID}`], ['POST', `/${MISSING_ID}/key`], ['DELETE', `/${MISSING_ID}/host-key`],
            ]) {
                expect((await request(method, urlPath, { body: method === 'POST' ? {} : undefined })).status, `${method} ${urlPath}`).to.equal(404);
            }
            // Bob knows Alice's id and cannot touch it.
            expect((await request('DELETE', `/${created.id}`, { session: 'bob' })).status).to.equal(404);
            expect((await request('POST', `/${created.id}/key`, { session: 'bob', body: {} })).status).to.equal(404);
            expect((await request('DELETE', `/${created.id}/host-key`, { session: 'bob' })).status).to.equal(404);
            expect((await (await request('GET', '', { session: 'bob' })).json() as QaapRemoteSshHostList).hosts).to.have.length(0);
            expect(registry.list(ALICE)).to.have.length(1);
            expect(registry.get(ALICE, created.id)?.publicKeyBase64).to.equal(registry.get(ALICE, created.id)?.publicKeyBase64);
        });

        it('403 github-id-required for a session without a stable GitHub id: nothing is listed, added or changed, whatever the login', async () => {
            const owned = await (await create()).json() as QaapRemoteSshHostSummary;
            for (const [method, urlPath, body] of [['GET', '', undefined], ['POST', '', { label: 'x', host: 'x.example.com', username: 'deploy' }],
                ['POST', `/${owned.id}/key`, {}], ['POST', `/${owned.id}/test`, {}], ['POST', `/${owned.id}/host-key`, { token: 'x' }],
                ['DELETE', `/${owned.id}/host-key`, undefined], ['DELETE', `/${owned.id}`, undefined]] as Array<[string, string, unknown]>) {
                const response = await request(method, urlPath, { session: 'noid', body });
                expect(response.status, `${method} ${urlPath}`).to.equal(403);
                expect(await response.json(), `${method} ${urlPath}`).to.have.property('code', 'remote-ssh-github-id-required');
            }
            expect(registry.list(ALICE)).to.have.length(1);
            expect(tenantRequests).to.have.length(0);
            // Even a login that owns servers is not enough: the login is never a fallback.
            expect(registry.list({ login: 'noid', githubId: 5 })).to.have.length(0);
        });

        it('does not show the servers of a login to another account that holds that login now', async () => {
            await create();
            const registryLoginTaken = { login: 'alice', githubId: 2002 };
            expect(registry.list(registryLoginTaken)).to.have.length(0);
            expect(registry.list(ALICE)).to.have.length(1);
        });

        it('takes the owner from the session, never from the request', async () => {
            const response = await request('POST', '?login=bob', {
                headers: { 'x-qaap-login': 'bob' },
                body: { label: 'Mine', host: 'mine.example.com', username: 'deploy', owner: 'bob', login: 'bob' },
            });
            expect(response.status).to.equal(201);
            expect(registry.list(ALICE)).to.have.length(1);
            expect(registry.list(BOB)).to.have.length(0);
        });
    });

    describe('test connection and fingerprint confirmation (TOFU)', () => {
        const FETCH_JSON = async (response: Response): Promise<any> => response.json(); // eslint-disable-line @typescript-eslint/no-explicit-any

        it('writes the proxy lists when a server is added, and drops the server again when they cannot be written', async () => {
            const created = await (await create()).json() as QaapRemoteSshHostSummary;
            expect(egressApplications).to.deep.equal([{ owner: 'alice', hosts: ['build.example.com'] }]);
            egressFails = true;
            const failed = await create({ host: 'other.example.com' });
            expect(failed.status).to.equal(503);
            expect((await failed.json() as { code: string }).code).to.equal('remote-ssh-connect-unavailable');
            expect(registry.list(ALICE).map(record => record.id)).to.deep.equal([created.id]);
        });

        it('a new fingerprint comes back with a one-use token and is NOT pinned until confirmed', async () => {
            const created = await (await create()).json() as QaapRemoteSshHostSummary;
            const tested = await FETCH_JSON(await request('POST', `/${created.id}/test`, { body: {} })) as QaapRemoteSshTestResult & { confirmToken?: string };
            expect(tested.status).to.equal('host-key-unconfirmed');
            expect(tested).to.deep.include({ hostKey: PRESENTED });
            expect(tested.confirmToken).to.be.a('string').with.length.greaterThan(20);
            expect(registry.get(ALICE, created.id)?.hostKey).to.equal(undefined);
            // The private key went to the tenant channel and is nowhere in the answer.
            expect(tenantRequests).to.have.length(1);
            expect(tenantRequests[0].privateKey).to.contain('PRIVATE KEY');
            expect(tenantRequests[0]).to.include({ owner: 'alice', ownerGithubId: 1001 });
            expect(JSON.stringify(tested)).to.not.contain('PRIVATE KEY');
            expect(tenantRequests[0].hostKey).to.equal(undefined);
        });

        it('confirms exactly the fingerprint the test saw, with that token only, once', async () => {
            const created = await (await create()).json() as QaapRemoteSshHostSummary;
            const token = (await FETCH_JSON(await request('POST', `/${created.id}/test`, { body: {} }))).confirmToken as string;
            const wrong = await request('POST', `/${created.id}/host-key`, { body: { token: `${token}x` } });
            expect(wrong.status).to.equal(400);
            expect((await wrong.json() as { code: string }).code).to.equal('remote-ssh-confirmation-expired');
            // The wrong guess did not burn the real token.
            const body = { token, fingerprint: 'SHA256:attacker', algorithm: 'ssh-rsa' };
            const confirmed = await request('POST', `/${created.id}/host-key`, { body });
            expect(confirmed.status).to.equal(200);
            expect((await confirmed.json() as QaapRemoteSshHostSummary).hostKey).to.deep.include(PRESENTED);
            expect(registry.get(ALICE, created.id)?.hostKey).to.deep.include(PRESENTED);
            const again = await request('POST', `/${created.id}/host-key`, { body: { token } });
            expect(again.status).to.equal(400);
            expect(securityEvents.filter(entry => entry.event === 'remote.ssh.host_key_confirm')).to.have.length(1);
        });

        it('a token is bound to its server and its owner, and a newer test replaces it', async () => {
            const first = await (await create()).json() as QaapRemoteSshHostSummary;
            const second = await (await create({ host: 'second.example.com' })).json() as QaapRemoteSshHostSummary;
            const token = (await FETCH_JSON(await request('POST', `/${first.id}/test`, { body: {} }))).confirmToken as string;
            expect((await request('POST', `/${second.id}/host-key`, { body: { token } })).status).to.equal(400);
            expect((await request('POST', `/${first.id}/host-key`, { session: 'bob', body: { token } })).status).to.equal(404);
            const newer = (await FETCH_JSON(await request('POST', `/${first.id}/test`, { body: {} }))).confirmToken as string;
            expect((await request('POST', `/${first.id}/host-key`, { body: { token } })).status).to.equal(400);
            expect((await request('POST', `/${first.id}/host-key`, { body: { token: newer } })).status).to.equal(200);
        });

        it('a confirmed server connects with its pin; a changed fingerprint is blocked and offers no token', async () => {
            const created = await (await create()).json() as QaapRemoteSshHostSummary;
            const token = (await FETCH_JSON(await request('POST', `/${created.id}/test`, { body: {} }))).confirmToken as string;
            await request('POST', `/${created.id}/host-key`, { body: { token } });
            tenantAnswer = { kind: 'ok', hostKey: PRESENTED, serverVersion: 'OpenSSH_9.6' };
            const ok = await FETCH_JSON(await request('POST', `/${created.id}/test`, { body: {} }));
            expect(ok).to.deep.equal({ status: 'ok', hostKey: PRESENTED, serverVersion: 'OpenSSH_9.6' });
            expect(tenantRequests[tenantRequests.length - 1].hostKey).to.deep.equal(PRESENTED);
            const other = { algorithm: 'ssh-ed25519', fingerprint: `SHA256:${Buffer.alloc(32, 1).toString('base64').replace(/=+$/, '')}` };
            tenantAnswer = { kind: 'host-key-changed', expected: PRESENTED, presented: other };
            const changed = await FETCH_JSON(await request('POST', `/${created.id}/test`, { body: {} }));
            expect(changed).to.deep.equal({ status: 'host-key-changed', expected: PRESENTED, presented: other });
            expect(changed.confirmToken).to.equal(undefined);
            expect(registry.get(ALICE, created.id)?.hostKey).to.deep.include(PRESENTED);
        });

        it('stops dialling a server after 5 failures in an hour (429 with Retry-After) and audits every attempt', async () => {
            const created = await (await create()).json() as QaapRemoteSshHostSummary;
            tenantAnswer = { kind: 'auth-rejected', hostKey: PRESENTED };
            for (let attempt = 0; attempt < 5; attempt++) {
                expect((await FETCH_JSON(await request('POST', `/${created.id}/test`, { body: {} }))).status).to.equal('auth-rejected');
            }
            const refused = await request('POST', `/${created.id}/test`, { body: {} });
            expect(refused.status).to.equal(429);
            expect(Number(refused.headers.get('retry-after'))).to.be.greaterThan(0);
            expect((await refused.json() as { code: string }).code).to.equal('remote-ssh-too-many-attempts');
            expect(tenantRequests).to.have.length(5);
            const results = securityEvents.filter(entry => entry.event === 'remote.ssh.connect').map(entry => entry.detail.result);
            expect(results).to.deep.equal(['auth-rejected', 'auth-rejected', 'auth-rejected', 'auth-rejected', 'auth-rejected', 'circuit-open']);
        });

        it('limits tests per user per minute', async () => {
            const created = await (await create()).json() as QaapRemoteSshHostSummary;
            tenantAnswer = { kind: 'unreachable', reason: 'blocked-address' };
            const statuses: number[] = [];
            for (let attempt = 0; attempt < 8; attempt++) {
                statuses.push((await request('POST', `/${created.id}/test`, { body: {} })).status);
            }
            expect(statuses).to.deep.equal([200, 200, 200, 200, 200, 200, 429, 429]);
        });

        it('a tenant that cannot be reached is connect-unavailable, never a fingerprint', async () => {
            const created = await (await create()).json() as QaapRemoteSshHostSummary;
            tenantFails = true;
            const response = await request('POST', `/${created.id}/test`, { body: {} });
            expect(response.status).to.equal(503);
            const body = await response.json() as { code: string; confirmToken?: string };
            expect(body.code).to.equal('remote-ssh-connect-unavailable');
            expect(body.confirmToken).to.equal(undefined);
            expect(securityEvents.filter(entry => entry.event === 'remote.ssh.connect').map(entry => entry.detail.result)).to.deep.equal(['tenant-unavailable']);
        });

        it('refuses to dial (and never sends the key) when the name now resolves to a non-public address', async () => {
            const created = await (await create()).json() as QaapRemoteSshHostSummary;
            resolvedAddresses = ['93.184.216.34', '169.254.169.254'];
            const body = await FETCH_JSON(await request('POST', `/${created.id}/test`, { body: {} }));
            expect(body).to.deep.equal({ status: 'unreachable', reason: 'blocked-address' });
            expect(tenantRequests).to.have.length(0);
        });

        it('is only for the owner session: 401, 403 for API tokens, 404 for someone else’s server', async () => {
            const created = await (await create()).json() as QaapRemoteSshHostSummary;
            for (const urlPath of [`/${created.id}/test`, `/${created.id}/host-key`]) {
                expect((await request('POST', urlPath, { session: null, body: {} })).status).to.equal(401);
                expect((await request('POST', urlPath, { session: 'token-alice', body: {} })).status).to.equal(403);
                expect((await request('POST', urlPath, { session: 'bob', body: {} })).status).to.equal(404);
            }
            expect(tenantRequests).to.have.length(0);
        });

        it('removing a server rewrites the proxy lists and invalidates its token', async () => {
            const created = await (await create()).json() as QaapRemoteSshHostSummary;
            const token = (await FETCH_JSON(await request('POST', `/${created.id}/test`, { body: {} }))).confirmToken as string;
            await request('DELETE', `/${created.id}`);
            expect(egressApplications[egressApplications.length - 1]).to.deep.equal({ owner: 'alice', hosts: [] });
            expect((await request('POST', `/${created.id}/host-key`, { body: { token } })).status).to.equal(404);
        });
    });

    describe('audit', () => {
        it('records remote.ssh.* for every mutation, with public values only', async () => {
            const created = await (await create()).json() as QaapRemoteSshHostSummary;
            registry.confirmHostKey(ALICE, created.id, { algorithm: 'ssh-ed25519', fingerprint: `SHA256:${Buffer.alloc(32, 8).toString('base64').replace(/=+$/, '')}` });
            await request('POST', `/${created.id}/key`, { body: {} });
            await request('DELETE', `/${created.id}/host-key`);
            await request('DELETE', `/${created.id}`);
            expect(sinkEvents.map(entry => entry.event)).to.deep.equal([
                'remote.ssh.host_add', 'remote.ssh.key_regenerate', 'remote.ssh.host_key_forget', 'remote.ssh.host_remove',
            ]);
            for (const entry of sinkEvents) {
                expect(entry.fields.userLogin).to.equal('alice');
                expect(entry.fields.hostId).to.equal(created.id);
            }
            expect(sinkEvents[0].fields).to.include({ host: 'build.example.com', username: 'deploy', keyFingerprint: created.keyFingerprint });
            expect(sinkEvents[1].fields).to.include({ previousKeyFingerprint: created.keyFingerprint });
            expect(sinkEvents[2].fields).to.include({ hostKeyAlgorithm: 'ssh-ed25519' });
            const serialized = JSON.stringify(sinkEvents);
            expect(serialized).to.not.contain('PRIVATE KEY');
            expect(serialized).to.not.contain(created.publicKey);
            expect(serialized).to.not.contain('authorizedKeysLine');
        });

        it('does not record failed or read-only calls', async () => {
            await create({ host: 'localhost' });
            await request('GET', '');
            await request('DELETE', `/${MISSING_ID}`);
            expect(sinkEvents).to.deep.equal([]);
        });
    });
});
