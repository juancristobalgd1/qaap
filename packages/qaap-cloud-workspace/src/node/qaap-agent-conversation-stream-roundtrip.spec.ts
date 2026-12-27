// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { QaapAgentConversationDTO, QaapAgentMessageDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { expandAgentMessageForWire, expandAgentMessageWireDelta } from '@theia/qaap-shared-core/lib/common/qaap-agent-message-wire-compress';
import type { QaapAgentMessageWireSnapshot } from '@theia/qaap-shared-core/lib/common/qaap-agent-message-wire-delta';
import { QaapLiveFeedCursor, type QaapLiveFeedFrame } from '@theia/qaap-shared-core/lib/common/qaap-live-feed-cursor';
import { QaapThreadStore } from '@theia/qaap-shared-core/lib/common/qaap-thread-store';
import type { QaapAgentConversationEvent, QaapAgentMessage } from '../common/qaap-agent-conversation';
import { QaapAgentConversationSseBatcher } from '../common/qaap-agent-conversation-sse-batcher';
import { fireAgentMessageWireUpdate } from './qaap-agent-conversation-store-helpers';
import { QaapConversationEventLog } from './qaap-conversation-event-log';
import { QaapConversationLiveSession } from './qaap-conversation-live-session';

/** Random live turns sent through the real batcher, event log, live session, cursor and client reducer. */

const ID = 'conv-1';
const CWD = '/w/alice';

type Random = (bound: number) => number;
/** How the agent streams: trace events, legacy segments, or plain text content. */
type Mode = 'trace' | 'segments' | 'content';

function seeded(seed: number): Random {
    let state = seed;
    return bound => {
        state = (Math.imul(state, 1664525) + 1013904223) | 0;
        return (state >>> 8) % bound;
    };
}

interface Trace { type: string; id: string; status: string; content?: string; name?: string; args?: string; result?: string }
interface Segment { type: string; content?: string; toolUseId?: string; name?: string; args?: string; result?: string; finished?: boolean }
interface ServerMessage { id: string; role: 'agent'; content: string; createdAt: number; traceEvents?: Trace[]; segments?: Segment[] }

/** One provider event: mostly small appends, sometimes a chunk big enough to travel compressed. */
function mutate(message: ServerMessage, mode: Mode, random: Random): void {
    const chunk = random(25) === 0 ? 'x'.repeat(4200 + random(100)) : `w${random(1000)} `;
    if (mode === 'content') {
        message.content += chunk;
        return;
    }
    if (mode === 'trace') {
        const events = message.traceEvents ??= [];
        const open = events[events.length - 1];
        const kind = random(12);
        if (!open || kind === 0) {
            events.push({ type: 'assistant_text', id: `e${events.length}`, status: 'streaming', content: chunk });
        } else if (kind === 1) {
            events.push({ type: 'thought', id: `e${events.length}`, status: 'running', content: chunk });
        } else if (kind === 2) {
            events.push({ type: 'tool_call', id: `e${events.length}`, status: 'running', name: 'Bash', args: chunk });
        } else if (open.type === 'tool_call') {
            if (kind < 5) {
                open.args = (open.args ?? '') + chunk;
            } else if (kind < 9) {
                open.result = (open.result ?? '') + chunk;
            } else {
                open.status = 'completed';
            }
        } else if (kind < 10) {
            open.content = (open.content ?? '') + chunk;
        } else {
            open.status = 'completed';
        }
        return;
    }
    const segments = message.segments ??= [];
    const open = segments[segments.length - 1];
    const kind = random(10);
    if (!open || kind === 0) {
        segments.push({ type: 'text', content: chunk });
    } else if (kind === 1) {
        segments.push({ type: 'tool', toolUseId: `t${segments.length}`, name: 'Bash', args: chunk, finished: false });
    } else if (open.type === 'tool') {
        if (kind < 4) {
            open.args = (open.args ?? '') + chunk;
        } else if (kind < 8) {
            open.result = (open.result ?? '') + chunk;
        } else {
            open.finished = true;
        }
    } else {
        open.content = (open.content ?? '') + chunk;
    }
}

function emptyDocument(messages: QaapAgentMessageDTO[] = []): QaapAgentConversationDTO {
    return { id: ID, cwd: CWD, agentId: 'claude', title: 't', status: 'streaming', createdAt: 1, updatedAt: 1, messages };
}

/** A client: the live cursor feeding the thread store, frames expanded and applied in arrival order. */
class Client {
    readonly store = new QaapThreadStore();
    readonly cursor: QaapLiveFeedCursor;
    refetches = 0;
    session: QaapConversationLiveSession | undefined;
    protected tail: Promise<void> = Promise.resolve();
    protected ops: Array<() => void> = [];

    constructor(protected readonly log: QaapConversationEventLog, protected readonly flush: () => void, serverDocument: () => QaapAgentConversationDTO) {
        this.cursor = new QaapLiveFeedCursor({
            // Delivered later, as over a socket: the server never answers inside `send`.
            send: op => {
                const session = this.session;
                if (session) {
                    this.ops.push(() => session.handle(op as never));
                }
                return !!session;
            },
            applyResync: () => { },
            applyFrame: frame => this.apply(frame),
            fetchThread: async () => {
                this.refetches++;
                this.flush();
                const { seq, epoch } = log;
                const document = { ...serverDocument(), seq, epoch };
                this.then(async () => this.store.setDocument(document));
                this.cursor.noteDocument(ID, epoch, seq);
            },
        });
    }

    connect(): void {
        const session: QaapConversationLiveSession = new QaapConversationLiveSession({
            log: this.log,
            isOwned: () => true,
            flush: this.flush,
            buildGroups: () => [],
            send: frame => {
                if (this.session === session) {
                    this.cursor.handleFrame(JSON.parse(frame));
                }
            },
        });
        this.session = session;
        this.ops = [];
        this.cursor.onSocketOpen();
        this.deliver();
    }

    deliver(): void {
        for (let op = this.ops.shift(); op; op = this.ops.shift()) {
            op();
        }
    }

    settled(): Promise<void> {
        return this.tail;
    }

    protected then(step: () => Promise<unknown>): void {
        this.tail = this.tail.then(step).then(() => undefined);
    }

    protected apply(frame: QaapLiveFeedFrame): void {
        const event = frame as unknown as QaapAgentConversationEvent & { seq?: number; prevSeq?: number };
        if (event.type === 'message') {
            this.then(async () => this.store.appendLiveMessage(ID, await expandAgentMessageForWire(event.message), event.seq, event.prevSeq));
        } else if (event.type === 'message_delta') {
            this.then(async () => this.store.applyWireDelta(ID, event.messageId, await expandAgentMessageWireDelta(event.delta), event.seq, event.prevSeq));
        }
    }
}

async function run(seed: number, options: { connectionDrops: boolean; maxEvents?: number }): Promise<void> {
    const random = seeded(seed);
    const mode = (['trace', 'trace', 'segments', 'content'] as const)[random(4)];
    const server: ServerMessage = { id: 'a1', role: 'agent', content: '', createdAt: 2 };
    const serverDocument = (): QaapAgentConversationDTO => emptyDocument(
        server.traceEvents || server.segments || server.content ? [structuredClone(server) as unknown as QaapAgentMessageDTO] : []);

    const log = new QaapConversationEventLog({ maxEvents: options.maxEvents });
    let client: Client;
    const batcher = new QaapAgentConversationSseBatcher(event => {
        const entry = log.append(structuredClone(event));
        client.session?.onEntry(entry);
    }, 1_000_000);
    client = new Client(log, () => batcher.flush(), serverDocument);
    const unbatched = new QaapThreadStore();
    unbatched.setDocument(emptyDocument());
    let unbatchedTail: Promise<unknown> = Promise.resolve();

    client.connect();
    client.cursor.focus(ID);
    client.deliver();
    const lastWireMessageById = new Map<string, QaapAgentMessageWireSnapshot>();
    const steps = 20 + random(120);
    for (let step = 0; step < steps; step++) {
        mutate(server, mode, random);
        fireAgentMessageWireUpdate(ID, CWD, mode === 'content' ? 'other' : 'claude', structuredClone(server) as unknown as QaapAgentMessage, undefined, {
            lastWireMessageById,
            stageWireMetricsBaseline: () => { },
            fire: event => {
                if (event.type === 'message') {
                    unbatchedTail = unbatchedTail.then(async () => unbatched.appendLiveMessage(ID, await expandAgentMessageForWire(event.message)));
                } else if (event.type === 'message_delta') {
                    unbatchedTail = unbatchedTail.then(async () => unbatched.applyWireDelta(ID, event.messageId, await expandAgentMessageWireDelta(event.delta)));
                }
                batcher.enqueue(event);
            },
        });
        if (random(4) === 0) {
            batcher.flush();
        }
        client.deliver();
        if (options.connectionDrops && random(15) === 0) {
            if (client.session) {
                client.session = undefined;
            } else {
                client.connect();
            }
        }
    }
    if (!client.session) {
        client.connect();
    }
    batcher.flush();
    client.deliver();
    await client.settled();
    await unbatchedTail;

    // The wire reads an absent tool result back as '' (with or without batching): the same thing on screen.
    const texts = (document: QaapAgentConversationDTO | undefined): unknown => JSON.parse(JSON.stringify(document?.messages.map(message => ({
        content: message.content, traceEvents: message.traceEvents, segments: message.segments,
    })) ?? [], (key, value) => key === 'result' && value === '' ? undefined : value));
    const where = `seed ${seed} (${mode})`;
    expect(texts(client.store.getDocument(ID)), where).to.deep.equal(texts(unbatched.getDocument(ID)));
    expect(texts(client.store.getDocument(ID)), where).to.deep.equal(texts(serverDocument()));
    if (!options.maxEvents) {
        expect(client.refetches, `${where}: only the initial load reads the document`).to.equal(1);
        expect(client.store.getDocument(ID)!.seq, `${where}: the cached document says how current it is`).to.equal(log.seq);
    }
    batcher.dispose();
}

describe('live stream round trip through the SSE batcher', function (): void {
    this.timeout(60_000);

    it('builds the same document as without batching, without rereading it', async () => {
        for (let seed = 1; seed <= 150; seed++) {
            await run(seed, { connectionDrops: false });
        }
    });

    it('does so across lost connections and their replays', async () => {
        for (let seed = 1000; seed < 1150; seed++) {
            await run(seed, { connectionDrops: true });
        }
    });

    it('converges with the server when the replay window is too short and it must reread', async () => {
        for (let seed = 2000; seed < 2060; seed++) {
            await run(seed, { connectionDrops: true, maxEvents: 4 });
        }
    });
});
