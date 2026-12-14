// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { QaapSqliteConnectionRegistry } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import {
    formatQaapAgentAttachmentPromptLine,
    type QaapAgentAttachmentRef,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-attachment-contract';
import type { QaapAgentConversation, QaapAgentMessage, QaapPendingUserMessage } from '../common/qaap-agent-conversation';
import { buildAgentReviewPrompt } from '../common/qaap-agent-review';
import { QaapAgentAttachmentStore } from './qaap-agent-attachment-store';
import { buildPromptExtracted } from './qaap-agent-conversation-store-live-status2';
import { buildTaskCreateRequest, type BuildTaskCreateRequestDeps } from './qaap-agent-conversation-store-helpers2';
import { mergedQueuedAttachments, maybeDrainAtToolRoundBoundaryExtracted } from './qaap-agent-conversation-store-render2';
import { deleteExtracted, forkExtracted } from './qaap-agent-conversation-store-streaming2';
import type { QaapAgentConversationStoreContext } from './qaap-agent-conversation-store-context';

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

function savePng(store: TestAttachmentStore, name: string): QaapAgentAttachmentRef {
    const result = store.save({ ownerKey: OWNER, name, bytes: PNG });
    if (!result.ok) {
        throw new Error(`save failed: ${result.status}`);
    }
    return result.ref;
}

function userMessage(id: string, content: string, attachments?: readonly QaapAgentAttachmentRef[]): QaapAgentMessage {
    return { id, role: 'user', content, createdAt: 1, ...(attachments ? { attachments } : {}) };
}

function agentMessage(id: string, content: string): QaapAgentMessage {
    return { id, role: 'agent', content, createdAt: 2, traceEvents: [] };
}

function conversation(messages: QaapAgentMessage[], extra: Partial<QaapAgentConversation> = {}): QaapAgentConversation {
    return {
        id: 'conv-1',
        cwd: '/repo',
        agentId: 'codex',
        title: 'Attachments',
        status: 'idle',
        createdAt: 1,
        updatedAt: 2,
        ownerLogin: OWNER,
        messages,
        ...extra,
    } as QaapAgentConversation;
}

/** Minimal prompt context: the real builder needs only these members. */
function promptContext(lines?: (refs: readonly QaapAgentAttachmentRef[]) => string[]): QaapAgentConversationStoreContext {
    return {
        stripLeadingAgentMention: (content: string): string => content,
        appendTeamDelegation: (prompt: string): string => prompt,
        contextPreambleWithCompaction: (_preamble: string | undefined, summary: string): string => summary,
        attachmentPromptLines: lines,
    } as unknown as QaapAgentConversationStoreContext;
}

describe('composer attachments in the agent prompt', () => {
    let dir: string;
    let store: TestAttachmentStore;

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-conv-attachments-'));
        store = new TestAttachmentStore(dir);
    });

    afterEach(() => {
        store.close();
        QaapSqliteConnectionRegistry.shared.closeUnder(dir);
        fs.rmSync(dir, { recursive: true, force: true });
    });

    describe('buildPromptExtracted', () => {
        it('appends the path line of the latest user message', () => {
            const ref = savePng(store, 'pic.png');
            const conv = conversation([userMessage('u1', 'Describe it', [ref])]);
            const prompt = buildPromptExtracted(promptContext(refs => store.promptLines(refs, OWNER)), conv);
            expect(prompt).to.contain('Describe it\n\nAttached image:');
            expect(prompt).to.contain(store.absolutePath(store.get(ref.id)!));
        });

        it('gives the lines alone when the text is empty', () => {
            const ref = savePng(store, 'pic.png');
            const conv = conversation([userMessage('u1', '', [ref])]);
            const prompt = buildPromptExtracted(promptContext(refs => store.promptLines(refs, OWNER)), conv);
            expect(prompt).to.equal(store.promptLines([ref], OWNER)[0]);
        });

        it('replays the lines of an earlier user message in the transcript', () => {
            const ref = savePng(store, 'first.png');
            const conv = conversation([
                userMessage('u1', 'first question', [ref]),
                agentMessage('a1', 'an answer'),
                userMessage('u2', 'second question'),
            ]);
            const prompt = buildPromptExtracted(promptContext(refs => store.promptLines(refs, OWNER)), conv);
            expect(prompt).to.contain('first question');
            expect(prompt).to.contain(store.absolutePath(store.get(ref.id)!));
            expect(prompt).to.contain('second question');
        });

        it('says the attachment is gone, without a path, when no store is bound and the file is unknown', () => {
            const ref: QaapAgentAttachmentRef = { id: 'a'.repeat(32), name: 'gone.png', mimeType: 'image/png', size: 10 };
            const conv = conversation([userMessage('u1', 'look', [ref])]);
            const prompt = buildPromptExtracted(promptContext(), conv);
            expect(prompt).to.contain('is no longer available');
            expect(prompt).not.to.contain(dir);
            expect(prompt).to.equal(`look\n\n${formatQaapAgentAttachmentPromptLine(ref, undefined)}`);
        });
    });

    describe('buildTaskCreateRequest', () => {
        it('carries the path lines and image paths of the latest user message only', () => {
            const older = savePng(store, 'older.png');
            const latest = savePng(store, 'latest.png');
            const conv = conversation([
                userMessage('u1', 'older', [older]),
                agentMessage('a1', 'ok'),
                userMessage('u2', 'latest', [latest]),
            ]);
            const deps: BuildTaskCreateRequestDeps = {
                stripLeadingAgentMention: (content: string): string => content,
                buildPrompt: (): string => 'prompt',
                attachmentPromptLines: refs => store.promptLines(refs, OWNER),
                attachmentImagePaths: refs => store.imagePaths(refs, OWNER),
                attachmentReadDirectory: () => store.agentReadDirectory(OWNER),
            };
            const request = buildTaskCreateRequest(conv, 'codex', undefined, undefined, deps);
            const latestPath = store.absolutePath(store.get(latest.id)!);
            expect(request.attachmentPromptLines).to.deep.equal(store.promptLines([latest], OWNER));
            expect(request.imagePaths).to.deep.equal([latestPath]);
            expect(request.attachmentReadDirectory).to.equal(path.join(dir, 'agent-attachments', OWNER));
            expect(request.attachmentPromptLines?.join('\n')).not.to.contain(store.absolutePath(store.get(older.id)!));
        });
    });

    describe('queue merge', () => {
        it('concatenates the attachments of a batch in queue order without duplicates', () => {
            const a = { id: 'a'.repeat(32), name: 'a', mimeType: 'image/png', size: 1 };
            const b = { id: 'b'.repeat(32), name: 'b', mimeType: 'image/png', size: 1 };
            const c = { id: 'c'.repeat(32), name: 'c', mimeType: 'image/png', size: 1 };
            const batch = [{ attachments: [a, b] }, { attachments: [b, c] }, {}] as Array<Pick<QaapPendingUserMessage, 'attachments'>>;
            expect(mergedQueuedAttachments(batch)).to.deep.equal({ attachments: [a, b, c] });
        });

        it('adds no attachments field when no queued message carries any', () => {
            expect(mergedQueuedAttachments([{}, {}])).to.deep.equal({});
        });
    });

    describe('mid-turn stdin inject', () => {
        it('is skipped when a queued message carries attachments, so they go to the next spawned turn', () => {
            const ref = savePng(store, 'queued.png');
            const pending: QaapPendingUserMessage = { id: 'p1', content: 'see this', createdAt: 3, attachments: [ref] } as QaapPendingUserMessage;
            const conv = conversation([userMessage('u1', 'start')], { status: 'streaming', pendingUserMessages: [pending] });
            let injected = 0;
            const ctx = {
                conversations: new Map([[conv.id, conv]]),
                getActiveTaskIdsForConversation: (): string[] => ['task-1'],
                taskRunner: { injectStdioUserMessage: (): boolean => { injected++; return true; } },
            } as unknown as QaapAgentConversationStoreContext;
            maybeDrainAtToolRoundBoundaryExtracted(ctx, conv.id);
            expect(injected).to.equal(0);
        });
    });

    describe('review prompt', () => {
        it('includes the path lines under "User attachments:" only when present', () => {
            const lines = ['Attached image: /x/a.png ("a.png", image/png, 1 KB). Open it with your file/image reading tool.'];
            const withLines = buildAgentReviewPrompt({ originalCommand: 'codex exec -', diff: 'diff', attachmentPromptLines: lines });
            expect(withLines).to.contain('User attachments:');
            expect(withLines).to.contain(lines[0]);
            const without = buildAgentReviewPrompt({ originalCommand: 'codex exec -', diff: 'diff' });
            expect(without).not.to.contain('User attachments:');
        });
    });

    describe('lifecycle with a real attachment store', () => {
        it('keeps the file while a fork references it, and removes it when the last reference is deleted', () => {
            const ref = savePng(store, 'shared.png');
            const file = store.absolutePath(store.get(ref.id)!);
            const original = conversation([userMessage('u1', 'with image', [ref])], { id: 'conv-original' });
            const conversations = new Map<string, QaapAgentConversation>([[original.id, original]]);
            const ctx = {
                conversations,
                fire: (): void => undefined,
                persist: (): Promise<void> => Promise.resolve(),
                taskToConversation: new Map(),
                visualEvidenceDirectory: (): string => path.join(dir, 'evidence'),
                bindConversationAttachments: (id: string, ids: readonly string[]): void => store.bind(id, ids),
                releaseConversationAttachments: (id: string): void => store.releaseConversation(id),
            } as unknown as QaapAgentConversationStoreContext;
            // The original's reference is what the post recorded.
            store.bind(original.id, [ref.id]);

            const fork = forkExtracted(ctx, original.id)!;
            expect(store.get(ref.id)!.conversationIds).to.include.members([original.id, fork.id]);

            deleteExtracted(ctx, original.id);
            expect(fs.existsSync(file)).to.equal(true);
            expect(store.get(ref.id)!.conversationIds).to.deep.equal([fork.id]);

            deleteExtracted(ctx, fork.id);
            expect(store.get(ref.id)).to.equal(undefined);
            expect(fs.existsSync(file)).to.equal(false);
        });
    });
});
