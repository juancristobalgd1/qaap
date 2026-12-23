// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as sinon from 'sinon';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import { MobileSnackbar } from '@theia/qaap-mobile-shell/lib/browser/mobile-snackbar';
import type { QaapAgentConversationDTO, QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import type { StickyComposerContextEntry } from '@theia/qaap-shared-core/lib/common/qaap-composer-context-entry';
import { TranscriptFollowUpQueue } from '@theia/qaap-transcript-overlay/lib/common/qaap-transcript-follow-up-queue';
import type { MobileProjectsTranscriptStickyComposerUiContext } from './mobile-projects-transcript-sticky-composer-ui-context';

/**
 * A text sent to a task on a linked computer goes to the computer or stays in the composer. The composer is built before the
 * move to the computer is known, so the summary it captured may say nothing about it.
 */
describe('a message for a task on a linked computer is never lost', () => {

    useSuiteJSDOM();

    const TEXT = 'Write the word KIWI';
    const project = { id: 'p1', name: 'demo' } as unknown as MobileProjectEntry;
    let seq = 0;
    let id: string;
    let input: HTMLTextAreaElement;
    let host: Record<string, unknown>;
    let ctx: MobileProjectsTranscriptStickyComposerUiContext;
    let sendRemote: sinon.SinonStub;
    let postToCloud: sinon.SinonStub;
    let queue: TranscriptFollowUpQueue;
    let snackbar: sinon.SinonStub;
    let rendered: QaapAgentConversationDTO[];
    let mode: 'live' | 'offline';
    let remote: boolean;
    let globalEvent: typeof globalThis.Event;
    let liveStatus: typeof import('./mobile-projects-transcript-sticky-composer-ui-live-status');
    let flushQueue: typeof import('./mobile-projects-transcript-sticky-composer-ui-timeline')['flushTranscriptFollowUpQueueExtracted'];
    let paidModel: { resolveSendAgentModel: unknown; confirmPaidModelSend: unknown };

    const handoff = { state: 'local', epoch: 1, movedToDevice: { deviceId: 'pc', at: 1 }, live: { running: true, title: 'T', updatedAt: 1, seq: 1, at: 1 } };
    /** What the composer captured when it was built: nothing about the computer. */
    const captured = (): QaapAgentConversationSummaryDTO =>
        ({ id, cwd: '/repo', agentId: 'claude', title: 'T', status: 'streaming', createdAt: 1, updatedAt: 1, messageCount: 1 }) as unknown as QaapAgentConversationSummaryDTO;

    before(() => {
        const globals = globalThis as unknown as { DragEvent?: unknown };
        globals.DragEvent ??= class DragEvent { };
        liveStatus = require('./mobile-projects-transcript-sticky-composer-ui-live-status');
        flushQueue = require('./mobile-projects-transcript-sticky-composer-ui-timeline').flushTranscriptFollowUpQueueExtracted;
        paidModel = require('./qaap-paid-model-send-confirm');
    });

    beforeEach(() => {
        id = `conv-kept-${++seq}`;
        mode = 'live';
        remote = true;
        rendered = [];
        document.body.replaceChildren();
        globalEvent = globalThis.Event;
        globalThis.Event = window.Event;
        const composer = document.createElement('div');
        composer.className = 'theia-mobile-projects-sticky-composer';
        composer.innerHTML = '<textarea class="theia-mobile-projects-sticky-composer-input"></textarea>';
        const chatHost = document.createElement('div');
        document.body.append(composer, chatHost);
        input = composer.querySelector('textarea')!;
        input.addEventListener('input', () => { host.transcriptComposerDraft = input.value; });
        sendRemote = sinon.stub().resolves({ outcome: 'accepted' });
        // The cloud refuses every turn of a task the computer holds.
        postToCloud = sinon.stub().rejects(new Error('This conversation went back to the desktop app. Continue it there.'));
        queue = new TranscriptFollowUpQueue();
        snackbar = sinon.stub(MobileSnackbar, 'show');
        sinon.stub(paidModel, 'resolveSendAgentModel' as never).resolves({ ok: true, model: undefined } as never);
        sinon.stub(paidModel, 'confirmPaidModelSend' as never).resolves(true as never);
        const conv = { ...captured(), handoff, messages: [{ id: 'u1', role: 'user', content: 'count', createdAt: 1 }] } as unknown as QaapAgentConversationDTO;
        host = {
            cloudHandoff: {
                isCloudSide: () => true,
                isAvailable: () => false,
                remoteControlOf: (view: { handoff?: unknown }) => remote && view.handoff ? { mode, deviceName: 'Mac' } : undefined,
                areDevicesAvailable: () => true,
                listDevices: () => [],
                sendRemoteMessage: sendRemote,
                describeRemoteRefusal: () => 'REFUSED',
                describeRemoteFailure: () => 'FAILED',
            },
            transcriptComposerHost: composer,
            transcriptComposerSummary: { ...captured(), handoff },
            transcriptLastConv: conv,
            transcriptChatHost: chatHost,
            resolveActiveTranscriptChatHost: () => chatHost,
            transcriptComposerContext: [],
            transcriptComposerDraft: '',
            transcriptFollowUpQueue: queue,
            transcriptMessagesUi: { renderTranscriptMessages: (_: HTMLElement, next: QaapAgentConversationDTO) => { rendered.push(next); host.transcriptLastConv = next; } },
            messageService: { warn: () => undefined, error: () => undefined },
            submitTranscriptViaBackendConversation: postToCloud,
        };
        const { MobileProjectsTranscriptStickyComposerUi } = require('./mobile-projects-transcript-sticky-composer-ui') as
            typeof import('./mobile-projects-transcript-sticky-composer-ui');
        const seam = Object.create(MobileProjectsTranscriptStickyComposerUi.prototype) as Record<string, unknown>;
        Object.assign(seam, {
            host, remountTranscriptStickyComposer: () => undefined, refreshComposerActivityStack: () => undefined,
            isTranscriptStickyComposerAgentWorking: () => true,
        });
        ctx = seam as unknown as MobileProjectsTranscriptStickyComposerUiContext;
    });

    afterEach(() => {
        globalThis.Event = globalEvent;
        sinon.restore();
    });

    /** The composer empties its input before the submit handler runs. */
    async function send(text = TEXT, summary = captured()): Promise<void> {
        input.value = '';
        host.transcriptComposerDraft = '';
        await liveStatus.submitTranscriptComposerDraftExtracted(ctx, text, project, summary, host.transcriptChatHost as HTMLElement, {
            resolvedPinnedId: 'claude', showApprovalPolicy: false, isLegacyTheiaChat: false,
        });
        for (let index = 0; index < 5; index++) {
            await new Promise(resolve => setTimeout(resolve, 0));
        }
    }

    const queuedRows = (): string[] => (rendered.at(-1)?.pendingUserMessages ?? []).map(item => item.content);

    it('goes to the computer although the composer was built before the move was known, while a turn runs', async () => {
        await send();
        expect(sendRemote.callCount).to.equal(1);
        expect(sendRemote.firstCall.args.slice(0, 2)).to.deep.equal([id, TEXT]);
        expect(postToCloud.called).to.equal(false);
        expect(queue.peek(id)).to.deep.equal([]);
        expect(queuedRows()).to.deep.equal([]);
    });

    it('goes to the computer also when its turn has just ended', async () => {
        await send(TEXT, { ...captured(), status: 'idle' } as QaapAgentConversationSummaryDTO);
        expect(sendRemote.callCount).to.equal(1);
        expect(postToCloud.called).to.equal(false);
    });

    it('goes to the computer when the task moves there while the send is being prepared', async () => {
        remote = false;
        (paidModel.resolveSendAgentModel as sinon.SinonStub).callsFake(async () => { remote = true; return { ok: true, model: undefined }; });
        await send();
        expect(sendRemote.callCount).to.equal(1);
        expect(postToCloud.called).to.equal(false);
        expect(queue.peek(id)).to.deep.equal([]);
    });

    it('returns to the composer when the task moves while the cloud is refusing the message', async () => {
        remote = false;
        postToCloud.callsFake(async () => { remote = true; throw new Error('elsewhere'); });
        await send();
        expect(input.value).to.equal(TEXT);
        expect(queue.peek(id)).to.deep.equal([]);
        expect(queuedRows()).to.deep.equal([]);
        expect(snackbar.callCount).to.equal(1);
    });

    it('stays in the composer when the computer is not reachable', async () => {
        mode = 'offline';
        await send();
        expect(sendRemote.called || postToCloud.called).to.equal(false);
        expect(input.value).to.equal(TEXT);
        expect(snackbar.callCount).to.equal(1);
    });

    it('stays in the composer when it has a file, which cannot be sent to a computer', async () => {
        host.transcriptComposerContext = [{ id: 'file-1' }];
        await send(TEXT, { ...captured(), handoff } as unknown as QaapAgentConversationSummaryDTO);
        expect(sendRemote.called).to.equal(false);
        expect(input.value).to.equal(TEXT);
    });

    it('stays in the composer when an earlier message still waits for its answer', async () => {
        sendRemote.returns(new Promise(() => undefined));
        await send('first');
        await send('second');
        expect(sendRemote.callCount).to.equal(1);
        expect(input.value).to.equal('second');
    });

    describe('what the local queue held when the task moved', () => {
        beforeEach(() => {
            queue.enqueue(id, { draft: 'the cloud has this one', clientMessageId: 'c1', serverSynced: true });
            queue.enqueue(id, { draft: TEXT, clientMessageId: 'c2' });
        });

        it('paints no queued row, and the text nobody has returns to the composer', () => {
            ctx.syncTranscriptQueuedFollowUpBubbles({ ...captured() });
            expect(queuedRows()).to.deep.equal([]);
            expect(queue.peek(id)).to.deep.equal([]);
            expect(input.value).to.equal(TEXT);
        });

        it('returns the attachments and plugins of a message nobody has, in order', () => {
            const remount = sinon.stub(ctx, 'remountTranscriptStickyComposer');
            const first = { variable: { id: 'file', name: 'file', description: '' }, arg: 'a.png' };
            const second = { variable: { id: 'file', name: 'file', description: '' }, arg: 'b.png' };
            queue.clear(id);
            queue.enqueue(id, { draft: 'one', clientMessageId: 'c3', variables: [first] });
            queue.enqueue(id, { draft: 'two', clientMessageId: 'c4', variables: [second], plugins: [{ id: 'p1', name: 'Plugin' }] });
            queue.enqueue(id, { draft: 'sent', clientMessageId: 'c5', serverSynced: true, variables: [{ ...first, arg: 'sent.png' }] });
            ctx.syncTranscriptQueuedFollowUpBubbles({ ...captured() });
            expect(input.value).to.equal('one\n\ntwo');
            const context = host.transcriptComposerContext as StickyComposerContextEntry[];
            expect(context.filter(entry => !entry.plugin).map(entry => entry.request.arg)).to.deep.equal(['a.png', 'b.png']);
            expect(context.flatMap(entry => entry.plugin ? [entry.plugin.id] : [])).to.deep.equal(['p1']);
            expect(remount.calledOnce).to.equal(true);
        });

        it('does not remove what the person is typing', () => {
            input.value = 'something new';
            host.transcriptComposerDraft = 'something new';
            ctx.syncTranscriptQueuedFollowUpBubbles({ ...captured() });
            expect(input.value).to.equal(`${TEXT}\n\nsomething new`);
        });

        it('is not posted to the cloud when the turn ends', async () => {
            const summary = { ...captured(), status: 'idle' } as QaapAgentConversationSummaryDTO;
            host.transcriptLastConv = { ...host.transcriptLastConv as QaapAgentConversationDTO, status: 'idle' };
            await flushQueue(ctx, project, summary);
            expect(postToCloud.called).to.equal(false);
            expect(input.value).to.equal(TEXT);
        });

        it('an ordinary conversation keeps its queue and its row', () => {
            remote = false;
            const { handoff: _handoff, ...plain } = host.transcriptLastConv as QaapAgentConversationDTO;
            host.transcriptLastConv = plain;
            host.transcriptComposerSummary = captured();
            ctx.syncTranscriptQueuedFollowUpBubbles(captured());
            expect(queuedRows()).to.include(TEXT);
            expect(queue.peek(id)).to.have.length(2);
        });
    });
});
