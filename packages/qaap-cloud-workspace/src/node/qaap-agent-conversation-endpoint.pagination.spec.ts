// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { Application } from '@theia/core/shared/express';
import { QaapAgentConversationEndpoint } from './qaap-agent-conversation-endpoint';
import { QaapTrackedConversationMap } from './qaap-tracked-conversation-map';
import { getExtracted } from './qaap-agent-conversation-store-render2';
import { updateExtracted } from './qaap-agent-conversation-store-streaming2';
import type { QaapAgentConversationStoreContext } from './qaap-agent-conversation-store-context';
import type { QaapAgentConversation } from '../common/qaap-agent-conversation';

type RouteHandler = (req: Record<string, unknown>, res: Record<string, unknown>) => void;

describe('QaapAgentConversationEndpoint pagination, ETag, and read-only getExtracted', () => {

    function makeConversation(messageCount: number): QaapAgentConversation {
        return {
            id: 'conv-paginated',
            cwd: '/workspace/demo',
            agentId: 'claude',
            title: 'Long thread',
            status: 'idle',
            createdAt: 1000,
            updatedAt: 5000,
            messages: Array.from({ length: messageCount }, (_, index) => ({
                id: `msg-${index}`,
                role: index % 2 === 0 ? 'user' as const : 'agent' as const,
                content: `Message #${index}`,
                createdAt: 1000 + index * 10,
                ...(index % 2 === 1 ? {
                    traceEvents: [
                        { id: `t-${index}`, type: 'assistant_text' as const, content: `Message #${index}`, status: 'completed' as const },
                    ],
                } : {}),
            })),
        };
    }

    it('getExtracted does not mutate or mark dirty on read, and compact mode omits duplicated segments', () => {
        const map = new QaapTrackedConversationMap();
        const conv = makeConversation(4);
        map.load(conv.id, conv, 'persisted-hash');
        let schedulePersistCalls = 0;
        const ctx = {
            conversations: map,
            schedulePersist: () => { schedulePersistCalls++; },
        } as unknown as QaapAgentConversationStoreContext;

        const full = getExtracted(ctx, conv.id);
        expect(full?.messages[1].segments?.length).to.equal(1);
        expect(schedulePersistCalls).to.equal(0);
        expect(map.hasPendingWrites()).to.equal(false);
        expect(map.readSinceLastCheck()).to.deep.equal([]);

        const compact = getExtracted(ctx, conv.id, { compact: true });
        expect(compact?.messages[1].segments).to.equal(undefined);
        expect(compact?.messages[1].traceEvents?.length).to.equal(1);
        expect(schedulePersistCalls).to.equal(0);
    });

    it('says in a page whether any message, loaded or not, asked for a dev preview', () => {
        const conv = makeConversation(50);
        conv.messages[0] = { ...conv.messages[0], content: 'run the app and show me the preview' };
        const map = new QaapTrackedConversationMap();
        map.load(conv.id, conv, 'h1');
        const ctxStub = { conversations: map, schedulePersist: () => undefined } as unknown as QaapAgentConversationStoreContext;
        const routes = new Map<string, RouteHandler>();
        const appStub = {
            use: () => appStub,
            get: (routePath: string, handler: RouteHandler) => { routes.set(`GET ${routePath}`, handler); return appStub; },
            post: () => appStub,
            patch: () => appStub,
            delete: () => appStub,
        } as unknown as Application;
        const endpoint = Object.create(QaapAgentConversationEndpoint.prototype) as QaapAgentConversationEndpoint;
        Object.assign(endpoint, {
            store: {
                storageHealth: () => ({ failure: undefined }),
                sseBatcher: { flush: () => undefined },
                eventLog: { epoch: 'ep-1', seq: 1 },
                get: (id: string, opts?: { readonly compact?: boolean }) => getExtracted(ctxStub, id, opts),
                conversations: map,
                hasSecretRequestPending: (): boolean => false,
            },
            auth: { authenticate: () => ({ kind: 'authenticated', userLogin: 'alice' }), ownsWorkspacePath: () => true, denyForbidden: () => false },
        });
        endpoint.configure(appStub);
        const read = (query: Record<string, string>): Record<string, unknown> => {
            let body: unknown;
            routes.get('GET /qaap/api/agent-conversations/:id')!({ params: { id: conv.id }, query, headers: {} }, {
                setHeader: () => undefined, status(): unknown { return this; }, json: (payload: unknown) => { body = payload; },
            });
            return body as Record<string, unknown>;
        };
        const paged = read({ limit: '30', compact: '1', trim: '1' });
        expect(paged.devPreviewRequested).to.equal(true);
        expect((paged.summary as { messageCount?: number } | undefined)?.messageCount).to.equal(50);
        const full = read({});
        expect(full).to.not.have.property('devPreviewRequested');
        expect(full).to.not.have.property('summary');
    });

    it('marks the full document with secretRequestPending while a secret request waits, and its ETag changes with the flag', () => {
        const conv = makeConversation(3);
        const map = new QaapTrackedConversationMap();
        map.load(conv.id, conv, 'h1');
        const ctxStub = { conversations: map, schedulePersist: () => undefined } as unknown as QaapAgentConversationStoreContext;
        const routes = new Map<string, RouteHandler>();
        const appStub = {
            use: () => appStub,
            get: (routePath: string, handler: RouteHandler) => { routes.set(`GET ${routePath}`, handler); return appStub; },
            post: () => appStub,
            patch: () => appStub,
            delete: () => appStub,
        } as unknown as Application;
        let waiting = false;
        const endpoint = Object.create(QaapAgentConversationEndpoint.prototype) as QaapAgentConversationEndpoint;
        Object.assign(endpoint, {
            store: {
                storageHealth: () => ({ failure: undefined }),
                sseBatcher: { flush: () => undefined },
                eventLog: { epoch: 'ep-1', seq: 7 },
                get: (id: string, opts?: { readonly compact?: boolean }) => getExtracted(ctxStub, id, opts),
                conversations: map,
                hasSecretRequestPending: (): boolean => waiting,
            },
            auth: {
                authenticate: () => ({ kind: 'authenticated', userLogin: 'alice' }),
                ownsWorkspacePath: () => true,
                denyForbidden: () => false,
            },
        });
        endpoint.configure(appStub);
        const getDetail = routes.get('GET /qaap/api/agent-conversations/:id')!;
        const reply = (): { status: number; body: Record<string, unknown>; etag: string | undefined } => {
            const headers = new Map<string, string>();
            const res = {
                statusCode: 200,
                body: undefined as unknown,
                setHeader(k: string, v: string) { headers.set(k.toLowerCase(), v); },
                status(code: number) { this.statusCode = code; return this; },
                sendStatus(code: number) { this.statusCode = code; return this; },
                json(payload: unknown) { this.body = payload; return this; },
            };
            getDetail({ params: { id: conv.id }, query: {}, headers: {} }, res);
            return { status: res.statusCode, body: res.body as Record<string, unknown>, etag: headers.get('etag') };
        };
        const idle = reply();
        expect(idle.body.secretRequestPending).to.equal(undefined);
        waiting = true;
        const parked = reply();
        expect(parked.body.secretRequestPending).to.equal(true);
        expect(parked.etag).to.not.equal(idle.etag);
    });

    it('serves paginated tail on GET /:id?limit=N, answers 304 on matching ETag, and paginates older chunks via GET /:id/messages', () => {
        const conv = makeConversation(50);
        const map = new QaapTrackedConversationMap();
        map.load(conv.id, conv, 'h1');
        const ctxStub = {
            conversations: map,
            schedulePersist: () => undefined,
        } as unknown as QaapAgentConversationStoreContext;

        const routes = new Map<string, RouteHandler>();
        const appStub = {
            use: () => appStub,
            get: (routePath: string, handler: RouteHandler) => { routes.set(`GET ${routePath}`, handler); return appStub; },
            post: () => appStub,
            patch: () => appStub,
            delete: () => appStub,
        } as unknown as Application;

        const endpoint = Object.create(QaapAgentConversationEndpoint.prototype) as QaapAgentConversationEndpoint;
        Object.assign(endpoint, {
            store: {
                storageHealth: () => ({ failure: undefined }),
                sseBatcher: { flush: () => undefined },
                eventLog: { epoch: 'ep-1', seq: 7 },
                get: (id: string, opts?: { readonly compact?: boolean }) => getExtracted(ctxStub, id, opts),
                conversations: map,
                hasSecretRequestPending: (): boolean => false,
            },
            auth: {
                authenticate: () => ({ kind: 'authenticated', userLogin: 'alice' }),
                ownsWorkspacePath: () => true,
                denyForbidden: () => false,
            },
        });
        endpoint.configure(appStub);

        const getDetail = routes.get('GET /qaap/api/agent-conversations/:id')!;
        const getMessages = routes.get('GET /qaap/api/agent-conversations/:id/messages')!;
        expect(getDetail).to.be.a('function');
        expect(getMessages).to.be.a('function');

        const makeRes = () => {
            const headers = new Map<string, string>();
            return {
                statusCode: 200,
                body: undefined as unknown,
                headers,
                setHeader(k: string, v: string) { headers.set(k.toLowerCase(), v); },
                status(code: number) { this.statusCode = code; return this; },
                sendStatus(code: number) { this.statusCode = code; return this; },
                json(payload: unknown) { this.body = payload; return this; },
            };
        };

        // 1. Tail load: last 10 messages only, compact=1 omits segments.
        const res1 = makeRes();
        getDetail({ params: { id: conv.id }, query: { limit: '10', compact: '1' }, headers: {} }, res1);
        const body1 = res1.body as QaapAgentConversation & { totalMessageCount: number; oldestLoadedIndex: number; hasOlderMessages: boolean };
        expect(res1.statusCode).to.equal(200);
        expect(body1.messages).to.have.lengthOf(10);
        expect(body1.messages[0].id).to.equal('msg-40');
        expect(body1.messages[9].id).to.equal('msg-49');
        expect(body1.messages[1].segments).to.equal(undefined);
        expect(body1.totalMessageCount).to.equal(50);
        expect(body1.oldestLoadedIndex).to.equal(40);
        expect(body1.hasOlderMessages).to.equal(true);
        const etag = res1.headers.get('etag');
        expect(etag).to.be.a('string');

        // 2. Conditional ETag returns 304 Not Modified with zero JSON body.
        const res304 = makeRes();
        getDetail({ params: { id: conv.id }, query: { limit: '10', compact: '1' }, headers: { 'if-none-match': etag } }, res304);
        expect(res304.statusCode).to.equal(304);
        expect(res304.body).to.equal(undefined);

        // The link to the branch arrives after the message without moving updatedAt: the client must get it.
        map.set(conv.id, { ...map.get(conv.id)!, linkedPullRequest: { owner: 'o', repo: 'r', branch: 'función/ñ' } });
        const resLinked = makeRes();
        getDetail({ params: { id: conv.id }, query: { limit: '10', compact: '1' }, headers: { 'if-none-match': etag } }, resLinked);
        expect(resLinked.statusCode).to.equal(200);
        expect(resLinked.headers.get('etag')).to.match(/^[\x20-\x7e]+$/);

        // 3. Upward infinite scroll page strictly before msg-40.
        const resPage = makeRes();
        getMessages({ params: { id: conv.id }, query: { before: 'msg-40', limit: '15', compact: '1' }, headers: {} }, resPage);
        const page = resPage.body as {
            messages: QaapAgentConversation['messages'];
            totalMessageCount: number;
            oldestLoadedIndex: number;
            hasOlderMessages: boolean;
            nextBeforeMessageId?: string;
        };
        expect(page.messages).to.have.lengthOf(15);
        expect(page.messages[0].id).to.equal('msg-25');
        expect(page.messages[14].id).to.equal('msg-39');
        expect(page.totalMessageCount).to.equal(50);
        expect(page.oldestLoadedIndex).to.equal(25);
        expect(page.hasOlderMessages).to.equal(true);
        expect(page.nextBeforeMessageId).to.equal('msg-25');
    });

    describe('trim=1', () => {
        const LONG = Array.from({ length: 400 }, (_, index) => `line ${index} of a long log`).join('\n');
        const ROOT = '/qaap/api/agent-conversations/:id';

        const setup = (): {
            conv: QaapAgentConversation;
            call(route: string, params: Record<string, string>, query?: Record<string, string>, body?: unknown): { status: number; body: unknown; etag: string | undefined };
        } => {
            const base = makeConversation(4);
            const conv = {
                ...base,
                messages: base.messages.map((message, index) => index !== 1 ? message : {
                    ...message, segments: undefined,
                    traceEvents: [
                        { type: 'tool_call' as const, id: 'tool-1', name: 'Bash', args: '{}', status: 'completed' as const, result: LONG },
                        { type: 'assistant_text' as const, id: 'text-1', content: 'Done', status: 'completed' as const },
                    ],
                }),
            } as QaapAgentConversation;
            const map = new QaapTrackedConversationMap();
            map.load(conv.id, conv, 'h1');
            const ctxStub = {
                conversations: map, schedulePersist: () => undefined, fire: () => undefined, persist: async () => undefined,
                taskRunner: { normalizeAgentId: (agent: string) => agent },
            } as unknown as QaapAgentConversationStoreContext;
            const routes = new Map<string, RouteHandler>();
            const add = (method: string) => (routePath: string, handler: RouteHandler) => { routes.set(`${method} ${routePath}`, handler); return appStub; };
            const appStub = { use: () => appStub, get: add('GET'), post: add('POST'), patch: add('PATCH'), delete: add('DELETE') } as unknown as Application;
            const endpoint = Object.create(QaapAgentConversationEndpoint.prototype) as QaapAgentConversationEndpoint;
            let owner = true;
            Object.assign(endpoint, {
                store: {
                    storageHealth: () => ({ failure: undefined }),
                    sseBatcher: { flush: () => undefined },
                    eventLog: { epoch: 'ep-1', seq: 7 },
                    get: (id: string, opts?: { readonly compact?: boolean }) => getExtracted(ctxStub, id, opts),
                    update: (id: string, patch: { title?: string }) => updateExtracted(ctxStub, id, patch),
                    conversations: map,
                    hasSecretRequestPending: (): boolean => false,
                },
                auth: {
                    authenticate: () => ({ kind: 'authenticated', userLogin: 'alice' }),
                    ownsWorkspacePath: () => owner,
                    denyForbidden: (res: { status(code: number): { json(body: unknown): void } }) => { res.status(403).json({ error: 'Forbidden' }); },
                },
            });
            endpoint.configure(appStub);
            return {
                conv,
                call: (route, params, query = {}, body) => {
                    owner = params.as !== 'mallory';
                    let etag: string | undefined;
                    const res = {
                        statusCode: 200,
                        body: undefined as unknown,
                        setHeader(name: string, value: string) { if (name === 'ETag') { etag = value; } },
                        status(code: number) { this.statusCode = code; return this; },
                        sendStatus(code: number) { this.statusCode = code; return this; },
                        json(payload: unknown) { this.body = payload; return this; },
                    };
                    routes.get(route)!({ params: { id: conv.id, ...params }, query, headers: {}, body }, res);
                    return { status: res.statusCode, body: res.body, etag };
                },
            };
        };
        const firstTool = (document: unknown): { result: string; trimmed?: { length: number } } =>
            (document as QaapAgentConversation).messages.find(message => message.traceEvents?.length)!.traceEvents![0] as never;

        it('cuts long results only for clients that ask, with their own ETag, and stores nothing', () => {
            const { call } = setup();
            const whole = call(`GET ${ROOT}`, {}, { limit: '30', compact: '1' });
            const trimmed = call(`GET ${ROOT}`, {}, { limit: '30', compact: '1', trim: '1' });
            expect(firstTool(whole.body).result).to.equal(LONG);
            expect(firstTool(whole.body).trimmed).to.equal(undefined);
            expect(firstTool(trimmed.body).result.length).to.be.lessThan(1_000);
            expect(firstTool(trimmed.body).trimmed?.length).to.equal(LONG.length);
            expect(trimmed.etag).to.not.equal(whole.etag);
            const page = call(`GET ${ROOT}/messages`, {}, { limit: '30', compact: '1', trim: '1' });
            expect(firstTool(page.body).trimmed?.length).to.equal(LONG.length);
            expect(firstTool(call(`GET ${ROOT}`, {}).body).result).to.equal(LONG);
        });

        it('serves the whole event to its owner and refuses everybody else', () => {
            const { conv, call } = setup();
            const route = `GET ${ROOT}/messages/:messageId/events/:eventId`;
            const params = { messageId: conv.messages[1].id, eventId: 'tool-1' };
            expect((call(route, params).body as { result: string }).result).to.equal(LONG);
            const refused = call(route, { ...params, as: 'mallory' });
            expect(refused.status).to.equal(403);
            expect(JSON.stringify(refused.body)).to.not.contain('long log');
            expect(call(route, { ...params, eventId: 'nope' }).status).to.equal(404);
            expect(call(route, { ...params, messageId: 'nope' }).status).to.equal(404);
            expect(call(route, { ...params, id: 'nope' }).status).to.equal(404);
        });

        it('answers a change with the page the client asked for, and the whole document otherwise', () => {
            const { call } = setup();
            const page = call(`PATCH ${ROOT}`, {}, { limit: '3', compact: '1', trim: '1' }, { title: 'Renamed' });
            const document = page.body as QaapAgentConversation & { totalMessageCount: number; oldestLoadedIndex: number };
            expect(document.title).to.equal('Renamed');
            expect(document.messages).to.have.lengthOf(3);
            expect([document.totalMessageCount, document.oldestLoadedIndex]).to.deep.equal([4, 1]);
            expect(firstTool(document).trimmed?.length).to.equal(LONG.length);
            expect((call(`PATCH ${ROOT}`, {}, {}, { title: 'Again' }).body as QaapAgentConversation).messages).to.have.lengthOf(4);
        });

        it('a change to the values the conversation already has does not touch it', () => {
            const { conv, call } = setup();
            const before = call(`GET ${ROOT}`, {}, { limit: '30', compact: '1', trim: '1' }).etag;
            const same = call(`PATCH ${ROOT}`, {}, {}, { title: conv.title }).body as QaapAgentConversation;
            expect(same.updatedAt).to.equal(conv.updatedAt);
            expect(call(`GET ${ROOT}`, {}, { limit: '30', compact: '1', trim: '1' }).etag).to.equal(before);
        });
    });
});
