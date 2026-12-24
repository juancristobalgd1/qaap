// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as sinon from 'sinon';
import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
import type { QaapAgentConversationDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { createTranscriptWorkOutput, createTranscriptWorkOutputIcon, isTranscriptWorkOutputOpen, readTranscriptWorkOutput, refreshTranscriptWorkOutput } from './qaap-transcript-work-output';

type Conversation = Pick<QaapAgentConversationDTO, 'messages' | 'status'>;

function conversation(status: string, message: Record<string, unknown>): Conversation {
    return { status, messages: [{ id: 'u', role: 'user', content: 'go' }, { id: 'a', role: 'agent', content: '', ...message }] } as unknown as Conversation;
}

const segments = [
    { type: 'text', content: 'Looking.' },
    { type: 'tool', toolUseId: 't', name: 'Bash', args: '{"command":"npm test"}', finished: true },
    { type: 'text', content: '**All green**' },
];

describe('qaap-transcript-work-output', () => {
    let disableJSDOM: (() => void) | undefined;
    const realFetch = globalThis.fetch;

    beforeEach(() => {
        disableJSDOM = enableJSDOM();
    });

    afterEach(() => {
        globalThis.fetch = realFetch;
        disableJSDOM?.();
        disableJSDOM = undefined;
    });

    it('reads the steps of an agent that works, and only the answer of one that ended', () => {
        expect(readTranscriptWorkOutput(conversation('streaming', { segments })).parts.map(part => `${part.kind}: ${part.text}`))
            .to.deep.equal(['text: Looking.', 'step: Ran command: npm test', 'text: **All green**']);
        expect(readTranscriptWorkOutput(conversation('idle', { segments })).parts).to.deep.equal([{ kind: 'text', text: '**All green**' }]);
        expect(readTranscriptWorkOutput(conversation('failed', { error: 'Quota reached' })).parts).to.deep.equal([{ kind: 'error', text: 'Quota reached' }]);
        expect(readTranscriptWorkOutput({ status: 'streaming', messages: [] }).parts[0].kind).to.equal('note');
    });

    it('retries a failed refresh with backoff even when the summary stays the same', async () => {
        const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const row = document.createElement('button');
        const wrap = createTranscriptWorkOutput(row, {
            conversationId: 'retry', place: 'spec', onOpen: () => undefined, renderMarkdown: (host, markdown) => { host.textContent = markdown; },
        });
        document.body.replaceChildren(wrap);
        let reads = 0;
        globalThis.fetch = async () => {
            reads++;
            if (reads === 2 || reads === 3 || reads >= 5) {
                throw new Error('offline');
            }
            return Response.json(conversation('idle', { content: reads === 1 ? 'old' : 'new' }));
        };
        const refresh = (updatedAt = 2): void => refreshTranscriptWorkOutput(() => ({ status: 'idle', updatedAt }));
        try {
            row.click();
            await clock.tickAsync(1000);
            refresh();
            await clock.tickAsync(1000);
            expect(reads).to.equal(3);
            refresh();
            await clock.tickAsync(1999);
            expect(reads).to.equal(3);
            expect(document.body.textContent).to.contain('old');
            await clock.tickAsync(1);
            expect(document.body.textContent).to.contain('new');
            refresh();
            await clock.tickAsync(1000);
            expect(reads).to.equal(4);
            refresh(3);
            await clock.tickAsync(0);
            document.querySelector<HTMLButtonElement>('.qaap-work-output-retry')!.click();
            await clock.tickAsync(0);
            expect(reads).to.equal(6);
            document.querySelector<HTMLElement>('.qaap-work-output-full button')!.click();
            await clock.tickAsync(60000);
            expect(reads).to.equal(6);
        } finally {
            clock.restore();
        }
    });

    it('takes the whole chat, stays when its row is drawn again, and goes back to it', async () => {
        const requested: string[] = [];
        let answer = conversation('streaming', { segments: segments.slice(0, 2) });
        globalThis.fetch = (async (url: string) => {
            requested.push(String(url));
            return Response.json(answer);
        }) as unknown as typeof fetch;
        let opened = 0;
        const list = document.createElement('div');
        document.body.replaceChildren(list);
        const draw = (title = 'Reviewer'): HTMLButtonElement[] => {
            const row = document.createElement('button');
            row.append(title, createTranscriptWorkOutputIcon(document));
            list.replaceChildren(createTranscriptWorkOutput(row, {
                conversationId: 'c-1', place: 'spec', onOpen: () => opened++, renderMarkdown: (host, markdown) => { host.textContent = markdown; },
            }));
            return [...list.querySelectorAll('button')];
        };
        const settle = (ms = 20): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));
        const view = (): HTMLElement | undefined => document.querySelector<HTMLElement>('.qaap-work-output-full') ?? undefined;
        const parts = (): (string | null)[] => [...view()!.querySelectorAll('.qaap-work-output-part')].map(part => part.textContent); // eslint-disable-line no-null/no-null
        const [row, open] = draw();
        expect(row.querySelector('.codicon-screen-full')).to.not.equal(null); // eslint-disable-line no-null/no-null
        open.click();
        expect([opened, view(), requested.length], 'its button only opens the conversation').to.deep.equal([1, undefined, 0]);
        row.click();
        await settle();
        expect([row.getAttribute('aria-expanded'), opened, isTranscriptWorkOutputOpen()]).to.deep.equal(['true', 1, true]);
        expect(parts()).to.deep.equal(['Looking.', 'Ran command: npm test']);
        const [back, openFromView] = [...view()!.querySelectorAll('button')];
        expect([back.textContent, !!back.querySelector('.codicon-screen-normal')]).to.deep.equal(['Reviewer', true]);

        answer = conversation('idle', { segments });
        const reads = requested.length;
        for (let tick = 0; tick < 5; tick++) {
            createTranscriptWorkOutput(document.createElement('button'), { conversationId: 'c-1', place: 'spec', onOpen: () => undefined, renderMarkdown: () => undefined });
        }
        const [again] = draw('Reviewer, done');
        refreshTranscriptWorkOutput(() => ({ status: 'idle', updatedAt: 2 }));
        refreshTranscriptWorkOutput(() => ({ status: 'idle', updatedAt: 2 }));
        await settle(1100);
        expect(requested.length - reads, 'read again once').to.equal(1);
        expect(parts()).to.deep.equal(['**All green**']);
        expect(back.textContent, 'its top says what the row says').to.equal('Reviewer, done');

        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        expect([view(), document.activeElement === again, again.getAttribute('aria-expanded')]).to.deep.equal([undefined, true, 'false']);
        again.click();
        expect(parts(), 'at once, before the server answers').to.deep.equal(['**All green**']);
        view()!.querySelectorAll('button')[0].click();
        expect(view()).to.equal(undefined);

        again.click();
        view()!.querySelectorAll('button')[1].click();
        expect([opened, view()]).to.deep.equal([2, undefined]);
        expect(openFromView.title).to.equal('Open in another tab');

        again.click();
        list.replaceChildren();
        refreshTranscriptWorkOutput(() => undefined);
        await settle();
        expect(view(), 'its chat is gone').to.equal(undefined);
    });
});
