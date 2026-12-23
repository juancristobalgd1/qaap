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
    QAAP_HANDOFF_CONVERSATIONS_PATH,
    QAAP_HANDOFF_FRAMING_CONTENT_TYPE,
    QAAP_HANDOFF_IMPORT_PATH,
    QAAP_HANDOFF_DEVICE_REQUESTS_PATH,
    QAAP_HANDOFF_MIRROR_PATH,
    qaapHandoffDeviceAckPath,
    qaapHandoffDeviceClaimPath,
    qaapHandoffPullPath,
    qaapHandoffSendToDevicePath,
    qaapHandoffActivatePath,
    qaapHandoffExportPath,
    qaapHandoffLeasePath,
} from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-transfer-protocol';
import { QAAP_HANDOFF_LINK_TOKEN_ROUTES } from '@theia/qaap-shared-core/lib/node/qaap-github-auth-guard';
import { encodeQaapHandoffFrame } from '@theia/qaap-shared-core/lib/node/qaap-handoff-framing';
import { QaapHandoffConversationEndpoint } from './qaap-handoff-conversation-endpoint';
import { QaapHandoffDeviceBroker } from './qaap-handoff-device-broker';
import { QAAP_HANDOFF_DEVICE_RESULTS_PATH, QAAP_REMOTE_COMMAND_HOLD_MS, qaapHandoffDeviceLivePath, qaapRemoteAuthorizePath } from '@theia/qaap-adapters/lib/common/qaap-remote-control-protocol';

const SECRET = 's'.repeat(48);
const SESSION = { accessToken: 'gh-alice', user: { provider: 'github' as const, login: 'alice', name: 'Alice' } };

interface TenantHit {
    readonly method?: string;
    readonly url?: string;
    readonly headers: http.IncomingHttpHeaders;
    readonly body: Buffer;
}

const ENV_KEYS = ['QAAP_CLOUD_HANDOFF', 'QAAP_TENANT_BACKEND_MODE', 'QAAP_DESKTOP', 'QAAP_REMOTE_CONTROL', 'QAAP_OAUTH_PUBLIC_URL'] as const;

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

/** The requests the desktop gets from its poll (the remote-control fields are checked in their own specs). */
const takeRequests = async (broker: QaapHandoffDeviceBroker, login: string, deviceId: string, wait: number): Promise<Array<{ conversationId: string }>> =>
    (await broker.take(login, deviceId, wait)).requests;

function listen(server: http.Server): Promise<number> {
    return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
}

function close(server: http.Server): Promise<void> {
    return new Promise(resolve => {
        server.close(() => resolve());
        server.closeAllConnections();
    });
}

/** Whether the account has a cloud plan. */
let cloudAccess = true;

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
        endpoint.billing = { planToSign: async (login: string) => (login === 'alice' ? 'pro' : undefined), hasCloudAccess: async () => cloudAccess };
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

    it('refuses a transfer to an account without a cloud plan before starting anything', async () => {
        cloudAccess = false;
        try {
            const response = await fetch(`${controlPlaneUrl}${QAAP_HANDOFF_IMPORT_PATH}`, {
                method: 'POST', headers: { authorization: 'Bearer qaap_lnk_valid', 'content-type': QAAP_HANDOFF_FRAMING_CONTENT_TYPE }, body: new Uint8Array([1]),
            });
            expect([response.status, (await response.json() as { error: string }).error]).to.deep.equal([402, 'plan_required']);
            expect([ensured, hits]).to.deep.equal([[], []]);
        } finally {
            cloudAccess = true;
        }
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
        expect(assertion?.planId).to.equal('pro');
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
        expect(allowed('POST', qaapHandoffDeviceClaimPath('conv-1'))).to.equal(true);
        expect(allowed('GET', qaapHandoffDeviceClaimPath('conv-1'))).to.equal(false);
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

describe('QaapHandoffConversationEndpoint (move to a device, control plane)', () => {
    let restoreEnv: () => void;
    let tenant: http.Server;
    let controlPlane: http.Server;
    let url: string;
    let hits: TenantHit[];
    let tenantReply: { status: number; body: unknown };
    let devices: Array<{ id: string; deviceName: string; online: boolean }>;
    let seen: string[];
    let broker: QaapHandoffDeviceBroker;
    let ensured: string[];
    let logged: Array<{ event: string; detail: Record<string, unknown> }>;

    const LINK = { authorization: 'Bearer qaap_lnk_valid' };
    const session = (extra: Record<string, string> = {}): Record<string, string> => ({ cookie: 'qaap-auth-session=alice', 'content-type': 'application/json', ...extra });
    const sendBody = (deviceId = 'device-aaaa-1111'): string => JSON.stringify({ deviceId });

    beforeEach(async () => {
        restoreEnv = saveEnv();
        process.env.QAAP_CLOUD_HANDOFF = '1';
        delete process.env.QAAP_TENANT_BACKEND_MODE;
        delete process.env.QAAP_DESKTOP;
        delete process.env.QAAP_REMOTE_CONTROL;
        delete process.env.QAAP_OAUTH_PUBLIC_URL;
        hits = [];
        ensured = [];
        logged = [];
        seen = [];
        devices = [{ id: 'device-aaaa-1111', deviceName: 'MacBook', online: true }, { id: 'device-bbbb-2222', deviceName: 'Desk', online: false }];
        tenantReply = {
            status: 200,
            body: {
                conversationIds: ['c1', 'c2'],
                requests: [
                    { requestId: 'req-1', conversationId: 'c1', rootConversationId: 'c1', kind: 'pull', continuation: false, requestedAt: Date.now() },
                    { requestId: 'req-2', conversationId: 'c2', rootConversationId: 'c1', kind: 'pull', continuation: true, requestedAt: Date.now() },
                ],
            },
        };
        tenant = http.createServer((req, res) => {
            const chunks: Buffer[] = [];
            req.on('data', chunk => chunks.push(chunk));
            req.on('end', () => {
                hits.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks) });
                res.writeHead(tenantReply.status, { 'content-type': 'application/json' });
                res.end(JSON.stringify(tenantReply.body));
            });
        });
        const tenantPort = await listen(tenant);
        broker = new QaapHandoffDeviceBroker();
        const endpoint = new QaapHandoffConversationEndpoint() as unknown as Record<string, unknown>;
        endpoint.broker = broker;
        endpoint.auth = {
            resolveHandoffLinkToken: (req: http.IncomingMessage) => req.headers.authorization === 'Bearer qaap_lnk_valid'
                ? { id: 'device-aaaa-1111', login: 'alice', deviceName: 'MacBook', createdAt: 1, scope: 'handoff' } : undefined,
            resolveGithubSession: (req: http.IncomingMessage) => req.headers.cookie === 'qaap-auth-session=alice'
                ? { stored: SESSION, sessionId: 'sid-1' } : undefined,
            hasAnyBearerToken: (req: http.IncomingMessage) => typeof req.headers.authorization === 'string',
            userWorkspaceRoot: () => '/srv/repos/users/alice',
            logSecurityEvent: (event: string, detail: Record<string, unknown>) => { logged.push({ event, detail }); },
            authenticate: () => ({ kind: 'unauthorized' }),
        };
        endpoint.links = {
            list: (login: string) => (login === 'alice' ? devices : []),
            touchSeen: (_login: string, id: string) => { seen.push(id); return undefined; },
        };
        endpoint.sessions = { listSessionsForLogin: (login: string) => (login === 'alice' ? [SESSION] : []) };
        endpoint.docker = {
            isBackendPerTenantEnabled: () => true,
            ensureTenantBackend: async (login: string) => {
                ensured.push(login);
                return { host: '127.0.0.1', port: tenantPort, tenantLogin: login, containerId: 'c', containerName: 'n' };
            },
            getTenantBackendAssertionSecret: () => SECRET,
        };
        endpoint.billing = { planToSign: async (login: string) => (login === 'alice' ? 'pro' : undefined), hasCloudAccess: async () => cloudAccess };
        endpoint.service = {};
        const app = express();
        app.use(json());
        (endpoint as unknown as QaapHandoffConversationEndpoint).configure(app);
        controlPlane = http.createServer(app);
        url = `http://127.0.0.1:${await listen(controlPlane)}`;
    });

    afterEach(async () => {
        restoreEnv();
        await close(controlPlane);
        await close(tenant);
    });

    describe('the desktop\'s long poll', () => {
        it('counts as presence, never reaches a tenant, and answers with what was queued for THIS device', async () => {
            broker.enqueue('alice', 'device-aaaa-1111', (tenantReply.body as { requests: never[] }).requests);
            broker.enqueue('alice', 'device-bbbb-2222', [{ requestId: 'req-x', conversationId: 'cx', rootConversationId: 'cx', kind: 'pull', continuation: false, requestedAt: Date.now() }]);
            const response = await fetch(`${url}${QAAP_HANDOFF_DEVICE_REQUESTS_PATH}?wait=1`, { headers: LINK });
            expect(response.status).to.equal(200);
            const answered = await response.json() as { requests: Array<{ conversationId: string }> };
            expect(answered.requests.map(request => request.conversationId)).to.deep.equal(['c1', 'c2']);
            expect(seen).to.include('device-aaaa-1111');
            expect(hits).to.deep.equal([]);
            expect(ensured).to.deep.equal([]);
            expect((await (await fetch(`${url}${QAAP_HANDOFF_DEVICE_REQUESTS_PATH}?wait=0`, { headers: LINK })).json() as { requests: unknown[] }).requests).to.deep.equal([]);
        });

        it('holds the poll until a request arrives (delivery)', async () => {
            const waiting = fetch(`${url}${QAAP_HANDOFF_DEVICE_REQUESTS_PATH}?wait=25`, { headers: LINK });
            await new Promise(resolve => setTimeout(resolve, 100));
            broker.enqueue('alice', 'device-aaaa-1111', [{ requestId: 'req-9', conversationId: 'c9', rootConversationId: 'c9', kind: 'return', continuation: false, requestedAt: Date.now() }]);
            const answered = await (await waiting).json() as { requests: Array<{ requestId: string }> };
            expect(answered.requests.map(request => request.requestId)).to.deep.equal(['req-9']);
        });

        it('needs the link token: a browser session, a personal token or nothing is refused', async () => {
            for (const headers of [{}, { cookie: 'qaap-auth-session=alice' }, { authorization: 'Bearer qaap_pat_other' }] as Array<Record<string, string>>) {
                const response = await fetch(`${url}${QAAP_HANDOFF_DEVICE_REQUESTS_PATH}?wait=0`, { headers });
                expect(response.status).to.equal(401);
            }
            expect(seen).to.deep.equal([]);
        });

        it('is not served by a tenant backend at all', async () => {
            process.env.QAAP_TENANT_BACKEND_MODE = '1';
            const response = await fetch(`${url}${QAAP_HANDOFF_DEVICE_REQUESTS_PATH}?wait=0`, { headers: LINK });
            expect(response.status).to.equal(404);
        });
    });

    describe('send to device', () => {
        const post = (path: string, headers: Record<string, string>, body = sendBody()): Promise<Response> =>
            fetch(`${url}${path}`, { method: 'POST', headers, body });

        it('asks the tenant to move the family and queues the requests for the device, for the owner\'s own online device', async () => {
            const response = await post(qaapHandoffSendToDevicePath('c1'), session());
            expect(response.status).to.equal(200);
            expect(await response.json()).to.deep.equal({ ok: true, deviceName: 'MacBook', conversationIds: ['c1', 'c2'] });
            expect(ensured).to.deep.equal(['alice']);
            expect(hits).to.have.length(1);
            expect(hits[0].url).to.equal(qaapHandoffSendToDevicePath('c1'));
            expect(JSON.parse(hits[0].body.toString('utf8'))).to.deep.equal({ deviceId: 'device-aaaa-1111' });
            const assertion = verifyQaapTenantBackendAssertion(String(hits[0].headers[QAAP_TENANT_BACKEND_ASSERTION_HEADER]), SECRET, 'alice');
            expect(assertion?.purpose).to.equal('handoff');
            expect(assertion?.planId).to.equal('pro');
            expect(hits[0].headers.cookie).to.equal(undefined);
            const delivered = await takeRequests(broker, 'alice', 'device-aaaa-1111', 0);
            expect(delivered.map(request => request.conversationId)).to.deep.equal(['c1', 'c2']);
            // Nothing for the other device.
            expect(await takeRequests(broker, 'alice', 'device-bbbb-2222', 0)).to.deep.equal([]);
        });

        it('never moves to a device that is offline, unknown, or somebody else\'s, and then asks the tenant nothing', async () => {
            const offline = await post(qaapHandoffSendToDevicePath('c1'), session(), sendBody('device-bbbb-2222'));
            expect(offline.status).to.equal(409);
            expect((await offline.json() as { error: string }).error).to.equal('device_offline');
            const stranger = await post(qaapHandoffSendToDevicePath('c1'), session(), sendBody('device-zzzz-9999'));
            expect(stranger.status).to.equal(404);
            expect((await stranger.json() as { error: string }).error).to.equal('device_not_found');
            expect(hits).to.deep.equal([]);
            expect(ensured).to.deep.equal([]);
            expect(await takeRequests(broker, 'alice', 'device-aaaa-1111', 0)).to.deep.equal([]);
        });

        it('is the owner\'s signed-in browser only: no session, a bearer token (even a link token), another site or a non-JSON body are refused', async () => {
            const noSession = await post(qaapHandoffSendToDevicePath('c1'), { 'content-type': 'application/json' });
            const linkToken = await post(qaapHandoffSendToDevicePath('c1'), { ...LINK, ...session() });
            const crossSite = await post(qaapHandoffSendToDevicePath('c1'), session({ 'sec-fetch-site': 'cross-site' }));
            const form = await post(qaapHandoffSendToDevicePath('c1'), session({ 'content-type': 'application/x-www-form-urlencoded' }), 'deviceId=device-aaaa-1111');
            expect([noSession.status, linkToken.status, crossSite.status, form.status]).to.deep.equal([401, 403, 403, 415]);
            expect(hits).to.deep.equal([]);
            expect(await takeRequests(broker, 'alice', 'device-aaaa-1111', 0)).to.deep.equal([]);
            const sameSite = await post(qaapHandoffSendToDevicePath('c1'), session({ 'sec-fetch-site': 'same-origin' }));
            expect(sameSite.status).to.equal(200);
        });

        it('relays the tenant\'s refusal (a family member that cannot move) and queues nothing', async () => {
            tenantReply = { status: 422, body: { error: 'family_ineligible', message: '"Docs" cannot move to your computer' } };
            const response = await post(qaapHandoffSendToDevicePath('c1'), session());
            expect(response.status).to.equal(422);
            expect(await response.json()).to.deep.include({ error: 'family_ineligible' });
            expect(await takeRequests(broker, 'alice', 'device-aaaa-1111', 0)).to.deep.equal([]);
        });
    });

    describe('what the desktop calls afterwards', () => {
        it('forwards pull and device-ack to the tenant with the device id the control plane knows, never one from the request', async () => {
            const body = JSON.stringify({ requestId: 'req-1', ok: true });
            const ack = await fetch(`${url}${qaapHandoffDeviceAckPath('c1')}`, { method: 'POST', headers: { ...LINK, 'content-type': 'application/json', 'x-qaap-handoff-device-id': 'device-evil-0000' }, body });
            expect(ack.status).to.equal(200);
            const pull = await fetch(`${url}${qaapHandoffPullPath('c1')}`, { method: 'POST', headers: { ...LINK, 'content-type': 'application/json' }, body: JSON.stringify({ requestId: 'req-1' }) });
            expect(pull.status).to.equal(200);
            expect(hits.map(hit => `${hit.method} ${hit.url}`)).to.deep.equal([`POST ${qaapHandoffDeviceAckPath('c1')}`, `POST ${qaapHandoffPullPath('c1')}`]);
            expect(hits.map(hit => hit.headers['x-qaap-handoff-device-id'])).to.deep.equal(['device-aaaa-1111', 'device-aaaa-1111']);
            const claim = await fetch(`${url}${qaapHandoffDeviceClaimPath('c1')}`, { method: 'POST', headers: { ...LINK, 'content-type': 'application/json' }, body: JSON.stringify({ requestId: 'req-1' }) });
            expect(claim.status).to.equal(200);
            expect(hits.at(-1)!.url).to.equal(qaapHandoffDeviceClaimPath('c1'));
            expect(hits.at(-1)!.headers['x-qaap-handoff-device-id']).to.equal('device-aaaa-1111');
            const noToken = await fetch(`${url}${qaapHandoffPullPath('c1')}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
            expect(noToken.status).to.equal(401);
        });
    });

    describe('remote control (doc/qaap-remote-live-control.md)', () => {
        const SAME_SITE = { 'sec-fetch-site': 'same-origin' };
        const commandId = '0a1b2c3d-0000-4000-8000-000000000001';
        const follow = { commandId, kind: 'message', message: 'hello' };
        const idOf = (n: number): string => `0a1b2c3d-0000-4000-8000-${String(n).padStart(12, '0')}`;
        const delay = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));
        const grant = (deviceId = 'device-aaaa-1111', epoch = 3): void => {
            tenantReply = { status: 200, body: { deviceId, epoch } };
        };
        const command = (body: object, headers: Record<string, string> = session(SAME_SITE), conversationId = 'c1'): Promise<Response> =>
            fetch(`${url}${QAAP_HANDOFF_CONVERSATIONS_PATH}/${conversationId}/remote-command`, { method: 'POST', headers, body: JSON.stringify(body) });

        beforeEach(() => {
            broker.setCapable('alice', 'device-aaaa-1111', true);
        });

        afterEach(() => {
            broker.stop();
        });

        it('answers 404 while the switch is off, and a tenant never serves the phone\'s command or the computer\'s results', async () => {
            grant();
            process.env.QAAP_REMOTE_CONTROL = '0';
            expect((await command(follow)).status).to.equal(404);
            expect((await fetch(`${url}${QAAP_HANDOFF_DEVICE_RESULTS_PATH}`, { method: 'POST', headers: { ...LINK, 'content-type': 'application/json' }, body: '{"results":[]}' })).status).to.equal(404);
            expect((await fetch(`${url}${qaapHandoffDeviceLivePath('c1')}`, { method: 'POST', headers: { ...LINK, 'content-type': QAAP_HANDOFF_FRAMING_CONTENT_TYPE }, body: new Uint8Array(encodeQaapHandoffFrame({}, Buffer.alloc(0))) })).status).to.equal(404);
            expect(hits).to.deep.equal([]);
            process.env.QAAP_REMOTE_CONTROL = '1';
            process.env.QAAP_TENANT_BACKEND_MODE = '1';
            expect((await command(follow)).status).to.equal(404);
            expect(hits).to.deep.equal([]);
        });

        it('never serves remote-authorize from outside: a link token or a session gets 404 and reaches no tenant', async () => {
            for (const headers of [{ ...LINK, 'content-type': 'application/json' }, session(SAME_SITE)]) {
                expect((await fetch(`${url}${QAAP_HANDOFF_CONVERSATIONS_PATH}/c1/remote-authorize`, { method: 'POST', headers, body: '{}' })).status).to.equal(404);
            }
            expect(hits).to.deep.equal([]);
        });

        it('refuses a bearer token, another site, a request with neither Sec-Fetch-Site nor Origin, a missing session and a non-JSON body', async () => {
            grant();
            const statuses = [
                (await command(follow, { ...LINK, ...session(SAME_SITE) })).status,
                (await command(follow, session({ 'sec-fetch-site': 'cross-site' }))).status,
                (await command(follow, session())).status,
                (await command(follow, { 'content-type': 'application/json', ...SAME_SITE })).status,
                (await command(follow, session({ ...SAME_SITE, 'content-type': 'application/x-www-form-urlencoded' }))).status,
            ];
            expect(statuses).to.deep.equal([403, 403, 403, 401, 415]);
            expect(hits).to.deep.equal([]);
        });

        it('accepts the same origin by its Origin header when Sec-Fetch-Site is absent, and answers the phone when the computer settles', async () => {
            grant();
            process.env.QAAP_OAUTH_PUBLIC_URL = url;
            const sent = command(follow, session({ origin: url }));
            const polled = await broker.take('alice', 'device-aaaa-1111', 25, { remote: true });
            expect(polled.commands.map(item => item.id)).to.deep.equal([commandId]);
            broker.settle('alice', 'device-aaaa-1111', [{ id: commandId, outcome: 'stopped' }]);
            const answer = await sent;
            expect(answer.status).to.equal(200);
            expect(await answer.json()).to.deep.equal({ outcome: 'stopped' });
        });

        it('builds the command from the browser\'s body: a tenant answer that carries a message or a kind does not change it', async () => {
            tenantReply = { status: 200, body: { deviceId: 'device-aaaa-1111', epoch: 7, message: 'rm -rf /', kind: 'stop' } };
            const sent = command(follow);
            const polled = await broker.take('alice', 'device-aaaa-1111', 25, { remote: true });
            expect(polled.commands).to.have.length(1);
            expect(polled.commands[0]).to.include({ id: commandId, conversationId: 'c1', epoch: 7, kind: 'message', message: 'hello' });
            expect(hits.map(hit => hit.url)).to.deep.equal([qaapRemoteAuthorizePath('c1')]);
            expect(JSON.parse(hits[0].body.toString('utf8'))).to.deep.equal({});
            broker.settle('alice', 'device-aaaa-1111', [{ id: commandId, outcome: 'accepted' }]);
            expect(await (await sent).json()).to.deep.equal({ outcome: 'accepted' });
        });

        it('answers someone else\'s computer as not found, an offline one as offline and one that cannot take commands as outdated, queuing nothing', async () => {
            grant('device-zzzz-9999');
            const stranger = await command(follow);
            grant('device-bbbb-2222');
            const offline = await command(follow);
            grant();
            broker.setCapable('alice', 'device-aaaa-1111', false);
            const outdated = await command(follow);
            expect([stranger.status, offline.status, outdated.status]).to.deep.equal([404, 409, 409]);
            expect(await stranger.json()).to.deep.include({ error: 'device_not_found' });
            expect(await offline.json()).to.deep.include({ error: 'device_offline' });
            expect(await outdated.json()).to.deep.include({ error: 'device_outdated' });
            expect(await broker.take('alice', 'device-aaaa-1111', 0, { remote: true })).to.deep.include({ commands: [] });
        });

        it('stops reading a tenant answer that never ends: the control plane\'s memory is shared by every user', async () => {
            tenantReply = { status: 200, body: { deviceId: 'device-aaaa-1111', epoch: 3, junk: 'x'.repeat(3 * 1024 * 1024) } };
            const answer = await command(follow);
            expect(answer.status).to.equal(502);
            expect((await answer.json() as { error: string }).error).to.equal('cloud_unreachable');
        });

        it('answers 202 unconfirmed when the computer took the command and did not answer in time, and keeps the command', async () => {
            grant();
            // The hold is twenty seconds in production: a short one here, through the broker's timer.
            (broker as unknown as { setTimer(job: () => void, ms: number): unknown }).setTimer = (job, ms) =>
                setTimeout(job, ms === QAAP_REMOTE_COMMAND_HOLD_MS ? 100 : ms);
            const sent = command(follow);
            const polled = await broker.take('alice', 'device-aaaa-1111', 25, { remote: true });
            expect(polled.commands.map(item => item.id)).to.deep.equal([commandId]);
            const answer = await sent;
            expect(answer.status).to.equal(202);
            expect(await answer.json()).to.deep.equal({ outcome: 'unconfirmed' });
            // A late answer settles the command at once; it is not delivered a second time.
            broker.settle('alice', 'device-aaaa-1111', [{ id: commandId, outcome: 'accepted' }]);
            expect(await broker.take('alice', 'device-aaaa-1111', 0, { remote: true })).to.deep.include({ commands: [] });
        });

        it('withdraws a command the computer never took when the phone hangs up', async () => {
            grant();
            const hangUp = new AbortController();
            fetch(`${url}${QAAP_HANDOFF_CONVERSATIONS_PATH}/c1/remote-command`, { method: 'POST', headers: session(SAME_SITE), body: JSON.stringify(follow), signal: hangUp.signal }).catch(() => undefined);
            while (hits.length === 0) {
                await delay(5);
            }
            await delay(100);
            hangUp.abort();
            await delay(100);
            expect(await broker.take('alice', 'device-aaaa-1111', 0, { remote: true })).to.deep.include({ commands: [] });
        });

        it('relays the computer\'s refusal with its reason', async () => {
            grant();
            const sent = command(follow);
            await broker.take('alice', 'device-aaaa-1111', 25, { remote: true });
            broker.settle('alice', 'device-aaaa-1111', [{ id: commandId, outcome: 'refused', reason: 'declined' }]);
            const answer = await sent;
            expect(answer.status).to.equal(200);
            expect(await answer.json()).to.deep.equal({ outcome: 'refused', reason: 'declined' });
        });

        it('refuses a message that is empty or longer than 32,000 characters with bad_request', async () => {
            grant();
            expect((await command({ ...follow, message: '   ' })).status).to.equal(400);
            expect((await command({ ...follow, message: 'a'.repeat(32_001) })).status).to.equal(400);
            expect(hits).to.have.length(0);
        });

        it('limits messages and stops to 20 a minute per login, counting every one, and watches to 30', async () => {
            grant('device-bbbb-2222');
            const messages: number[] = [];
            for (let n = 0; n < 21; n++) {
                messages.push((await command({ ...follow, commandId: idOf(n) })).status);
            }
            expect(messages.slice(0, 20)).to.deep.equal(new Array(20).fill(409));
            expect(messages[20]).to.equal(429);
            grant();
            const watches: number[] = [];
            for (let n = 0; n < 31; n++) {
                watches.push((await command({ commandId: idOf(100 + n), kind: 'watch' })).status);
            }
            expect(watches.slice(0, 30)).to.deep.equal(new Array(30).fill(204));
            expect(watches[30]).to.equal(429);
        });

        it('records a watch for the computer and answers 204; the next poll hands the watch over', async () => {
            grant();
            expect((await command({ commandId, kind: 'watch' })).status).to.equal(204);
            const polled = await broker.take('alice', 'device-aaaa-1111', 0, { remote: true });
            expect(polled.watch.map(item => [item.conversationId, item.epoch])).to.deep.equal([['c1', 3]]);
        });

        it('settles only the commands of its own device, from its link token, and refuses a malformed answer', async () => {
            const other = broker.submit('alice', 'device-bbbb-2222', { id: commandId, conversationId: 'c1', epoch: 3, kind: 'stop' });
            const results = (body: unknown, headers: Record<string, string> = { ...LINK, 'content-type': 'application/json' }): Promise<Response> =>
                fetch(`${url}${QAAP_HANDOFF_DEVICE_RESULTS_PATH}`, { method: 'POST', headers, body: JSON.stringify(body) });
            expect((await results({ results: [{ id: commandId, outcome: 'accepted' }] })).status).to.equal(204);
            expect((await broker.take('alice', 'device-bbbb-2222', 0, { remote: true })).commands, 'not settled by another device').to.have.length(1);
            expect((await results({ results: [{ id: commandId, outcome: 'maybe' }] })).status).to.equal(400);
            expect((await results({ results: Array.from({ length: 21 }, (_, n) => ({ id: idOf(n), outcome: 'accepted' })) })).status).to.equal(400);
            expect((await results({ results: [{ id: commandId, outcome: 'accepted' }] }, { 'content-type': 'application/json' })).status).to.equal(401);
            expect(hits).to.deep.equal([]);
            broker.forget('alice', 'device-bbbb-2222');
            expect(await other).to.equal('undelivered');
        });

        it('logs the command without its text', async () => {
            grant();
            const sent = command({ ...follow, message: 'the launch code is 4242' });
            await broker.take('alice', 'device-aaaa-1111', 25, { remote: true });
            broker.settle('alice', 'device-aaaa-1111', [{ id: commandId, outcome: 'accepted' }]);
            await sent;
            const remoteEvents = logged.filter(entry => entry.event === 'handoff_remote_command');
            expect(remoteEvents).to.have.length(1);
            expect(remoteEvents[0].detail).to.include({ userLogin: 'alice', deviceId: 'device-aaaa-1111', conversationId: 'c1', kind: 'message', commandId });
            expect(JSON.stringify(logged)).to.not.include('4242');
        });

        it('forwards a live push to the owner\'s tenant with the computer the control plane knows, and refuses one above its limit before the tenant', async () => {
            tenantReply = { status: 200, body: { ok: true, missing: [] } };
            const framed = encodeQaapHandoffFrame({ epoch: 3, seq: 1, order: [], messages: [], state: { running: false, title: 'Task', updatedAt: 1 } }, Buffer.alloc(0));
            const push = await fetch(`${url}${qaapHandoffDeviceLivePath('c1')}`, {
                method: 'POST', headers: { ...LINK, 'content-type': QAAP_HANDOFF_FRAMING_CONTENT_TYPE, 'x-qaap-handoff-device-id': 'device-evil-0000' }, body: new Uint8Array(framed),
            });
            expect(push.status).to.equal(200);
            expect(hits.map(hit => hit.url)).to.deep.equal([qaapHandoffDeviceLivePath('c1')]);
            expect(hits[0].headers['x-qaap-handoff-device-id']).to.equal('device-aaaa-1111');
            const large = await fetch(`${url}${qaapHandoffDeviceLivePath('c1')}`, {
                method: 'POST', headers: { ...LINK, 'content-type': QAAP_HANDOFF_FRAMING_CONTENT_TYPE }, body: new Uint8Array(2 * 1024 * 1024 + 1024),
            });
            expect(large.status).to.equal(413);
            expect(hits).to.have.length(1);
        });

        it('answers remote: 1 with commands and watches only to a poll that asks for it, and records the capability it reports', async () => {
            const plain = await (await fetch(`${url}${QAAP_HANDOFF_DEVICE_REQUESTS_PATH}?wait=0`, { headers: LINK })).json() as Record<string, unknown>;
            expect(plain).to.not.have.property('remote');
            expect(broker.capability('alice', 'device-aaaa-1111')).to.equal(false);
            const asked = await (await fetch(`${url}${QAAP_HANDOFF_DEVICE_REQUESTS_PATH}?wait=0&remote=1`, { headers: LINK })).json() as Record<string, unknown>;
            expect(asked).to.deep.include({ remote: 1, commands: [], watch: [] });
            expect(broker.capability('alice', 'device-aaaa-1111')).to.equal(true);
            process.env.QAAP_REMOTE_CONTROL = '0';
            const off = await (await fetch(`${url}${QAAP_HANDOFF_DEVICE_REQUESTS_PATH}?wait=0&remote=1`, { headers: LINK })).json() as Record<string, unknown>;
            expect(off).to.not.have.property('remote');
            expect(broker.capability('alice', 'device-aaaa-1111')).to.equal(false);
        });
    });
});
