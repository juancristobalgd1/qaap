// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as sinon from 'sinon';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import type { QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import { TranscriptFollowUpQueue } from '@theia/qaap-transcript-overlay/lib/common/qaap-transcript-follow-up-queue';
import type { MobileProjectsTranscriptStickyComposerUiContext } from './mobile-projects-transcript-sticky-composer-ui-context';

/** A follow-up the backend never confirmed goes back to the composer, and sending it again is the same message. */
describe('a follow-up whose send fails is not lost', () => {

    useSuiteJSDOM();

    const TEXT = 'Write the word KIWI';
    const project = { id: 'p1', name: 'demo' } as unknown as MobileProjectEntry;
    let seq = 0;
    let id: string;
    let input: HTMLTextAreaElement;
    let host: Record<string, unknown>;
    let ctx: MobileProjectsTranscriptStickyComposerUiContext;
    let post: sinon.SinonStub;
    let queue: TranscriptFollowUpQueue;
    let globalEvent: typeof globalThis.Event;
    let liveStatus: typeof import('./mobile-projects-transcript-sticky-composer-ui-live-status');
    let paidModel: { resolveSendAgentModel: unknown; confirmPaidModelSend: unknown };

    const summary = (status: 'settled' | 'idle'): QaapAgentConversationSummaryDTO =>
        ({ id, cwd: '/repo', agentId: 'claude', title: 'T', status, createdAt: 1, updatedAt: 1, messageCount: 2 }) as unknown as QaapAgentConversationSummaryDTO;

    before(() => {
        const globals = globalThis as unknown as { DragEvent?: unknown };
        globals.DragEvent ??= class DragEvent { };
        liveStatus = require('./mobile-projects-transcript-sticky-composer-ui-live-status');
        paidModel = require('./qaap-paid-model-send-confirm');
    });

    beforeEach(() => {
        id = `conv-failed-${++seq}`;
        document.body.replaceChildren();
        globalEvent = globalThis.Event;
        globalThis.Event = window.Event;
        const composer = document.createElement('div');
        composer.className = 'theia-mobile-projects-sticky-composer';
        composer.innerHTML = '<textarea class="theia-mobile-projects-sticky-composer-input"></textarea>';
        document.body.append(composer);
        input = composer.querySelector('textarea')!;
        input.addEventListener('input', () => { host.transcriptComposerDraft = input.value; });
        post = sinon.stub().rejects(new TypeError('Failed to fetch'));
        queue = new TranscriptFollowUpQueue();
        sinon.stub(paidModel, 'resolveSendAgentModel' as never).resolves({ ok: true, model: undefined } as never);
        sinon.stub(paidModel, 'confirmPaidModelSend' as never).resolves(true as never);
        host = {
            transcriptComposerHost: composer,
            transcriptComposerSummary: summary('idle'),
            transcriptChatHost: composer,
            resolveActiveTranscriptChatHost: () => undefined,
            transcriptComposerContext: [],
            transcriptComposerDraft: '',
            transcriptFollowUpQueue: queue,
            messageService: { warn: () => undefined, error: () => undefined },
            submitTranscriptViaBackendConversation: post,
        };
        const { MobileProjectsTranscriptStickyComposerUi } = require('./mobile-projects-transcript-sticky-composer-ui') as
            typeof import('./mobile-projects-transcript-sticky-composer-ui');
        const seam = Object.create(MobileProjectsTranscriptStickyComposerUi.prototype) as Record<string, unknown>;
        Object.assign(seam, {
            host, remountTranscriptStickyComposer: () => undefined, refreshComposerActivityStack: () => undefined,
            syncTranscriptQueuedFollowUpBubbles: () => undefined, isTranscriptStickyComposerAgentWorking: () => false,
        });
        ctx = seam as unknown as MobileProjectsTranscriptStickyComposerUiContext;
    });

    afterEach(() => {
        globalThis.Event = globalEvent;
        window.localStorage.clear();
        sinon.restore();
    });

    /** The composer empties its input before the submit handler runs. */
    async function send(status: 'settled' | 'idle'): Promise<void> {
        input.value = '';
        host.transcriptComposerDraft = '';
        await liveStatus.submitTranscriptComposerDraftExtracted(ctx, TEXT, project, summary(status), host.transcriptChatHost as HTMLElement, {
            resolvedPinnedId: 'claude', showApprovalPolicy: false, isLegacyTheiaChat: false,
        });
        for (let index = 0; index < 5; index++) {
            await new Promise(resolve => setTimeout(resolve, 0));
        }
    }

    const sentIds = (): string[] => post.getCalls().map(call => call.args[3].clientMessageId as string);

    // `settled` is the follow-up after a finished turn (queued here, then mirrored); `idle` posts directly.
    for (const status of ['settled', 'idle'] as const) {
        it(`puts the draft back, saved, when a ${status} conversation cannot be reached`, async () => {
            await send(status);
            expect(input.value).to.equal(TEXT);
            expect(window.localStorage.getItem(`qaap.conversationComposer.draft.${id}`)).to.equal(TEXT);
            expect(queue.peek(id)).to.deep.equal([]);
        });

        it(`retries a ${status} follow-up as the same message, and only until one arrives`, async () => {
            await send(status);
            post.resolves(true);
            await send(status);
            await send(status);
            const [first, retry, next] = sentIds();
            expect(retry).to.equal(first);
            expect(next).to.not.equal(first);
        });
    }

    for (const status of ['settled', 'idle'] as const) {
        it(`sends a ${status} follow-up with another attachment as a new message`, async () => {
            const attach = (arg: string): void => {
                host.transcriptComposerContext = [{ id: arg, request: { variable: { id: 'file', name: 'file', description: '' }, arg } }];
            };
            attach('one.png');
            await send(status);
            post.resolves(true);
            attach('two.png');
            await send(status);
            const [first, second] = sentIds();
            expect(second).to.not.equal(first);
        });
    }
});
