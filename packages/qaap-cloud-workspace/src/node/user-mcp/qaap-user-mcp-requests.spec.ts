// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QaapUserMcpRegistryError } from './qaap-user-mcp-registry';
import { QaapUserMcpRequests } from './qaap-user-mcp-requests';

describe('QaapUserMcpRequests', () => {

    const invalid = (operation: () => unknown): void => {
        try {
            operation();
        } catch (error) {
            expect(error).to.be.instanceOf(QaapUserMcpRegistryError);
            expect((error as QaapUserMcpRegistryError).code).to.equal('invalid-input');
            return;
        }
        expect.fail('expected an invalid-input error');
    };

    describe('create', () => {
        it('keeps only the fields the UI offers and trims text', () => {
            const input = QaapUserMcpRequests.create({
                name: '  Fo  ',
                url: ' https://mcp.api.wajo.ai/fo ',
                headers: { 'X-Key': 'v' },
                oauth: true,
                policy: 'allow',
                attachMode: 'always',
                // None of these may get through.
                owner: 'mallory',
                transport: 'stdio',
                env: { SECRET: 'x' },
                alias: 'evil',
                enabled: false,
            });
            expect(input).to.deep.equal({
                name: 'Fo',
                target: 'https://mcp.api.wajo.ai/fo',
                headers: { 'X-Key': 'v' },
                oauth: {},
                policy: 'allow',
                attachMode: 'always',
            });
        });

        it('turns oauth into empty OAuth settings only for the boolean true (the server\'s metadata decides the rest)', () => {
            expect(QaapUserMcpRequests.create({ name: 'a', url: 'https://x.example.com' }).oauth).to.equal(undefined);
            expect(QaapUserMcpRequests.create({ name: 'a', url: 'https://x.example.com', oauth: { clientSecret: 's', authorizationServer: 'https://evil.example' } }).oauth).to.equal(undefined);
        });

        it('rejects bodies that are not an object, miss the name or the URL, or carry wrong types', () => {
            for (const body of [undefined, 'x', [], { name: 'a' }, { url: 'https://x.example.com' }, { name: ' ', url: 'https://x.example.com' }, { name: 1, url: 'https://x.example.com' }]) {
                invalid(() => QaapUserMcpRequests.create(body));
            }
            invalid(() => QaapUserMcpRequests.create({ name: 'a', url: 'https://x.example.com', headers: { a: 1 } }));
            invalid(() => QaapUserMcpRequests.create({ name: 'a', url: 'https://x.example.com', headers: [] }));
            invalid(() => QaapUserMcpRequests.create({ name: 'a', url: 'https://x.example.com', policy: 'yolo' }));
            invalid(() => QaapUserMcpRequests.create({ name: 'a', url: 'https://x.example.com', attachMode: 'never' }));
        });

        it('rejects too many headers', () => {
            const headers = Object.fromEntries(Array.from({ length: 17 }, (_, index) => [`X-H${index}`, 'v']));
            invalid(() => QaapUserMcpRequests.create({ name: 'a', url: 'https://x.example.com', headers }));
        });
    });

    describe('update', () => {
        it('accepts the editable fields and ignores everything else (the URL cannot change here)', () => {
            expect(QaapUserMcpRequests.update({ name: ' New ', policy: 'ask', attachMode: 'conversation', enabled: false, headers: {}, url: 'https://evil.example', target: 'https://evil.example', oauth: {} }))
                .to.deep.equal({ name: 'New', policy: 'ask', attachMode: 'conversation', enabled: false, headers: {} });
        });

        it('rejects an empty patch and wrong types', () => {
            invalid(() => QaapUserMcpRequests.update({}));
            invalid(() => QaapUserMcpRequests.update({ url: 'https://x.example.com' }));
            invalid(() => QaapUserMcpRequests.update({ enabled: 'yes' }));
            invalid(() => QaapUserMcpRequests.update({ policy: 'sometimes' }));
            invalid(() => QaapUserMcpRequests.update({ name: '' }));
            invalid(() => QaapUserMcpRequests.update(null));
        });
    });
});
