// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as sinon from 'sinon';
import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
import type { QaapAgentConversationDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { createTranscriptWorkOutput, readTranscriptWorkOutput, refreshTranscriptWorkOutputs } from './qaap-transcript-work-output';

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
        const refresh = (updatedAt = 2): void => refreshTranscriptWorkOutputs(document, () => ({ status: 'idle', updatedAt }));
        try {
            row.click();
            await clock.tickAsync(1000);
            refresh();
            await clock.tickAsync(1000);
            expect(reads).to.equal(3);
            refresh();
            await clock.tickAsync(1999);
            expect(reads).to.equal(3);
            expect(wrap.textContent).to.contain('old');
            await clock.tickAsync(1);
            expect(wrap.textContent).to.contain('new');
            refresh();
            await clock.tickAsync(1000);
            expect(reads).to.equal(4);
            refresh(3);
            await clock.tickAsync(0);
            wrap.querySelector<HTMLButtonElement>('.qaap-work-output-retry')!.click();
            await clock.tickAsync(0);
            expect(reads).to.equal(6);
            row.click();
            await clock.tickAsync(60000);
            expect(reads).to.equal(6);
        } finally {
            clock.restore();
        }
    });

    it('opens in place, keeps open when it is drawn again, and opens the conversation only from its button', async () => {
        const requested: string[] = [];
        let answer = conversation('streaming', { segments: segments.slice(0, 2) });
        globalThis.fetch = (async (url: string) => {
            requested.push(String(url));
            return { ok: true, status: 200, headers: { get: () => undefined }, json: async () => answer, text: async () => JSON.stringify(answer) };
        }) as unknown as typeof fetch;
        let opened = 0;
        const draw = (): HTMLElement => {
            const row = document.createElement('button');
            const wrap = createTranscriptWorkOutput(row, {
                conversationId: 'c-1', place: 'spec', onOpen: () => opened++, renderMarkdown: (host, markdown) => { host.textContent = markdown; },
            });
            document.body.replaceChildren(wrap);
            return wrap;
        };
        const settle = (ms = 20): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));
        const parts = (wrap: HTMLElement): (string | null)[] => [...wrap.querySelectorAll('.qaap-work-output-part')].map(part => part.textContent); // eslint-disable-line no-null/no-null
        const [row, open] = [...draw().querySelectorAll('button')];
        expect(requested, 'nothing is read while it is closed').to.deep.equal([]);
        row.click();
        await settle();
        expect([row.getAttribute('aria-expanded'), opened]).to.deep.equal(['true', 0]);
        open.click();
        expect(opened).to.equal(1);

        const again = draw();
        expect(again.classList.contains('theia-mod-open')).to.equal(true);
        await Promise.resolve();
        expect(parts(again), 'at once, before the server answers').to.deep.equal(['Looking.', 'Ran command: npm test']);
        await settle();

        answer = conversation('idle', { segments });
        const reads = requested.length;
        for (let tick = 0; tick < 5; tick++) {
            createTranscriptWorkOutput(document.createElement('button'), { conversationId: 'c-1', place: 'spec', onOpen: () => undefined, renderMarkdown: () => undefined });
        }
        await settle();
        expect(requested.length, 'a row that is never placed reads nothing').to.equal(reads);
        refreshTranscriptWorkOutputs(document, () => ({ status: 'idle', updatedAt: 2 }));
        refreshTranscriptWorkOutputs(document, () => ({ status: 'idle', updatedAt: 2 }));
        await settle(1100);
        expect(requested.length - reads, 'read again once').to.equal(1);
        expect(parts(again)).to.deep.equal(['**All green**']);

        again.querySelector('button')!.click();
        expect(draw().classList.contains('theia-mod-open')).to.equal(false);
    });
});
