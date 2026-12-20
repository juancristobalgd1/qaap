// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import * as express from '@theia/core/shared/express';
import { QaapSecretCipher } from '@theia/qaap-persistence/lib/node/qaap-secret-cipher';
import { QaapSqliteConnectionRegistry } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import {
    QAAP_ENV_VARS_API_PATH,
    QAAP_ENV_VARS_IMPORT_PATH,
    QAAP_ENV_VARS_MAX_PER_SCOPE,
    QaapEnvVarImportResult,
    QaapEnvVarList,
} from '@theia/qaap-shared-core/lib/common/qaap-environment-variables-protocol';
import type { QaapGithubAuthContext } from '@theia/qaap-shared-core/lib/node/qaap-github-auth-guard';
import { QaapEnvVarEndpoint } from './qaap-env-var-endpoint';
import { QaapEnvVarStore } from './qaap-env-var-store';

/** One registry per spec file: every registry installs its own process exit hook. */
const connections = new QaapSqliteConnectionRegistry();

const SECRET = 'sk-endpoint-9d41c2-never-returned';

describe('QaapEnvVarEndpoint', () => {
    let dir: string;
    let store: QaapEnvVarStore;
    let server: http.Server;
    let base: string;
    let securityEvents: string[];
    let trustedLocal: boolean;
    const savedDesktop = process.env.QAAP_DESKTOP;

    const sessionHeader = 'x-test-session';
    const authenticate = (req: express.Request): QaapGithubAuthContext => {
        const who = req.headers[sessionHeader];
        if (who === 'token-alice') {
            return { kind: 'authenticated', userLogin: 'alice', sessionId: 's', session: {} as never, apiTokenId: 't1' };
        }
        return typeof who === 'string' ? { kind: 'authenticated', userLogin: who, sessionId: 's', session: {} as never } : { kind: 'unauthorized' };
    };

    const request = (method: string, route: string, init: { session?: string | null; headers?: Record<string, string>; body?: unknown; rawBody?: string } = {}): Promise<Response> => {
        const headers: Record<string, string> = { ...init.headers };
        if (init.session !== null) {
            headers[sessionHeader] = init.session ?? 'alice';
        }
        if (init.body !== undefined || init.rawBody !== undefined) {
            headers['Content-Type'] = headers['Content-Type'] ?? 'application/json';
        }
        return fetch(`${base}${route}`, { method, headers, body: init.rawBody ?? (init.body === undefined ? undefined : JSON.stringify(init.body)) });
    };

    beforeEach(async () => {
        delete process.env.QAAP_DESKTOP;
        securityEvents = [];
        trustedLocal = true;
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-env-endpoint-'));
        store = new QaapEnvVarStore().configure({
            databasePath: path.join(dir, 'env-vars.sqlite'),
            connections,
            mode: 'sealed',
            requireEncryption: true,
            cipher: new QaapSecretCipher([{ kid: 'k1', key: randomBytes(32) }]),
        });
        const endpoint = new QaapEnvVarEndpoint();
        Object.assign(endpoint, {
            auth: {
                authenticate,
                resolveUserLogin: (ctx: QaapGithubAuthContext) => ctx.kind === 'authenticated' ? ctx.userLogin : undefined,
                logSecurityEvent: (event: string) => securityEvents.push(event),
            },
            store,
            requestValidator: { allowRequest: () => trustedLocal },
        });
        const app = express();
        endpoint.configure(app);
        server = http.createServer(app);
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterEach(async () => {
        if (savedDesktop === undefined) {
            delete process.env.QAAP_DESKTOP;
        } else {
            process.env.QAAP_DESKTOP = savedDesktop;
        }
        server.closeAllConnections?.();
        await new Promise<void>(resolve => server.close(() => resolve()));
        connections.closeUnder(dir);
        fs.rmSync(dir, { recursive: true, force: true });
    });

    const put = (body: unknown, session?: string): Promise<Response> => request('PUT', QAAP_ENV_VARS_API_PATH, { body, session });

    it('answers 401 without a session on every route, before anything else is checked', async () => {
        for (const [method, route, body] of [
            ['GET', `${QAAP_ENV_VARS_API_PATH}?scope=all`, undefined],
            ['PUT', QAAP_ENV_VARS_API_PATH, { scope: 'all', name: 'A', value: 'x' }],
            ['DELETE', `${QAAP_ENV_VARS_API_PATH}?scope=all&name=A`, undefined],
            ['POST', QAAP_ENV_VARS_IMPORT_PATH, { scope: 'all', content: 'A=1' }],
        ] as const) {
            const response = await request(method, route, { session: null, body, headers: { 'Sec-Fetch-Site': 'cross-site' } });
            expect(response.status, `${method} ${route}`).to.equal(401);
        }
        expect(store.list('alice', 'all')).to.deep.equal([]);
    });

    it('refuses a personal API token: agents never manage variables', async () => {
        expect((await request('GET', `${QAAP_ENV_VARS_API_PATH}?scope=all`, { session: 'token-alice' })).status).to.equal(403);
        expect((await put({ scope: 'all', name: 'A', value: 'x' }, 'token-alice')).status).to.equal(403);
    });

    it('takes the owner from the session, never from the request', async () => {
        expect((await put({ scope: 'all', name: 'MINE', value: 'x', owner: 'bob', login: 'bob' })).status).to.equal(200);
        await request('GET', `${QAAP_ENV_VARS_API_PATH}?scope=all&owner=bob`, { headers: { 'X-Owner': 'bob' } });
        expect(store.list('alice', 'all').map(entry => entry.name)).to.deep.equal(['MINE']);
        expect(store.list('bob', 'all')).to.deep.equal([]);
        const bobView = await (await request('GET', `${QAAP_ENV_VARS_API_PATH}?scope=all`, { session: 'bob' })).json() as QaapEnvVarList;
        expect(bobView.variables).to.deep.equal([]);
    });

    it('lists names and metadata, and never a value, in any response', async () => {
        const created = await put({ scope: 'all', name: 'TOKEN', value: SECRET });
        const createdText = await created.text();
        expect(created.status).to.equal(200);
        expect(createdText).to.not.contain(SECRET);
        expect(JSON.parse(createdText)).to.deep.include({ name: 'TOKEN', scope: 'all', hasValue: true });

        const listed = await request('GET', `${QAAP_ENV_VARS_API_PATH}?scope=all`);
        const listedText = await listed.text();
        expect(listed.headers.get('cache-control')).to.equal('no-store');
        expect(listedText).to.not.contain(SECRET);
        const body = JSON.parse(listedText) as QaapEnvVarList;
        expect(body.limit).to.equal(QAAP_ENV_VARS_MAX_PER_SCOPE);
        expect(body.variables.map(entry => entry.name)).to.deep.equal(['TOKEN']);

        for (const failure of [
            await put({ scope: 'all', name: 'PATH', value: SECRET }),
            await put({ scope: 'all', name: 'OK_NAME' }),
            await request('POST', QAAP_ENV_VARS_IMPORT_PATH, { body: { scope: 'all', content: `PATH=${SECRET}\nGOOD=${SECRET}`, apply: false } }),
        ]) {
            expect(await failure.text()).to.not.contain(SECRET);
        }
    });

    it('edits: keeps the value on a rename and replaces it when one is sent', async () => {
        await put({ scope: 'all', name: 'OLD', value: 'v1' });
        const renamed = await put({ scope: 'all', name: 'NEW', renameFrom: 'OLD' });
        expect(renamed.status).to.equal(200);
        expect(await store.resolve('alice', undefined)).to.deep.equal({ NEW: 'v1' });
        await put({ scope: 'all', name: 'NEW', renameFrom: 'NEW', value: 'v2' });
        expect(await store.resolve('alice', undefined)).to.deep.equal({ NEW: 'v2' });
        expect((await put({ scope: 'all', name: 'X', renameFrom: 'NOPE' })).status).to.equal(404);
    });

    it('deletes, and answers 404 for an unknown variable', async () => {
        await put({ scope: 'all', name: 'GONE', value: 'x' });
        expect((await request('DELETE', `${QAAP_ENV_VARS_API_PATH}?scope=all&name=GONE`)).status).to.equal(200);
        expect((await request('DELETE', `${QAAP_ENV_VARS_API_PATH}?scope=all&name=GONE`)).status).to.equal(404);
        expect(store.list('alice', 'all')).to.deep.equal([]);
    });

    it('refuses with clear, coded errors', async () => {
        const check = async (response: Promise<Response>, status: number, code: string): Promise<void> => {
            const answer = await response;
            expect(answer.status).to.equal(status);
            const body = await answer.json() as { error: string; code: string };
            expect(body.code).to.equal(code);
            expect(body.error).to.be.a('string').and.not.equal('');
        };
        await check(put({ scope: 'all', name: '1BAD', value: 'x' }), 400, 'env-vars-invalid-name');
        await check(put({ scope: 'all', name: 'NODE_OPTIONS', value: 'x' }), 400, 'env-vars-reserved-name');
        await check(put({ scope: 'all', name: 'OPENAI_API_KEY', value: 'x' }), 400, 'env-vars-reserved-name');
        await check(put({ scope: 'github:Acme/Web', name: 'A', value: 'x' }), 400, 'env-vars-invalid-scope');
        await check(put({ scope: 'all', name: 'A' }), 400, 'env-vars-value-required');
        await check(put({ scope: 'all', name: 'A', value: 7 }), 400, 'env-vars-bad-request');
        await check(put([]), 400, 'env-vars-bad-request');
        await check(put({ scope: 'all', name: 'A', value: 'x'.repeat(33 * 1024) }), 400, 'env-vars-value-too-large');
        await put({ scope: 'all', name: 'TAKEN', value: '1' });
        await put({ scope: 'all', name: 'OTHER', value: '1' });
        await check(put({ scope: 'all', name: 'TAKEN', renameFrom: 'OTHER' }), 409, 'env-vars-name-taken');
        await check(request('GET', `${QAAP_ENV_VARS_API_PATH}?scope=nope`), 400, 'env-vars-invalid-scope');
    });

    it('refuses a non-JSON mutation with 415 and a cross-site one with 403', async () => {
        const text = await request('PUT', QAAP_ENV_VARS_API_PATH, { headers: { 'Content-Type': 'text/plain' }, rawBody: 'scope=all&name=A&value=x' });
        expect(text.status).to.equal(415);
        const form = await request('POST', QAAP_ENV_VARS_IMPORT_PATH, { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, rawBody: 'scope=all&content=A%3D1' });
        expect(form.status).to.equal(415);
        const crossSite = await request('PUT', QAAP_ENV_VARS_API_PATH, { headers: { 'Sec-Fetch-Site': 'cross-site' }, body: { scope: 'all', name: 'A', value: 'x' } });
        expect(crossSite.status).to.equal(403);
        const sameSite = await request('DELETE', `${QAAP_ENV_VARS_API_PATH}?scope=all&name=A`, { headers: { 'Sec-Fetch-Site': 'same-site' } });
        expect(sameSite.status).to.equal(403);
        expect(store.list('alice', 'all')).to.deep.equal([]);
    });

    it('previews an import without storing anything, then applies it', async () => {
        await put({ scope: 'all', name: 'EXISTING', value: 'old' });
        const content = '# comment\nEXISTING=new\nexport FRESH="quoted value"\nPATH=/evil\nbroken line\n';
        const preview = await (await request('POST', QAAP_ENV_VARS_IMPORT_PATH, { body: { scope: 'all', content } })).json() as QaapEnvVarImportResult;
        expect(preview.applied).to.equal(false);
        expect(preview.entries.map(entry => [entry.name, entry.status])).to.deep.equal([['EXISTING', 'overwrite'], ['FRESH', 'new'], ['PATH', 'reserved']]);
        expect(preview.skippedLines).to.deep.equal([5]);
        expect(await store.resolve('alice', undefined)).to.deep.equal({ EXISTING: 'old' });

        const applied = await (await request('POST', QAAP_ENV_VARS_IMPORT_PATH, { body: { scope: 'all', content, apply: true } })).json() as QaapEnvVarImportResult;
        expect(applied.applied).to.equal(true);
        expect(await store.resolve('alice', undefined)).to.deep.equal({ EXISTING: 'new', FRESH: 'quoted value' });
    });

    it('refuses an oversized .env text', async () => {
        const response = await request('POST', QAAP_ENV_VARS_IMPORT_PATH, { body: { scope: 'all', content: `A=${'x'.repeat(600 * 1024)}` } });
        expect(response.status).to.equal(413);
    });

    it('stores nothing and says why when the server has no encryption key', async () => {
        store.configure({ databasePath: path.join(dir, 'env-vars.sqlite'), connections, mode: 'sealed', requireEncryption: true, cipher: new QaapSecretCipher([]) });
        const response = await put({ scope: 'all', name: 'A', value: 'x' });
        expect(response.status).to.equal(503);
        expect((await response.json() as { code: string }).code).to.equal('env-vars-encryption-unavailable');
        expect(store.list('alice', 'all')).to.deep.equal([]);
    });

    describe('on the desktop app', () => {
        beforeEach(() => {
            process.env.QAAP_DESKTOP = '1';
        });

        it('serves only the app window itself (Electron token and loopback host)', async () => {
            trustedLocal = false;
            const refused = await request('GET', `${QAAP_ENV_VARS_API_PATH}?scope=all`);
            expect(refused.status).to.equal(403);
            expect(securityEvents).to.deep.equal(['env_vars_refused']);
            trustedLocal = true;
            expect((await request('GET', `${QAAP_ENV_VARS_API_PATH}?scope=all`)).status).to.equal(200);
        });

        it('refuses a request whose Host is not loopback (DNS rebinding)', async () => {
            const response = await new Promise<number>((resolve, reject) => {
                const outgoing = http.request({ host: '127.0.0.1', port: Number(new URL(base).port), path: `${QAAP_ENV_VARS_API_PATH}?scope=all`, headers: { Host: 'evil.example.com', [sessionHeader]: 'alice' } },
                    res => { res.resume(); resolve(res.statusCode ?? 0); });
                outgoing.on('error', reject);
                outgoing.end();
            });
            expect(response).to.equal(403);
        });

        it('still requires the session', async () => {
            expect((await request('GET', `${QAAP_ENV_VARS_API_PATH}?scope=all`, { session: null })).status).to.equal(401);
        });
    });
});
