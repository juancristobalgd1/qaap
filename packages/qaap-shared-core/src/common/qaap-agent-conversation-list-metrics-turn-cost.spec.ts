// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { buildConversationListMetrics, MetricsSegmentIndex, type QaapAgentConversationListMetricsInput } from './qaap-agent-conversation-list-metrics';
import { applyQaapAgUiEventToReducer, buildAgentMessageFromQaapAgUiReducer, createQaapAgUiTraceReducer, type QaapAgUiEvent } from './qaap-ag-ui-transcript-adapter';
import type { QaapTranscriptTraceEventDTO } from './qaap-transcript-trace-model';

type Message = QaapAgentConversationListMetricsInput['messages'][number];
type ToolEvent = Extract<QaapTranscriptTraceEventDTO, { type: 'tool_call' }>;

/** Marks the texts whose scans are counted. */
const MARK = 'qaap-scan-marker';

function toolEvent(id: string, result: string | undefined, status: ToolEvent['status'] = 'completed'): ToolEvent {
    return { type: 'tool_call', id, name: 'Bash', args: `{"command":"echo ${MARK} ${id}"}`, status, ...(result === undefined ? {} : { result }) };
}

/** Runs `action` and returns how many regular expression tests looked at a marked text. */
function countScans(action: () => void): number {
    const original = RegExp.prototype.test;
    let scans = 0;
    RegExp.prototype.test = function (this: RegExp, text: string): boolean {
        if (String(text).includes(MARK)) {
            scans++;
        }
        return original.call(this, text);
    };
    try {
        action();
    } finally {
        RegExp.prototype.test = original;
    }
    return scans;
}

/** Runs `action` and returns how many texts were trimmed: every place that reads the text of an event trims it. */
function countTrims(action: () => void): number {
    const original = String.prototype.trim;
    let trims = 0;
    String.prototype.trim = function (this: string): string {
        trims++;
        return original.call(this);
    };
    try {
        action();
    } finally {
        String.prototype.trim = original;
    }
    return trims;
}

function history(): Message[] {
    const messages: Message[] = [];
    for (let turn = 0; turn < 5; turn++) {
        messages.push({ role: 'user', content: 'go', createdAt: turn });
        messages.push({
            role: 'agent', content: `${MARK} answer ${turn}`, createdAt: turn,
            traceEvents: [0, 1, 2].map(i => toolEvent(`h${turn}-${i}`, `${MARK} output`)),
        });
    }
    return messages;
}

describe('qaap-agent-conversation-list-metrics turn cost', () => {

    it('does not rescan messages that did not change while a turn streams', () => {
        const settled = history();
        const live: QaapTranscriptTraceEventDTO[] = [toolEvent('live-0', `${MARK} first`)];
        const user: Message = { role: 'user', content: 'again', createdAt: 9 };
        const build = (): void => {
            // Like the store: a new array and a new live message on every event, every other object the same.
            buildConversationListMetrics({
                status: 'streaming',
                messages: [...settled, user, { role: 'agent', content: '', createdAt: 10, traceEvents: [...live] }],
            });
        };
        expect(countScans(build)).to.be.greaterThan(0);
        expect(countScans(build)).to.equal(0);
        live.push(toolEvent('live-1', `${MARK} second`));
        const onlyTheNewOne = countScans(build);
        live.push(toolEvent('live-2', `${MARK} third`));
        expect(countScans(build)).to.equal(onlyTheNewOne);
    });

    it('does not rescan trace events that are recreated with the same content', () => {
        // Some agents rebuild their whole trace on every line: new event objects, same content.
        const settled = history();
        const user: Message = { role: 'user', content: 'again', createdAt: 9 };
        const build = (count: number): number => countScans(() => {
            buildConversationListMetrics({
                status: 'streaming',
                messages: [...settled, user, {
                    role: 'agent', content: `${MARK} live`, createdAt: 10,
                    traceEvents: Array.from({ length: count }, (_, i) => toolEvent(`live-${i}`, `${MARK} output ${i}`)),
                }],
            });
        });
        build(10);
        expect(build(10)).to.equal(0);
        const oneMore = build(11);
        expect(build(12)).to.equal(oneMore);
    });

    it('notices a live tool filled or changed in place', () => {
        const event: { -readonly [K in keyof ToolEvent]: ToolEvent[K] } = toolEvent('live', undefined, 'running');
        const messages: Message[] = [{ role: 'user', content: 'go', createdAt: 1 }, { role: 'agent', content: '', createdAt: 2, traceEvents: [event] }];
        const build = () => buildConversationListMetrics({ status: 'streaming', messages });
        expect(build()).to.include({ turnProgressCurrent: 1, turnProgressTotal: 1 });
        expect(build().linesAdded).to.equal(undefined);
        expect(build().activityLabel).to.contain('live');
        event.args = '{"command":"git push origin main"}';
        expect(build()).to.include({ lastGitActionKind: 'push', hasGitOperation: true });
        expect(build().activityLabel).to.contain('git push');
        event.result = ' 2 files changed, 8 insertions(+), 3 deletions(-)';
        event.status = 'completed';
        expect(build()).to.include({ linesAdded: 8, linesRemoved: 3 });
        event.result = ' 1 file changed, 1 insertion(+), 1 deletion(-)';
        expect(build()).to.include({ linesAdded: 1, linesRemoved: 1 });
    });

    it('notices a segment filled in place and growing text', () => {
        const tool = { type: 'tool' as const, toolUseId: 't', name: 'Bash', args: '{}', finished: false, result: undefined as string | undefined };
        const agent = { role: 'agent' as const, content: 'Working', createdAt: 2, segments: [tool] };
        const build = () => buildConversationListMetrics({ status: 'streaming', messages: [{ role: 'user', content: 'go', createdAt: 1 }, agent] });
        expect(build().hasGitOperation).to.equal(undefined);
        agent.content = 'Working, now git status';
        expect(build().hasGitOperation).to.equal(true);
        tool.result = '3 insertions(+)';
        expect(build()).to.include({ linesAdded: 3, linesRemoved: 0 });
    });

    const liveTurn = (messages: Message[], traceEvents: QaapTranscriptTraceEventDTO[]) => (): void => {
        buildConversationListMetrics({ status: 'streaming', messages: [...messages, { role: 'agent', content: '', createdAt: 10, traceEvents }] });
    };

    it('keeps both of two events that share an id', () => {
        const build = liveTurn([{ role: 'user', content: 'go', createdAt: 1 }], [toolEvent('same', `${MARK} one`), toolEvent('same', `${MARK} two`)]);
        countScans(build);
        expect(countScans(build)).to.equal(0);
    });

    it('lets go of the events a shorter trace no longer has', () => {
        const user: Message = { role: 'user', content: 'go', createdAt: 1 };
        const events = [0, 1, 2].map(i => toolEvent(`gone-${i}`, `${MARK} output ${i}`));
        countScans(liveTurn([user], events));
        countScans(liveTurn([user], events.slice(0, 1)));
        // Nothing of the two dropped events was held on to, so they are read again.
        expect(countScans(liveTurn([user], events))).to.be.greaterThan(0);
    });

    it('does not let the first message of a conversation share what is remembered of the second', () => {
        const first: Message = { role: 'agent', content: '', createdAt: 1, traceEvents: [toolEvent('first', `${MARK} one`)] };
        const build = liveTurn([first], [toolEvent('second', `${MARK} two`)]);
        countScans(build);
        expect(countScans(build)).to.equal(0);
    });

    it('one more event of a long turn costs the same as one of a short turn', () => {
        const user: Message = { role: 'user', content: 'go', createdAt: 1 };
        const oneMoreEventAfter = (steps: number): number => {
            let state = createQaapAgUiTraceReducer('a');
            const apply = (event: QaapAgUiEvent): void => {
                state = applyQaapAgUiEventToReducer(state, event);
                const live = buildAgentMessageFromQaapAgUiReducer(state, 2);
                buildConversationListMetrics({ status: 'streaming', messages: [user, live as Message] });
            };
            for (let step = 0; step < steps; step++) {
                apply({ type: 'TEXT_MESSAGE_START', messageId: `m${step}` });
                apply({ type: 'TEXT_MESSAGE_CONTENT', messageId: `m${step}`, delta: `Step ${step}` });
                apply({ type: 'TOOL_CALL_START', toolCallId: `t${step}`, toolCallName: 'Bash' });
                apply({ type: 'TOOL_CALL_ARGS', toolCallId: `t${step}`, delta: '{"command":"ls"}' });
                apply({ type: 'TOOL_CALL_RESULT', toolCallId: `t${step}`, result: 'a.ts' });
            }
            return countTrims(() => {
                apply({ type: 'TEXT_MESSAGE_START', messageId: 'last' });
                apply({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'last', delta: 'Done' });
            });
        };
        expect(oneMoreEventAfter(300)).to.equal(oneMoreEventAfter(10));
    });

    it('lets go of the earlier versions of a growing text that no metric asks to scan', () => {
        class Probe extends MetricsSegmentIndex {
            get waiting(): number {
                return Math.max(this.diffPending.length, this.gitPending.length);
            }
        }
        const index = new Probe();
        const events = [toolEvent('tool', '2 insertions(+)'), { type: 'assistant_text' as const, id: 'text', content: '', status: 'streaming' as const }];
        let most = 0;
        for (let version = 0; version < 1000; version++) {
            index.update([events[0], { ...events[1], content: `text ${version}` } as QaapTranscriptTraceEventDTO]);
            most = Math.max(most, index.waiting);
        }
        expect(most).to.be.below(100);
        expect(index.diffStats()).to.deep.equal({ added: 2, removed: 0 });
        expect(index.invokesGit()).to.equal(false);
    });

    it('reads an earlier message again when it is replaced, removed, or its text or trace list changes', () => {
        const events = [toolEvent('a', '2 insertions(+)')];
        const earlier = { role: 'agent' as const, content: 'plain', createdAt: 2, traceEvents: events };
        const first: Message = { role: 'user', content: 'go', createdAt: 1 };
        const last: Message = { role: 'user', content: 'again', createdAt: 3 };
        const build = (...middle: Message[]) => buildConversationListMetrics({ status: 'streaming', messages: [first, ...middle, last] }, true);
        expect(build(earlier)).to.include({ linesAdded: 2, hasGitOperation: undefined });
        expect(build(earlier)).to.include({ linesAdded: 2, hasGitOperation: undefined });
        earlier.content = 'ran git status';
        expect(build(earlier)).to.include({ linesAdded: 2, hasGitOperation: true });
        events.push(toolEvent('b', '5 insertions(+)'));
        expect(build(earlier).linesAdded).to.equal(7);
        earlier.traceEvents = [toolEvent('c', '1 insertion(+)')];
        expect(build(earlier).linesAdded).to.equal(1);
        expect(build({ ...earlier, content: '4 insertions(+)' }).linesAdded).to.equal(5);
        expect(build().linesAdded).to.equal(undefined);
        expect(build(earlier).linesAdded).to.equal(1);
    });

    it('notices an earlier message changed in place unless the caller replaces its messages', () => {
        const event: { -readonly [K in keyof ToolEvent]: ToolEvent[K] } = toolEvent('a', '2 insertions(+)');
        const messages: Message[] = [
            { role: 'user', content: 'go', createdAt: 1 }, { role: 'agent', content: '', createdAt: 2, traceEvents: [event] }, { role: 'user', content: 'again', createdAt: 3 },
        ];
        const build = () => buildConversationListMetrics({ status: 'streaming', messages }).linesAdded;
        expect(build()).to.equal(2);
        event.result = '3 insertions(+)';
        expect(build()).to.equal(3);
    });

    it('does not mix two messages that follow the same message object', () => {
        const user: Message = { role: 'user', content: 'go', createdAt: 1 };
        const first: Message = { role: 'agent', content: '', createdAt: 2, traceEvents: [toolEvent('a', '2 insertions(+)')] };
        const second: Message = { role: 'agent', content: '', createdAt: 3, traceEvents: [toolEvent('b', undefined, 'running')] };
        const metrics = buildConversationListMetrics({ status: 'streaming', messages: [user, first, user, second] });
        expect(metrics).to.include({ linesAdded: 2, turnProgressCurrent: 1, turnProgressTotal: 1 });
    });
});
