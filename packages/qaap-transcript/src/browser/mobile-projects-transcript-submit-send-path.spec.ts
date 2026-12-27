// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { MobileProjectsTranscriptSubmitUi } from './mobile-projects-transcript-submit-ui';

interface Doc {
    id: string; cwd: string; agentId: string; title: string; status: string; createdAt: number; updatedAt: number;
    messages: Array<{ id: string; role: string; content: string; createdAt: number }>;
    totalMessageCount?: number; oldestLoadedIndex?: number; hasOlderMessages?: boolean; summary?: unknown;
}

const BASE = '/qaap/api/agent-conversations/conv-send';
const TAIL = '?limit=30&compact=1&trim=1';

/** A follow-up posts without reading the conversation first when the open transcript is live and current. */
describe('mobile-projects-transcript-submit-ui send path', () => {

    const originalFetch = globalThis.fetch;
    let requests: string[];
    let bodies: Array<Record<string, unknown>>;
    let server: Doc;
    /** Replaces the reply of the next requests of a kind. */
    let onGet: (() => Promise<Response>) | undefined;
    let onPost: (() => Promise<Response>) | undefined;
    let ids = 0;

    const message = (index: number): Doc['messages'][number] =>
        ({ id: `msg-${index}`, role: index % 2 ? 'agent' : 'user', content: `Message #${index}`, createdAt: index });

    const document = (from: number, to: number, extra: Partial<Doc> = {}): Doc => ({
        id: 'conv-send', cwd: '/repo', agentId: 'claude', title: 't', status: 'idle', createdAt: 1, updatedAt: 1,
        messages: Array.from({ length: to - from }, (_, i) => message(from + i)),
        totalMessageCount: to, oldestLoadedIndex: from, hasOlderMessages: from > 0, ...extra,
    });

    const json = (payload: unknown, status = 200): Response =>
        new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json' } });

    beforeEach(() => {
        requests = [];
        bodies = [];
        onGet = undefined;
        onPost = undefined;
        server = document(22, 52, { summary: { id: 'conv-send', cwd: '/repo', messageCount: 52, title: 'from the server' } });
        globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
            const method = init?.method ?? 'GET';
            requests.push(`${method} ${String(input).replace(BASE, '')}`);
            if (method === 'POST') {
                bodies.push(JSON.parse(String(init?.body)));
                return onPost ? onPost() : json(server, 202);
            }
            return onGet ? onGet() : json(server);
        }) as typeof fetch;
    });

    afterEach(() => {
        globalThis.fetch = originalFetch;
    });

    const setup = (options: {
        loaded?: Doc; live?: boolean; summary?: Record<string, unknown>;
    } = {}) => {
        const summary = {
            id: 'conv-send', cwd: '/repo', agentId: 'claude', title: 't', status: 'idle', createdAt: 1, updatedAt: 1, messageCount: 52,
            ...options.summary,
        };
        const painted: Doc[] = [];
        const snapshots: Array<Record<string, unknown>> = [];
        const host = {
            transcriptLastConv: 'loaded' in options ? options.loaded : document(22, 52),
            transcriptLastFingerprint: undefined as string | undefined,
            transcriptOpenSummaryId: 'conv-send',
            transcriptComposerSummary: summary,
            conversations: {
                canResumeThreadIncrementally: () => options.live ?? true,
                findSummaryById: () => summary,
                recordSubmitLatencyMark: () => undefined,
                getSubmitLatencyMarks: () => undefined,
                recordSnapshot: (snapshot: Record<string, unknown>) => snapshots.push(snapshot),
            },
            transcriptHeaderUi: { isPendingNewChatSummary: () => false },
            transcriptLiveUi: {
                seedTranscriptSemanticProgressClock: () => undefined,
                ensureTranscriptConversationRefresh: () => undefined,
                onTranscriptUserMessageSubmitted: () => undefined,
            },
            transcriptMessagesUi: {
                renderTranscriptMessages: (_: unknown, conv: Doc) => {
                    painted.push(conv);
                    host.transcriptLastConv = conv;
                },
            },
            resolveActiveTranscriptChatHost: () => ({}),
            applyTaskStartedToProject: () => undefined,
        };
        const ui = new MobileProjectsTranscriptSubmitUi(host as never);
        Object.assign(ui, { turnSettleNotifier: { maybeRequestPermission: async () => undefined } });
        const send = (content = 'hello', extra: Record<string, unknown> = {}): Promise<boolean> =>
            ui.submitTranscriptViaBackendConversation({ id: 'p' } as never, summary as never, content, { clientMessageId: `client-${ids++}`, ...extra });
        return { host, send, painted, snapshots };
    };

    const contents = (conv: Doc): string[] => conv.messages.map(m => m.content);

    it('posts at once, asking for a tail, when the open transcript is live and current', async () => {
        const { send, painted } = setup();
        await send();
        expect(requests).to.deep.equal([`POST /messages${TAIL}`]);
        expect(contents(painted[0]).slice(-2)).to.deep.equal(['Message #51', 'hello']);
    });

    const untrusted: Array<[string, Parameters<typeof setup>[0]]> = [
        ['the live feed is not following it', { live: false }],
        ['no document is loaded', { loaded: undefined }],
        ['the loaded document is behind the summary', { summary: { messageCount: 60 } }],
        ['the conversation was handed to a computer', { summary: { handoff: { state: 'local' } } }],
        ['only the preview placeholder is loaded', {
            loaded: document(0, 0, { messages: [{ id: 'conv-send:summary-preview', role: 'agent', content: 'p', createdAt: 1 }] }),
            summary: { messageCount: 1 },
        }],
    ];
    for (const [reason, options] of untrusted) {
        it(`reads only the tail first when ${reason}`, async () => {
            const { send } = setup(options);
            await send();
            expect(requests).to.deep.equal([`GET ${TAIL}`, `POST /messages${TAIL}`]);
        });
    }

    it('sends the same message whatever it believes about the turn: the backend decides between queue and a new turn', async () => {
        for (const loaded of [document(22, 52), document(22, 52, { status: 'streaming' })]) {
            await setup({ loaded }).send('same', { clientMessageId: 'same' });
        }
        server = { ...server, status: 'streaming' };
        await setup({ live: false }).send('same', { clientMessageId: 'same' });
        expect(bodies).to.have.length(3);
        expect(bodies[0].deliveryMode).to.equal('queue');
        expect(bodies[1]).to.deep.equal(bodies[0]);
        expect(bodies[2]).to.deep.equal(bodies[0]);
    });

    it('keeps the older history already loaded, drops the optimistic row and records the backend summary', async () => {
        const { host, send, snapshots } = setup({ loaded: document(2, 52) });
        server = document(23, 53, { summary: { id: 'conv-send', messageCount: 53, title: 'from the server' } });
        await send();
        expect(host.transcriptLastConv!.messages.map(m => m.id)).to.deep.equal(Array.from({ length: 51 }, (_, i) => `msg-${i + 2}`));
        expect(host.transcriptLastConv!.oldestLoadedIndex).to.equal(2);
        expect(host.transcriptLastConv).to.not.have.property('summary');
        expect(snapshots.map(s => s.title)).to.deep.equal(['from the server']);
    });

    it('takes a full reply from an older backend', async () => {
        const { host, send, snapshots } = setup();
        server = document(0, 53, { totalMessageCount: undefined, oldestLoadedIndex: undefined, hasOlderMessages: undefined });
        await send();
        expect(host.transcriptLastConv!.messages).to.have.length(53);
        expect(snapshots[0].messageCount).to.equal(53);
    });

    it('takes the optimistic row back when the POST fails', async () => {
        const { host, send } = setup();
        onPost = async () => json({ error: 'nope' }, 400);
        await send().then(() => expect.fail('should reject'), () => undefined);
        expect(requests).to.have.length(1);
        expect(contents(host.transcriptLastConv!).at(-1)).to.equal('Message #51');
    });

    it('does not post when the tail cannot be read', async () => {
        const { send } = setup({ live: false });
        onGet = async () => { throw new TypeError('offline'); };
        await send().then(() => expect.fail('should reject'), () => undefined);
        expect(requests).to.deep.equal([`GET ${TAIL}`]);
    });

    it('ignores a second Enter while the first send is in flight', async () => {
        const { send } = setup();
        expect(await Promise.all([send('one'), send('two')])).to.deep.equal([true, false]);
        expect(requests).to.deep.equal([`POST /messages${TAIL}`]);
    });

    it('keeps the order of queued follow-ups while an earlier one still reads the tail', async () => {
        const { send, host } = setup({ summary: { messageCount: 60 } });
        let answer!: () => void;
        const gate = new Promise<void>(resolve => answer = resolve);
        onGet = async () => { await gate; return json(server); };
        const first = send('one', { deliveryMode: 'queue' });
        await new Promise(resolve => setTimeout(resolve, 0));
        // The transcript catches up meanwhile: the second send must still not overtake the first.
        host.transcriptLastConv = document(22, 60);
        const second = send('two', { deliveryMode: 'queue' });
        await new Promise(resolve => setTimeout(resolve, 0));
        answer();
        await Promise.all([first, second]);
        expect(bodies.map(body => body.content)).to.deep.equal(['one', 'two']);
        expect(requests.filter(request => request.startsWith('GET'))).to.have.length(1);
    });
});
