// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { Response } from '@theia/core/shared/express';
import { QaapSqliteConnectionRegistry } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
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

interface ResolveRoute {
    resolveRequestAttachments(res: Response, ownerLogin: string | undefined, raw: unknown): Array<{ id: string; name: string; mimeType: string; size: number }> | undefined;
}

function fakeResponse(): { readonly res: Response; readonly state: { statusCode: number; body: unknown } } {
    const state = { statusCode: 200, body: undefined as unknown };
    const res = {
        status(code: number): unknown {
            state.statusCode = code;
            return res;
        },
        json(payload: unknown): unknown {
            state.body = payload;
            return res;
        },
    };
    return { res: res as unknown as Response, state };
}

describe('QaapAgentConversationEndpoint message attachments', () => {
    let dir: string;
    let store: TestAttachmentStore;
    let route: ResolveRoute;

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-conv-endpoint-attachments-'));
        store = new TestAttachmentStore(dir);
        route = Object.assign(Object.create(QaapAgentConversationEndpoint.prototype) as QaapAgentConversationEndpoint, {
            attachments: store,
        }) as unknown as ResolveRoute;
    });

    afterEach(() => {
        store.close();
        QaapSqliteConnectionRegistry.shared.closeUnder(dir);
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('resolves ids to the stored refs, never to the client-sent name or type', () => {
        const saved = store.save({ ownerKey: OWNER, name: 'real.png', bytes: PNG });
        if (!saved.ok) {
            throw new Error('save failed');
        }
        const { res, state } = fakeResponse();
        const refs = route.resolveRequestAttachments(res, OWNER, [{ id: saved.ref.id, name: '../../etc/passwd', mimeType: 'text/html', size: 1 }]);
        expect(state.statusCode).to.equal(200);
        expect(refs).to.deep.equal([saved.ref]);
    });

    it('answers 404 for a foreign id and for an unknown id, with the same answer', () => {
        const saved = store.save({ ownerKey: OWNER, name: 'pic.png', bytes: PNG });
        if (!saved.ok) {
            throw new Error('save failed');
        }
        const foreign = fakeResponse();
        expect(route.resolveRequestAttachments(foreign.res, 'bob', [saved.ref.id])).to.equal(undefined);
        expect(foreign.state.statusCode).to.equal(404);

        const unknown = fakeResponse();
        expect(route.resolveRequestAttachments(unknown.res, OWNER, ['f'.repeat(32)])).to.equal(undefined);
        expect(unknown.state.statusCode).to.equal(404);
    });

    it('answers 400 for a malformed id, a non-list and more than 8 ids', () => {
        const malformed = fakeResponse();
        expect(route.resolveRequestAttachments(malformed.res, OWNER, ['../../x'])).to.equal(undefined);
        expect(malformed.state.statusCode).to.equal(400);

        const notList = fakeResponse();
        expect(route.resolveRequestAttachments(notList.res, OWNER, 'a'.repeat(32))).to.equal(undefined);
        expect(notList.state.statusCode).to.equal(400);

        const tooMany = fakeResponse();
        const nine = Array.from({ length: 9 }, (_, index) => index.toString(16).padStart(32, '0'));
        expect(route.resolveRequestAttachments(tooMany.res, OWNER, nine)).to.equal(undefined);
        expect(tooMany.state.statusCode).to.equal(400);
    });

    it('returns no refs and answers nothing when the field is absent', () => {
        const { res, state } = fakeResponse();
        expect(route.resolveRequestAttachments(res, OWNER, undefined)).to.deep.equal([]);
        expect(state.statusCode).to.equal(200);
    });

    it('answers 403 when the login cannot name an owner', () => {
        const saved = store.save({ ownerKey: OWNER, name: 'pic.png', bytes: PNG });
        if (!saved.ok) {
            throw new Error('save failed');
        }
        const { res, state } = fakeResponse();
        expect(route.resolveRequestAttachments(res, undefined, [saved.ref.id])).to.equal(undefined);
        expect(state.statusCode).to.equal(403);
    });
});
