// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

// What a streaming turn remembers between events (lazily built segments, per message metrics caches, the wire delta
// identity shortcut) must never change an answer. Each is compared here with the same code given nothing to remember:
// a reader that reads on every line, and fresh copies of the messages, which no cache has seen.

import { expect } from 'chai';
import * as fs from 'fs';
import * as path from 'path';
import { buildConversationListMetrics, type QaapAgentConversationListMetricsInput } from './qaap-agent-conversation-list-metrics';
import { applyQaapAgUiEventToReducer, buildAgentMessageFromQaapAgUiReducer, createQaapAgUiTraceReducer, type QaapAgUiEvent } from './qaap-ag-ui-transcript-adapter';
import { computeAgentMessageWireDelta, type QaapAgentMessageWireSnapshot } from './qaap-agent-message-wire-delta';
import { createAgUiCliStreamEmitter } from './qaap-cli-ag-ui-stream';
import { createAgentStreamAccumulator, type QaapAgentStreamAccumulator } from './qaap-cli-transcript-stream';
import { resolveAgentMessageDisplayContent, type QaapTranscriptTraceEventDTO } from './qaap-transcript-trace-model';

type Message = QaapAgentConversationListMetricsInput['messages'][number];

const json = (...records: object[]): string[] => records.map(record => JSON.stringify(record));
const codexItem = (type: string, item: object): object => ({ type, item });
const streamEvent = (event: object): object => ({ type: 'stream_event', event });
const textDelta = (text: string): object => streamEvent({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } });

/** Records in each harness's own format, as in the parser specs. */
const FIXTURES: { readonly [agentId: string]: () => string[] } = {
    codex: () => json(
        { type: 'thread.started', thread_id: 't1' },
        { msg: { type: 'text', content: 'Looking. ' } },
        codexItem('item.started', { id: 'c1', type: 'command_execution', command: 'git status' }),
        codexItem('item.completed', { id: 'c1', type: 'command_execution', command: 'git status', aggregated_output: 'clean' }),
        codexItem('item.completed', { id: 'r1', type: 'reasoning', text: 'Now edit.' }),
        codexItem('item.started', { id: 'm1', type: 'mcp_tool_call', server: 'qaap', tool: 'preview_start', arguments: { port: 3000 } }),
        codexItem('item.completed', { id: 'm1', type: 'mcp_tool_call', server: 'qaap', tool: 'preview_start', error: { message: 'busy' } }),
        codexItem('item.completed', { id: 'f1', type: 'file_change', changes: [{ path: 'a.ts', kind: 'update' }] }),
        codexItem('item.completed', { id: 'a1', type: 'agent_message', text: 'Done. 2 files changed, 3 insertions(+), 1 deletion(-)' }),
        codexItem('item.completed', { id: 'a2', type: 'agent_message', text: 'Anything else?' }),
        { type: 'turn.completed', usage: { input_tokens: 1200, cached_input_tokens: 800, output_tokens: 75 } },
    ),
    pi: () => fs.readFileSync(path.resolve(__dirname, '../../test-resources/qaap-pi-json-stream.jsonl'), 'utf8').split('\n').filter(Boolean),
    opencode: () => json(
        { type: 'text', part: { id: 'p1', type: 'text', text: 'Reading.' } },
        { type: 'tool_use', part: { id: 'o1', type: 'tool', tool: 'bash', state: { status: 'running', input: { command: 'git diff' } } } },
        { type: 'tool_use', part: { id: 'o1', type: 'tool', tool: 'bash', state: { status: 'completed', input: { command: 'git diff' }, output: '+4 -2' } } },
        { type: 'reasoning', part: { type: 'reasoning', text: 'Fine.' } },
        { type: 'step_finish', part: { type: 'step-finish', tokens: { input: 10, output: 5 } } },
        { type: 'error', error: { name: 'UnknownError', data: { message: 'Unexpected server error' } } },
        { type: 'text', part: { id: 'p2', type: 'text', text: 'Recovered.' } },
    ),
    qaiq: () => json(
        streamEvent({ type: 'content_block_start', index: 0, content_block: { type: 'text' } }),
        textDelta('I will run it. '),
        textDelta('I'),
        streamEvent({ type: 'content_block_stop', index: 0 }),
        streamEvent({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'q1', name: 'bash' } }),
        streamEvent({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"command":"git push' } }),
        { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'q1', name: 'bash', input: {} }] } },
        { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'q1', content: '1 insertion(+)' }] } },
        { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'q1', name: 'bash', input: { command: 'git push' } }] } },
        { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'q1', name: 'bash', input: {} }] } },
        { type: 'assistant', message: { content: [{ type: 'text', text: 'Pushed.\n\nAll good.' }] } },
        { type: 'result', result: 'Pushed.\n\nAll good.' },
    ),
};
// Plain text CLIs.
const PLAIN_FIXTURES: { readonly [agentId: string]: string[] } = {
    copilot: ['● Read a.ts', '  └ 3 lines', 'Working on it.', '', '/ Search "git" 3 files found', 'Done. 2 insertions(+)', 'Changes +1 -1'],
    grok: ['Looking.', '', 'I ran git push.', ' 2 files changed, 3 insertions(+), 1 deletion(-)', 'Done.'],
};

/** Every line of a harness's fixture, then the same again as a resumed stream replays it. */
function linesOf(agentId: string): string[] {
    const lines = FIXTURES[agentId]?.() ?? PLAIN_FIXTURES[agentId];
    return [...lines, ...lines.flatMap((line, index) => index % 3 === 0 ? [line, line] : [line])];
}

function reading(reader: QaapAgentStreamAccumulator): object {
    return { segments: reader.getSegments(), text: reader.getDisplayText(), trace: reader.getTraceEvents(), usage: reader.getTurnUsage?.() };
}

const uncached = (messages: QaapAgentConversationListMetricsInput['messages']) =>
    buildConversationListMetrics({ status: 'streaming', messages: JSON.parse(JSON.stringify(messages)) });
const cached = (messages: QaapAgentConversationListMetricsInput['messages']) =>
    buildConversationListMetrics({ status: 'streaming', messages });

describe('qaap agent stream caches', () => {

    for (const agentId of [...Object.keys(FIXTURES), 'antigravity']) {
        it(`${agentId}: fragmented records produce the same transcript and AG-UI events as complete lines`, () => {
            const lines = FIXTURES[agentId === 'antigravity' ? 'qaiq' : agentId]();
            const log = lines.join('\r\n\n') + '\r\n';
            const whole = createAgentStreamAccumulator(agentId)!;
            const fragmented = createAgentStreamAccumulator(agentId)!;
            whole.push(log);
            const emitter = createAgUiCliStreamEmitter(agentId);
            const events: QaapAgUiEvent[] = [];
            for (let offset = 0; offset < log.length; offset += 17) {
                const chunk = log.slice(offset, offset + 17);
                fragmented.push(chunk);
                events.push(...(emitter?.push(chunk) ?? []));
            }
            expect(reading(fragmented)).to.deep.equal(reading(whole));
            expect(events).to.deep.equal(createAgUiCliStreamEmitter(agentId)?.push(log) ?? []);
        });
    }

    it('Codex keeps the last snapshot and emits nothing until the interrupted line ends', () => {
        const reader = createAgentStreamAccumulator('codex')!;
        const emitter = createAgUiCliStreamEmitter('codex')!;
        const [first, second] = json({ msg: { type: 'text', content: 'Hola ' } }, { msg: { type: 'text', content: '世界🌍' } });
        const split = second.indexOf('🌍') + 1;
        const start = first + '\n\n' + second.slice(0, split);
        const segments = reader.push(start);
        expect(emitter.push(start)).to.deep.equal(createAgUiCliStreamEmitter('codex')!.push(first + '\n'));
        for (const chunk of ['', second.slice(split), '\r']) {
            expect(reader.push(chunk)).to.equal(segments);
            expect(reader.getDisplayText()).to.equal('Hola');
            expect(emitter.push(chunk)).to.deep.equal([]);
        }
        reader.push('\n');
        expect(reader.getDisplayText()).to.equal('Hola 世界🌍');
        expect(emitter.push('\n')).to.deep.equal([{ type: 'TEXT_MESSAGE_CONTENT', messageId: 'text-1', delta: '世界🌍' }]);
    });

    for (const agentId of [...Object.keys(FIXTURES), ...Object.keys(PLAIN_FIXTURES)]) {
        it(`${agentId}: reading now and then gives what reading on every line gives`, () => {
            const eager = createAgentStreamAccumulator(agentId)!;
            const lazy = createAgentStreamAccumulator(agentId)!;
            linesOf(agentId).forEach((line, index) => {
                eager.push(`${line}\n`);
                const state = reading(eager);
                if (lazy.ingest) {
                    lazy.ingest(`${line}\n`);
                } else {
                    lazy.push(`${line}\n`);
                }
                if (index % 4 === 3) {
                    expect(reading(lazy), line).to.deep.equal(state);
                }
            });
            expect(reading(lazy)).to.deep.equal(reading(eager));
        });

        it(`${agentId}: remembered metrics and wire deltas match the ones taken from nothing`, () => {
            const reader = createAgentStreamAccumulator(agentId)!;
            const history: Message[] = [{ role: 'user', content: 'go', createdAt: 1 }];
            let previous: Message | undefined;
            for (const line of linesOf(agentId)) {
                reader.push(`${line}\n`);
                // New message and, for these readers, new trace events on every line.
                const traceEvents = reader.getTraceEvents() as QaapTranscriptTraceEventDTO[];
                const live: Message = { role: 'agent', content: reader.getDisplayText(), createdAt: 2, traceEvents };
                expect(cached([...history, live]), line).to.deep.equal(uncached([...history, live]));
                if (previous) {
                    const snapshot = (message: Message) => ({ id: 'a', ...message }) as QaapAgentMessageWireSnapshot;
                    const delta = (from: Message) => computeAgentMessageWireDelta(snapshot(from), snapshot(live), agentId);
                    expect(delta(previous), line).to.deep.equal(delta(JSON.parse(JSON.stringify(previous))));
                }
                previous = live;
            }
        });
    }

    it('metrics follow events edited in place, removed, retried, reordered or sharing an id', () => {
        let seed = 7;
        const random = (n: number): number => {
            seed = (seed * 48271) % 2147483647;
            return seed % n;
        };
        const texts = ['{"command":"git push"}', '{"command":"ls"}', '{"file_path":"a.ts"}', ' 3 insertions(+), 1 deletion(-)', 'git commit', 'Error: no', ''];
        const event = (): { [field: string]: string } => {
            const id = `${random(2) ? 'x' : 'qaap-notice-x'}${random(4)}`;
            switch (random(4)) {
                case 0: return { type: 'assistant_text', id, content: texts[random(texts.length)], status: 'streaming' };
                case 1: return { type: 'thought', id, content: texts[random(texts.length)], status: 'running' };
                case 2: return { type: 'error', id, message: texts[random(texts.length)] };
                default: return { type: 'tool_call', id, name: 'Bash', args: texts[random(3)], status: 'running' };
            }
        };
        // Loosely typed: the events are edited field by field, as the store's own in place updates do.
        type Edited = { role: 'user' | 'agent'; content: string; createdAt: number; traceEvents?: { [field: string]: string }[] };
        let messages: Edited[] = [{ role: 'user', content: 'go', createdAt: 0 }];
        const input = () => messages as unknown as QaapAgentConversationListMetricsInput['messages'];
        for (let step = 0; step < 600; step++) {
            const message = messages[random(messages.length)];
            const events = message.traceEvents ?? [];
            const target = events[random(events.length || 1)];
            switch (random(9)) {
                case 0: messages.push({ role: 'agent', content: '', createdAt: step, traceEvents: [event()] }); break;
                case 1: messages.push({ role: 'user', content: texts[random(texts.length)], createdAt: step }); break;
                case 2: messages = messages.slice(0, 1 + random(messages.length)); break;
                case 3: message.traceEvents = [event(), event()]; break;
                case 4: events.push(event()); message.traceEvents = events; break;
                case 5: events.splice(random(events.length || 1), 1); break;
                case 6: events.reverse(); break;
                case 7:
                    if (target) {
                        target[target.type === 'error' ? 'message' : target.type === 'tool_call' ? 'result' : 'content'] = texts[random(texts.length)];
                        target.status = 'completed';
                    }
                    break;
                default: if (messages.length > 1) { messages.splice(random(messages.length), 1); }
            }
            if (messages.length === 0) {
                messages = [{ role: 'user', content: 'go', createdAt: step }];
            }
            expect(cached(input()), `step ${step}`).to.deep.equal(uncached(input()));
        }
    });

    it('the reply text and tool arguments an AG-UI turn carries along match the whole trace', () => {
        let seed = 11;
        const random = (n: number): number => {
            seed = (seed * 48271) % 2147483647;
            return seed % n;
        };
        const texts = ['Hello', ' ', '\n\n', 'the end.', '', ' git push', '{"command":"ls"}'];
        const text = (): string => texts[random(texts.length)];
        let state = createQaapAgUiTraceReducer('a');
        // The arguments of each tool, by the same rule the reducer follows but in one plain record.
        const args: { [id: string]: string } = {};
        for (let step = 0; step < 1500; step++) {
            // Few ids for the texts, so that events share one; many tools, so that their arguments move out of the recent ones.
            const messageId = `m${random(40)}`;
            const toolCallId = `t${random(200)}`;
            const events: QaapAgUiEvent[] = [
                { type: 'TEXT_MESSAGE_START', messageId },
                { type: 'TEXT_MESSAGE_CONTENT', messageId, delta: text() },
                { type: 'TEXT_MESSAGE_CONTENT', messageId, delta: text() },
                { type: 'TEXT_MESSAGE_END', messageId },
                { type: 'TOOL_CALL_START', toolCallId, toolCallName: 'Bash' },
                { type: 'TOOL_CALL_ARGS', toolCallId, delta: text() },
                { type: 'TOOL_CALL_RESULT', toolCallId, result: text() },
                { type: 'REASONING_START', messageId: `r${step}` },
                { type: 'RUN_ERROR', message: text() },
            ];
            // Rarely, the agent replaces the whole trace.
            const event: QaapAgUiEvent = random(300) === 0
                ? {
                    type: 'ACTIVITY_SNAPSHOT', messageId: 'trace', activityType: 'qaap-agent-trace',
                    content: {
                        events: [
                            { type: 'assistant_text', id: 'm1', content: text(), status: 'streaming' },
                            { type: 'tool_call', id: 't1', name: 'Bash', args: '', status: 'running' },
                        ],
                    },
                }
                : events[random(events.length)];
            state = applyQaapAgUiEventToReducer(state, event);
            const message = buildAgentMessageFromQaapAgUiReducer(state, 1);
            expect(message.content, `step ${step}`).to.equal(resolveAgentMessageDisplayContent({ ...message, content: '' }));
            if (event.type === 'TOOL_CALL_START') {
                args[toolCallId] = '';
            } else if (event.type === 'TOOL_CALL_ARGS' && event.delta) {
                args[toolCallId] = `${args[toolCallId] ?? ''}${event.delta}`;
                const tool = state.traceEvents.find(candidate => candidate.type === 'tool_call' && candidate.id === toolCallId);
                expect(tool?.type === 'tool_call' ? tool.args : args[toolCallId], `step ${step}`).to.equal(args[toolCallId]);
            }
        }
    });
});
