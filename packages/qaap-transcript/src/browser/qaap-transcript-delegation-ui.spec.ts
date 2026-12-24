// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
import { expect } from 'chai';
import type { QaapAgentConversationSummaryDTO, QaapAgentMessageSegmentDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import type { QaapTranscriptTraceEventDTO } from '@theia/qaap-shared-core/lib/common/qaap-transcript-trace-model';
import type { TranscriptDelegationToolCall } from '../common/qaap-transcript-delegation-core';
import {
    refreshTranscriptDelegationChips,
    liveDelegationStatus,
    createTranscriptDelegationToolCard,
    createTranscriptDelegationTurnCard,
    listTranscriptDelegationCalls,
    openTranscriptDelegationChild,
    syncTranscriptDelegationTurnCard,
    TRANSCRIPT_DELEGATION_CARD_CLASS,
    TRANSCRIPT_DELEGATION_CHIP_CLASS,
    TRANSCRIPT_DELEGATION_SUMMARY_CLASS,
    TRANSCRIPT_DELEGATION_TURN_CARD_CLASS,
} from './qaap-transcript-delegation-ui';

const DELEGATE = 'mcp__qaaq__qaaq_delegate';
const STATUS = 'mcp__qaaq__qaaq_task_status';
const SEND = 'mcp__qaaq__qaaq_task_send';
const WAIT = 'mcp__qaaq__qaaq_task_wait';

function delegateCall(toolUseId: string, childId: string, state = 'running', usage?: Record<string, unknown>): TranscriptDelegationToolCall {
    return {
        toolUseId,
        name: DELEGATE,
        args: '{"prompt":"x"}',
        result: JSON.stringify({ child: { childId, title: `Helper ${childId}`, state, isolation: 'worktree', agent: 'claude', model: 'sonnet', ...(usage ? { usage } : {}) } }),
    };
}

function statusCall(toolUseId: string, children: Array<Record<string, unknown>>): TranscriptDelegationToolCall {
    return { toolUseId, name: STATUS, result: JSON.stringify({ children, totals: {} }) };
}

/** A tool trace event as a compact load carries it (no `segments`). */
function toolTraceEvent(id: string, name: string, result: unknown, status = 'completed'): QaapTranscriptTraceEventDTO {
    return { type: 'tool_call', id, name, args: '{}', status, result: JSON.stringify(result) } as QaapTranscriptTraceEventDTO;
}

/** A tool segment as the transcript stores it, built from a call. */
function delegationSegment(call: TranscriptDelegationToolCall): QaapAgentMessageSegmentDTO {
    return { type: 'tool', ...call, finished: true } as unknown as QaapAgentMessageSegmentDTO;
}

function chips(card: HTMLElement): HTMLButtonElement[] {
    return Array.from(card.querySelectorAll<HTMLButtonElement>(`.${TRANSCRIPT_DELEGATION_CHIP_CLASS}`));
}

describe('qaap-transcript-delegation-ui', () => {
    let disableJSDOM: (() => void) | undefined;

    beforeEach(() => {
        disableJSDOM = enableJSDOM();
    });

    afterEach(() => {
        disableJSDOM?.();
        disableJSDOM = undefined;
    });

    describe('createTranscriptDelegationToolCard', () => {
        it('renders one chip per child with its state and cost', () => {
            const finished = delegateCall('t1', 'c1', 'completed', { inputTokens: 900, outputTokens: 100, costUsd: 0.12, source: 'reported' });
            const card = createTranscriptDelegationToolCard(document, finished, { calls: [finished] })!;
            const [chip] = chips(card);
            expect(chips(card)).to.have.length(1);
            expect(chip.dataset.childId).to.equal('c1');
            expect(chip.textContent).to.contain('Helper c1');
            expect(chip.textContent).to.contain('Done');
            expect(chip.textContent).to.contain('$0.12');
            expect(chip.className).to.contain(`${TRANSCRIPT_DELEGATION_CHIP_CLASS}-completed`);
        });

        it('shows no dollar amount for an unpriced child, but its tokens when known', () => {
            const call = delegateCall('t1', 'c1', 'completed', { inputTokens: 900, outputTokens: 100, source: 'none' });
            const card = createTranscriptDelegationToolCard(document, call, { calls: [call] })!;
            const [chip] = chips(card);
            expect(chip.textContent).to.not.contain('$');
            expect(chip.querySelector(`.${TRANSCRIPT_DELEGATION_CHIP_CLASS}-usage`)?.textContent).to.equal('1.0k');
        });

        it('takes the live state from the thread store over a stale snapshot', () => {
            const call = delegateCall('t1', 'c1', 'running');
            const card = createTranscriptDelegationToolCard(document, call, {
                calls: [call],
                summaryOf: id => id === 'c1' ? { status: 'settled' } : undefined,
            })!;
            expect(chips(card)[0].textContent).to.contain('Done');
        });

        it('uses the newest snapshot from a later status call', () => {
            const delegated = delegateCall('t1', 'c1', 'running');
            const later = statusCall('t2', [{ childId: 'c1', state: 'blocked', usage: { inputTokens: 1, outputTokens: 1, costUsd: 0.5, source: 'reported' } }]);
            const card = createTranscriptDelegationToolCard(document, delegated, { calls: [delegated, later] })!;
            expect(chips(card)[0].textContent).to.contain('Needs input');
            expect(chips(card)[0].textContent).to.contain('$0.50');
        });

        it('renders a chip for a continued child under qaaq_task_send, like qaaq_delegate', () => {
            const sent: TranscriptDelegationToolCall = {
                toolUseId: 't3',
                name: SEND,
                args: '{"childId":"c1","prompt":"fix it"}',
                result: JSON.stringify({ child: { childId: 'c1', title: 'Helper c1', state: 'running', isolation: 'worktree' } }),
            };
            const card = createTranscriptDelegationToolCard(document, sent, { calls: [sent] })!;
            expect(chips(card)).to.have.length(1);
            expect(chips(card)[0].dataset.childId).to.equal('c1');
            expect(chips(card)[0].textContent).to.contain('Working');
        });

        it('returns nothing while the call has no result, or for a non-delegation tool', () => {
            const pending: TranscriptDelegationToolCall = { toolUseId: 't1', name: DELEGATE, args: '{}' };
            expect(createTranscriptDelegationToolCard(document, pending, { calls: [pending] })).to.equal(undefined);
            const other: TranscriptDelegationToolCall = { toolUseId: 't2', name: 'Bash', result: '{}' };
            expect(createTranscriptDelegationToolCard(document, other, { calls: [other] })).to.equal(undefined);
        });

        it('says who works, on what, and what it does or answered', () => {
            const child = delegateCall('t1', 'c1', 'running');
            const summary = { status: 'streaming', activityLabel: 'Reading README.md', agentId: 'claude' } as const;
            const card = (live: Parameters<typeof refreshTranscriptDelegationChips>[1]): HTMLElement =>
                createTranscriptDelegationToolCard(document, child, { calls: [child], summaryOf: live, nameOf: () => 'Sonnet' })!;
            const part = (root: HTMLElement, name: string): string | null | undefined => root.querySelector(`.${TRANSCRIPT_DELEGATION_CHIP_CLASS}-${name}`)?.textContent;
            const live = card(() => summary);
            expect(['name', 'title', 'state', 'detail'].map(name => part(live, name))).to.deep.equal(['Sonnet', 'Helper c1', 'Working', 'Reading README.md']);
            expect(live.querySelector('.theia-qaap-agent-brand-icon')).to.not.equal(null);
            const done = card(() => ({
                status: 'idle', lastMessageRole: 'agent', lastMessagePreview: '**Done.** See [the file](x.md): `README` is fine', lastTurnDurationMs: 64_000, linesAdded: 3, linesRemoved: 1,
            }));
            expect(['state', 'detail', 'usage'].map(name => part(done, name))).to.deep.equal(['Done', 'Done. See the file: README is fine', '+3 −1 · 1m 4s']);
            const failed = card(() => ({ status: 'failed', lastMessageError: 'Quota reached' }));
            expect(['state', 'detail'].map(name => part(failed, name))).to.deep.equal(['Failed', 'Quota reached']);
        });

        it('names both models when another one had to take over', () => {
            const started = delegateCall('t1', 'c1');
            const later = statusCall('t2', [{ childId: 'c1', state: 'completed', agent: 'claude', model: 'haiku' }]);
            const card = createTranscriptDelegationToolCard(document, started, { calls: [started, later, statusCall('t3', [{ childId: 'c1', state: 'completed', model: 'haiku' }])] })!;
            expect(card.querySelector(`.${TRANSCRIPT_DELEGATION_CHIP_CLASS}-name`)?.textContent).to.equal('sonnet → haiku');
        });

        it('calls openChild with the child id when a chip is tapped', () => {
            const call = delegateCall('t1', 'c9', 'running');
            const opened: string[] = [];
            const card = createTranscriptDelegationToolCard(document, call, { calls: [call], openChild: id => opened.push(id) })!;
            chips(card)[0].click();
            expect(opened).to.deep.equal(['c9']);
        });

        it('renders chips disabled when no openChild is given', () => {
            const call = delegateCall('t1', 'c1');
            const card = createTranscriptDelegationToolCard(document, call, { calls: [call] })!;
            expect(chips(card)[0].disabled).to.equal(true);
            expect(chips(card)[0].querySelector(`.${TRANSCRIPT_DELEGATION_CHIP_CLASS}-chevron`)).to.equal(null); // eslint-disable-line no-null/no-null
        });

        it('exposes accessible card, summary, running busy state, text states and chevron affordance', () => {
            const running = delegateCall('t1', 'c1', 'running', { inputTokens: 400, outputTokens: 200, costUsd: 0.04, source: 'reported' });
            const card = createTranscriptDelegationToolCard(document, running, {
                calls: [running],
                openChild: () => undefined,
            })!;
            expect(card.tagName).to.equal('SECTION');
            expect(card.getAttribute('aria-label')).to.equal('Team');

            const [chip] = chips(card);
            expect(chip.tagName).to.equal('BUTTON');
            expect(chip.type).to.equal('button');
            expect(chip.getAttribute('aria-busy')).to.equal('true');
            expect(chip.getAttribute('aria-label')).to.equal('sonnet, Helper c1, Working, $0.04');
            expect(chip.title).to.equal('Open subagent: Helper c1');
            const chevron = chip.querySelector(`.${TRANSCRIPT_DELEGATION_CHIP_CLASS}-chevron`);
            expect(chevron).to.not.equal(null); // eslint-disable-line no-null/no-null
            expect(chevron?.getAttribute('aria-hidden')).to.equal('true');

            const done = delegateCall('t2', 'c2', 'completed');
            const doneCard = createTranscriptDelegationToolCard(document, done, { calls: [done] })!;
            const [doneChip] = chips(doneCard);
            expect(doneChip.getAttribute('aria-busy')).to.equal(null); // eslint-disable-line no-null/no-null
            expect(doneChip.getAttribute('aria-label')).to.contain('Done');
            expect(doneChip.title, 'nothing to open').to.equal('');
        });
    });

    describe('createTranscriptDelegationTurnCard', () => {
        for (const { title, usages, expected } of [
            { title: 'sums known input and output tokens', usages: [{ inputTokens: 900, outputTokens: 100 }, { inputTokens: 1000, outputTokens: 500 }], expected: '2.5k tokens' },
            { title: 'sums partial usage without requiring every helper to report tokens', usages: [{ outputTokens: 950 }, undefined], expected: '950 tokens' },
            { title: 'shows a known zero', usages: [{ inputTokens: 0 }, undefined], expected: '0 tokens' },
            { title: 'hides tokens when no helper reports them', usages: [undefined, undefined], expected: undefined },
            { title: 'keeps tokens alongside the total cost', usages: [{ inputTokens: 900, costUsd: 0.1 }, { outputTokens: 100, costUsd: 0.2 }], expected: '1.0k tokens · $0.30' },
        ]) {
            it(title, () => {
                const calls = usages.map((usage, index) => delegateCall(`t${index}`, `c${index}`, 'running', usage));
                const card = createTranscriptDelegationTurnCard(document, calls.map(delegationSegment), { calls })!;
                const progress = 'Team · 0 of 2 done';
                expect(card.querySelector(`.${TRANSCRIPT_DELEGATION_SUMMARY_CLASS}`)?.textContent)
                    .to.equal(expected === undefined ? progress : `${progress} · ${expected}`);
            });
        }

        it('lists the helpers this message started or continued, deduped, in first-appearance order', () => {
            const sent: TranscriptDelegationToolCall = {
                toolUseId: 't3',
                name: SEND,
                args: '{"childId":"c1","prompt":"fix it"}',
                result: JSON.stringify({ child: { childId: 'c1', title: 'Helper c1', state: 'running' } }),
            };
            const segments = [
                delegationSegment(delegateCall('t1', 'c1', 'running')),
                { type: 'text', content: 'Working on it.' } as unknown as QaapAgentMessageSegmentDTO,
                delegationSegment(delegateCall('t2', 'c2', 'queued')),
                delegationSegment(sent),
            ];
            const card = createTranscriptDelegationTurnCard(document, segments, { calls: [] })!;
            expect(card.classList.contains(TRANSCRIPT_DELEGATION_CARD_CLASS)).to.equal(true);
            expect(card.classList.contains(TRANSCRIPT_DELEGATION_TURN_CARD_CLASS)).to.equal(true);
            expect(card.getAttribute('aria-label')).to.equal('Team');
            expect(chips(card).map(chip => chip.dataset.childId)).to.deep.equal(['c1', 'c2']);
            expect(card.querySelector(`.${TRANSCRIPT_DELEGATION_SUMMARY_CLASS}`)?.textContent).to.equal('Team · 0 of 2 done');
        });

        it('updates the token total in place from the latest snapshots without counting a helper twice', () => {
            const first = delegateCall('t1', 'c1', 'running', { inputTokens: 100 });
            const second = delegateCall('t2', 'c2');
            const segments = [first, second, first].map(delegationSegment);
            const body = document.createElement('div');
            const accordion = document.createElement('div');
            accordion.className = 'theia-mobile-process-accordion';
            body.append(accordion);
            const card = createTranscriptDelegationTurnCard(document, segments, { calls: [first, second] })!;
            syncTranscriptDelegationTurnCard(body, card);
            const heading = card.querySelector(`.${TRANSCRIPT_DELEGATION_SUMMARY_CLASS}`)!;
            expect(heading.textContent).to.equal('Team · 0 of 2 done · 100 tokens');
            const latest = statusCall('t3', [
                { childId: 'c1', state: 'running', usage: { inputTokens: 900, outputTokens: 100 } },
                { childId: 'c2', state: 'running', usage: { outputTokens: 500 } },
            ]);
            syncTranscriptDelegationTurnCard(body,
                createTranscriptDelegationTurnCard(document, segments, { calls: [first, second, latest] }));
            expect(body.querySelector(`.${TRANSCRIPT_DELEGATION_SUMMARY_CLASS}`)).to.equal(heading);
            expect(heading.textContent).to.equal('Team · 0 of 2 done · 1.5k tokens');
        });

        it('shows each helper with the newest state from the conversation calls', () => {
            const delegated = delegateCall('t1', 'c1', 'running');
            const later = statusCall('t2', [{ childId: 'c1', state: 'completed' }]);
            const card = createTranscriptDelegationTurnCard(document, [delegationSegment(delegated)], { calls: [delegated, later] })!;
            expect(chips(card)).to.have.length(1);
            expect(chips(card)[0].textContent).to.contain('Done');
        });

        it('shows a compact helper as completed from the traceEvents-only task_wait result', () => {
            const messages = [
                { traceEvents: [toolTraceEvent('item_1', DELEGATE, { child: { childId: 'c1', title: 'Helper c1', state: 'running' } })] },
                { traceEvents: [toolTraceEvent('item_12', WAIT, { finished: [{ childId: 'c1', state: 'completed' }], pending: [] })] },
            ];
            const calls = listTranscriptDelegationCalls(messages);
            const card = createTranscriptDelegationTurnCard(document, [delegationSegment(calls[0])], { calls })!;
            expect(chips(card)).to.have.length(1);
            expect(chips(card)[0].textContent).to.contain('Done');
            expect(chips(card)[0].classList.contains(`${TRANSCRIPT_DELEGATION_CHIP_CLASS}-completed`)).to.equal(true);
            expect(chips(card)[0].classList.contains(`${TRANSCRIPT_DELEGATION_CHIP_CLASS}-running`)).to.equal(false);
        });

        it('returns undefined when the message delegated nothing, or the delegation has no result yet', () => {
            const read = { type: 'tool', toolUseId: 'r1', name: 'Read', args: '{}', finished: true, result: 'ok' } as unknown as QaapAgentMessageSegmentDTO;
            const text = { type: 'text', content: 'hi' } as unknown as QaapAgentMessageSegmentDTO;
            expect(createTranscriptDelegationTurnCard(document, [read, text], { calls: [] })).to.equal(undefined);
            expect(createTranscriptDelegationTurnCard(document, [delegationSegment({ toolUseId: 't1', name: DELEGATE, args: '{}' })], { calls: [] })).to.equal(undefined);
        });
    });

    describe('syncTranscriptDelegationTurnCard', () => {
        function turnCard(state: string): HTMLElement {
            return createTranscriptDelegationTurnCard(document, [delegationSegment(delegateCall('t1', 'c1', state))], { calls: [] })!;
        }

        function turnBody(): HTMLElement {
            const body = document.createElement('div');
            body.innerHTML = '<div class="theia-mobile-process-accordion">process</div><div class="closing">answer</div>';
            return body;
        }

        it('places the card directly after the process accordion', () => {
            const body = turnBody();
            const accordion = body.querySelector<HTMLElement>('.theia-mobile-process-accordion')!;
            syncTranscriptDelegationTurnCard(body, turnCard('running'));
            expect(accordion.nextElementSibling?.classList.contains(TRANSCRIPT_DELEGATION_TURN_CARD_CLASS)).to.equal(true);
            expect(body.querySelectorAll(`.${TRANSCRIPT_DELEGATION_TURN_CARD_CLASS}`)).to.have.length(1);
        });

        it('is idempotent: repeated syncs keep one card and an unchanged card keeps its node', () => {
            const body = turnBody();
            syncTranscriptDelegationTurnCard(body, turnCard('running'));
            const placed = body.querySelector(`.${TRANSCRIPT_DELEGATION_TURN_CARD_CLASS}`);
            syncTranscriptDelegationTurnCard(body, turnCard('running'));
            syncTranscriptDelegationTurnCard(body, turnCard('running'));
            expect(body.querySelectorAll(`.${TRANSCRIPT_DELEGATION_TURN_CARD_CLASS}`)).to.have.length(1);
            expect(body.querySelector(`.${TRANSCRIPT_DELEGATION_TURN_CARD_CLASS}`)).to.equal(placed);
        });

        it('replaces the card in place when a helper changes state', () => {
            const body = turnBody();
            syncTranscriptDelegationTurnCard(body, turnCard('running'));
            syncTranscriptDelegationTurnCard(body, turnCard('completed'));
            const cards = body.querySelectorAll(`.${TRANSCRIPT_DELEGATION_TURN_CARD_CLASS}`);
            expect(cards).to.have.length(1);
            expect(cards[0].textContent).to.contain('Done');
            expect(body.querySelector('.theia-mobile-process-accordion')!.nextElementSibling).to.equal(cards[0]);
        });

        it('removes the card for undefined, and inserts nothing without an accordion', () => {
            const body = turnBody();
            syncTranscriptDelegationTurnCard(body, turnCard('running'));
            syncTranscriptDelegationTurnCard(body, undefined);
            expect(body.querySelectorAll(`.${TRANSCRIPT_DELEGATION_TURN_CARD_CLASS}`)).to.have.length(0);
            const bare = document.createElement('div');
            syncTranscriptDelegationTurnCard(bare, turnCard('running'));
            expect(bare.children).to.have.length(0);
        });
    });

    describe('listTranscriptDelegationCalls', () => {
        it('keeps only tool segments, in order', () => {
            const calls = listTranscriptDelegationCalls([
                { segments: [{ type: 'text', content: 'hi' } as never, { type: 'tool', toolUseId: 'a', name: DELEGATE, args: '{}', finished: true, result: '{}' }] },
                { segments: [{ type: 'tool', toolUseId: 'b', name: STATUS, args: '{}', finished: true }] },
                {},
            ]);
            expect(calls.map(c => c.toolUseId)).to.deep.equal(['a', 'b']);
        });

        it('reads a compact message (traceEvents only), so a later task_wait result is seen', () => {
            const delegate = toolTraceEvent('item_1', DELEGATE, { child: { childId: 'c1', title: 'Helper c1', state: 'running' } });
            const wait = toolTraceEvent('item_12', WAIT, { finished: [{ childId: 'c1', state: 'completed' }], pending: [] });
            const calls = listTranscriptDelegationCalls([{ traceEvents: [delegate] }, { traceEvents: [wait] }]);
            expect(calls.map(c => [c.toolUseId, c.name])).to.deep.equal([['item_1', DELEGATE], ['item_12', WAIT]]);
            expect(calls[1].result).to.contain('"state":"completed"');
        });

        it('lets non-empty segments win over traceEvents on the same message', () => {
            const fromSegments = delegateCall('seg-1', 'c9', 'running');
            const fromTrace = toolTraceEvent('trace-1', DELEGATE, { child: { childId: 'c8', title: 'Helper c8', state: 'running' } });
            const calls = listTranscriptDelegationCalls([{ segments: [delegationSegment(fromSegments)], traceEvents: [fromTrace] }]);
            expect(calls.map(c => c.toolUseId)).to.deep.equal(['seg-1']);
        });
    });

    describe('openTranscriptDelegationChild', () => {
        const project = { id: 'p1' } as unknown as MobileProjectEntry;
        const summary = { id: 'c1', title: 'Subagent' } as unknown as QaapAgentConversationSummaryDTO;

        it('opens the child from the thread store through the host', async () => {
            const opened: Array<{ project: MobileProjectEntry; id: string }> = [];
            await openTranscriptDelegationChild({
                transcriptOpenProject: project,
                openConversationSummary: async (p, s) => { opened.push({ project: p, id: s.id }); },
                conversations: { threadStore: { getSummary: id => id === 'c1' ? summary : undefined } },
            }, 'c1');
            expect(opened).to.deep.equal([{ project, id: 'c1' }]);
        });

        it('does nothing without an open project or an opener', async () => {
            let called = false;
            await openTranscriptDelegationChild({
                openConversationSummary: async () => { called = true; },
                conversations: { threadStore: { getSummary: () => summary } },
            }, 'c1');
            expect(called).to.equal(false);
        });
    });

    describe('a subagent that ends after its turn was drawn', () => {

        it('is told from one that has not started: it answered', () => {
            expect(liveDelegationStatus({ status: 'idle', lastMessageRole: 'agent' })).to.equal('settled');
            expect(liveDelegationStatus({ status: 'idle', lastMessageRole: 'user' })).to.equal('idle');
            expect(liveDelegationStatus({ status: 'streaming', lastMessageRole: 'agent' })).to.equal('streaming');
            expect(liveDelegationStatus({ status: 'idle', lastMessageRole: 'agent', lastTurnBlocked: true })).to.equal('blocked');
            expect(liveDelegationStatus({ status: 'idle', lastMessageRole: 'agent', lastTurnCancelled: true })).to.equal('cancelled');
            expect(liveDelegationStatus(undefined)).to.equal(undefined);
        });

        const team = (): HTMLElement => {
            const calls = [delegateCall('t1', 'c1'), delegateCall('t2', 'c2')];
            return createTranscriptDelegationTurnCard(document, calls.map(delegationSegment), { calls, openChild: () => undefined })!;
        };

        it('says it when one ended by asking something', () => {
            const card = team();
            const root = document.createElement('div');
            root.append(card);
            refreshTranscriptDelegationChips(root, () => ({ status: 'idle', lastMessageRole: 'agent', lastTurnBlocked: true, lastMessagePreview: 'Which one?' }));
            expect(chips(card)[0].textContent).to.contain('Needs input').and.contain('Which one?');
        });

        it('is brought up to date in place, with how far the team is', () => {
            const card = team();
            const root = document.createElement('div');
            root.append(card);
            const [chip] = chips(card);
            const heading = card.querySelector(`.${TRANSCRIPT_DELEGATION_SUMMARY_CLASS}`)!;
            expect(heading.textContent).to.equal('Team · 0 of 2 done');
            refreshTranscriptDelegationChips(root, id => ({ status: id === 'c1' ? 'idle' : 'streaming', lastMessageRole: 'agent' }));
            expect(chips(card)[0]).to.equal(chip);
            expect(chip.classList.contains(`${TRANSCRIPT_DELEGATION_CHIP_CLASS}-completed`) && !chip.classList.contains(`${TRANSCRIPT_DELEGATION_CHIP_CLASS}-running`)).to.equal(true);
            expect(chip.hasAttribute('aria-busy')).to.equal(false);
            expect(chips(card)[1].getAttribute('aria-busy')).to.equal('true');
            expect(heading.textContent).to.equal('Team · 1 of 2 done');
        });
    });
});
