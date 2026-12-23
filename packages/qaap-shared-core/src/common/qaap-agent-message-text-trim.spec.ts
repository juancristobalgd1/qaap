// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    getConversation,
    getConversationTraceEvent,
    mergeConversationTailWithLoadedOlder,
    updateConversation,
    type QaapAgentConversationDTO,
    type QaapAgentMessageDTO,
} from './qaap-agent-conversation-client';
import {
    conversationHasTrimmedText,
    QAAP_TRIM_MIN_CHARS,
    trimAgentMessageText,
    trimConversationMessagesText,
} from './qaap-agent-message-text-trim';
import { parseDiffStatsFromText } from './qaap-agent-conversation-list-metrics';
import { fingerprintQaapTraceEvents, type QaapTranscriptTraceEventDTO } from './qaap-transcript-trace-model';

type ToolEvent = Extract<QaapTranscriptTraceEventDTO, { type: 'tool_call' }>;

const LONG = Array.from({ length: 400 }, (_, index) => `line ${index} of a long log`).join('\n');

function tool(result: string, extra: Partial<ToolEvent> = {}): ToolEvent {
    return { type: 'tool_call', id: 'tool-1', name: 'Bash', args: '{"command":"npm run build"}', status: 'completed', result, ...extra };
}

function agentMessage(traceEvents: QaapTranscriptTraceEventDTO[], extra: Partial<QaapAgentMessageDTO> = {}): QaapAgentMessageDTO {
    return { id: 'g1', role: 'agent', content: 'Done.', createdAt: 1, traceEvents, ...extra };
}

function conversation(messages: QaapAgentMessageDTO[], extra: Partial<QaapAgentConversationDTO> = {}): QaapAgentConversationDTO {
    return { id: 'c1', cwd: '/w', agentId: 'claude', title: 'T', status: 'idle', createdAt: 1, updatedAt: 2, messages, ...extra };
}

const eventsOf = (message: QaapAgentMessageDTO): readonly QaapTranscriptTraceEventDTO[] => message.traceEvents ?? [];

describe('trimAgentMessageText', () => {

    it('sends the start and end of a long tool result with where the rest is, and leaves the stored message alone', () => {
        const message = agentMessage([tool(LONG)]);
        const event = eventsOf(trimAgentMessageText('c1', message))[0] as ToolEvent;
        expect(event.result!.length).to.be.lessThan(QAAP_TRIM_MIN_CHARS);
        expect(event.result!.startsWith(LONG.slice(0, 600))).to.equal(true);
        expect(event.result!.endsWith(LONG.slice(-200))).to.equal(true);
        expect(event.trimmed).to.deep.equal({ conversationId: 'c1', messageId: 'g1', eventId: 'tool-1', length: LONG.length });
        expect((eventsOf(message)[0] as ToolEvent).result).to.equal(LONG);
        expect((eventsOf(message)[0] as ToolEvent).trimmed).to.equal(undefined);
    });

    it('trims the reasoning of a turn with tool calls, and shows it whole in a turn without them', () => {
        const thought: QaapTranscriptTraceEventDTO = { type: 'thought', id: 'th-1', content: LONG, status: 'completed' };
        const withTools = eventsOf(trimAgentMessageText('c1', agentMessage([thought, tool('ok')])))[0];
        expect(withTools.type === 'thought' && withTools.content.length).to.be.lessThan(400);
        expect(withTools.type === 'thought' && withTools.trimmed?.length).to.equal(LONG.length);
        const alone = agentMessage([thought]);
        expect(trimAgentMessageText('c1', alone)).to.equal(alone);
    });

    it('sends running turns, failed turns and short texts whole', () => {
        for (const message of [
            agentMessage([tool(LONG)], { runActive: true }),
            agentMessage([tool(LONG), tool('', { id: 'tool-2', status: 'running', result: undefined })]),
            agentMessage([tool(LONG)], { error: 'The agent stopped.' }),
            agentMessage([tool('short')]),
        ]) {
            expect(trimAgentMessageText('c1', message)).to.equal(message);
        }
    });

    it('sends whole the results the client parses', () => {
        for (const name of ['Edit', 'Write', 'apply_patch', 'Task', 'WebSearch', 'TodoWrite', 'AskUserQuestion',
            'mcp__qaaq_0123456789abcdef__qaaq_task_wait', 'mcp__qaaq__preview_start', 'mcp__qaaq-1__device_screenshot']) {
            const message = agentMessage([tool(LONG, { name })]);
            expect(trimAgentMessageText('c1', message), name).to.equal(message);
        }
        for (const name of ['Bash', 'Read', 'Grep', 'WebFetch', 'mcp__docs__search']) {
            expect(trimAgentMessageText('c1', agentMessage([tool(LONG, { name })])), name).to.satisfy((next: QaapAgentMessageDTO) =>
                (eventsOf(next)[0] as ToolEvent).trimmed !== undefined);
        }
    });

    it('sends a result whole when cutting it would change what the client derives from it', () => {
        const middle = (text: string): string => `${LONG}\n${text}\n${LONG}`;
        for (const result of [
            middle(' 3 files changed, 12 insertions(+), 4 deletions(-)'),
            middle('Error: command failed'),
            middle('fatal: not a git repository'),
            middle('Local: http://localhost:5173/'),
        ]) {
            const message = agentMessage([tool(result)]);
            expect(trimAgentMessageText('c1', message), result.slice(LONG.length, LONG.length + 40)).to.equal(message);
        }
    });

    it('keeps an event whole when its id is repeated, because the rest could not be found', () => {
        const message = agentMessage([tool(LONG), tool(LONG)]);
        expect(eventsOf(trimAgentMessageText('c1', message)).every(event => event.type === 'tool_call' && !event.trimmed)).to.equal(true);
    });

    it('never cuts through a surrogate pair', () => {
        const event = eventsOf(trimAgentMessageText('c1', agentMessage([tool('🙂'.repeat(2000))])))[0] as ToolEvent;
        expect(event.trimmed).to.not.equal(undefined);
        expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(event.result!)).to.equal(false);
        const shifted = eventsOf(trimAgentMessageText('c1', agentMessage([tool(`a${'🙂'.repeat(2000)}`)])))[0] as ToolEvent;
        expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(shifted.result!)).to.equal(false);
    });

    it('sends the newest answer of a streaming conversation whole', () => {
        const messages = [agentMessage([tool(LONG)]), agentMessage([tool(LONG)], { id: 'g2' })];
        const next = trimConversationMessagesText('c1', messages, { streaming: true });
        expect(next[0]).to.not.equal(messages[0]);
        expect(next[1]).to.equal(messages[1]);
        expect(trimConversationMessagesText('c1', messages, { streaming: false })[1]).to.not.equal(messages[1]);
    });
});

describe('trimmed and whole documents of the same conversation', () => {
    const whole = conversation([agentMessage([tool(LONG)])]);
    const trimmed = conversation([trimAgentMessageText('c1', whole.messages[0])]);

    it('have the same fingerprint, so a refresh does not repaint', () => {
        expect(conversationHasTrimmedText(trimmed)).to.equal(true);
        expect(fingerprintQaapTraceEvents(trimmed.messages[0].traceEvents)).to.equal(fingerprintQaapTraceEvents(whole.messages[0].traceEvents));
    });

    it('a refresh keeps the full text of a turn that was watched live', () => {
        const merged = mergeConversationTailWithLoadedOlder(whole, { ...trimmed, updatedAt: 3 });
        expect(merged.updatedAt).to.equal(3);
        expect(merged.messages[0].traceEvents).to.equal(whole.messages[0].traceEvents);
    });

    it('a refresh takes the fetched text when the turn changed meanwhile', () => {
        const older = conversation([agentMessage([tool(`${LONG}!`)])]);
        expect(mergeConversationTailWithLoadedOlder(older, trimmed).messages[0]).to.equal(trimmed.messages[0]);
    });
});

describe('requests for trimmed documents', () => {
    const originalFetch = globalThis.fetch;
    let requests: Array<{ url: string; method: string }>;

    beforeEach(() => {
        requests = [];
        globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
            requests.push({ url: String(url), method: init?.method ?? 'GET' });
            return { ok: true, json: async () => conversation([]) } as unknown as Response;
        }) as unknown as typeof fetch;
    });

    afterEach(() => {
        globalThis.fetch = originalFetch;
    });

    it('asks for the trim only when told to, and never shares a whole request with a trimmed one', async () => {
        await Promise.all([
            getConversation('trim-a', { limit: 30, compact: true }),
            getConversation('trim-a', { limit: 30, compact: true, trimText: true }),
        ]);
        expect(requests.map(request => request.url.split('?')[1])).to.deep.equal(['limit=30&compact=1', 'limit=30&compact=1&trim=1']);
    });

    it('reads one event by conversation, message and event id', async () => {
        await getConversationTraceEvent({ conversationId: 'c 1', messageId: 'g/1', eventId: 'tool#1' });
        expect(requests[0].url).to.equal('/qaap/api/agent-conversations/c%201/messages/g%2F1/events/tool%231');
    });

    it('a change can ask for the same page back', async () => {
        await updateConversation('trim-b', { title: 'x' });
        await updateConversation('trim-b', { title: 'x' }, { limit: 30, compact: true, trimText: true });
        expect(requests).to.deep.equal([
            { url: '/qaap/api/agent-conversations/trim-b', method: 'PATCH' },
            { url: '/qaap/api/agent-conversations/trim-b?limit=30&compact=1&trim=1', method: 'PATCH' },
        ]);
    });
});

describe('parseDiffStatsFromText', () => {
    it('still reads every summary form after the quick scan', () => {
        expect(parseDiffStatsFromText('2 files changed, 12 insertions(+), 4\n deletions(-)')).to.deep.equal({ added: 12, removed: 4 });
        expect(parseDiffStatsFromText('src/a.ts +\n10 −\n 3')).to.deep.equal({ added: 10, removed: 3 });
        expect(parseDiffStatsFromText('1 insertion')).to.deep.equal({ added: 1, removed: 0 });
        expect(parseDiffStatsFromText(LONG)).to.equal(undefined);
    });
});
