// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { QAAP_HANDOFF_FEEDBACK_PATH } from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-transfer-protocol';
import { QAAP_TENANT_BACKEND_MODE_ENV } from '@theia/qaap-adapters/lib/common/qaap-tenant-backend-auth';
import { QAAP_FEEDBACK_API_PATH } from '@theia/qaap-shared-core/lib/common/qaap-feedback-protocol';
import { QAAP_HANDOFF_LINK_TOKEN_ROUTES } from '@theia/qaap-shared-core/lib/node/qaap-github-auth-guard';
import { QaapHandoffError } from '@theia/qaap-shared-core/lib/node/qaap-handoff-snapshot';
import { QaapSqliteConnectionRegistry } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import { QaapFeedbackEndpoint } from './qaap-feedback-endpoint';
import { QaapFeedbackService } from './qaap-feedback-service';
import { QaapFeedbackStore } from './qaap-feedback-store';
import type { QaapCloudHandoffTransport, QaapCloudHandoffTransportRequest, QaapCloudHandoffTransportResponse } from './qaap-cloud-handoff-transport';

type Handler = (req: FakeRequest, res: FakeResponse) => void;

interface FakeRequest {
    method: string;
    body?: unknown;
    headers: Record<string, string>;
    params: Record<string, string>;
}

interface FakeResponse {
    statusCode: number;
    body: unknown;
    headers: Record<string, string>;
    status(code: number): FakeResponse;
    json(payload: unknown): FakeResponse;
    setHeader(name: string, value: string): void;
    set(name: string, value: string): FakeResponse;
}

class TestStore extends QaapFeedbackStore {
    constructor(protected readonly dbPath: string) {
        super();
    }
    protected override resolveDatabasePath(): string {
        return this.dbPath;
    }
}

/** Keeps the route table of the endpoint, so a test can call a route with a fake request. */
function routesOf(endpoint: QaapFeedbackEndpoint): Map<string, Handler[]> {
    const routes = new Map<string, Handler[]>();
    const record = (method: string) => (routePath: string, ...handlers: Array<Handler | unknown>): void => {
        routes.set(`${method} ${routePath}`, handlers.filter((handler): handler is Handler => typeof handler === 'function'));
    };
    endpoint.configure({ get: record('GET'), post: record('POST') } as never);
    return routes;
}

function response(): FakeResponse {
    const res: FakeResponse = {
        statusCode: 200,
        body: undefined,
        headers: {},
        status(code: number): FakeResponse {
            res.statusCode = code;
            return res;
        },
        json(payload: unknown): FakeResponse {
            res.body = payload;
            return res;
        },
        setHeader(name: string, value: string): void {
            res.headers[name.toLowerCase()] = value;
        },
        set(name: string, value: string): FakeResponse {
            res.setHeader(name, value);
            return res;
        },
    };
    return res;
}

/** Runs the route's last handler (the wrapped one) and waits for its promise. */
async function call(routes: Map<string, Handler[]>, key: string, req: Partial<FakeRequest>): Promise<FakeResponse> {
    const handlers = routes.get(key);
    if (!handlers) {
        throw new Error(`no route ${key}`);
    }
    const res = response();
    const full: FakeRequest = { method: key.split(' ')[0], headers: {}, params: {}, ...req };
    handlers[handlers.length - 1](full, res);
    await new Promise(resolve => setImmediate(resolve));
    return res;
}

const POST = `POST ${QAAP_FEEDBACK_API_PATH}`;
const GET = `GET ${QAAP_FEEDBACK_API_PATH}`;
const DONE = `POST ${QAAP_FEEDBACK_API_PATH}/:id/done`;

const validBody = { kind: 'problem', text: 'The preview froze' };

describe('QaapFeedbackEndpoint', function (): void {
    this.timeout(10_000);

    const envKeys = ['QAAP_DESKTOP', QAAP_TENANT_BACKEND_MODE_ENV, 'QAAP_OPERATOR_LOGINS'] as const;
    const saved: Record<string, string | undefined> = {};
    let tempDir: string;

    beforeEach(() => {
        for (const key of envKeys) {
            saved[key] = process.env[key];
            delete process.env[key];
        }
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-feedback-endpoint-'));
    });

    afterEach(() => {
        for (const key of envKeys) {
            if (saved[key] === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = saved[key];
            }
        }
        QaapSqliteConnectionRegistry.shared.closeUnder(tempDir);
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    interface Fixture {
        endpoint: QaapFeedbackEndpoint;
        routes: Map<string, Handler[]>;
        store: TestStore;
        pushes: Array<{ userLogin?: string; title: string; body: string }>;
        session: { current: { kind: string; userLogin?: string } };
        transport: { calls: QaapCloudHandoffTransportRequest[]; answer?: (request: QaapCloudHandoffTransportRequest) => Promise<QaapCloudHandoffTransportResponse> };
    }

    function fixture(login: string | undefined = 'ada', options: { push?: () => Promise<unknown>; transport?: boolean } = {}): Fixture {
        const store = new TestStore(path.join(tempDir, 'feedback.sqlite'));
        const pushes: Fixture['pushes'] = [];
        const push = {
            notify: async (request: { userLogin?: string; title: string; body: string }) => {
                pushes.push(request);
                return options.push ? options.push() : { sent: 1, failed: 0 };
            },
        };
        const service = new QaapFeedbackService();
        Object.assign(service, { store, push });
        const session: Fixture['session'] = {
            current: login === undefined ? { kind: 'unauthorized' } : { kind: 'authenticated', userLogin: login },
        };
        const auth = {
            authenticate: () => session.current,
            hasAnyBearerToken: (req: { headers: Record<string, string> }) => !!req.headers.authorization,
        };
        const transport: Fixture['transport'] = { calls: [] };
        const endpoint = new QaapFeedbackEndpoint();
        Object.assign(endpoint, {
            auth,
            feedback: service,
            transport: options.transport === false ? undefined : {
                send: async (request: QaapCloudHandoffTransportRequest): Promise<QaapCloudHandoffTransportResponse> => {
                    transport.calls.push(request);
                    if (transport.answer) {
                        return transport.answer(request);
                    }
                    return { status: 201, body: Buffer.from(JSON.stringify({ id: 'entry-1' })) };
                },
            } as QaapCloudHandoffTransport,
        });
        return { endpoint, routes: routesOf(endpoint), store, pushes, session, transport };
    }

    describe('in the cloud', () => {

        it('refuses an unauthorized request with 401 and stores nothing', async () => {
            const f = fixture('ada');
            f.session.current = { kind: 'unauthorized' };
            const res = await call(f.routes, POST, { body: validBody });
            expect(res.statusCode).to.equal(401);
            expect(f.store.list()).to.deep.equal([]);
        });

        it('refuses a bearer token (API or link) with 403, even from a signed-in session', async () => {
            const f = fixture('ada');
            const res = await call(f.routes, POST, { body: validBody, headers: { authorization: 'Bearer qaap_pat_abc' } });
            expect(res.statusCode).to.equal(403);
            expect(f.store.list()).to.deep.equal([]);
        });

        it('refuses a cross-site browser request with 403', async () => {
            const f = fixture('ada');
            const res = await call(f.routes, POST, { body: validBody, headers: { 'sec-fetch-site': 'cross-site' } });
            expect(res.statusCode).to.equal(403);
        });

        it('takes the author from the session, never from the body', async () => {
            const f = fixture('ada');
            const res = await call(f.routes, POST, { body: { ...validBody, login: 'mallory', source: 'desktop' } });
            expect(res.statusCode).to.equal(201);
            expect((res.body as { login: string }).login).to.equal('ada');
            expect((res.body as { source: string }).source).to.equal('web');
        });

        it('answers 400 with a readable error for an invalid message', async () => {
            const f = fixture('ada');
            const res = await call(f.routes, POST, { body: { kind: 'praise', text: 'x' } });
            expect(res.statusCode).to.equal(400);
            expect(res.body).to.have.property('error').that.is.a('string');
        });

        it('answers 429 with a readable message once a login has sent its share', async () => {
            const f = fixture('ada');
            for (let i = 0; i < 10; i++) {
                expect((await call(f.routes, POST, { body: validBody })).statusCode).to.equal(201);
            }
            const res = await call(f.routes, POST, { body: validBody });
            expect(res.statusCode).to.equal(429);
            expect(res.body).to.deep.include({ error: 'rate_limited' });
            expect((res.body as { message: string }).message).to.contain('10 messages per hour');
        });

        it('lists the inbox to nobody but the operators, and only them see entries', async () => {
            process.env.QAAP_OPERATOR_LOGINS = ' Ada , bob ';
            const f = fixture('ada');
            await call(f.routes, POST, { body: validBody });
            expect((await call(f.routes, GET, {})).body).to.deep.equal({ operator: true, entries: f.store.list() });

            f.session.current = { kind: 'authenticated', userLogin: 'carol' };
            expect((await call(f.routes, GET, {})).body).to.deep.equal({ operator: false });

            f.session.current = { kind: 'unauthorized' };
            expect((await call(f.routes, GET, {})).body).to.deep.equal({ operator: false });
        });

        it('does not treat the skip-auth login as an operator unless it is listed', async () => {
            const f = fixture('local');
            expect((await call(f.routes, GET, {})).body).to.deep.equal({ operator: false });
            process.env.QAAP_OPERATOR_LOGINS = 'local';
            expect((await call(f.routes, GET, {})).body).to.deep.include({ operator: true });
        });

        it('lets only an operator mark an entry done, and reopen it', async () => {
            process.env.QAAP_OPERATOR_LOGINS = 'ada';
            const f = fixture('ada');
            const created = (await call(f.routes, POST, { body: validBody })).body as { id: string };

            f.session.current = { kind: 'authenticated', userLogin: 'carol' };
            expect((await call(f.routes, DONE, { params: { id: created.id }, body: { done: true } })).statusCode).to.equal(403);

            f.session.current = { kind: 'authenticated', userLogin: 'ADA' };
            const done = await call(f.routes, DONE, { params: { id: created.id }, body: { done: true } });
            expect(done.statusCode).to.equal(200);
            expect((done.body as { doneAt?: number }).doneAt).to.be.a('number');
            const reopened = await call(f.routes, DONE, { params: { id: created.id }, body: { done: false } });
            expect((reopened.body as { doneAt?: number }).doneAt).to.equal(undefined);
        });

        it('answers 400 for a non-boolean "done" and 404 for an unknown id', async () => {
            process.env.QAAP_OPERATOR_LOGINS = 'ada';
            const f = fixture('ada');
            expect((await call(f.routes, DONE, { params: { id: 'x' }, body: { done: 'yes' } })).statusCode).to.equal(400);
            expect((await call(f.routes, DONE, { params: { id: 'missing' }, body: { done: true } })).statusCode).to.equal(404);
        });

        it('notifies each operator except the author, and a failing push does not fail the request', async () => {
            process.env.QAAP_OPERATOR_LOGINS = 'ada, bob';
            const f = fixture('ada');
            const res = await call(f.routes, POST, { body: { kind: 'idea', text: 'Dark mode please' } });
            expect(res.statusCode).to.equal(201);
            expect(f.pushes).to.deep.equal([{ userLogin: 'bob', title: 'New feedback', body: 'idea · Dark mode please', tag: 'qaap-feedback' }]);

            const failing = fixture('carol', { push: async () => { throw new Error('vapid missing'); } });
            process.env.QAAP_OPERATOR_LOGINS = 'ada';
            const ok = await call(failing.routes, POST, { body: validBody });
            expect(ok.statusCode).to.equal(201);
        });

        it('registers no routes in a tenant backend', () => {
            process.env[QAAP_TENANT_BACKEND_MODE_ENV] = '1';
            const f = fixture('ada');
            expect([...f.routes.keys()]).to.deep.equal([]);
        });
    });

    describe('on the desktop app', () => {

        beforeEach(() => {
            process.env.QAAP_DESKTOP = '1';
        });

        it('stores nothing and forwards the validated message to the cloud over the link', async () => {
            const f = fixture('ada');
            const res = await call(f.routes, POST, { body: { ...validBody, context: { surface: 'desktop' } } });
            expect(res.statusCode).to.equal(201);
            expect(f.store.list()).to.deep.equal([]);
            expect(f.transport.calls).to.have.lengthOf(1);
            const sent = f.transport.calls[0];
            expect(sent.method).to.equal('POST');
            expect(sent.path).to.equal(QAAP_HANDOFF_FEEDBACK_PATH);
            expect(sent.contentType).to.equal('application/json');
            expect(sent.timeoutMs).to.equal(20_000);
            expect(JSON.parse(sent.body!.toString('utf8'))).to.deep.equal({ kind: 'problem', text: validBody.text, context: { surface: 'desktop' } });
            expect(res.body).to.deep.equal({ id: 'entry-1' });
        });

        it('refuses an invalid message before anything is sent', async () => {
            const f = fixture('ada');
            expect((await call(f.routes, POST, { body: { kind: 'problem', text: '  ' } })).statusCode).to.equal(400);
            expect(f.transport.calls).to.have.lengthOf(0);
        });

        it('answers 409 not_linked when the link is gone, whether thrown or answered as 401', async () => {
            const thrown = fixture('ada');
            (thrown.endpoint as unknown as { transport: QaapCloudHandoffTransport }).transport = {
                send: async () => { throw new QaapHandoffError('not_linked', 'not linked'); },
            };
            const first = await call(thrown.routes, POST, { body: validBody });
            expect(first.statusCode).to.equal(409);
            expect(first.body).to.deep.include({ error: 'not_linked' });

            const answered = fixture('ada');
            answered.transport.answer = async () => ({ status: 401, body: Buffer.from('{"error":"Link token required."}') });
            expect((await call(answered.routes, POST, { body: validBody })).statusCode).to.equal(409);
        });

        it('passes a cloud rate limit through as 429', async () => {
            const f = fixture('ada');
            f.transport.answer = async () => ({ status: 429, body: Buffer.from('{"error":"rate_limited","message":"Slow down."}') });
            const res = await call(f.routes, POST, { body: validBody });
            expect(res.statusCode).to.equal(429);
            expect(res.body).to.deep.equal({ error: 'rate_limited', message: 'Slow down.' });
        });

        it('answers 502 with a readable message for a missing route or a dropped connection', async () => {
            const missing = fixture('ada');
            missing.transport.answer = async () => ({ status: 404, body: Buffer.from('not found') });
            const notFound = await call(missing.routes, POST, { body: validBody });
            expect(notFound.statusCode).to.equal(502);
            expect((notFound.body as { message: string }).message).to.contain('Could not reach Qaaq cloud');

            const dropped = fixture('ada');
            (dropped.endpoint as unknown as { transport: QaapCloudHandoffTransport }).transport = {
                send: async () => { throw new Error('socket hang up'); },
            };
            const thrown = await call(dropped.routes, POST, { body: validBody });
            expect(thrown.statusCode).to.equal(502);
            expect(JSON.stringify(thrown.body)).to.not.contain('socket hang up');
        });

        it('answers 409 not_linked when there is no cloud link at all', async () => {
            const f = fixture('ada', { transport: false });
            expect((await call(f.routes, POST, { body: validBody })).statusCode).to.equal(409);
        });

        it('never lists the inbox, even for a listed operator, and cannot mark entries done', async () => {
            process.env.QAAP_OPERATOR_LOGINS = 'ada';
            const f = fixture('ada');
            expect((await call(f.routes, GET, {})).body).to.deep.equal({ operator: false });
            expect((await call(f.routes, DONE, { params: { id: 'x' }, body: { done: true } })).statusCode).to.equal(404);
        });
    });

    describe('transfer route allowlist', () => {

        it('lets a desktop link token send feedback by POST only', () => {
            const allowed = (method: string, route: string): boolean =>
                QAAP_HANDOFF_LINK_TOKEN_ROUTES.some(entry => entry.method === method && entry.path.test(route));
            expect(allowed('POST', QAAP_HANDOFF_FEEDBACK_PATH)).to.equal(true);
            expect(allowed('GET', QAAP_HANDOFF_FEEDBACK_PATH)).to.equal(false);
            expect(allowed('POST', `${QAAP_HANDOFF_FEEDBACK_PATH}/extra`)).to.equal(false);
        });
    });
});
