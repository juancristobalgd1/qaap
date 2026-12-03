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
import { QaapUserMcpAgentService } from './qaap-user-mcp-agent-service';
import { QaapUserMcpRegistry } from './qaap-user-mcp-registry';

const KEY = Buffer.alloc(32, 9).toString('base64');

/** What the hint reads from the gateway: attachments of a conversation and the alias of each server. */
const gatewayOf = (registry: QaapUserMcpRegistry, aliases = true): object => ({
    getAttachments: (owner: string, conversationId: string): string[] => registry.getAttachments(owner, conversationId),
    aliasMap: (owner: string): Map<string, string> => aliases
        ? new Map<string, string>(registry.list(owner).map(server => [server.alias, server.id] as [string, string]))
        : new Map<string, string>(),
});

describe('QaapUserMcpAgentService.detachedHint', function (): void {
    let tmpDir: string;
    let connections: QaapSqliteConnectionRegistry;
    let registry: QaapUserMcpRegistry;
    let service: QaapUserMcpAgentService;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-user-mcp-detached-hint-'));
        connections = QaapSqliteConnectionRegistry.shared;
        registry = new QaapUserMcpRegistry({
            databasePath: path.join(tmpDir, 'user-mcp.sqlite'),
            cipher: new QaapSecretCipher(parseQaapSecretKeys(`k1:${KEY}`)),
            connections,
        });
        service = new QaapUserMcpAgentService();
        Object.assign(service, { gateway: gatewayOf(registry), registry });
    });

    afterEach(() => {
        connections.closeUnder(tmpDir);
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const addServer = (alias: string, overrides: Partial<Parameters<QaapUserMcpRegistry['create']>[1]> = {}): string =>
        registry.create('alice', { alias, name: alias.toUpperCase(), target: `https://mcp.example.com/${alias}`, ...overrides }).id;

    it('names an enabled server that is not attached to this conversation', () => {
        addServer('fo');
        const hint = service.detachedHint('alice', 'c1', true);
        expect(hint).to.contain('not enabled for this conversation: fo.');
        expect(hint).to.contain('do not say it does not exist');
        expect(hint).to.contain('(composer → Attach → MCP Servers) and send the request again');
        expect(hint).to.contain('or to set it to \'Every conversation I start\' in Settings → MCP servers.');
    });

    it('says nothing about a server attached to this conversation', () => {
        const id = addServer('fo');
        registry.setAttachments('alice', 'c1', [id], 16);
        expect(service.detachedHint('alice', 'c1', true)).to.equal(undefined);
    });

    it('says nothing about an "always available" server in a turn a person started', () => {
        addServer('fo', { attachMode: 'always' });
        expect(service.detachedHint('alice', 'c1', true)).to.equal(undefined);
    });

    it('names an "always available" server in a routine turn, which does not receive it', () => {
        addServer('fo', { attachMode: 'always' });
        expect(service.detachedHint('alice', 'c1', false)).to.contain('not enabled for this conversation: fo.');
    });

    it('does not mention a disabled server', () => {
        addServer('fo', { enabled: false });
        expect(service.detachedHint('alice', 'c1', true)).to.equal(undefined);
    });

    it('says nothing when the user has no servers at all, and no conversation means none is attached', () => {
        expect(service.detachedHint('alice', undefined, true)).to.equal(undefined);
        addServer('fo');
        expect(service.detachedHint('alice', undefined, true)).to.contain(': fo.');
    });

    it('sanitizes a server name that has control characters and brackets (no alias to show)', () => {
        Object.assign(service, { gateway: gatewayOf(registry, false) });
        addServer('fo', { name: 'Fo\u0007 bad\nname [x]' });
        const hint = service.detachedHint('alice', 'c1', true);
        expect(hint).to.contain('Fo bad name (x)');
        expect(hint).to.not.match(/[\u0000-\u001f\u007f]/);
    });

    it('lists at most ten names and counts the rest', () => {
        for (let index = 0; index < 12; index++) {
            addServer(`s${String(index).padStart(2, '0')}`);
        }
        const hint = service.detachedHint('alice', 'c1', true) ?? '';
        const listed = /enabled for this conversation: (.*)\. Their/.exec(hint)?.[1].split(', ') ?? [];
        expect(listed).to.have.lengthOf(10);
        expect(new Set(listed).size).to.equal(10);
        expect(hint).to.contain('and 2 more.');
    });

    it('never throws: a failing registry or gateway means no hint', () => {
        Object.assign(service, { gateway: { getAttachments: () => { throw new Error('db gone'); }, aliasMap: () => new Map<string, string>() } });
        expect(() => service.detachedHint('alice', 'c1', true)).to.not.throw();
        expect(service.detachedHint('alice', 'c1', true)).to.equal(undefined);
    });
});
