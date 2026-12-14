// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { QaapHandoffManifest, QaapHandoffMessageDocument } from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-transfer-protocol';
import type { QaapAgentAttachmentRef } from '@theia/qaap-shared-core/lib/common/qaap-agent-attachment-contract';
import type { QaapAgentConversation, QaapAgentMessage, QaapPendingUserMessage } from '../common/qaap-agent-conversation';
import {
    QaapHandoffConversationService,
    toDocumentMessage,
    toStoredMessage,
} from './qaap-handoff-conversation-service';

const FOREIGN: QaapAgentAttachmentRef = { id: 'c'.repeat(32), name: 'foreign.png', mimeType: 'image/png', size: 4 };

/** The import/export methods under test, reached without the store, the git side or the transport. */
interface HandoffMethods {
    buildImportedConversation(input: Record<string, unknown>): QaapAgentConversation;
    deltaOf(conv: QaapAgentConversation): { pendingUserMessages?: QaapPendingUserMessage[]; messages: QaapHandoffMessageDocument[] };
}

function service(): HandoffMethods {
    return Object.assign(Object.create(QaapHandoffConversationService.prototype) as QaapHandoffConversationService, {
        store: { isKnownAgentId: () => true, taskRunner: { defaultAgent: () => 'claude' } },
    }) as unknown as HandoffMethods;
}

const MANIFEST = {
    snapshotSha: 'a'.repeat(40),
    changedFiles: 0,
    bytes: 0,
    excluded: [],
    skipped: [],
} as unknown as QaapHandoffManifest;

describe('handoff attachment refs stay on their own backend', () => {
    describe('message mapping', () => {
        it('drops attachments when a message comes in from the wire', () => {
            const stored = toStoredMessage({
                id: 'm1', role: 'user', content: 'see this', createdAt: 1, attachments: [FOREIGN],
            } as unknown as QaapHandoffMessageDocument, 'local');
            expect(stored).to.not.have.property('attachments');
            expect(stored.content).to.equal('see this');
        });

        it('drops attachments when a message is sent out', () => {
            const sent = toDocumentMessage({
                id: 'm1', role: 'user', content: 'see this', createdAt: 1, attachments: [FOREIGN],
            } as unknown as QaapAgentMessage, 'cloud');
            expect(sent).to.not.have.property('attachments');
            expect(sent.content).to.equal('see this');
        });
    });

    describe('import', () => {
        it('stores an imported message that carries a foreign attachment id without attachments', () => {
            const conv = service().buildImportedConversation({
                doc: {
                    id: 'conv-1',
                    title: 'Moved',
                    agentId: 'claude',
                    createdAt: 1,
                    messages: [{ id: 'm1', role: 'user', content: 'see this', createdAt: 1, attachments: [FOREIGN] }],
                },
                login: 'alice',
                repoRoot: '/repo',
                worktreePath: '/wt',
                manifest: MANIFEST,
                epoch: 1,
                clientRequestId: 'req-123456789',
            });
            // The import appends a "moved" notice row, so look the imported message up by id.
            const imported = conv.messages.find(message => message.id === 'm1');
            expect(imported).to.not.equal(undefined);
            expect(imported).to.not.have.property('attachments');
            expect(imported!.content).to.equal('see this');
            expect(conv.messages.some(message => 'attachments' in message)).to.equal(false);
        });

        it('stores imported queued messages without their attachments', () => {
            const conv = service().buildImportedConversation({
                doc: {
                    id: 'conv-1',
                    title: 'Moved',
                    agentId: 'claude',
                    createdAt: 1,
                    messages: [],
                    pendingUserMessages: [{ id: 'p1', content: 'queued', createdAt: 2, attachments: [FOREIGN] }],
                },
                login: 'alice',
                repoRoot: '/repo',
                worktreePath: '/wt',
                manifest: MANIFEST,
                epoch: 1,
                clientRequestId: 'req-123456789',
            });
            expect(conv.pendingUserMessages).to.have.length(1);
            expect(conv.pendingUserMessages![0]).to.deep.equal({ id: 'p1', content: 'queued', createdAt: 2 });
        });
    });

    describe('export', () => {
        it('sends queued messages without their attachments', () => {
            const conv = {
                id: 'conv-1',
                title: 'Moved',
                agentId: 'claude',
                updatedAt: 1,
                messages: [],
                pendingUserMessages: [{ id: 'p1', content: 'queued', createdAt: 2, attachments: [FOREIGN] }],
            } as unknown as QaapAgentConversation;
            const delta = service().deltaOf(conv);
            expect(delta.pendingUserMessages).to.have.length(1);
            expect(delta.pendingUserMessages![0]).to.deep.equal({ id: 'p1', content: 'queued', createdAt: 2 });
        });

        it('sends the messages added after the import without their attachments', () => {
            const conv = {
                id: 'conv-1',
                title: 'Moved',
                agentId: 'claude',
                updatedAt: 1,
                messages: [{ id: 'm2', role: 'user', content: 'later', createdAt: 3, attachments: [FOREIGN] }],
                handoff: { importedMessageCount: 0 },
            } as unknown as QaapAgentConversation;
            const delta = service().deltaOf(conv);
            expect(delta.messages).to.have.length(1);
            expect(delta.messages[0]).to.not.have.property('attachments');
        });
    });
});
