// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as express from '@theia/core/shared/express';
import { json } from 'body-parser';
import { QAAP_TENANT_BACKEND_ASSERTION_HEADER, verifyQaapTenantBackendAssertion } from '@theia/qaap-adapters/lib/common/qaap-tenant-backend-auth';
import {
    isQaapHandoffTransferRoute,
    QAAP_HANDOFF_FRAMING_CONTENT_TYPE,
    QAAP_HANDOFF_IMPORT_PATH,
    QAAP_HANDOFF_MIRROR_PATH,
    qaapHandoffActivatePath,
    qaapHandoffExportPath,
    qaapHandoffLeasePath,
} from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-transfer-protocol';
import { QAAP_HANDOFF_LINK_TOKEN_ROUTES } from '@theia/qaap-shared-core/lib/node/qaap-github-auth-guard';
import { encodeQaapHandoffFrame } from '@theia/qaap-shared-core/lib/node/qaap-handoff-framing';
import { QaapHandoffConversationEndpoint } from './qaap-handoff-conversation-endpoint';

const SECRET = 's'.repeat(48);
const SESSION = { accessToken: 'gh-alice', user: { provider: 'github' as const, login: 'alice', name: 'Alice' } };

interface TenantHit {
    readonly method?: string;
    readonly url?: string;
    readonly headers: http.IncomingHttpHeaders;
    readonly body: Buffer;
}

const ENV_KEYS = ['QAAP_CLOUD_HANDOFF', 'QAAP_TENANT_BACKEND_MODE', 'QAAP_DESKTOP'] as const;

/** Saves the env keys these specs change; the returned function puts them back (never reassigns `process.env`). */
function saveEnv(): () => void {
    const saved = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
    return () => {
        for (const key of ENV_KEYS) {
            if (saved[key] === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = saved[key];
            }
        }
    };
}

function listen(server: http.Server): Promise<number> {
    return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
}

function close(server: http.Server): Promise<void> {
    return new Promise(resolve => {
        server.close(() => resolve());
        server.closeAllConnections();
    });
}

describe('QaapHandoffConversationEndpoint (control plane forwarding)', () => {
    let restoreEnv: () => void;
    let tenant: http.Server;
    let controlPlane: http.Server;
    let controlPlaneUrl: string;
    let hits: TenantHit[];
    let ensured: string[];
    let linkLogin: string | undefined;
    let sessionForLogin: typeof SESSION | undefined;
    let controlPlaneEndpoint: QaapHandoffConversationEndpoint;

    beforeEach(async () => {
        restoreEnv = saveEnv();
        process.env.QAAP_CLOUD_HANDOFF = '1';
        delete process.env.QAAP_TENANT_BACKEND_MODE;
        delete process.env.QAAP_DESKTOP;
        hits = [];
        ensured = [];
        linkLogin = 'alice';
        sessionForLogin = SESSION;
        tenant = http.createServer((req, res) => {
            const chunks: Buffer[] = [];
            req.on('data', chunk => chunks.push(chunk));
            req.on('end', () => {
                hits.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks) });
                res.writeHead(201, { 'content-type': 'application/json', 'set-cookie': 'tenant=1' });
                res.end(JSON.stringify({ ok: true, from: 'tenant' }));
            });
        });
        const tenantPort = await listen(tenant);
        const endpoint = new QaapHandoffConversationEndpoint() as unknown as Record<string, unknown>;
        controlPlaneEndpoint = endpoint as unknown as QaapHandoffConversationEndpoint;
        endpoint.auth = {
            resolveHandoffLinkToken: (req: http.IncomingMessage) =>
                linkLogin && req.headers.authorization === 'Bearer qaap_lnk_valid'
                    ? { id: 'device-1', login: linkLogin, deviceName: 'Mac', createdAt: 1, scope: 'handoff' }
                    : undefined,
            userWorkspaceRoot: () => '/srv/repos/users/alice',
            logSecurityEvent: () => undefined,
            authenticate: () => ({ kind: 'unauthorized' }),
        };
        endpoint.sessions = { listSessionsForLogin: (login: string) => (sessionForLogin && login === 'alice' ? [sessionForLogin] : []) };
        endpoint.docker = {
            isBackendPerTenantEnabled: () => true,
            ensureTenantBackend: async (login: string) => {
                ensured.push(login);
                return { host: '127.0.0.1', port: tenantPort, tenantLogin: login, containerId: 'c', containerName: 'n' };
            },
            getTenantBackendAssertionSecret: () => SECRET,
        };
        endpoint.service = {};
        const app = express();
        // A global JSON parser, as the real control plane has.
        app.use(json());
        (endpoint as unknown as QaapHandoffConversationEndpoint).configure(app);
        controlPlane = http.createServer(app);
        controlPlaneUrl = `http://127.0.0.1:${await listen(controlPlane)}`;
    });

    afterEach(async () => {
        restoreEnv();
        await close(controlPlane);
        await close(tenant);
    });

    it('streams an import to the token owner\'s tenant with a tenant assertion and without the link token', async () => {
        const body = encodeQaapHandoffFrame({ clientRequestId: 'x' }, Buffer.from('bundle-bytes'));
        const response = await fetch(`${controlPlaneUrl}${QAAP_HANDOFF_IMPORT_PATH}?tenant=bob`, {
            method: 'POST',
            headers: { authorization: 'Bearer qaap_lnk_valid', 'content-type': QAAP_HANDOFF_FRAMING_CONTENT_TYPE, cookie: 'qaap-auth-session=x', 'x-qaap-tenant': 'bob' },
            body: new Uint8Array(body),
        });
        expect(response.status).to.equal(201);
        expect(await response.json()).to.deep.equal({ ok: true, from: 'tenant' });
        expect(response.headers.has('set-cookie')).to.equal(false);
        expect(ensured).to.deep.equal(['alice']);
        expect(hits).to.have.length(1);
        const hit = hits[0];
        expect(hit.url).to.equal(QAAP_HANDOFF_IMPORT_PATH);
        expect(hit.body.equals(body)).to.equal(true);
        expect(hit.headers.authorization).to.equal(undefined);
        expect(hit.headers.cookie).to.equal(undefined);
        expect(hit.headers['x-qaap-tenant']).to.equal(undefined);
        const assertion = verifyQaapTenantBackendAssertion(String(hit.headers[QAAP_TENANT_BACKEND_ASSERTION_HEADER]), SECRET, 'alice');
        expect(assertion?.tenantLogin).to.equal('alice');
        expect(assertion?.githubAccessToken).to.equal('gh-alice');
        expect(assertion?.purpose).to.equal('handoff');
    });

    it('forwards JSON exports (already parsed by the global parser) and lease reads', async () => {
        const exported = await fetch(`${controlPlaneUrl}${qaapHandoffExportPath('conv-1')}`, {
            method: 'POST',
            headers: { authorization: 'Bearer qaap_lnk_valid', 'content-type': 'application/json' },
            body: JSON.stringify({ clientRequestId: 'export-1', epoch: 1, haveSha: 'a'.repeat(40) }),
        });
        expect(exported.status).to.equal(201);
        expect(JSON.parse(hits[0].body.toString('utf8'))).to.deep.equal({ clientRequestId: 'export-1', epoch: 1, haveSha: 'a'.repeat(40) });
        const lease = await fetch(`${controlPlaneUrl}${qaapHandoffLeasePath('conv-1')}`, { headers: { authorization: 'Bearer qaap_lnk_valid' } });
        expect(lease.status).to.equal(201);
        expect(hits.map(hit => `${hit.method} ${hit.url}`)).to.deep.equal([`POST ${qaapHandoffExportPath('conv-1')}`, `GET ${qaapHandoffLeasePath('conv-1')}`]);
    });

    it('streams a mirror (framed) and an armed heartbeat / activate (JSON) to the tenant, keeping the tenant awake while armed', async () => {
        const protectedFor: Array<{ login: string; durationMs: number }> = [];
        (controlPlaneEndpoint as unknown as { activity: unknown }).activity = {
            touch: () => undefined, beginOperation: () => () => undefined,
            protect: (login: string, durationMs: number) => protectedFor.push({ login, durationMs }),
        };
        const frame = encodeQaapHandoffFrame({ clientRequestId: 'mirror-0001' }, Buffer.from('bundle-bytes'));
        const mirrored = await fetch(`${controlPlaneUrl}${QAAP_HANDOFF_MIRROR_PATH}`, {
            method: 'POST', headers: { authorization: 'Bearer qaap_lnk_valid', 'content-type': QAAP_HANDOFF_FRAMING_CONTENT_TYPE }, body: new Uint8Array(frame),
        });
        expect(mirrored.status).to.equal(201);
        expect(hits[0].url).to.equal(QAAP_HANDOFF_MIRROR_PATH);
        expect(hits[0].body.equals(frame)).to.equal(true);
        expect(verifyQaapTenantBackendAssertion(String(hits[0].headers[QAAP_TENANT_BACKEND_ASSERTION_HEADER]), SECRET, 'alice')?.purpose).to.equal('handoff');
        const beat = await fetch(`${controlPlaneUrl}/qaap/api/handoff/conversations/conv-1/heartbeat`, {
            method: 'POST', headers: { authorization: 'Bearer qaap_lnk_valid', 'content-type': 'application/json' },
            body: JSON.stringify({ epoch: 1, armed: true, ttlMs: 60_000 }),
        });
        expect(beat.status).to.equal(201);
        expect(JSON.parse(hits[1].body.toString('utf8'))).to.deep.equal({ epoch: 1, armed: true, ttlMs: 60_000 });
        expect(protectedFor).to.deep.equal([{ login: 'alice', durationMs: 120_000 }]);
        await fetch(`${controlPlaneUrl}/qaap/api/handoff/conversations/conv-1/heartbeat`, {
            method: 'POST', headers: { authorization: 'Bearer qaap_lnk_valid', 'content-type': 'application/json' }, body: JSON.stringify({ epoch: 1, armed: false }),
        });
        expect(protectedFor).to.have.length(1);
        const activated = await fetch(`${controlPlaneUrl}${qaapHandoffActivatePath('conv-1')}`, {
            method: 'POST', headers: { authorization: 'Bearer qaap_lnk_valid', 'content-type': 'application/json' },
            body: JSON.stringify({ clientRequestId: 'activate-0001', epoch: 1 }),
        });
        expect(activated.status).to.equal(201);
        expect(hits[3].method).to.equal('POST');
        expect(hits[3].url).to.equal(qaapHandoffActivatePath('conv-1'));
        expect(JSON.parse(hits[3].body.toString('utf8'))).to.deep.equal({ clientRequestId: 'activate-0001', epoch: 1 });
        // No link token, no forwarding.
        const anonymous = await fetch(`${controlPlaneUrl}${qaapHandoffActivatePath('conv-1')}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
        expect(anonymous.status).to.equal(401);
        expect(hits).to.have.length(4);
    });

    it('refuses callers without a link token, and logins without a GitHub session, before touching a tenant', async () => {
        const anonymous = await fetch(`${controlPlaneUrl}${qaapHandoffLeasePath('conv-1')}`, { headers: { cookie: 'qaap-auth-session=browser' } });
        expect(anonymous.status).to.equal(401);
        expect((await anonymous.json() as { error: string }).error).to.equal('not_linked');
        const pat = await fetch(`${controlPlaneUrl}${qaapHandoffLeasePath('conv-1')}`, { headers: { authorization: 'Bearer qaap_pat_other' } });
        expect(pat.status).to.equal(401);
        sessionForLogin = undefined;
        const signedOut = await fetch(`${controlPlaneUrl}${qaapHandoffLeasePath('conv-1')}`, { headers: { authorization: 'Bearer qaap_lnk_valid' } });
        expect(signedOut.status).to.equal(409);
        expect((await signedOut.json() as { error: string }).error).to.equal('cloud_sign_in_required');
        expect(ensured).to.deep.equal([]);
        expect(hits).to.deep.equal([]);
    });

    it('refuses bodies above the limit from their Content-Length', async () => {
        const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
            const request = http.request(`${controlPlaneUrl}${QAAP_HANDOFF_IMPORT_PATH}`, {
                method: 'POST',
                headers: { authorization: 'Bearer qaap_lnk_valid', 'content-type': QAAP_HANDOFF_FRAMING_CONTENT_TYPE, 'content-length': String(200 * 1024 * 1024) },
            }, resolve);
            request.on('error', reject);
            request.end();
        });
        expect(response.statusCode).to.equal(413);
        response.resume();
        response.socket.destroy();
        expect(hits).to.deep.equal([]);
    });

    it('answers 404 while the flag is off', async () => {
        process.env.QAAP_CLOUD_HANDOFF = '0';
        const response = await fetch(`${controlPlaneUrl}${qaapHandoffLeasePath('conv-1')}`, { headers: { authorization: 'Bearer qaap_lnk_valid' } });
        expect(response.status).to.equal(404);
    });
});

describe('handoff transfer routes', () => {
    it('lets a link token reach exactly the transfer routes, whoami and unlink', () => {
        const allowed = (method: string, path: string): boolean => QAAP_HANDOFF_LINK_TOKEN_ROUTES.some(route => route.method === method && route.path.test(path));
        expect(allowed('POST', QAAP_HANDOFF_IMPORT_PATH)).to.equal(true);
        expect(allowed('POST', qaapHandoffExportPath('conv-1'))).to.equal(true);
        expect(allowed('GET', qaapHandoffLeasePath('conv-1'))).to.equal(true);
        expect(allowed('POST', '/qaap/api/handoff/conversations/conv-1/heartbeat')).to.equal(true);
        expect(allowed('POST', QAAP_HANDOFF_MIRROR_PATH)).to.equal(true);
        expect(allowed('POST', qaapHandoffActivatePath('conv-1'))).to.equal(true);
        expect(allowed('GET', QAAP_HANDOFF_MIRROR_PATH)).to.equal(false);
        expect(allowed('GET', qaapHandoffActivatePath('conv-1'))).to.equal(false);
        expect(allowed('POST', `${qaapHandoffActivatePath('conv-1')}/extra`)).to.equal(false);
        expect(isQaapHandoffTransferRoute('POST', `${QAAP_HANDOFF_MIRROR_PATH}?x=1`)).to.equal(true);
        expect(isQaapHandoffTransferRoute('POST', qaapHandoffActivatePath('conv-1'))).to.equal(true);
        expect(isQaapHandoffTransferRoute('GET', qaapHandoffActivatePath('conv-1'))).to.equal(false);
        expect(allowed('GET', '/qaap/api/handoff/whoami')).to.equal(true);
        expect(allowed('GET', QAAP_HANDOFF_IMPORT_PATH)).to.equal(false);
        expect(allowed('POST', '/qaap/api/handoff/conversations/conv-1/export/extra')).to.equal(false);
        expect(allowed('POST', '/qaap/api/handoff/conversations/../export')).to.equal(false);
        expect(allowed('GET', '/qaap/api/handoff/devices')).to.equal(false);
        expect(allowed('POST', '/qaap/api/agent-conversations')).to.equal(false);
        expect(isQaapHandoffTransferRoute('POST', `${QAAP_HANDOFF_IMPORT_PATH}?x=1`)).to.equal(true);
        expect(isQaapHandoffTransferRoute('DELETE', qaapHandoffLeasePath('conv-1'))).to.equal(false);
        expect(isQaapHandoffTransferRoute('POST', QAAP_HANDOFF_IMPORT_PATH.toUpperCase())).to.equal(true);
    });
});

describe('QaapHandoffConversationEndpoint (tenant backend)', () => {
    let restoreEnv: () => void;
    let server: http.Server;
    let url: string;
    let leaseCalls: string[];
    let activateCalls: string[];
    let releaseImports: (() => void) | undefined;

    beforeEach(async () => {
        restoreEnv = saveEnv();
        process.env.QAAP_CLOUD_HANDOFF = '1';
        process.env.QAAP_TENANT_BACKEND_MODE = '1';
        leaseCalls = [];
        activateCalls = [];
        const endpoint = new QaapHandoffConversationEndpoint() as unknown as Record<string, unknown>;
        endpoint.auth = {
            // 'handoff-assertion': forwarded by the control plane for a link token; 'browser-assertion': a proxied browser session.
            authenticate: (req: http.IncomingMessage) => ['handoff-assertion', 'browser-assertion'].includes(String(req.headers[QAAP_TENANT_BACKEND_ASSERTION_HEADER]))
                ? { kind: 'authenticated', userLogin: 'alice', sessionId: 'tenant-backend:alice', session: SESSION }
                : { kind: 'unauthorized' },
            tenantAssertionPurpose: (req: http.IncomingMessage) => req.headers[QAAP_TENANT_BACKEND_ASSERTION_HEADER] === 'handoff-assertion' ? 'handoff' : undefined,
            // Never consulted in a tenant: a link token must not authenticate there.
            resolveHandoffLinkToken: () => { throw new Error('link tokens are not honoured in a tenant'); },
            logSecurityEvent: () => undefined,
        };
        releaseImports = undefined;
        const importsHeld = new Promise<void>(resolve => { releaseImports = resolve; });
        endpoint.service = {
            importConversation: async () => {
                await importsHeld;
                return { conversationId: 'conv-1', lease: { conversationId: 'conv-1', state: 'cloud', epoch: 1, busy: false }, cloudPath: '/w' };
            },
            mirrorConversation: async () => ({ conversationId: 'conv-1', lease: { conversationId: 'conv-1', state: 'local', epoch: 1, busy: false, mirror: true } }),
            activate: async (caller: { userLogin: string }, id: string) => {
                activateCalls.push(`${caller.userLogin}:${id}`);
                return { conversationId: id, lease: { conversationId: id, state: 'cloud', epoch: 2, busy: false }, cloudPath: '/w' };
            },
            lease: (caller: { userLogin: string }, id: string) => {
                leaseCalls.push(`${caller.userLogin}:${id}`);
                return { conversationId: id, state: 'cloud', epoch: 1, busy: false };
            },
        };
        // The step 1 link endpoint 404s every handoff path in a tenant, except the conversation transfer routes.
        const { QaapHandoffLinkEndpoint } = await import('./qaap-handoff-link-endpoint');
        const link = new QaapHandoffLinkEndpoint();
        const app = express();
        link.configure(app);
        (endpoint as unknown as QaapHandoffConversationEndpoint).configure(app);
        server = http.createServer(app);
        url = `http://127.0.0.1:${await listen(server)}`;
    });

    afterEach(async () => {
        restoreEnv();
        await close(server);
    });

    it('serves the transfer routes only with the control plane\'s handoff assertion', async () => {
        const ok = await fetch(`${url}${qaapHandoffLeasePath('conv-1')}`, { headers: { [QAAP_TENANT_BACKEND_ASSERTION_HEADER]: 'handoff-assertion' } });
        expect(ok.status).to.equal(200);
        expect(leaseCalls).to.deep.equal(['alice:conv-1']);
        // A browser session proxied to the tenant, in any path spelling, has no handoff purpose: 403.
        for (const pathname of [qaapHandoffLeasePath('conv-1'), qaapHandoffLeasePath('conv-1').toUpperCase().replace('CONV-1', 'conv-1')]) {
            const browser = await fetch(`${url}${pathname}`, { headers: { [QAAP_TENANT_BACKEND_ASSERTION_HEADER]: 'browser-assertion' } });
            expect(browser.status, pathname).to.equal(403);
        }
        expect(leaseCalls).to.deep.equal(['alice:conv-1']);
        // Export and heartbeat take JSON only.
        const plain = await fetch(`${url}/qaap/api/handoff/conversations/conv-1/heartbeat`, {
            method: 'POST', headers: { [QAAP_TENANT_BACKEND_ASSERTION_HEADER]: 'handoff-assertion', 'content-type': 'text/plain' }, body: '{"epoch":1}',
        });
        expect(plain.status).to.equal(415);
        const plainActivate = await fetch(`${url}${qaapHandoffActivatePath('conv-1')}`, {
            method: 'POST', headers: { [QAAP_TENANT_BACKEND_ASSERTION_HEADER]: 'handoff-assertion', 'content-type': 'text/plain' }, body: '{}',
        });
        expect(plainActivate.status).to.equal(415);
        const activated = await fetch(`${url}${qaapHandoffActivatePath('conv-1')}`, {
            method: 'POST', headers: { [QAAP_TENANT_BACKEND_ASSERTION_HEADER]: 'handoff-assertion', 'content-type': 'application/json' },
            body: JSON.stringify({ clientRequestId: 'activate-0001', epoch: 1 }),
        });
        expect(activated.status).to.equal(201);
        expect(activateCalls).to.deep.equal(['alice:conv-1']);
        const browserActivate = await fetch(`${url}${qaapHandoffActivatePath('conv-1')}`, {
            method: 'POST', headers: { [QAAP_TENANT_BACKEND_ASSERTION_HEADER]: 'browser-assertion', 'content-type': 'application/json' }, body: '{}',
        });
        expect(browserActivate.status).to.equal(403);
        const mirrorBody = new Uint8Array(encodeQaapHandoffFrame({ clientRequestId: 'mirror-0001' }, Buffer.alloc(0)));
        const mirrored = await fetch(`${url}${QAAP_HANDOFF_MIRROR_PATH}`, {
            method: 'POST', body: mirrorBody, headers: { [QAAP_TENANT_BACKEND_ASSERTION_HEADER]: 'handoff-assertion', 'content-type': QAAP_HANDOFF_FRAMING_CONTENT_TYPE },
        });
        expect(mirrored.status).to.equal(201);
        const jsonMirror = await fetch(`${url}${QAAP_HANDOFF_MIRROR_PATH}`, {
            method: 'POST', body: '{}', headers: { [QAAP_TENANT_BACKEND_ASSERTION_HEADER]: 'handoff-assertion', 'content-type': 'application/json' },
        });
        expect(jsonMirror.status).to.equal(400);
        const token = await fetch(`${url}${qaapHandoffLeasePath('conv-1')}`, { headers: { authorization: 'Bearer qaap_lnk_valid' } });
        expect(token.status).to.equal(401);
        const whoami = await fetch(`${url}/qaap/api/handoff/whoami`, { headers: { authorization: 'Bearer qaap_lnk_valid' } });
        expect(whoami.status).to.equal(404);
    });

    it('runs at most two transfers at once per tenant (429 busy for a third)', async () => {
        const body = new Uint8Array(encodeQaapHandoffFrame({ clientRequestId: 'request-0001' }, Buffer.alloc(0)));
        const send = (): Promise<Response> => fetch(`${url}${QAAP_HANDOFF_IMPORT_PATH}`, {
            method: 'POST', body, headers: { [QAAP_TENANT_BACKEND_ASSERTION_HEADER]: 'handoff-assertion', 'content-type': QAAP_HANDOFF_FRAMING_CONTENT_TYPE },
        });
        const first = send();
        const second = send();
        await new Promise(resolve => setTimeout(resolve, 100));
        const third = await send();
        expect(third.status).to.equal(429);
        expect((await third.json() as { error: string }).error).to.equal('busy');
        releaseImports?.();
        expect([(await first).status, (await second).status]).to.deep.equal([201, 201]);
        expect((await send()).status).to.equal(201);
    });
});
