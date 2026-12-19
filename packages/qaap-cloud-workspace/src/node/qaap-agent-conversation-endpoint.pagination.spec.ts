// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { Application } from '@theia/core/shared/express';
import { QaapAgentConversationEndpoint } from './qaap-agent-conversation-endpoint';
import { QaapTrackedConversationMap } from './qaap-tracked-conversation-map';
import { getExtracted } from './qaap-agent-conversation-store-render2';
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
});
