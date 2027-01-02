// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { QaapAgUiEvent } from '@theia/qaap-shared-core/lib/common/qaap-ag-ui-transcript-adapter';
import {
    formatToolActivityLabel,
    parseDiffStatsFromText,
    sidebarGitActionKindFromText,
    sidebarGitActionKindFromWorkflow,
    textInvokesGit,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-list-metrics';
import { createComposerGitActionDisplayMarker, parseComposerGitActionDisplayMarker } from '@theia/qaap-shared-core/lib/common/qaap-composer-git-action-display';
import type { QaapAgentMessageSegment } from '@theia/qaap-shared-core/lib/common/qaap-qaiq-stream';
import { traceEventsToSegments, type QaapTranscriptTraceEventDTO } from '@theia/qaap-shared-core/lib/common/qaap-transcript-trace-model';
import { toConversationSummary, type QaapAgentConversation, type QaapAgentMessage } from '../common/qaap-agent-conversation';
import { mergeQaapHandoffDelta } from './qaap-cloud-handoff-desktop-client';
import { appendHandoffNotice } from './qaap-handoff-conversation-service';
import { mergeQaapRemoteLive } from './qaap-handoff-remote-live';
import { recordTurnVerdict } from './qaap-agent-conversation-store-activity2';
import type { QaapAgentConversationStoreContext } from './qaap-agent-conversation-store-context';
import {
    appendAgentReply, appendCancelledTurnPlaceholder, appendCheckpointTrace, appendClosingReportTrace, appendRunCancelledTrace, clearRunActive, resolveRunAgentMessageId,
} from './qaap-agent-conversation-store-helpers';
import { markTurnFailed, recordGitAction } from './qaap-agent-conversation-store-helpers2';
import { applyAgUiTranscriptEventExtracted } from './qaap-agent-conversation-store-live-status2';
import { attachVisualVerificationBlockExtracted } from './qaap-agent-conversation-store-streaming2';
import { finalizeStreamingAgentMessageExtracted } from './qaap-agent-conversation-store-tool-pills2';
import { QaapTrackedConversationMap } from './qaap-tracked-conversation-map';

const ID = 'conversation';

// ─── Reference: the metrics read from every message, with nothing remembered ─────────────────────

const segmentsOf = (message: QaapAgentMessage): readonly QaapAgentMessageSegment[] =>
    message.traceEvents?.length ? traceEventsToSegments(message.traceEvents) as QaapAgentMessageSegment[] : message.segments ?? [];

function scannedText(segment: QaapAgentMessageSegment): string {
    if (segment.type !== 'tool') {
        return segment.content.trim();
    }
    return segment.result?.trim() ? segment.result : segment.args?.trim() ? segment.args : '';
}

function referenceGitKind(message: QaapAgentMessage): string | undefined {
    for (const segment of [...segmentsOf(message)].reverse()) {
        const kind = segment.type === 'tool' ? sidebarGitActionKindFromText(segment.args ?? '') : undefined;
        if (kind) {
            return kind;
        }
    }
    const marker = message.role === 'user' ? parseComposerGitActionDisplayMarker(message.content) : undefined;
    return marker && marker.status !== 'failed' ? sidebarGitActionKindFromWorkflow(marker.action) : undefined;
}

function referenceDiff(message: QaapAgentMessage): { linesAdded: number; linesRemoved: number } | undefined {
    const stats = message.role === 'agent'
        ? [message.content.trim(), ...segmentsOf(message).map(scannedText)].map(text => text ? parseDiffStatsFromText(text) : undefined)
        : [];
    const linesAdded = stats.reduce((sum, entry) => sum + (entry?.added ?? 0), 0);
    const linesRemoved = stats.reduce((sum, entry) => sum + (entry?.removed ?? 0), 0);
    return linesAdded > 0 || linesRemoved > 0 ? { linesAdded, linesRemoved } : undefined;
}

function referenceStreamingMetrics(turn: readonly QaapAgentMessage[]): Record<string, unknown> {
    const agents = turn.filter(message => message.role === 'agent');
    const tools = agents.flatMap(message => segmentsOf(message).filter(segment => segment.type === 'tool'));
    const lastAgent = agents.at(-1);
    if (!lastAgent) {
        return {};
    }
    const segments = segmentsOf(lastAgent);
    const hasText = segments.some(segment => segment.type === 'text' && !!segment.content.trim());
    const hasThinking = segments.some(segment => segment.type === 'thinking' && !!segment.content.trim());
    const finished = tools.filter(tool => tool.finished).length;
    const last = segments.at(-1);
    const shown = segments.filter(segment => segment.type === 'tool' && !segment.finished).at(-1) ?? last;
    return {
        activityLabel: shown?.type === 'tool' ? formatToolActivityLabel(shown.name, shown.args) : hasThinking && !hasText ? 'Thinking' : undefined,
        turnProgressCurrent: tools.length > 0 ? Math.min(tools.length, finished + (finished < tools.length ? 1 : 0)) : hasText ? 3 : hasThinking ? 2 : 1,
        turnProgressTotal: tools.length > 0 ? tools.length : 6,
    };
}

function referenceMetrics(conv: QaapAgentConversation, status: string): Record<string, unknown> {
    const messages = [...conv.messages];
    const newestFirst = [...messages].reverse();
    const diff = newestFirst.map(referenceDiff).find(entry => !!entry);
    const lastGitActionKind = newestFirst.map(referenceGitKind).find(kind => !!kind);
    const lastUser = newestFirst.find(message => message.role === 'user');
    const agentIds = messages.flatMap(message => message.role === 'user' && message.turnAgentId?.trim() ? [message.turnAgentId.trim()] : []);
    return {
        linesAdded: diff?.linesAdded,
        linesRemoved: diff?.linesRemoved,
        lastGitActionKind,
        hasGitOperation: lastGitActionKind || messages.some(message => [message.content, ...segmentsOf(message).map(scannedText)].some(textInvokesGit)) ? true : undefined,
        turnAgentIds: agentIds.length > 0 ? [...new Set(agentIds)] : undefined,
        turnStartedAt: status === 'streaming' ? lastUser?.createdAt : undefined,
        activityLabel: undefined,
        turnProgressCurrent: undefined,
        turnProgressTotal: undefined,
        ...(status === 'streaming' ? referenceStreamingMetrics(lastUser ? messages.slice(messages.lastIndexOf(lastUser) + 1) : messages) : {}),
    };
}

// ─── Store doubles ───────────────────────────────────────────────────────────────────────────────

function deepFreeze(value: unknown): void {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
        Object.freeze(value);
        Object.values(value).forEach(deepFreeze);
    }
}

/** Checks the summary of everything that is stored, and freezes it: a writer that changed a stored message in place would throw. */
class CheckedConversationMap extends QaapTrackedConversationMap {
    checked = 0;

    override set(id: string, conversation: QaapAgentConversation): this {
        deepFreeze(conversation.messages);
        super.set(id, conversation);
        const actual = this.summariesById.get(id)!;
        // A copy shares no object with the stored conversation, so nothing remembered can answer for it.
        expect(JSON.stringify(actual)).to.equal(JSON.stringify(toConversationSummary(structuredClone(conversation))));
        for (const [key, value] of Object.entries(referenceMetrics(conversation, actual.status))) {
            expect((actual as unknown as Record<string, unknown>)[key], key).to.deep.equal(value);
        }
        this.checked++;
        return this;
    }
}

function createContext(conversations: QaapTrackedConversationMap): QaapAgentConversationStoreContext {
    return {
        conversations,
        agUiReducerByAgentMessageId: new Map(),
        resolveRunAgentMessageId,
        resolveAgentIdForAgentMessage: () => 'claude',
        fireAgentMessageWireUpdate: () => undefined,
        publishFinalizedAgentMessage: () => undefined,
        maybeDrainAtToolRoundBoundary: () => undefined,
        fire: () => undefined,
        schedulePersist: () => undefined,
        persist: async () => undefined,
    } as unknown as QaapAgentConversationStoreContext;
}

// ─── Random turns ────────────────────────────────────────────────────────────────────────────────

const TEXTS = [
    'Looking at the module.', 'Ran git status first.', ' 2 files changed, 8 insertions(+), 3 deletions(-)', '1 insertion(+)', 'Done +12 -4', '   ',
    'Error: Turn cancelled.', 'Turn cancelled.', 'The github page is fine.',
];
const ARGS = ['{"command":"git push origin main"}', '{"command":"git commit -m x"}', '{"command":"git diff --stat"}', '{"command":"ls"}', '{"file_path":"/repo/a.ts"}', '{}', ''];
const AGENTS = ['claude', 'codex', ' claude ', undefined];

interface Run { readonly userMessageId: string; readonly turnAgentId?: string; agentMessageId?: string }

class RandomConversation {
    readonly conversations = new CheckedConversationMap();
    protected readonly ctx = createContext(this.conversations);
    protected readonly runs: Run[] = [];
    protected counter = 0;

    constructor(protected seed: number) {
        const messages: QaapAgentMessage[] = [];
        for (let turn = this.below(7); turn > 0; turn--) {
            messages.push(this.userMessage(), this.agentMessage());
        }
        const user = this.userMessage();
        this.runs.push({ userMessageId: user.id, turnAgentId: 'claude' });
        this.conversations.set(ID, {
            id: ID, cwd: '/repo', agentId: 'claude', title: 'Title', status: 'streaming', createdAt: 1, updatedAt: 1, messages: [...messages, user],
        });
    }

    protected below(limit: number): number {
        this.seed = (this.seed + 0x6D2B79F5) | 0;
        let value = Math.imul(this.seed ^ (this.seed >>> 15), 1 | this.seed);
        value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
        return ((value ^ (value >>> 14)) >>> 0) % limit;
    }

    protected pick<T>(values: readonly T[]): T {
        return values[this.below(values.length)];
    }

    protected userMessage(): QaapAgentMessage {
        const content = this.below(5) === 0
            ? createComposerGitActionDisplayMarker({
                action: this.pick(['commit', 'commit-push', 'create-branch-commit']), label: 'Commit', status: this.pick(['completed', 'failed']),
            })
            : this.pick(TEXTS);
        return { id: `u${++this.counter}`, role: 'user', content, createdAt: this.counter, turnAgentId: this.pick(AGENTS) };
    }

    protected agentMessage(): QaapAgentMessage {
        const id = `a${++this.counter}`;
        const base = { id, role: 'agent' as const, content: this.pick(TEXTS), createdAt: this.counter };
        if (this.below(4) === 0) {
            const tool: QaapAgentMessageSegment = { type: 'tool', toolUseId: id, name: 'Bash', args: this.pick(ARGS), finished: true, result: this.pick(TEXTS) };
            return { ...base, segments: [{ type: 'text', content: this.pick(TEXTS) }, tool] };
        }
        const traceEvents = Array.from({ length: this.below(4) }, (_, index): QaapTranscriptTraceEventDTO => this.below(2) === 0
            ? { type: 'tool_call', id: `${id}-${index}`, name: 'Bash', args: this.pick(ARGS), status: this.pick(['completed', 'running']), result: this.pick(TEXTS) }
            : { type: 'assistant_text', id: `${id}-${index}`, content: this.pick(TEXTS), status: 'completed' });
        return { ...base, traceEvents };
    }

    step(): void {
        if (this.below(5) < 3) {
            this.stream();
        } else {
            this.pick(this.writers)();
        }
    }

    protected stream(): void {
        const messageId = `m${this.below(3)}`;
        const toolCallId = `t${this.below(3)}`;
        const event = this.pick<QaapAgUiEvent>([
            { type: 'TEXT_MESSAGE_START', messageId },
            { type: 'TEXT_MESSAGE_CONTENT', messageId, delta: this.pick(TEXTS) },
            { type: 'TEXT_MESSAGE_END', messageId },
            { type: 'REASONING_MESSAGE_START', messageId: `r${messageId}` },
            { type: 'REASONING_MESSAGE_CONTENT', messageId: `r${messageId}`, delta: this.pick(TEXTS) },
            { type: 'TOOL_CALL_START', toolCallId, toolCallName: this.pick(['Bash', 'Edit', 'Read']) },
            { type: 'TOOL_CALL_ARGS', toolCallId, delta: this.pick(ARGS) },
            { type: 'TOOL_CALL_RESULT', toolCallId, result: this.pick(TEXTS) },
            { type: 'TOOL_CALL_END', toolCallId },
            { type: 'RUN_ERROR', message: 'Turn cancelled.' },
        ]);
        applyAgUiTranscriptEventExtracted(this.ctx, ID, event, this.pick(this.runs));
    }

    protected get conv(): QaapAgentConversation {
        return this.conversations.get(ID)!;
    }

    /** Stores what a writer made of the conversation; like most of them, sometimes without a new `updatedAt`. */
    protected store(next: QaapAgentConversation): void {
        this.conversations.set(ID, this.below(3) === 0 ? next : { ...next, updatedAt: next.updatedAt + 1 });
    }

    protected anyMessage(role?: QaapAgentMessage['role']): QaapAgentMessage | undefined {
        const candidates = this.conv.messages.filter(message => !role || message.role === role);
        return candidates.length > 0 ? this.pick(candidates) : undefined;
    }

    /** One entry per way the store writes messages while another reply may stream. */
    protected readonly writers: ReadonlyArray<() => void> = [
        // A message sent while the turn runs: the running reply is now before the last user message.
        () => this.store({ ...this.conv, messages: [...this.conv.messages, { ...this.userMessage(), joinedTurnOfMessageId: this.runs[0].userMessageId }] }),
        // A second run in the same conversation.
        () => {
            const user = this.userMessage();
            this.runs.push({ userMessageId: user.id, turnAgentId: 'codex' });
            this.store({ ...this.conv, status: 'streaming', messages: [...this.conv.messages, user] });
        },
        () => this.store(markTurnFailed(this.conv, { userMessageId: this.anyMessage('user')?.id ?? '', agentMessageId: this.anyMessage('agent')?.id, reason: 'boom' }).conv),
        () => this.store(finalizeStreamingAgentMessageExtracted(this.ctx, this.conv, this.anyMessage('agent')?.id, 'Interrupted.')),
        () => this.store(appendRunCancelledTrace(this.conv, this.anyMessage('agent')?.id, 'Turn cancelled.')),
        () => this.store(appendCancelledTurnPlaceholder(this.conv, this.conv.messages.at(-1)?.id, 'Turn cancelled.').conv),
        () => this.store(appendClosingReportTrace(this.conv, this.anyMessage('agent')?.id, { state: 'completed', headline: 'Done', details: [] })),
        () => this.store(appendCheckpointTrace(this.conv, this.anyMessage('agent')?.id, { id: 'c', messageId: 'u', label: 'l', commit: 'abc', ref: 'r', capturedAt: 1 })),
        () => this.store(clearRunActive(this.conv, this.anyMessage('agent')?.id)),
        // Delegation, team and mailbox reports.
        () => this.store({ ...appendAgentReply(this.conv, this.pick(TEXTS)), status: this.conv.status }),
        () => this.store(recordTurnVerdict(this.conv, this.anyMessage('user')?.id ?? '', { state: 'completed' }, undefined, 1)),
        () => {
            const target = this.anyMessage('agent');
            if (target) {
                attachVisualVerificationBlockExtracted(this.ctx, this.conv, target, this.pick(TEXTS));
            }
        },
        () => {
            recordGitAction(ID, { action: 'commit-push', label: 'Push', status: this.pick(['completed', 'failed']) }, { replaceMessageId: this.anyMessage()?.id }, {
                getConversation: id => this.conversations.get(id),
                setConversation: (id, next) => this.conversations.set(id, next),
                fire: () => undefined,
                persist: async () => undefined,
            });
        },
        // A late background job touches the conversation, not its messages.
        () => this.store({
            ...this.conv, backgroundJobs: [{ id: 'j', command: 'sleep', state: 'running', startedAt: 1 }] as unknown as QaapAgentConversation['backgroundJobs'],
        }),
        // Compaction.
        () => this.store({
            ...this.conv, contextCompaction: {
                status: 'complete', summary: 'short', startedAt: 1, compactedMessageCount: this.below(this.conv.messages.length + 1), sourceMessageCount: this.conv.messages.length,
            },
        }),
        // Retry and restart: the reply goes, the user message is stamped again.
        () => {
            const gone = this.anyMessage('agent')?.id;
            const again = this.anyMessage('user')?.id;
            this.store({
                ...this.conv, status: 'streaming',
                messages: this.conv.messages.filter(message => message.id !== gone)
                    .map(message => message.id === again ? { ...message, error: undefined, taskId: undefined, turnAgentId: this.pick(AGENTS) } : message),
            });
        },
        // Rewind and edit.
        () => this.store({ ...this.conv, messages: this.conv.messages.slice(0, 1 + this.below(this.conv.messages.length)) }),
        () => this.store({ ...this.conv, messages: [...this.conv.messages.slice(0, this.below(this.conv.messages.length)), this.userMessage()] }),
        // Import, restore from disk and hydration: every object is new.
        () => this.store(JSON.parse(JSON.stringify(this.conv)) as QaapAgentConversation),
        // Desktop ↔ cloud handoff and live view.
        () => this.store({ ...this.conv, messages: appendHandoffNotice(this.conv.messages, 'Moved', 1) }),
        () => {
            const old = this.anyMessage('agent');
            this.store(mergeQaapHandoffDelta(this.conv, {
                messages: [...(old ? [{ ...this.agentMessage(), id: old.id }] : []), this.agentMessage()], title: 'Title', agentId: 'claude', updatedAt: 1,
            } as unknown as Parameters<typeof mergeQaapHandoffDelta>[1], () => true));
        },
        () => {
            const old = this.anyMessage();
            const incoming = [...(old ? [{ ...this.agentMessage(), id: old.id, role: old.role }] : []), this.agentMessage()];
            const ids = new Set([...this.conv.messages, ...incoming].map(message => message.id));
            this.store({
                ...this.conv, messages: mergeQaapRemoteLive(this.conv.messages, new Map(), {
                    epoch: 1, seq: 1, order: [...ids].map(id => [id, '00000000'] as const), messages: incoming, state: { running: true, title: '', updatedAt: 1 },
                } as unknown as Parameters<typeof mergeQaapRemoteLive>[2]).messages,
            });
        },
        // Settled, then running again on the next event.
        () => this.store({ ...this.conv, status: 'idle' }),
    ];
}

describe('qaap-agent-conversation live summary', () => {

    it('is what reading every message gives, whoever writes while replies stream', function (): void {
        this.timeout(120000);
        let checked = 0;
        for (let seed = 1; seed <= 2500; seed++) {
            const conversation = new RandomConversation(seed);
            try {
                for (let step = 0; step < 12; step++) {
                    conversation.step();
                }
            } catch (error) {
                (error as Error).message = `seed ${seed}: ${(error as Error).message}`;
                throw error;
            }
            checked += conversation.conversations.checked;
        }
        expect(checked).to.be.greaterThan(20000);
    });

    it('does not read the trace of an earlier turn again on each event', () => {
        const readsPerEvent = (turns: number): number => {
            let reads = 0;
            const messages: QaapAgentMessage[] = [];
            for (let turn = 0; turn < turns; turn++) {
                const event = { id: `t${turn}`, name: 'Edit', args: '{}', result: 'ok', status: 'completed', get type(): string { reads++; return 'tool_call'; } };
                messages.push({ id: `u${turn}`, role: 'user', content: 'go', createdAt: turn });
                messages.push({ id: `a${turn}`, role: 'agent', content: 'done', createdAt: turn, traceEvents: [event as unknown as QaapTranscriptTraceEventDTO] });
            }
            const ctx = createContext(new QaapTrackedConversationMap());
            ctx.conversations.set(ID, {
                id: ID, cwd: '/repo', agentId: 'claude', title: 'Title', status: 'streaming', createdAt: 1, updatedAt: 1,
                messages: [...messages, { id: 'user', role: 'user', content: 'go', createdAt: 9 }],
            });
            const run: Run = { userMessageId: 'user' };
            const stream = (delta: string): void => {
                applyAgUiTranscriptEventExtracted(ctx, ID, { type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta }, run);
            };
            stream('first');
            expect(reads).to.be.greaterThan(0);
            reads = 0;
            for (let event = 0; event < 10; event++) {
                stream(`more ${event}`);
            }
            return reads / 10;
        };
        expect(readsPerEvent(20)).to.equal(0);
        expect(readsPerEvent(200)).to.equal(0);
    });
});
