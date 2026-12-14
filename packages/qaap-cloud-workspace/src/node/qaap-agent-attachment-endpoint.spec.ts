// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Readable } from 'stream';
import type { Request, Response } from '@theia/core/shared/express';
import { QaapSqliteConnectionRegistry } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import {
    QAAP_AGENT_ATTACHMENT_MAX_FILE_BYTES,
    QAAP_AGENT_ATTACHMENT_NAME_HEADER,
    QAAP_AGENT_ATTACHMENT_TYPE_HEADER,
    QAAP_AGENT_ATTACHMENT_UPLOAD_CONTENT_TYPE,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-attachment-contract';
import type { QaapGithubAuthGuard } from '@theia/qaap-shared-core/lib/node/qaap-github-auth-guard';
import { QaapAgentAttachmentEndpoint } from './qaap-agent-attachment-endpoint';
import { QaapAgentAttachmentStore } from './qaap-agent-attachment-store';
import { QaapAgentConversationEndpoint } from './qaap-agent-conversation-endpoint';

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('png-body')]);
const OWNER = 'alice';

class TestAttachmentStore extends QaapAgentAttachmentStore {
    constructor(protected readonly dir: string) {
        super();
    }

    protected override configRoot(): string {
        return this.dir;
    }
}

class TestableAttachmentEndpoint extends QaapAgentAttachmentEndpoint {
    upload(req: Request, res: Response): Promise<void> {
        return this.handleUpload(req, res);
    }

    get(req: Request, res: Response): void {
        this.handleGet(req, res);
    }
}

interface ResponseState {
    statusCode: number;
    body: unknown;
    headers: Map<string, string>;
    sent: Buffer | undefined;
}

function fakeResponse(): { readonly res: Response; readonly state: ResponseState } {
    const state: ResponseState = { statusCode: 200, body: undefined, headers: new Map(), sent: undefined };
    const res = {
        setHeader(name: string, value: string | number): void {
            state.headers.set(name.toLowerCase(), String(value));
        },
        status(code: number): unknown {
            state.statusCode = code;
            return res;
        },
        json(payload: unknown): unknown {
            state.body = payload;
            return res;
        },
        end(chunk?: Buffer): unknown {
            state.sent = chunk;
            return res;
        },
    };
    return { res: res as unknown as Response, state };
}

/** Auth fake: `login` undefined means not signed in. */
function fakeAuth(login: string | undefined, extra: Record<string, unknown> = {}): QaapGithubAuthGuard {
    return {
        authenticate: () => login === undefined ? { kind: 'unauthorized' } : { kind: 'authenticated', userLogin: login },
        resolveUserLogin: (ctx: { userLogin?: string }) => ctx.userLogin,
        ...extra,
    } as unknown as QaapGithubAuthGuard;
}

function uploadRequest(body: Buffer | undefined, headers: Record<string, string>): Request {
    return Object.assign(Readable.from(body ? [body] : []), { headers, params: {} }) as unknown as Request;
}

function getRequest(id: string, headers: Record<string, string> = {}): Request {
    return { params: { id }, headers } as unknown as Request;
}

const UPLOAD_HEADERS = { 'content-type': QAAP_AGENT_ATTACHMENT_UPLOAD_CONTENT_TYPE };

describe('QaapAgentAttachmentEndpoint', () => {
    let dir: string;
    let store: TestAttachmentStore;

    function endpointFor(login: string | undefined, extra: Record<string, unknown> = {}): TestableAttachmentEndpoint {
        return Object.assign(new TestableAttachmentEndpoint(), { store, auth: fakeAuth(login, extra) });
    }

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-attachment-endpoint-'));
        store = new TestAttachmentStore(dir);
    });

    afterEach(() => {
        store.close();
        QaapSqliteConnectionRegistry.shared.closeUnder(dir);
        fs.rmSync(dir, { recursive: true, force: true });
    });

    describe('upload', () => {
        it('answers 401 when not signed in', async () => {
            const { res, state } = fakeResponse();
            await endpointFor(undefined).upload(uploadRequest(PNG, UPLOAD_HEADERS), res);
            expect(state.statusCode).to.equal(401);
        });

        it('stores the body and answers 201 with the ref', async () => {
            const { res, state } = fakeResponse();
            const headers = { ...UPLOAD_HEADERS, [QAAP_AGENT_ATTACHMENT_NAME_HEADER]: encodeURIComponent('my photo.png'), [QAAP_AGENT_ATTACHMENT_TYPE_HEADER]: 'image/png' };
            await endpointFor(OWNER).upload(uploadRequest(PNG, headers), res);
            expect(state.statusCode).to.equal(201);
            const ref = state.body as { id: string; name: string; mimeType: string; size: number };
            expect(ref.id).to.match(/^[a-f0-9]{32}$/);
            expect(ref.name).to.equal('my photo.png');
            expect(ref.mimeType).to.equal('image/png');
            expect(ref.size).to.equal(PNG.length);
        });

        it('answers 415 for any content type but application/octet-stream', async () => {
            const { res, state } = fakeResponse();
            await endpointFor(OWNER).upload(uploadRequest(PNG, { 'content-type': 'image/png' }), res);
            expect(state.statusCode).to.equal(415);
        });

        it('answers 403 for a cross-site request', async () => {
            const { res, state } = fakeResponse();
            await endpointFor(OWNER).upload(uploadRequest(PNG, { ...UPLOAD_HEADERS, 'sec-fetch-site': 'cross-site' }), res);
            expect(state.statusCode).to.equal(403);
        });

        it('answers 413 from the declared length, before reading the body', async () => {
            const { res, state } = fakeResponse();
            const headers = { ...UPLOAD_HEADERS, 'content-length': String(QAAP_AGENT_ATTACHMENT_MAX_FILE_BYTES + 1) };
            await endpointFor(OWNER).upload(uploadRequest(undefined, headers), res);
            expect(state.statusCode).to.equal(413);
        });

        it('answers 413 when the streamed body exceeds the cap without a declared length', async () => {
            const { res, state } = fakeResponse();
            const body = Buffer.alloc(QAAP_AGENT_ATTACHMENT_MAX_FILE_BYTES + 1, 'a');
            await endpointFor(OWNER).upload(uploadRequest(body, UPLOAD_HEADERS), res);
            expect(state.statusCode).to.equal(413);
        });
    });

    describe('get', () => {
        it('serves the sniffed image with the hardened headers', async () => {
            const ref = store.save({ ownerKey: OWNER, name: 'pic.png', bytes: PNG });
            if (!ref.ok) {
                throw new Error('save failed');
            }
            const { res, state } = fakeResponse();
            endpointFor(OWNER).get(getRequest(ref.ref.id), res);
            expect(state.statusCode).to.equal(200);
            expect(state.headers.get('content-type')).to.equal('image/png');
            expect(state.headers.get('content-disposition')).to.equal('inline; filename*=UTF-8\'\'pic.png');
            expect(state.headers.get('content-security-policy')).to.equal('default-src \'none\'; sandbox');
            expect(state.headers.get('cross-origin-resource-policy')).to.equal('same-origin');
            expect(state.headers.get('x-content-type-options')).to.equal('nosniff');
            expect(state.headers.get('cache-control')).to.equal('private, max-age=31536000, immutable');
            expect(state.headers.get('content-length')).to.equal(String(PNG.length));
            expect(state.sent?.equals(PNG)).to.equal(true);
        });

        it('serves a generic file as an octet-stream attachment', async () => {
            const ref = store.save({ ownerKey: OWNER, name: 'report.txt', declaredType: 'text/html', bytes: Buffer.from('<b>hi</b>') });
            if (!ref.ok) {
                throw new Error('save failed');
            }
            const { res, state } = fakeResponse();
            endpointFor(OWNER).get(getRequest(ref.ref.id), res);
            expect(state.headers.get('content-type')).to.equal('application/octet-stream');
            expect(state.headers.get('content-disposition')?.startsWith('attachment;')).to.equal(true);
        });

        it('answers 404 for another owner, a missing id and a malformed id alike', async () => {
            const ref = store.save({ ownerKey: OWNER, name: 'pic.png', bytes: PNG });
            if (!ref.ok) {
                throw new Error('save failed');
            }
            const foreign = fakeResponse();
            endpointFor('bob').get(getRequest(ref.ref.id), foreign.res);
            expect(foreign.state.statusCode).to.equal(404);

            const missing = fakeResponse();
            endpointFor(OWNER).get(getRequest('f'.repeat(32)), missing.res);
            expect(missing.state.statusCode).to.equal(404);

            const malformed = fakeResponse();
            endpointFor(OWNER).get(getRequest('../../etc/passwd'), malformed.res);
            expect(malformed.state.statusCode).to.equal(404);
        });

        it('answers 401 when not signed in', () => {
            const { res, state } = fakeResponse();
            endpointFor(undefined).get(getRequest('f'.repeat(32)), res);
            expect(state.statusCode).to.equal(401);
        });
    });
});

describe('QaapAgentConversationEndpoint attachment route', () => {
    let dir: string;
    let store: TestAttachmentStore;
    let attachmentId: string;

    interface ConversationRoute {
        handleGetAttachment(req: Request, res: Response): void;
    }

    /** Request of `GET /:id/attachments/:attachmentId` for conversation `conv-1`. */
    function attachmentRequest(attachmentParam: string): Request {
        return { params: { id: 'conv-1', attachmentId: attachmentParam }, headers: {} } as unknown as Request;
    }

    /** Conversation fake: `owns` decides the workspace ownership check, `references` what the messages carry. */
    function routeFor(options: { readonly owns: boolean; readonly references: 'messages' | 'pending' | 'none' }): ConversationRoute {
        const conversation = {
            id: 'conv-1',
            ownerLogin: OWNER,
            cwd: '/workspace/alice/repo',
            messages: options.references === 'messages' ? [{ id: 'm1', attachments: [{ id: attachmentId }] }] : [{ id: 'm1' }],
            pendingUserMessages: options.references === 'pending' ? [{ id: 'p1', attachments: [{ id: attachmentId }] }] : undefined,
        };
        const denyForbidden = (res: Response): boolean => {
            res.status(403).json({ error: 'Forbidden' });
            return false;
        };
        const auth = fakeAuth(OWNER, { ownsWorkspacePath: () => options.owns, denyForbidden });
        const endpoint = Object.create(QaapAgentConversationEndpoint.prototype) as QaapAgentConversationEndpoint;
        Object.assign(endpoint, {
            store: { get: () => conversation },
            auth,
            attachments: store,
        });
        return endpoint as unknown as ConversationRoute;
    }

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-attachment-route-'));
        store = new TestAttachmentStore(dir);
        const ref = store.save({ ownerKey: OWNER, name: 'pic.png', bytes: PNG });
        if (!ref.ok) {
            throw new Error('save failed');
        }
        attachmentId = ref.ref.id;
    });

    afterEach(() => {
        store.close();
        QaapSqliteConnectionRegistry.shared.closeUnder(dir);
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('serves an attachment that a message of the conversation references', () => {
        const { res, state } = fakeResponse();
        routeFor({ owns: true, references: 'messages' }).handleGetAttachment(attachmentRequest(attachmentId), res);
        expect(state.statusCode).to.equal(200);
        expect(state.sent?.equals(PNG)).to.equal(true);
    });

    it('serves an attachment of a queued message', () => {
        const { res, state } = fakeResponse();
        routeFor({ owns: true, references: 'pending' }).handleGetAttachment(attachmentRequest(attachmentId), res);
        expect(state.statusCode).to.equal(200);
    });

    it('answers 404 for an attachment the conversation does not reference', () => {
        const { res, state } = fakeResponse();
        routeFor({ owns: true, references: 'none' }).handleGetAttachment(attachmentRequest(attachmentId), res);
        expect(state.statusCode).to.equal(404);
    });

    it('answers 403 through the conversation ownership check when the workspace is not the caller\'s', () => {
        const { res, state } = fakeResponse();
        routeFor({ owns: false, references: 'messages' }).handleGetAttachment(attachmentRequest(attachmentId), res);
        expect(state.statusCode).to.equal(403);
        expect(state.sent).to.equal(undefined);
    });

    it('answers 404 for a malformed attachment id', () => {
        const { res, state } = fakeResponse();
        routeFor({ owns: true, references: 'messages' }).handleGetAttachment(attachmentRequest('not-an-id'), res);
        expect(state.statusCode).to.equal(404);
    });
});
