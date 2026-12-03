// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as express from '@theia/core/shared/express';
import {
    QAAP_REMOTE_SSH_TENANT_CONNECT_PATH,
    QAAP_REMOTE_SSH_TENANT_REQUEST_HEADER,
    QaapRemoteSshConnectOutcome,
    QaapRemoteSshHostKeyPin,
} from '../common/qaap-remote-ssh-protocol';
import { QaapRemoteHostKeyPolicy } from './qaap-remote-host-key';
import { QaapRemoteSshAddressClassifier } from './qaap-remote-ssh-address-classifier';
import type { QaapRemoteSshConnectRequest } from './qaap-remote-ssh-connection-manager';
import { QaapRemoteSshHostValidator } from './qaap-remote-ssh-host-validator';
import { QaapRemoteSshTenantConnector } from './qaap-remote-ssh-tenant-connector';
import { QaapRemoteSshTenantEndpoint } from './qaap-remote-ssh-tenant-endpoint';
import { QaapRemoteSshTenantRequest } from './qaap-remote-ssh-tenant-request';

const SECRET = 'tenant-secret-'.padEnd(48, 'x');
const HOST_ID = '11111111-2222-4333-8444-555555555555';
const PRIVATE_KEY = '-----BEGIN OPENSSH PRIVATE KEY-----\nTOP-SECRET-KEY-MATERIAL\n-----END OPENSSH PRIVATE KEY-----\n';
const PIN: QaapRemoteSshHostKeyPin = { algorithm: 'ssh-ed25519', fingerprint: `SHA256:${Buffer.alloc(32, 7).toString('base64').replace(/=+$/, '')}` };

describe('QaapRemoteSshTenantEndpoint (tenant backend side of "connect")', () => {
    const ENV_NAMES = ['QAAP_REMOTE_SSH', 'QAAP_TENANT_BACKEND_MODE', 'QAAP_TENANT_BACKEND_SECRET', 'QAAP_TENANT_LOGIN', 'QAAP_TENANT_GITHUB_ID'];
    const saved: Record<string, string | undefined> = {};
    let server: http.Server;
    let base: string;
    let received: Array<{ request: QaapRemoteSshConnectRequest; keyText: string; pin: QaapRemoteSshHostKeyPin | undefined }>;
    let outcome: QaapRemoteSshConnectOutcome;
    let logged: string[];
    const originals = { log: console.log, info: console.info, warn: console.warn, error: console.error };

    const body = (overrides: Record<string, unknown> = {}): string => JSON.stringify({
        owner: 'alice', ownerGithubId: 1001, hostId: HOST_ID, host: 'build.example.com', port: 22, username: 'deploy', privateKey: PRIVATE_KEY, ...overrides,
    });

    const post = async (payload: string, header?: string, contentType = 'application/octet-stream'): Promise<Response> =>
        fetch(`${base}${QAAP_REMOTE_SSH_TENANT_CONNECT_PATH}`, {
            method: 'POST',
            headers: { 'content-type': contentType, ...(header ? { [QAAP_REMOTE_SSH_TENANT_REQUEST_HEADER]: header } : {}) },
            body: payload,
        });
    const signed = (payload: string, login = 'alice', secret = SECRET): string => QaapRemoteSshTenantRequest.sign(login, secret, payload);

    beforeEach(async () => {
        for (const name of ENV_NAMES) {
            saved[name] = process.env[name];
            delete process.env[name];
        }
        process.env.QAAP_REMOTE_SSH = '1';
        process.env.QAAP_TENANT_BACKEND_MODE = '1';
        process.env.QAAP_TENANT_BACKEND_SECRET = SECRET;
        process.env.QAAP_TENANT_LOGIN = 'alice';
        received = [];
        logged = [];
        outcome = { kind: 'host-key-unconfirmed', hostKey: PIN };
        for (const key of ['log', 'info', 'warn', 'error'] as const) {
            console[key] = (...args: unknown[]): void => { logged.push(args.map(String).join(' ')); };
        }
        const validator = new QaapRemoteSshHostValidator();
        Object.assign(validator, { classifier: new QaapRemoteSshAddressClassifier() });
        const connector = new QaapRemoteSshTenantConnector();
        Object.assign(connector, {
            policy: new QaapRemoteHostKeyPolicy(),
            validator,
            managers: {
                get: () => ({
                    test: async (request: QaapRemoteSshConnectRequest, _verifier: unknown, pin?: QaapRemoteSshHostKeyPin) => {
                        received.push({ request, keyText: request.privateKey.toString('utf8'), pin });
                        return outcome;
                    },
                }),
            },
        });
        const endpoint = new QaapRemoteSshTenantEndpoint();
        Object.assign(endpoint, { connector });
        const app = express();
        endpoint.configure(app);
        server = http.createServer(app);
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterEach(async () => {
        Object.assign(console, originals);
        server.closeAllConnections?.();
        await new Promise<void>(resolve => server.close(() => resolve()));
        for (const name of ENV_NAMES) {
            if (saved[name] === undefined) {
                delete process.env[name];
            } else {
                process.env[name] = saved[name];
            }
        }
    });

    it('serves a request signed with the tenant secret and answers with the outcome only', async () => {
        const payload = body();
        const response = await post(payload, signed(payload));
        expect(response.status).to.equal(200);
        expect(response.headers.get('cache-control')).to.equal('no-store');
        expect(await response.json()).to.deep.equal(outcome);
        expect(received).to.have.length(1);
        expect(received[0].keyText).to.equal(PRIVATE_KEY);
        expect(received[0].request).to.include({ owner: 'alice', ownerGithubId: 1001, hostId: HOST_ID, host: 'build.example.com', port: 22, username: 'deploy' });
        expect(received[0].pin).to.equal(undefined);
    });

    it('refuses a request without a valid owner GitHub id (fail closed) and never reaches the connection manager', async () => {
        for (const ownerGithubId of [undefined, 0, -1, 1.5, '1001', null, Number.MAX_SAFE_INTEGER + 2]) {
            const payload = JSON.stringify({ ...JSON.parse(body()), ownerGithubId });
            expect((await post(payload, signed(payload))).status, String(ownerGithubId)).to.equal(400);
        }
        expect(received).to.have.length(0);
    });

    it('refuses a server bound to another account than the tenant\'s own when the tenant knows its account id', async () => {
        process.env.QAAP_TENANT_GITHUB_ID = '1001';
        const mine = body();
        expect((await post(mine, signed(mine))).status).to.equal(200);
        const theirs = body({ ownerGithubId: 2002 });
        expect((await post(theirs, signed(theirs))).status).to.equal(400);
        expect(received).to.have.length(1);
    });

    it('passes the confirmed host key to the per-connection verifier', async () => {
        const payload = body({ hostKey: PIN });
        await post(payload, signed(payload));
        expect(received[0].pin).to.deep.equal(PIN);
    });

    it('is 404 while the flag is off and outside a tenant backend', async () => {
        const payload = body();
        delete process.env.QAAP_REMOTE_SSH;
        expect((await post(payload, signed(payload))).status).to.equal(404);
        process.env.QAAP_REMOTE_SSH = '1';
        delete process.env.QAAP_TENANT_BACKEND_MODE;
        expect((await post(payload, signed(payload))).status).to.equal(404);
        expect(received).to.have.length(0);
    });

    it('is 401 without a signature, with a wrong one (secret, tenant, body) and on replay', async () => {
        const payload = body();
        expect((await post(payload)).status).to.equal(401);
        expect((await post(payload, signed(payload, 'alice', `${SECRET}!`))).status).to.equal(401);
        expect((await post(payload, signed(payload, 'bob'))).status).to.equal(401);
        expect((await post(body({ host: 'other.example.com' }), signed(payload))).status).to.equal(401);
        const header = signed(payload);
        expect((await post(payload, header)).status).to.equal(200);
        expect((await post(payload, header)).status).to.equal(401);
        expect(received).to.have.length(1);
    });

    it('is 401 when the tenant has no usable secret (never an open door)', async () => {
        const payload = body();
        const header = signed(payload);
        process.env.QAAP_TENANT_BACKEND_SECRET = 'short';
        expect((await post(payload, header)).status).to.equal(401);
        delete process.env.QAAP_TENANT_BACKEND_SECRET;
        expect((await post(payload, header)).status).to.equal(401);
    });

    it('refuses what the tenant must never dial: wrong owner, other ports, private or odd hosts, bad user names, bad pins', async () => {
        const bad: Record<string, unknown>[] = [
            { owner: 'bob' }, { port: 2222 }, { port: '22' }, { host: '10.0.0.5' }, { host: 'localhost' }, { host: '169.254.169.254' },
            { host: '93.184.216.34\nevil.com' }, { username: '-oProxyCommand=x' }, { username: 'a b' }, { username: '' }, { hostId: 'nope' },
            { privateKey: '' }, { privateKey: 'x'.repeat(20_000) }, { hostKey: 'ssh-ed25519' }, { hostKey: { algorithm: 'ssh-ed25519', fingerprint: 'SHA256:short' } },
            { hostKey: { algorithm: 'not a key type!', fingerprint: PIN.fingerprint } },
        ];
        for (const overrides of bad) {
            const payload = body(overrides);
            const response = await post(payload, signed(payload));
            expect(response.status, JSON.stringify(overrides).slice(0, 80)).to.equal(400);
        }
        expect(received).to.have.length(0);
    });

    it('never logs or echoes the private key, even when the connection fails or the request is refused', async () => {
        const responses: string[] = [];
        for (const result of [outcome, { kind: 'auth-rejected', hostKey: PIN } as QaapRemoteSshConnectOutcome, { kind: 'unreachable', reason: 'timeout' } as QaapRemoteSshConnectOutcome]) {
            outcome = result;
            const payload = body();
            responses.push(await (await post(payload, signed(payload))).text());
        }
        const refused = body({ port: 2222 });
        responses.push(await (await post(refused, signed(refused))).text());
        responses.push(await (await post(body())).text());
        responses.push(await (await post('{not json', signed('{not json'))).text());
        for (const text of [...responses, ...logged]) {
            expect(text).to.not.contain('TOP-SECRET-KEY-MATERIAL');
            expect(text).to.not.contain('PRIVATE KEY');
        }
    });
});
