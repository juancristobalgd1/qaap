// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as http from 'http';
import type { AddressInfo } from 'net';
import { QAAP_REMOTE_SSH_TENANT_CONNECT_PATH, QAAP_REMOTE_SSH_TENANT_REQUEST_HEADER } from '@theia/qaap-remote/lib/common/qaap-remote-ssh-protocol';
import type { QaapRemoteSshTenantConnectRequest } from '@theia/qaap-remote/lib/node/qaap-remote-ssh-seams';
import { QaapRemoteSshTenantRequest } from '@theia/qaap-remote/lib/node/qaap-remote-ssh-tenant-request';
import { QaapRemoteSshTenantChannelImpl } from './qaap-remote-ssh-tenant-channel';

describe('QaapRemoteSshTenantChannelImpl', () => {
    const SECRET = 'alice-tenant-secret-'.padEnd(64, 'q');
    const PIN = { algorithm: 'ssh-ed25519', fingerprint: `SHA256:${Buffer.alloc(32, 3).toString('base64').replace(/=+$/, '')}` };
    const request: QaapRemoteSshTenantConnectRequest = {
        owner: 'alice', ownerGithubId: 1001, hostId: '11111111-2222-4333-8444-555555555555', host: 'build.example.com', port: 22, username: 'deploy',
        privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nTOP-SECRET\n-----END OPENSSH PRIVATE KEY-----\n',
    };
    let tenant: http.Server;
    let seen: Array<{ path?: string; header?: string; body: Buffer }>;
    let reply: { status: number; body: string };
    let ensured: string[];
    let perTenant: boolean;
    let channel: QaapRemoteSshTenantChannelImpl;

    beforeEach(async () => {
        seen = [];
        ensured = [];
        perTenant = true;
        reply = { status: 200, body: JSON.stringify({ kind: 'host-key-unconfirmed', hostKey: PIN }) };
        tenant = http.createServer((req, res) => {
            const chunks: Buffer[] = [];
            req.on('data', chunk => chunks.push(chunk));
            req.on('end', () => {
                seen.push({ path: req.url, header: req.headers[QAAP_REMOTE_SSH_TENANT_REQUEST_HEADER] as string | undefined, body: Buffer.concat(chunks) });
                res.statusCode = reply.status;
                res.end(reply.body);
            });
        });
        await new Promise<void>(resolve => tenant.listen(0, '127.0.0.1', resolve));
        const port = (tenant.address() as AddressInfo).port;
        channel = new QaapRemoteSshTenantChannelImpl();
        Object.assign(channel, {
            docker: {
                isBackendPerTenantEnabled: () => perTenant,
                tenantRootForLogin: (login: string) => `/data/${login}`,
                ensureTenantBackend: async (login: string) => {
                    ensured.push(login);
                    return { host: '127.0.0.1', port, tenantLogin: login, containerId: 'c', containerName: 'n' };
                },
                getTenantBackendAssertionSecret: (login: string) => `${login}:${SECRET}`,
            },
        });
    });

    afterEach(async () => {
        tenant.closeAllConnections?.();
        await new Promise<void>(resolve => tenant.close(() => resolve()));
    });

    it('wakes the tenant backend and sends the request signed over its exact body with the tenant secret', async () => {
        const outcome = await channel.connect(request);
        expect(outcome).to.deep.equal({ kind: 'host-key-unconfirmed', hostKey: PIN });
        expect(ensured).to.deep.equal(['alice']);
        expect(seen).to.have.length(1);
        expect(seen[0].path).to.equal(QAAP_REMOTE_SSH_TENANT_CONNECT_PATH);
        expect(JSON.parse(seen[0].body.toString('utf8'))).to.deep.equal(request);
        expect(QaapRemoteSshTenantRequest.verify(seen[0].header, `alice:${SECRET}`, 'alice', seen[0].body)).to.equal(true);
        // Not valid for another body, so a captured header cannot carry another key or host.
        expect(QaapRemoteSshTenantRequest.verify(seen[0].header, `alice:${SECRET}`, 'alice', Buffer.from('{}'))).to.equal(false);
    });

    it('does not put the key or the secret in the header', async () => {
        await channel.connect(request);
        expect(seen[0].header).to.not.contain('TOP-SECRET');
        expect(seen[0].header).to.not.contain(SECRET);
    });

    it('rejects outside backend-per-tenant mode, without dialling anything', async () => {
        perTenant = false;
        let failure: Error | undefined;
        await channel.connect(request).catch(error => { failure = error; });
        expect(failure?.message).to.match(/backend-per-tenant/);
        expect(seen).to.have.length(0);
    });

    it('rejects a tenant answer that is not 200 or not an outcome, without echoing its body or the key', async () => {
        for (const answer of [{ status: 401, body: '{"error":"unauthorized"}' }, { status: 500, body: 'TOP-SECRET' }, { status: 200, body: '{"kind":"hax"}' }, { status: 200, body: 'not json' }, { status: 200, body: 'null' }]) {
            reply = answer;
            let failure: Error | undefined;
            await channel.connect(request).catch(error => { failure = error; });
            expect(failure, JSON.stringify(answer)).to.be.instanceOf(Error);
            expect(failure!.message).to.not.contain('TOP-SECRET');
        }
    });

    it('rejects when the tenant backend is down', async () => {
        await new Promise<void>(resolve => tenant.close(() => resolve()));
        let failure: Error | undefined;
        await channel.connect(request).catch(error => { failure = error; });
        expect(failure).to.be.instanceOf(Error);
        expect(failure!.message).to.not.contain('TOP-SECRET');
        tenant = http.createServer();
        await new Promise<void>(resolve => tenant.listen(0, '127.0.0.1', resolve));
    });
});
