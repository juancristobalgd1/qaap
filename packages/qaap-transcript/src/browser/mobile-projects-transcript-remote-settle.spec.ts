// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import { MobileProjectsConversations, type ConversationServerEvent } from '@theia/qaap-shared-core/lib/browser/mobile-projects-conversations';
import { dispatchServerPayloadExtracted } from '@theia/qaap-shared-core/lib/browser/mobile-projects-conversations-streaming';
import {
    conversationToSummary, type QaapAgentConversationDTO, type QaapAgentMessageDTO,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { isTranscriptAgentExecutionBusy } from '@theia/qaap-shared-core/lib/common/qaap-transcript-turn-status';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import { MobileProjectsTranscriptLiveUi, type MobileProjectsTranscriptLiveHost } from './mobile-projects-transcript-live-ui';

disableImportJSDOM();

const ID = 'conv-remote';
/** When the task was created in the cloud. The copy's time stays behind the messages here, as when the two clocks differ. */
const T0 = 1_000_000;

/** The cloud copy of a task that runs on a computer, as `receiveLive` keeps it, and its conditional GET. */
class CloudCopy {
    conv: QaapAgentConversationDTO = {
        id: ID, cwd: '/repo', agentId: 'claude', title: 'Task', status: 'idle', createdAt: T0, updatedAt: T0, messages: [],
        handoff: { state: 'local', epoch: 1, movedToDevice: { deviceId: 'pc', at: T0 } },
    } as unknown as QaapAgentConversationDTO;
    seq = 0;

    constructor(protected readonly deliver: (event: ConversationServerEvent) => void) { }

    /** Every event is a frame of its own: the client has finished with one before the next arrives. */
    protected async emit(event: ConversationServerEvent): Promise<void> {
        this.deliver(event);
        await new Promise(resolve => setTimeout(resolve, 0));
    }

    async push(running: boolean, ...messages: QaapAgentMessageDTO[]): Promise<void> {
        const kept = this.conv.messages.filter(message => !messages.some(item => item.id === message.id));
        const live = { running, title: 'Task', updatedAt: T0 + this.seq, seq: ++this.seq, at: T0 };
        this.conv = { ...this.conv, messages: [...kept, ...messages], handoff: { ...this.conv.handoff!, live } };
        for (const message of messages) {
            await this.emit({ type: 'message', conversationId: ID, cwd: '/repo', message });
        }
        const summary = conversationToSummary(this.conv);
        await this.emit({
            type: 'remote_live', conversationId: ID, cwd: '/repo', live, title: summary.title, updatedAt: summary.updatedAt,
            messageCount: summary.messageCount, lastMessagePreview: summary.lastMessagePreview, lastMessageRole: summary.lastMessageRole,
            lastTurnCancelled: summary.lastTurnCancelled,
        } as unknown as ConversationServerEvent);
    }

    /** The computer's periodic mirror: the cloud copy is written again, now. */
    async mirror(at: number): Promise<void> {
        this.conv = { ...this.conv, updatedAt: at };
        await this.emit({ type: 'updated', conversation: conversationToSummary(this.conv) } as unknown as ConversationServerEvent);
    }

    /** Holds the next answers back: they were written before what follows. */
    hold: Promise<void> | undefined;

    readonly fetch = async (_url: string, init?: { readonly headers?: Record<string, string> }): Promise<Response> => {
        const answer = this.answer(init);
        await this.hold;
        return answer;
    };

    protected answer(init?: { readonly headers?: Record<string, string> }): Response {
        const last = this.conv.messages.at(-1);
        const body = JSON.stringify(this.conv);
        const etag = [this.conv.updatedAt, this.conv.status, this.conv.messages.length, last?.id, last?.content.length, last?.traceEvents?.length,
            last?.runFinishedAt, this.conv.pendingUserMessages?.length].join(':');
        const fresh = init?.headers?.['If-None-Match'] === etag;
        return {
            ok: !fresh, status: fresh ? 304 : 200, headers: { get: (name: string) => name === 'ETag' ? etag : undefined },
            json: async () => JSON.parse(body),
        } as unknown as Response;
    }
}

describe('transcript of a task on a linked computer, when its turn ends', () => {

    useSuiteJSDOM();

    let previousFetch: typeof globalThis.fetch;
    let conversations: MobileProjectsConversations;
    let cloud: CloudCopy;
    let host: MobileProjectsTranscriptLiveHost;
    let ui: MobileProjectsTranscriptLiveUi;
    let painted: string[];
    let paintedQueue: string[];

    const settleAsync = (ms = 60): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

    beforeEach(async () => {
        previousFetch = globalThis.fetch;
        conversations = new MobileProjectsConversations();
        conversations.warmLiveTransport = () => undefined;
        cloud = new CloudCopy(event => dispatchServerPayloadExtracted(conversations as never, event));
        globalThis.fetch = cloud.fetch as unknown as typeof globalThis.fetch;
        painted = [];
        paintedQueue = [];
        const chatHost = document.createElement('div');
        document.body.append(chatHost);
        const noop = (): void => undefined;
        host = {
            transcriptOpenSummaryId: ID,
            transcriptOpenProject: { id: 'p', name: 'repo' } as unknown as MobileProjectEntry,
            transcriptConversationCache: new Map(),
            transcriptSheet: chatHost,
            transcriptChatHost: chatHost,
            agentsHubInlineActive: false,
            transcriptComposerPrefsConvId: ID,
            cachedAgentApprovals: [],
            projectsService: { getProjectCwd: () => '/repo' },
            conversations,
            transcriptMessagesUi: {
                renderTranscriptMessages: (_host: HTMLElement, conv: QaapAgentConversationDTO) => {
                    painted.push(conv.status);
                    paintedQueue = (conv.pendingUserMessages ?? []).map(item => item.content);
                },
                resolveTranscriptMessageHost: () => chatHost,
                settleVisuallySettledAgentTranscript: noop,
            },
            transcriptUi: {},
            transcriptStickyComposerUi: {
                remountTranscriptStickyComposer: noop, refreshComposerActivityStack: noop, refreshTranscriptComposerActivityIfNeeded: noop,
                syncTranscriptCloudHandoff: noop, flushTranscriptFollowUpQueue: async () => undefined, applyTranscriptComposerPrefsFromConversation: noop,
            },
            transcriptHeaderUi: { refreshTranscriptExecutionChrome: noop, isPendingNewChatSummary: () => false },
            executionSurfaceTabsUi: {
                executionSurfaceTabForProject: () => 'chat', showOnlyExecutionSurfaceTab: noop, mountTranscriptSurfaceTab: noop, syncExecutionSurfaceChrome: noop,
            },
            syncTranscriptPreviewFromConversation: async () => undefined,
            handleTranscriptStatusForAutoVerify: noop,
            conversationIndexUi: { conversationsForProject: () => conversations.listAllSummaries() },
            getChatServiceConversation: async () => undefined,
        } as unknown as MobileProjectsTranscriptLiveHost;
        const first = conversationToSummary(cloud.conv);
        conversations.recordSnapshot(first);
        host.transcriptOpenSummary = first;
        host.transcriptComposerSummary = first;
        ui = new MobileProjectsTranscriptLiveUi(host);
        conversations.onDidReceivePendingQueue(event => ui.handleTranscriptPendingQueueEvent(event as never));
        conversations.onDidReceiveMessage(event => ui.handleTranscriptSseMessage(event as never));

        await cloud.push(true, { id: 'user-1', role: 'user', content: 'count', createdAt: T0 + 5_000 });
        await settleAsync();
        ui.scheduleTranscriptConversationRefresh(host.transcriptOpenProject!, host.transcriptOpenSummary, chatHost);
        await settleAsync();
        expect(busy()).to.equal(true);
    });

    afterEach(() => {
        ui.stopTranscriptLiveWatch();
        globalThis.fetch = previousFetch;
        document.body.replaceChildren();
    });

    const busy = (): boolean => isTranscriptAgentExecutionBusy(host.transcriptComposerSummary, host.transcriptLastConv);

    /** What the phone does by itself in the next seconds: the active poll. */
    async function polls(count: number): Promise<void> {
        for (let index = 0; index < count; index++) {
            await ui.refreshOpenTranscriptConversation({ forcePoll: true });
            await settleAsync();
        }
    }

    function expectSettled(): void {
        expect(conversations.findSummaryById(ID)?.status, 'the stored summary').to.equal('idle');
        expect(host.transcriptLastConv?.status, 'the open document').to.equal('idle');
        expect(painted.at(-1), 'the last paint').to.equal('idle');
        expect(busy(), 'the composer').to.equal(false);
    }

    const answer = (content: string, runFinishedAt?: number): QaapAgentMessageDTO =>
        ({ id: 'agent-1', role: 'agent', content, createdAt: T0 + 8_000, runUserMessageId: 'user-1', ...(runFinishedAt ? { runFinishedAt } : {}) });

    it('settles after a Stop that came before the agent wrote anything: its row is newer than the cloud copy', async () => {
        await cloud.mirror(T0 + 20_000);
        const at = T0 + 29_000;
        await cloud.push(false, {
            id: 'agent-1', role: 'agent', content: '', createdAt: at, runUserMessageId: 'user-1', runFinishedAt: at,
            traceEvents: [{ type: 'run_cancelled', id: 'cancelled-1', message: 'Turn cancelled.', startedAt: at }],
        });
        await settleAsync(400);
        await polls(3);
        expectSettled();
        expect(conversations.findSummaryById(ID)?.lastTurnCancelled).to.equal(true);
    });

    it('settles after a turn that ends normally', async () => {
        await cloud.push(true, answer('one'));
        await settleAsync(400);
        await cloud.push(false, answer('one two', T0 + 29_000));
        await settleAsync(400);
        await polls(3);
        expectSettled();
    });

    it('settles after a turn that ends normally once a mirror made the cloud copy newer than the answer', async () => {
        await cloud.push(true, answer('one'));
        await cloud.mirror(T0 + 20_000);
        await settleAsync(400);
        await cloud.push(false, answer('one two', T0 + 29_000));
        await settleAsync(400);
        await polls(3);
        expectSettled();
    });

    describe('the row of a message queued on the computer', () => {
        const KIWI = { id: 'q1', content: 'KIWI', createdAt: T0 + 6_000, clientMessageId: 'remote-1' };

        /** The mirror of the computer brings the queue; the phone reads it with its next GET. */
        async function queueKiwi(): Promise<void> {
            cloud.conv = { ...cloud.conv, pendingUserMessages: [KIWI], handoff: { ...cloud.conv.handoff!, live: { ...cloud.conv.handoff!.live!, queuedCount: 2 } } };
            await cloud.mirror(T0 + 20_000);
            await polls(1);
            expect(paintedQueue).to.deep.equal(['KIWI']);
        }

        const drop = (): void => { cloud.conv = { ...cloud.conv, pendingUserMessages: undefined }; };

        it('goes when a computer that sends only the count has run it, although no event names it', async () => {
            await queueKiwi();
            drop();
            await cloud.push(true, { id: 'user-2', role: 'user', content: 'KIWI\n\n---\n\nMANGO', createdAt: T0 + 22_000, clientMessageId: 'remote-2' });
            await settleAsync(400);
            expect(paintedQueue).to.deep.equal([]);
        });

        it('does not come back with an answer the cloud wrote before the message ran', async () => {
            await queueKiwi();
            let release: () => void = () => undefined;
            cloud.hold = new Promise(resolve => { release = resolve; });
            const stale = ui.refreshOpenTranscriptConversation({ forcePoll: true });
            await settleAsync();
            drop();
            await cloud.push(false, answer('done', T0 + 29_000));
            cloud.hold = undefined;
            release();
            await stale;
            expect(paintedQueue).to.deep.equal([]);
            await settleAsync(400);
            expect(paintedQueue).to.deep.equal([]);
            expect(host.transcriptLastConv?.pendingUserMessages).to.equal(undefined);
        });
    });
});
