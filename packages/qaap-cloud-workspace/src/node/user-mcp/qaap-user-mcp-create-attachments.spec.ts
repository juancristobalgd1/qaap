// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { parseQaapSecretKeys, QaapSecretCipher } from '@theia/qaap-persistence/lib/node/qaap-secret-cipher';
import { QaapSqliteConnectionRegistry } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import { QaapUserMcpCreateAttachments } from './qaap-user-mcp-create-attachments';
import { QaapUserMcpRegistry } from './qaap-user-mcp-registry';

const ID_A = '11111111-2222-4333-8444-555555555555';

describe('QaapUserMcpCreateAttachments', () => {

    describe('parse', () => {
        it('accepts a non-empty list of server ids (deduplicated, at most 16)', () => {
            expect(QaapUserMcpCreateAttachments.parse([ID_A, ID_A])).to.deep.equal([ID_A]);
        });

        it('ignores anything that is not a list of well-formed ids', () => {
            const many = Array.from({ length: 17 }, (_, n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`);
            for (const value of [undefined, null, 'x', {}, [], [1], ['not-an-id'], [ID_A, '../x'], many]) {
                expect(QaapUserMcpCreateAttachments.parse(value), JSON.stringify(value)).to.equal(undefined);
            }
        });
    });

    describe('apply with a real registry', () => {
        let dir: string;
        let connections: QaapSqliteConnectionRegistry;
        let registry: QaapUserMcpRegistry;

        beforeEach(() => {
            dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-user-mcp-create-attach-'));
            connections = QaapSqliteConnectionRegistry.shared;
            registry = new QaapUserMcpRegistry({
                databasePath: path.join(dir, 'user-mcp.sqlite'),
                cipher: new QaapSecretCipher(parseQaapSecretKeys(`k1:${Buffer.alloc(32, 3).toString('base64')}`)),
                connections,
            });
        });

        afterEach(() => {
            connections.closeUnder(dir);
            fs.rmSync(dir, { recursive: true, force: true });
        });

        const gateway = (): { setAttachments: (owner: string, conversationId: string, ids: readonly string[]) => string[] } => ({
            setAttachments: (owner, conversationId, ids) => registry.setAttachments(owner, conversationId, ids, 16),
        });

        it('stores the owner\'s servers as the conversation\'s attachments', () => {
            const mine = registry.create('alice', { alias: 'fo', name: 'Fo', target: 'https://mcp.example.com/fo' });
            expect(QaapUserMcpCreateAttachments.apply(gateway() as never, 'alice', 'conv-1', [mine.id])).to.equal(true);
            expect(registry.getAttachments('alice', 'conv-1')).to.deep.equal([mine.id]);
        });

        it('never attaches another user\'s server, and does not throw or attach anything else either', () => {
            const mine = registry.create('alice', { alias: 'fo', name: 'Fo', target: 'https://mcp.example.com/fo' });
            const bobs = registry.create('bob', { alias: 'bo', name: 'Bo', target: 'https://mcp.example.com/bo' });
            const originalWarn = console.warn;
            console.warn = () => undefined;
            try {
                expect(QaapUserMcpCreateAttachments.apply(gateway() as never, 'alice', 'conv-1', [mine.id, bobs.id])).to.equal(false);
            } finally {
                console.warn = originalWarn;
            }
            expect(registry.getAttachments('alice', 'conv-1')).to.deep.equal([]);
            expect(registry.getAttachments('bob', 'conv-1')).to.deep.equal([]);
        });

        it('does nothing without a gateway, an owner or valid ids', () => {
            expect(QaapUserMcpCreateAttachments.apply(undefined, 'alice', 'c', [ID_A])).to.equal(false);
            expect(QaapUserMcpCreateAttachments.apply(gateway() as never, undefined, 'c', [ID_A])).to.equal(false);
            expect(QaapUserMcpCreateAttachments.apply(gateway() as never, 'alice', 'c', ['x'])).to.equal(false);
        });
    });
});
