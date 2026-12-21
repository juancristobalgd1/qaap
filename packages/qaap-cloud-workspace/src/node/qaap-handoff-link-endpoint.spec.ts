// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { NextFunction, Request, Response } from '@theia/core/shared/express';
import { QaapSqliteConnectionRegistry } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import { QaapApiTokenStore } from '@theia/qaap-shared-core/lib/node/qaap-api-token-store';
import { QaapGithubAuthGuard } from '@theia/qaap-shared-core/lib/node/qaap-github-auth-guard';
import { QaapGithubSessionStore } from '@theia/qaap-shared-core/lib/node/qaap-github-session-store';
import { QaapHandoffLinkPage } from '@theia/qaap-shared-core/lib/node/qaap-handoff-link-page';
import { QaapHandoffLinkStore } from '@theia/qaap-shared-core/lib/node/qaap-handoff-link-store';
import { QaapHandoffLinkEndpoint } from './qaap-handoff-link-endpoint';
import { QaapSecurityLogRateLimiter } from './qaap-security-log-rate-limiter';

interface Recorded {
    status: number;
    body?: unknown;
    html?: string;
    redirect?: string;
    headers: Record<string, string>;
}

const PUBLIC_URL = 'https://qaaq.test';

function fakeResponse(recorded: Recorded): Response {
    const res = {
        set: (name: string, value: string) => {
            recorded.headers[name.toLowerCase()] = value;
            return res;
        },
        setHeader: (name: string, value: string) => {
            recorded.headers[name.toLowerCase()] = value;
            return res;
        },
        status: (code: number) => {
            recorded.status = code;
            return res;
        },
        type: () => res,
        json: (body: unknown) => {
            recorded.body = body;
            return res;
        },
        send: (html: string) => {
            recorded.html = html;
            return res;
        },
        redirect: (code: number, target: string) => {
            recorded.status = code;
            recorded.redirect = target;
            return res;
        },
        end: () => res,
    };
    return res as unknown as Response;
}

describe('QaapHandoffLinkEndpoint (desktop link, cloud side)', function (): void {
    this.timeout(10_000);
    const envKeys = ['QAAP_AUTH_STORE_PATH', 'QAAP_SQLITE_STORE_PATH', 'QAAP_CLOUD_HANDOFF', 'QAAP_OAUTH_PUBLIC_URL', 'QAAP_DESKTOP', 'QAAP_TENANT_BACKEND_MODE'] as const;
    const savedEnv: Partial<Record<typeof envKeys[number], string>> = {};
    let authStoreDir: string;
    let sessions: QaapGithubSessionStore;
    let store: QaapHandoffLinkStore;
    let guard: QaapGithubAuthGuard;
    let endpoint: QaapHandoffLinkEndpoint;
    let aliceSession: string;
    let events: string[];

    before(() => {
        for (const key of envKeys) {
            savedEnv[key] = process.env[key];
        }
    });
    beforeEach(() => {
        authStoreDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-handoff-endpoint-'));
        process.env.QAAP_AUTH_STORE_PATH = path.join(authStoreDir, 'sessions.json');
        delete process.env.QAAP_SQLITE_STORE_PATH;
        delete process.env.QAAP_DESKTOP;
        delete process.env.QAAP_TENANT_BACKEND_MODE;
        process.env.QAAP_CLOUD_HANDOFF = '1';
        process.env.QAAP_OAUTH_PUBLIC_URL = PUBLIC_URL;
        sessions = new QaapGithubSessionStore();
        store = new QaapHandoffLinkStore();
        guard = new QaapGithubAuthGuard();
        Object.assign(guard, { sessions, apiTokens: new QaapApiTokenStore(), handoffLinks: store });
        events = [];
        guard.logSecurityEvent = (event: string) => {
            events.push(event);
        };
        endpoint = new QaapHandoffLinkEndpoint();
        Object.assign(endpoint, { store, auth: guard, page: new QaapHandoffLinkPage(), clients: new QaapSecurityLogRateLimiter() });
        aliceSession = sessions.createSession({ accessToken: 'gh-alice', user: { provider: 'github', login: 'alice', name: 'Alice' } });
    });
    afterEach(() => {
        QaapSqliteConnectionRegistry.shared.closeUnder(authStoreDir);
        fs.rmSync(authStoreDir, { recursive: true, force: true });
    });
    after(() => {
        for (const key of envKeys) {
            if (savedEnv[key] === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = savedEnv[key];
            }
        }
    });

    const cookie = (sessionId: string): Record<string, string> => ({ cookie: `qaap_sid=${encodeURIComponent(sessionId)}` });

    function call(
        handler: (req: Request, res: Response) => void,
        init: { method?: string; url?: string; headers?: Record<string, string>; body?: unknown; query?: Record<string, string>; params?: Record<string, string>; address?: string },
    ): Recorded {
        const recorded: Recorded = { status: 200, headers: {} };
        const req = {
            method: init.method ?? 'GET',
            url: init.url ?? '/',
            originalUrl: init.url ?? '/',
            headers: init.headers ?? {},
            body: init.body,
            query: init.query ?? {},
            params: init.params ?? {},
            socket: { remoteAddress: init.address ?? '203.0.113.7' },
        } as unknown as Request;
        handler.call(endpoint, req, fakeResponse(recorded));
        return recorded;
    }

    const start = (deviceName = 'Laptop', address?: string): Recorded =>
        call(endpoint['handleStart'], { method: 'POST', url: '/qaap/api/handoff/link/start', body: { deviceName }, address });
    const sameOrigin = (sessionId: string): Record<string, string> => ({ ...cookie(sessionId), 'sec-fetch-site': 'same-origin' });
    const confirm = (code: string, headers: Record<string, string>, address?: string): Recorded =>
        call(endpoint['handleConfirm'], { method: 'POST', url: '/qaap/handoff/link/confirm', headers, body: { code }, address });
    const poll = (deviceCode: string): Recorded => call(endpoint['handleToken'], { method: 'POST', url: '/qaap/api/handoff/link/token', body: { deviceCode } });
    const decide = (decision: 'approve' | 'deny', code: string, headers: Record<string, string>): Recorded =>
        call((req, res) => endpoint['handleDecision'](req, res, decision), { method: 'POST', url: `/qaap/handoff/link/${decision}`, headers, body: { code } });

    it('runs the whole flow: start, page, approve, token once, whoami', () => {
        const started = start('Juan\'s <Mac>');
        expect(started.status).to.equal(200);
        const body = started.body as { deviceCode: string; userCode: string; verificationUri: string; verificationUriComplete: string; expiresIn: number; interval: number };
        expect(body.verificationUri).to.equal(`${PUBLIC_URL}/qaap/handoff/link`);
        expect(body.verificationUriComplete).to.equal(`${PUBLIC_URL}/qaap/handoff/link?code=${body.userCode}`);
        expect(body).to.include({ expiresIn: 600, interval: 5 });
        expect(events).to.include('link_started');

        expect(poll(body.deviceCode)).to.deep.include({ status: 400, body: { error: 'authorization_pending' } });

        // The link's code is never prefilled nor looked up: the page asks to type the code shown in the app.
        const page = call(endpoint['handlePage'], { url: '/qaap/handoff/link', headers: cookie(aliceSession), query: { code: body.userCode } });
        expect(page.status).to.equal(200);
        expect(page.html).to.contain('Enter the code shown in your Qaap app');
        expect(page.html).to.not.contain(body.userCode);
        expect(page.html).to.not.contain('Juan');
        expect(page.html).to.not.contain('action="/qaap/handoff/link/approve"');
        expect(page.headers['content-security-policy']).to.contain("default-src 'none'");

        const confirmed = confirm(body.userCode.toLowerCase(), sameOrigin(aliceSession));
        expect(confirmed.status).to.equal(200);
        expect(confirmed.html).to.contain('Only approve if you started this on your own computer');
        expect(confirmed.html).to.contain(body.userCode);
        expect(confirmed.html).to.contain('just now');
        expect(confirmed.html).to.contain('203.0.113.7');
        expect(confirmed.html).to.not.contain('different network address');
        // The device name is escaped, never markup.
        expect(confirmed.html).to.contain('Juan&#39;s &#60;Mac&#62;');
        expect(confirmed.html).to.not.contain('<Mac>');

        const approved = decide('approve', body.userCode, { ...cookie(aliceSession), 'sec-fetch-site': 'same-origin' });
        expect(approved.status).to.equal(200);
        expect(events).to.include('link_approved');

        // Polling again within the interval is refused by the store.
        expect(poll(body.deviceCode)).to.deep.include({ status: 400, body: { error: 'slow_down' } });
        store['getPendingStore']().list<{ lastPolledAt?: number }>().forEach(([key, record]) =>
            store['getPendingStore']().set(key, { ...record, lastPolledAt: 0 }));
        const issued = poll(body.deviceCode);
        expect(issued.status).to.equal(200);
        const token = issued.body as { accessToken: string; tokenType: string; login: string };
        expect(token).to.include({ tokenType: 'Bearer', login: 'alice' });
        expect(token.accessToken).to.match(/^qaap_lnk_/);
        expect(events).to.include('link_token_issued');
        expect(poll(body.deviceCode)).to.deep.include({ status: 400, body: { error: 'expired_token' } });

        const whoami = call(endpoint['handleWhoami'], { url: '/qaap/api/handoff/whoami', headers: { authorization: `Bearer ${token.accessToken}` } });
        expect(whoami.status).to.equal(200);
        expect(whoami.body).to.include({ login: 'alice', deviceName: 'Juan\'s <Mac>' });

        const unlinked = call(endpoint['handleUnlink'], { method: 'DELETE', url: '/qaap/api/handoff/link', headers: { authorization: `Bearer ${token.accessToken}` } });
        expect(unlinked.status).to.equal(204);
        expect(events).to.include('link_revoked');
        expect(call(endpoint['handleWhoami'], { url: '/qaap/api/handoff/whoami', headers: { authorization: `Bearer ${token.accessToken}` } }).status).to.equal(401);
    });

    it('sends a signed-out visitor of the page through the GitHub sign-in and back', () => {
        const started = start().body as { userCode: string };
        const page = call(endpoint['handlePage'], { url: '/qaap/handoff/link', query: { code: started.userCode } });
        expect(page.status).to.equal(302);
        expect(page.redirect).to.equal(`/qaap/oauth/github/start?return_to=${encodeURIComponent(`/qaap/handoff/link?code=${started.userCode}`)}`);
    });

    it('refuses approve/deny without a session', () => {
        const started = start().body as { userCode: string; deviceCode: string };
        const refused = decide('approve', started.userCode, { 'sec-fetch-site': 'same-origin' });
        expect(refused.status).to.equal(401);
        expect(store.findPending(started.userCode)?.status).to.equal('pending');
    });

    it('refuses cross-origin approve/deny even with the session cookie', () => {
        const started = start().body as { userCode: string };
        const attempts: Array<Record<string, string>> = [
            { 'sec-fetch-site': 'cross-site' },
            { 'sec-fetch-site': 'same-site' },
            { origin: 'https://evil.test' },
            { origin: 'null' },
            { referer: 'https://evil.test/qaap/handoff/link' },
            {},
        ];
        for (const headers of attempts) {
            const refused = decide('approve', started.userCode, { ...cookie(aliceSession), ...headers });
            expect(refused.status, JSON.stringify(headers)).to.equal(403);
            const denied = decide('deny', started.userCode, { ...cookie(aliceSession), ...headers });
            expect(denied.status, JSON.stringify(headers)).to.equal(403);
        }
        expect(store.findPending(started.userCode)?.status).to.equal('pending');
        // Same origin by Origin or by Referer (older browsers without Sec-Fetch-Site) is accepted.
        expect(decide('approve', started.userCode, { ...cookie(aliceSession), origin: PUBLIC_URL }).status).to.equal(200);
        const other = start().body as { userCode: string };
        expect(decide('deny', other.userCode, { ...cookie(aliceSession), referer: `${PUBLIC_URL}/qaap/handoff/link?code=x` }).status).to.equal(200);
        expect(events).to.include('link_denied');
    });

    it('limits approve attempts to 10 per minute per session', () => {
        const headers = { ...cookie(aliceSession), 'sec-fetch-site': 'same-origin' };
        for (let attempt = 0; attempt < 10; attempt++) {
            expect(decide('approve', 'BBBB-BBBB', headers).status).to.equal(404);
        }
        expect(decide('approve', 'BBBB-BBBB', headers).status).to.equal(429);
    });

    it('limits link starts to 10 per minute per client address', () => {
        for (let attempt = 0; attempt < 10; attempt++) {
            expect(start().status).to.equal(200);
        }
        expect(start().status).to.equal(429);
    });

    it('lists and revokes devices for the browser session only, never with a token', () => {
        const started = start().body as { userCode: string; deviceCode: string };
        decide('approve', started.userCode, { ...cookie(aliceSession), 'sec-fetch-site': 'same-origin' });
        const token = (poll(started.deviceCode).body as { accessToken: string }).accessToken;

        const listed = call(endpoint['handleListDevices'], { url: '/qaap/api/handoff/devices', headers: cookie(aliceSession) });
        expect(listed.status).to.equal(200);
        const devices = (listed.body as { devices: Array<{ id: string }> }).devices;
        expect(devices).to.have.length(1);
        expect(JSON.stringify(listed.body)).to.not.contain('qaap_lnk_');

        expect(call(endpoint['handleListDevices'], { url: '/qaap/api/handoff/devices', headers: { authorization: `Bearer ${token}` } }).status).to.equal(403);
        expect(call(endpoint['handleListDevices'], { url: '/qaap/api/handoff/devices' }).status).to.equal(401);
        expect(call(endpoint['handleRevokeDevice'], {
            method: 'DELETE', url: `/qaap/api/handoff/devices/${devices[0].id}`, headers: { ...cookie(aliceSession), 'sec-fetch-site': 'cross-site' }, params: { id: devices[0].id },
        }).status).to.equal(403);
        expect(call(endpoint['handleRevokeDevice'], {
            method: 'DELETE', url: `/qaap/api/handoff/devices/${devices[0].id}`, headers: { ...cookie(aliceSession), 'sec-fetch-site': 'same-origin' }, params: { id: devices[0].id },
        }).status).to.equal(204);
        expect(call(endpoint['handleWhoami'], { url: '/qaap/api/handoff/whoami', headers: { authorization: `Bearer ${token}` } }).status).to.equal(401);
    });

    it('drops what is queued for a device (and its waiting poll) when it is unlinked, whoever unlinks it', () => {
        const dropped: string[] = [];
        Object.assign(endpoint, { broker: {
            forget: (login: string, id: string) => dropped.push(`forget:${login}:${id}`),
            forgetAll: (login: string) => dropped.push(`forgetAll:${login}`),
        } });
        const link = (name: string): string => {
            const started = start(name).body as { userCode: string; deviceCode: string };
            decide('approve', started.userCode, sameOrigin(aliceSession));
            return (poll(started.deviceCode).body as { accessToken: string }).accessToken;
        };
        const first = link('First Mac');
        link('Second Mac');
        link('Third Mac');
        const firstId = store.resolveToken(first)!.id;
        // The desktop unlinks itself.
        expect(call(endpoint['handleUnlink'], { method: 'DELETE', url: '/qaap/api/handoff/link', headers: { authorization: `Bearer ${first}` } }).status).to.equal(204);
        expect(dropped).to.deep.equal([`forget:alice:${firstId}`]);
        // The owner unlinks one from the web (API and page).
        const [second, third] = store.list('alice');
        expect(call(endpoint['handleRevokeDevice'], {
            method: 'DELETE', url: `/qaap/api/handoff/devices/${second.id}`, headers: { ...cookie(aliceSession), 'sec-fetch-site': 'same-origin' }, params: { id: second.id },
        }).status).to.equal(204);
        expect(call(endpoint['handlePageRevoke'], {
            method: 'POST', url: `/qaap/handoff/link/devices/${third.id}/revoke`, headers: sameOrigin(aliceSession), params: { id: third.id },
        }).status).to.equal(200);
        expect(dropped.slice(1)).to.deep.equal([`forget:alice:${second.id}`, `forget:alice:${third.id}`]);
        // Unlink all.
        link('Fourth Mac');
        call(endpoint['handlePageRevokeAll'], { method: 'POST', url: '/qaap/handoff/link/devices/revoke-all', headers: sameOrigin(aliceSession) });
        expect(dropped.at(-1)).to.equal('forgetAll:alice');
    });

    it('warns prominently when the flow was started from another address than the approving browser', () => {
        const started = start('Laptop', '198.51.100.9').body as { userCode: string };
        const confirmed = confirm(started.userCode, sameOrigin(aliceSession), '203.0.113.7');
        expect(confirmed.html).to.contain('198.51.100.9');
        expect(confirmed.html).to.contain('class="alarm"');
        expect(confirmed.html).to.contain('different network address');
    });

    it('refuses the confirmation step without a session, cross-site, or for an unknown code', () => {
        const started = start().body as { userCode: string };
        expect(confirm(started.userCode, { 'sec-fetch-site': 'same-origin' }).status).to.equal(401);
        expect(confirm(started.userCode, { ...cookie(aliceSession), 'sec-fetch-site': 'cross-site' }).status).to.equal(403);
        expect(confirm(started.userCode, cookie(aliceSession)).status).to.equal(403);
        expect(confirm('BBBB-BBBB', sameOrigin(aliceSession)).status).to.equal(404);
        expect(confirm('nope', sameOrigin(aliceSession)).status).to.equal(400);
    });

    it('lists linked devices on the page and revokes them with same-origin form posts', () => {
        const link = (name: string): string => {
            const started = start(name).body as { userCode: string; deviceCode: string };
            decide('approve', started.userCode, sameOrigin(aliceSession));
            return (poll(started.deviceCode).body as { accessToken: string }).accessToken;
        };
        const first = link('First Mac');
        const second = link('Second Mac');
        const page = call(endpoint['handlePage'], { url: '/qaap/handoff/link', headers: cookie(aliceSession) });
        expect(page.html).to.contain('First Mac').and.to.contain('Second Mac').and.to.contain('never used');
        const [device] = store.list('alice').filter(entry => entry.deviceName === 'First Mac');
        expect(page.html).to.contain(`action="/qaap/handoff/link/devices/${device.id}/revoke"`);

        const revoke = (headers: Record<string, string>, id = device.id): Recorded =>
            call(endpoint['handlePageRevoke'], { method: 'POST', url: `/qaap/handoff/link/devices/${id}/revoke`, headers, params: { id } });
        expect(revoke({ ...cookie(aliceSession), origin: 'https://evil.test' }).status).to.equal(403);
        expect(revoke({ 'sec-fetch-site': 'same-origin' }).status).to.equal(401);
        expect(call(endpoint['handleWhoami'], { url: '/qaap/api/handoff/whoami', headers: { authorization: `Bearer ${first}` } }).status).to.equal(200);
        const revoked = revoke(sameOrigin(aliceSession));
        expect(revoked.status).to.equal(200);
        expect(revoked.html).to.contain('Device unlinked.');
        expect(call(endpoint['handleWhoami'], { url: '/qaap/api/handoff/whoami', headers: { authorization: `Bearer ${first}` } }).status).to.equal(401);
        expect(revoke(sameOrigin(aliceSession)).status).to.equal(404);

        const all = call(endpoint['handlePageRevokeAll'], { method: 'POST', url: '/qaap/handoff/link/devices/revoke-all', headers: sameOrigin(aliceSession) });
        expect(all.status).to.equal(200);
        expect(all.html).to.contain('All devices unlinked.');
        expect(call(endpoint['handleWhoami'], { url: '/qaap/api/handoff/whoami', headers: { authorization: `Bearer ${second}` } }).status).to.equal(401);
    });

    it('rate-limits code lookups on the page, confirmations and revokes per session', () => {
        for (let attempt = 0; attempt < 10; attempt++) {
            expect(call(endpoint['handlePage'], { url: '/qaap/handoff/link', headers: cookie(aliceSession), query: { code: 'BBBB-BBBB' } }).status).to.equal(200);
        }
        expect(call(endpoint['handlePage'], { url: '/qaap/handoff/link', headers: cookie(aliceSession), query: { code: 'BBBB-BBBB' } }).status).to.equal(429);
        // Without a code the page (and its device list) stays reachable.
        expect(call(endpoint['handlePage'], { url: '/qaap/handoff/link', headers: cookie(aliceSession) }).status).to.equal(200);
        expect(confirm('BBBB-BBBB', sameOrigin(aliceSession)).status).to.equal(429);
        expect(call(endpoint['handlePageRevokeAll'], { method: 'POST', url: '/qaap/handoff/link/devices/revoke-all', headers: sameOrigin(aliceSession) }).status).to.equal(429);
    });

    it('answers 429 when too many codes are pending', () => {
        Object.assign(store, { start: () => undefined });
        expect(start().status).to.equal(429);
        expect(events).to.include('link_start_capacity');
    });

    it('buckets IPv6 starts per /64', () => {
        for (let attempt = 0; attempt < 10; attempt++) {
            expect(start('Laptop', `2001:db8:1:2::${attempt + 1}`).status).to.equal(200);
        }
        expect(start('Laptop', '2001:db8:1:2:ffff:ffff:ffff:ffff').status).to.equal(429);
        expect(start('Laptop', '2001:db8:1:3::1').status).to.equal(200);
        expect(endpoint['rateLimitKey']('2001:0db8:0001:0002:0000:0000:0000:0001')).to.equal('2001:db8:1:2::/64');
        expect(endpoint['rateLimitKey']('::1')).to.equal('0:0:0:0::/64');
        expect(endpoint['rateLimitKey']('203.0.113.7')).to.equal('203.0.113.7');
    });

    it('answers 404 for everything while the flag is off, in a tenant backend and in the local desktop app', () => {
        const gate = (): number => {
            let status = 0;
            let passed = false;
            const app = {
                use: (mount: string, ...handlers: Array<(req: Request, res: Response, next: NextFunction) => void>) => {
                    if (mount === '/qaap/api/handoff') {
                        const recorded: Recorded = { status: 200, headers: {} };
                        handlers[0]({} as Request, fakeResponse(recorded), () => {
                            passed = true;
                        });
                        status = passed ? 200 : recorded.status;
                    }
                },
                get: () => undefined,
                post: () => undefined,
                delete: () => undefined,
            };
            endpoint.configure(app as never);
            return status;
        };
        expect(gate()).to.equal(200);
        process.env.QAAP_CLOUD_HANDOFF = '0';
        expect(gate()).to.equal(404);
        process.env.QAAP_CLOUD_HANDOFF = '1';
        process.env.QAAP_TENANT_BACKEND_MODE = '1';
        expect(gate()).to.equal(404);
        delete process.env.QAAP_TENANT_BACKEND_MODE;
        process.env.QAAP_DESKTOP = '1';
        expect(gate()).to.equal(404);
    });
});
