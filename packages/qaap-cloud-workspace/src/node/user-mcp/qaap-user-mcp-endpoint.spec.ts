// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as express from '@theia/core/shared/express';
import { Emitter } from '@theia/core/lib/common/event';
import { nls } from '@theia/core/lib/common/nls';
import {
    QAAP_USER_MCP_API_PATH,
    QaapUserMcpConnectResult,
    QaapUserMcpServerList,
    QaapUserMcpStatus,
} from '@theia/qaap-shared-core/lib/common/qaap-user-mcp-protocol';
import type { QaapGithubAuthContext } from '@theia/qaap-shared-core/lib/node/qaap-github-auth-guard';
import { QaapUserMcpEndpoint } from './qaap-user-mcp-endpoint';
import { QaapUserMcpGatewayError, QaapUserMcpStatusChange } from './qaap-user-mcp-gateway';
import { QaapUserMcpRegistryError } from './qaap-user-mcp-registry';

const ID = '11111111-2222-4333-8444-555555555555';
const status = (state: QaapUserMcpStatus['state'], extra: Partial<QaapUserMcpStatus> = {}): QaapUserMcpStatus => ({ id: ID, state, updatedAt: 1, ...extra });

describe('QaapUserMcpEndpoint', () => {
    let server: http.Server;
    let base: string;
    let calls: Array<{ method: string; owner: string; id?: string; extra?: unknown }>;
    let events: Emitter<QaapUserMcpStatusChange>;
    let securityEvents: Array<{ event: string; detail: Record<string, unknown> }>;
    let nextError: Error | undefined;
    let attachments: Map<string, string[]>;

    const sessionHeader = 'x-test-session';
    const authenticate = (req: express.Request): QaapGithubAuthContext => {
        const who = req.headers[sessionHeader];
        if (who === 'token-alice') {
            return { kind: 'authenticated', userLogin: 'alice', sessionId: 's', session: {} as never, apiTokenId: 't1' };
        }
        return typeof who === 'string' ? { kind: 'authenticated', userLogin: who, sessionId: 's', session: {} as never } : { kind: 'unauthorized' };
    };
    const maybeFail = (): void => {
        if (nextError) {
            const error = nextError;
            nextError = undefined;
            throw error;
        }
    };
    const gateway = {
        get onDidChangeStatus(): Emitter<QaapUserMcpStatusChange>['event'] { return events.event; },
        async list(owner: string): Promise<QaapUserMcpServerList> { calls.push({ method: 'list', owner }); maybeFail(); return { servers: [] }; },
        async status(owner: string, id: string): Promise<QaapUserMcpStatus> { calls.push({ method: 'status', owner, id }); maybeFail(); return status('disconnected'); },
        async connect(owner: string, id: string): Promise<QaapUserMcpConnectResult> {
            calls.push({ method: 'connect', owner, id });
            maybeFail();
            return { kind: 'authorization', authorizationUrl: 'https://as.example.com/authorize?state=s', expiresAt: 5, status: status('connecting') };
        },
        async disconnect(owner: string, id: string, options?: { signOut?: boolean }): Promise<QaapUserMcpStatus> {
            calls.push({ method: 'disconnect', owner, id, extra: options });
            maybeFail();
            return status('disconnected');
        },
        async remove(owner: string, id: string): Promise<boolean> { calls.push({ method: 'remove', owner, id }); maybeFail(); return id === ID; },
        getAttachments(owner: string, conversationId: string): string[] {
            calls.push({ method: 'getAttachments', owner, id: conversationId });
            maybeFail();
            return attachments.get(`${owner}/${conversationId}`) ?? [];
        },
        setAttachments(owner: string, conversationId: string, serverIds: string[]): string[] {
            calls.push({ method: 'setAttachments', owner, id: conversationId, extra: serverIds });
            maybeFail();
            attachments.set(`${owner}/${conversationId}`, serverIds);
            return serverIds;
        },
    };

    const request = (method: string, path: string, init: { headers?: Record<string, string>; body?: unknown; session?: string | null } = {}): Promise<Response> => {
        const headers: Record<string, string> = { ...init.headers };
        if (init.session !== null) {
            headers[sessionHeader] = init.session ?? 'alice';
        }
        if (init.body !== undefined) {
            headers['Content-Type'] = headers['Content-Type'] ?? 'application/json';
        }
        return fetch(`${base}${path}`, { method, headers, body: init.body === undefined ? undefined : JSON.stringify(init.body) });
    };

    beforeEach(async () => {
        calls = [];
        securityEvents = [];
        nextError = undefined;
        attachments = new Map();
        events = new Emitter<QaapUserMcpStatusChange>();
        const endpoint = new QaapUserMcpEndpoint();
        Object.assign(endpoint, {
            auth: { authenticate, logSecurityEvent: (event: string, detail: Record<string, unknown>) => securityEvents.push({ event, detail }) },
            gateway,
        });
        const app = express();
        endpoint.configure(app);
        server = http.createServer(app);
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        base = `http://127.0.0.1:${(server.address() as AddressInfo).port}${QAAP_USER_MCP_API_PATH}`;
    });

    afterEach(async () => {
        events.dispose();
        server.closeAllConnections?.();
        await new Promise<void>(resolve => server.close(() => resolve()));
    });

    it('answers 401 without a session, before anything else is checked', async () => {
        for (const [method, path] of [['GET', ''], ['GET', `/${ID}/status`], ['POST', `/${ID}/connect`], ['POST', `/${ID}/disconnect`], ['DELETE', `/${ID}`]]) {
            const response = await request(method, path, { session: null, headers: { 'Sec-Fetch-Site': 'cross-site' }, body: method === 'POST' ? {} : undefined });
            expect(response.status, `${method} ${path}`).to.equal(401);
        }
        expect(calls).to.deep.equal([]);
    });

    it('refuses a personal API token on every route: agents never manage servers or start sign-ins', async () => {
        for (const [method, path] of [['GET', ''], ['POST', `/${ID}/connect`], ['DELETE', `/${ID}`]]) {
            const response = await request(method, path, { session: 'token-alice', body: method === 'POST' ? {} : undefined });
            expect(response.status, `${method} ${path}`).to.equal(403);
        }
        expect(calls).to.deep.equal([]);
    });

    it('takes the owner from the session, never from the request', async () => {
        await request('GET', '?owner=bob', { session: 'alice', headers: { 'X-Owner': 'bob' } });
        await request('POST', `/${ID}/connect?owner=bob`, { session: 'alice', body: { owner: 'bob', login: 'bob' } });
        await request('POST', `/${ID}/disconnect`, { session: 'alice', body: { owner: 'bob', signOut: true } });
        await request('DELETE', `/${ID}?owner=bob`, { session: 'alice' });
        expect(calls.map(call => call.owner)).to.deep.equal(['alice', 'alice', 'alice', 'alice']);
        expect(calls[2].extra).to.deep.equal({ signOut: true });
    });

    it('lists, reads a status, connects, disconnects and removes', async () => {
        expect(await (await request('GET', '')).json()).to.deep.equal({ servers: [] });
        expect(await (await request('GET', `/${ID}/status`)).json()).to.deep.include({ state: 'disconnected' });
        const connected = await request('POST', `/${ID}/connect`, { body: {} });
        expect(connected.status).to.equal(200);
        expect(connected.headers.get('cache-control')).to.equal('no-store');
        expect(await connected.json()).to.deep.include({ kind: 'authorization', authorizationUrl: 'https://as.example.com/authorize?state=s' });
        expect(await (await request('POST', `/${ID}/disconnect`, { body: {} })).json()).to.deep.include({ state: 'disconnected' });
        expect(calls.find(call => call.method === 'disconnect')!.extra).to.deep.equal({ signOut: false });
        expect(await (await request('DELETE', `/${ID}`)).json()).to.deep.equal({ removed: true });
        const missing = await request('DELETE', '/99999999-2222-4333-8444-555555555555');
        expect(missing.status).to.equal(404);
    });

    it('audits connect, disconnect and remove without secrets', async () => {
        await request('POST', `/${ID}/connect`, { body: {} });
        await request('POST', `/${ID}/disconnect`, { body: { signOut: true } });
        await request('DELETE', `/${ID}`);
        expect(securityEvents.map(entry => entry.event)).to.deep.equal(['user_mcp_connect', 'user_mcp_disconnect', 'user_mcp_remove']);
        const text = JSON.stringify(securityEvents);
        expect(text).not.to.contain('authorize');
        expect(text).not.to.contain('as.example.com');
    });

    it('does not route an id that is not a server id', async () => {
        for (const id of ['not-an-id', '..%2f..%2fetc', '1', 'x'.repeat(40)]) {
            expect((await request('POST', `/${id}/connect`, { body: {} })).status, id).to.equal(404);
        }
        expect(calls).to.deep.equal([]);
    });

    describe('conversation attachments (which servers a conversation uses)', () => {
        const OTHER_ID = '99999999-2222-4333-8444-555555555555';

        it('reads and replaces the servers of a conversation for the session\'s owner only', async () => {
            expect(await (await request('GET', '/conversations/conv-1')).json()).to.deep.equal({ serverIds: [] });
            const put = await request('PUT', '/conversations/conv-1', { body: { serverIds: [ID, OTHER_ID] } });
            expect(put.status).to.equal(200);
            expect(put.headers.get('cache-control')).to.equal('no-store');
            expect(await put.json()).to.deep.equal({ serverIds: [ID, OTHER_ID] });
            expect(await (await request('GET', '/conversations/conv-1')).json()).to.deep.equal({ serverIds: [ID, OTHER_ID] });
            // Another user's conversation of the same id is separate.
            expect(await (await request('GET', '/conversations/conv-1', { session: 'bob' })).json()).to.deep.equal({ serverIds: [] });
            expect(calls.filter(call => call.method === 'setAttachments').map(call => call.owner)).to.deep.equal(['alice']);
            expect(securityEvents.map(entry => entry.event)).to.deep.equal(['user_mcp_attach']);
            expect(securityEvents[0].detail).to.deep.include({ userLogin: 'alice', conversationId: 'conv-1', serverCount: 2 });
        });

        it('takes the owner from the session, and a conversation named like a route is still a conversation', async () => {
            await request('PUT', '/conversations/status?owner=bob', { session: 'alice', body: { serverIds: [ID], owner: 'bob' } });
            expect(calls.map(call => call.owner)).to.deep.equal(['alice']);
            expect(calls[0]).to.deep.include({ method: 'setAttachments', id: 'status' });
        });

        it('refuses malformed bodies with 400 and touches nothing', async () => {
            for (const body of [{}, { serverIds: 'x' }, { serverIds: [1] }, { serverIds: ['not-an-id'] }, { serverIds: [ID, '../x'] }, { serverIds: null }]) {
                expect((await request('PUT', '/conversations/conv-1', { body })).status, JSON.stringify(body)).to.equal(400);
            }
            expect(calls).to.deep.equal([]);
        });

        it('maps the registry\'s refusals (unknown server, invalid conversation id) to their statuses', async () => {
            nextError = new QaapUserMcpRegistryError('not-found', 'User MCP server not found');
            expect((await request('PUT', '/conversations/conv-1', { body: { serverIds: [ID] } })).status).to.equal(404);
            nextError = new QaapUserMcpRegistryError('invalid-input', 'The conversation id is not valid');
            expect((await request('PUT', '/conversations/conv-1', { body: { serverIds: [ID] } })).status).to.equal(400);
        });

        it('needs a session, refuses a personal API token and applies the CSRF bar to the PUT', async () => {
            expect((await request('GET', '/conversations/conv-1', { session: null })).status).to.equal(401);
            expect((await request('PUT', '/conversations/conv-1', { session: null, body: { serverIds: [] } })).status).to.equal(401);
            expect((await request('GET', '/conversations/conv-1', { session: 'token-alice' })).status).to.equal(403);
            expect((await request('PUT', '/conversations/conv-1', { session: 'token-alice', body: { serverIds: [] } })).status).to.equal(403);
            expect((await request('PUT', '/conversations/conv-1', { headers: { 'Sec-Fetch-Site': 'cross-site' }, body: { serverIds: [] } })).status).to.equal(403);
            expect((await request('PUT', '/conversations/conv-1', { headers: { 'Sec-Fetch-Site': 'same-site' }, body: { serverIds: [] } })).status).to.equal(403);
            expect(calls).to.deep.equal([]);
        });
    });

    describe('CSRF', () => {
        it('refuses a cross-site or same-site mutation (sibling subdomains carry the session cookie)', async () => {
            for (const site of ['cross-site', 'same-site']) {
                for (const [method, path] of [['POST', `/${ID}/connect`], ['POST', `/${ID}/disconnect`], ['DELETE', `/${ID}`]]) {
                    const response = await request(method, path, { headers: { 'Sec-Fetch-Site': site }, body: method === 'POST' ? {} : undefined });
                    expect(response.status, `${site} ${method} ${path}`).to.equal(403);
                }
            }
            expect(calls).to.deep.equal([]);
        });

        it('accepts same-origin and user-initiated requests', async () => {
            for (const site of ['same-origin', 'none']) {
                expect((await request('POST', `/${ID}/connect`, { headers: { 'Sec-Fetch-Site': site }, body: {} })).status).to.equal(200);
            }
        });

        it('without Sec-Fetch-Site (older browsers) requires a JSON body, which a cross-site form cannot send', async () => {
            const form = await request('POST', `/${ID}/connect`, { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'a=b' });
            expect(form.status).to.equal(415);
            const text = await request('POST', `/${ID}/connect`, { headers: { 'Content-Type': 'text/plain' }, body: 'x' });
            expect(text.status).to.equal(415);
            expect((await request('POST', `/${ID}/connect`, { body: {} })).status).to.equal(200);
            expect(calls.length).to.equal(1);
        });

        it('does not demand CSRF proof for reads', async () => {
            expect((await request('GET', '', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status).to.equal(200);
        });
    });

    describe('errors', () => {
        it('maps a missing server to 404 and a foreign owner to 403, with stable codes and no internals', async () => {
            nextError = new QaapUserMcpRegistryError('not-found', 'User MCP server not found');
            const missing = await request('POST', `/${ID}/connect`, { body: {} });
            expect(missing.status).to.equal(404);
            expect(await missing.json()).to.deep.equal({ error: 'Unknown MCP server.', code: 'user-mcp-not-found' });

            nextError = new QaapUserMcpGatewayError('forbidden', 'This gateway serves a single user');
            const forbidden = await request('GET', '');
            expect(forbidden.status).to.equal(403);
            expect((await forbidden.json() as { code: string }).code).to.equal('user-mcp-forbidden');
        });

        it('answers 500 without leaking the failure text', async () => {
            nextError = new Error('sqlite exploded at /var/lib/secret/path');
            const response = await request('GET', '');
            expect(response.status).to.equal(500);
            expect(await response.text()).not.to.contain('secret');
        });
    });

    describe('localization', () => {
        const PREFIX = 'theia/qaap-cloud-workspace/userMcp/';
        let previous: typeof nls.localization;
        beforeEach(() => {
            previous = nls.localization;
            // Every key under the endpoint's prefix is "translated": a message that bypasses nls.localize stays English.
            nls.localization = {
                languageId: 'xx',
                translations: new Proxy({} as Record<string, string>, {
                    get: (_target, key) => typeof key === 'string' && key.startsWith(PREFIX) ? `translated:${key.slice(PREFIX.length)}` : undefined,
                }),
            };
        });
        afterEach(() => {
            nls.localization = previous;
        });

        const expectTranslated = async (response: Response, status: number, code: string): Promise<void> => {
            expect(response.status).to.equal(status);
            const body = await response.json() as { error: string; code: string };
            expect(body.error, JSON.stringify(body)).to.match(/^translated:[A-Za-z0-9]+$/);
            expect(body.code).to.equal(code);
        };

        it('answers every refusal of the endpoint in the user\'s language, with a stable code', async () => {
            await expectTranslated(await request('GET', '', { session: null }), 401, 'user-mcp-unauthorized');
            await expectTranslated(await request('GET', '', { session: 'token-alice' }), 403, 'user-mcp-api-token');
            await expectTranslated(await request('POST', `/${ID}/connect`, { headers: { 'Sec-Fetch-Site': 'cross-site' }, body: {} }), 403, 'user-mcp-cross-site');
            await expectTranslated(await request('POST', `/${ID}/connect`, { headers: { 'Content-Type': 'text/plain' }, body: 'x' }), 415, 'user-mcp-json-required');
            await expectTranslated(await request('POST', '/not-an-id/connect', { body: {} }), 404, 'user-mcp-not-found');
        });

        it('answers the registry and gateway errors in the user\'s language, keeping their codes', async () => {
            const cases: Array<[Error, number, string]> = [
                [new QaapUserMcpRegistryError('not-found', 'User MCP server not found'), 404, 'user-mcp-not-found'],
                [new QaapUserMcpRegistryError('invalid-owner', 'needs an owner'), 401, 'user-mcp-invalid-owner'],
                [new QaapUserMcpRegistryError('invalid-input', 'raw english detail'), 400, 'user-mcp-invalid-input'],
                [new QaapUserMcpRegistryError('invalid-alias', 'raw english detail'), 400, 'user-mcp-invalid-alias'],
                [new QaapUserMcpRegistryError('alias-taken', 'raw english detail'), 400, 'user-mcp-alias-taken'],
                [new QaapUserMcpRegistryError('confirmation-required', 'raw english detail'), 400, 'user-mcp-confirmation-required'],
                [new QaapUserMcpGatewayError('forbidden', 'raw english detail'), 403, 'user-mcp-forbidden'],
                [new QaapUserMcpGatewayError('not-connected', 'raw english detail'), 409, 'user-mcp-not-connected'],
            ];
            for (const [error, status, code] of cases) {
                nextError = error;
                await expectTranslated(await request('GET', ''), status, code);
            }
        });

        it('keeps the English default without a translation', async () => {
            nls.localization = undefined;
            const response = await request('GET', '', { session: null });
            expect(await response.json()).to.deep.equal({ error: 'Sign in first.', code: 'user-mcp-unauthorized' });
        });
    });

    describe('status events', () => {
        const openStream = (session: string | null): Promise<{ response: http.IncomingMessage; read: (count: number) => Promise<string[]>; close: () => void }> =>
            new Promise((resolve, reject) => {
                const headers: Record<string, string> = session ? { [sessionHeader]: session } : {};
                const clientRequest = http.get(`${base}/events`, { headers }, response => {
                    const lines: string[] = [];
                    let buffer = '';
                    const waiters: Array<() => void> = [];
                    response.setEncoding('utf8');
                    response.on('data', (chunk: string) => {
                        buffer += chunk;
                        let index: number;
                        while ((index = buffer.indexOf('\n\n')) >= 0) {
                            lines.push(buffer.slice(0, index));
                            buffer = buffer.slice(index + 2);
                        }
                        waiters.splice(0).forEach(wake => wake());
                    });
                    resolve({
                        response,
                        read: async count => {
                            const deadline = Date.now() + 5_000;
                            while (lines.length < count && Date.now() < deadline) {
                                await new Promise<void>(wake => { waiters.push(wake); setTimeout(wake, 50); });
                            }
                            return lines.slice(0, count);
                        },
                        close: () => clientRequest.destroy(),
                    });
                });
                clientRequest.on('error', reject);
            });

        it('streams only the owner\'s changes, as server-sent `status` events', async () => {
            const stream = await openStream('alice');
            try {
                expect(stream.response.statusCode).to.equal(200);
                expect(stream.response.headers['content-type']).to.contain('text/event-stream');
                events.fire({ owner: 'bob', id: ID, status: status('connected') });
                events.fire({ owner: 'alice', id: ID, status: status('needs-sign-in') });
                events.fire({ owner: 'alice', id: ID, status: undefined });
                const frames = await stream.read(3);
                expect(frames[0]).to.contain('qaap-user-mcp stream');
                expect(frames[1]).to.equal(`event: status\ndata: ${JSON.stringify({ id: ID, status: status('needs-sign-in') })}`);
                expect(frames[2]).to.equal(`event: status\ndata: ${JSON.stringify({ id: ID })}`);
                expect(frames.join('\n')).not.to.contain('"connected"');
            } finally {
                stream.close();
            }
        });

        it('requires a session', async () => {
            const stream = await openStream(null);
            try {
                expect(stream.response.statusCode).to.equal(401);
            } finally {
                stream.close();
            }
        });

        it('stops listening when the client goes away', async () => {
            const stream = await openStream('alice');
            stream.close();
            await new Promise(resolve => setTimeout(resolve, 100));
            // Firing after the close must not throw or write to a closed response.
            events.fire({ owner: 'alice', id: ID, status: status('connected') });
        });
    });
});
