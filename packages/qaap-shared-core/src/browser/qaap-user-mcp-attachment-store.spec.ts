// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QAAP_USER_MCP_MAX_ATTACHED_SERVERS } from '../common/qaap-user-mcp-protocol';
import { QaapUserMcpAttachmentStore } from './qaap-user-mcp-attachment-store';

const id = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

describe('QaapUserMcpAttachmentStore', () => {

    beforeEach(() => {
        // Under the package's jsdom preload the store persists to localStorage: start every test empty.
        if (typeof localStorage !== 'undefined') {
            localStorage.clear();
        }
    });

    it('attaches and detaches a server per scope', () => {
        const store = new QaapUserMcpAttachmentStore();
        const scope = QaapUserMcpAttachmentStore.conversationScope('c1');
        expect(store.setAttached(scope, id(1), true)).to.equal(true);
        expect(store.isAttached(scope, id(1))).to.equal(true);
        expect(store.isAttached(QaapUserMcpAttachmentStore.conversationScope('c2'), id(1))).to.equal(false);
        store.setAttached(scope, id(1), false);
        expect(store.idsFor(scope)).to.deep.equal([]);
    });

    it('only accepts registry ids: a URL, a name or garbage is refused', () => {
        const store = new QaapUserMcpAttachmentStore();
        for (const bad of ['https://mcp.example.com', 'fo', '', '../../etc/passwd', 'not-a-uuid']) {
            expect(store.setAttached('s', bad, true), bad).to.equal(false);
        }
        expect(store.idsFor('s')).to.deep.equal([]);
    });

    it('caps the servers of one conversation', () => {
        const store = new QaapUserMcpAttachmentStore();
        for (let n = 0; n < QAAP_USER_MCP_MAX_ATTACHED_SERVERS; n++) {
            expect(store.setAttached('s', id(n), true)).to.equal(true);
        }
        expect(store.setAttached('s', id(99), true)).to.equal(false);
        expect(store.idsFor('s')).to.have.length(QAAP_USER_MCP_MAX_ATTACHED_SERVERS);
    });

    it('lets the conversation a project\'s first message created take over the project switches', () => {
        const store = new QaapUserMcpAttachmentStore();
        const draft = QaapUserMcpAttachmentStore.projectScope('p1');
        store.setAttached(draft, id(1), true);
        store.setAttached(draft, id(2), true);

        store.adoptDraft('p1', 'conv-1');

        expect(store.idsFor(QaapUserMcpAttachmentStore.conversationScope('conv-1'))).to.deep.equal([id(1), id(2)]);
        expect(store.idsFor(draft)).to.deep.equal([]);
        // Nothing to adopt: nothing changes.
        store.adoptDraft('p1', 'conv-2');
        expect(store.idsFor(QaapUserMcpAttachmentStore.conversationScope('conv-2'))).to.deep.equal([]);
    });

    it('replace() takes the backend\'s list as it is (deduplicated, valid ids only) and announces a real change only', () => {
        const store = new QaapUserMcpAttachmentStore();
        const changed: string[] = [];
        store.setAttached('s', id(1), true);
        store.onDidChange(scope => changed.push(scope));
        store.replace('s', [id(1)]);
        expect(changed).to.deep.equal([]);
        store.replace('s', [id(2), id(2), 'garbage', id(3)]);
        expect(store.idsFor('s')).to.deep.equal([id(2), id(3)]);
        expect(changed).to.deep.equal(['s']);
        store.replace('s', []);
        expect(store.idsFor('s')).to.deep.equal([]);
    });

    describe('composerScope', () => {
        it('keeps a conversation the backend knows in its own scope', () => {
            expect(QaapUserMcpAttachmentStore.composerScope('p1', { id: 'c1' })).to.equal('conversation:c1');
            expect(QaapUserMcpAttachmentStore.composerScope(undefined, { id: 'c1', source: 'agent' })).to.equal('conversation:c1');
        });

        it('keeps the idle Agents shell, a pending new chat and a browser-only chat in the project scope (no backend conversation yet)', () => {
            expect(QaapUserMcpAttachmentStore.composerScope('p1', { id: '__qaap_agents_hub_idle__' })).to.equal('project:p1');
            expect(QaapUserMcpAttachmentStore.composerScope('p1', { id: 'pending-new-chat-17' })).to.equal('project:p1');
            expect(QaapUserMcpAttachmentStore.composerScope('p1', { id: 'c1', source: 'theia-chat' })).to.equal('project:p1');
            expect(QaapUserMcpAttachmentStore.composerScope('p1', undefined)).to.equal('project:p1');
        });

        it('has no scope when there is neither a backend conversation nor a project', () => {
            expect(QaapUserMcpAttachmentStore.composerScope(undefined, { id: '__qaap_agents_hub_idle__' })).to.equal(undefined);
            expect(QaapUserMcpAttachmentStore.composerScope(undefined, undefined)).to.equal(undefined);
        });
    });

    it('forgets servers that no longer exist', () => {
        const store = new QaapUserMcpAttachmentStore();
        store.setAttached('s', id(1), true);
        store.setAttached('s', id(2), true);
        store.prune('s', new Set([id(2)]));
        expect(store.idsFor('s')).to.deep.equal([id(2)]);
    });

    it('announces which scope changed', () => {
        const store = new QaapUserMcpAttachmentStore();
        const changed: string[] = [];
        store.onDidChange(scope => changed.push(scope));
        store.setAttached('a', id(1), true);
        store.setAttached('a', id(1), true);
        store.setAttached('a', id(1), false);
        expect(changed).to.deep.equal(['a', 'a']);
    });
});
