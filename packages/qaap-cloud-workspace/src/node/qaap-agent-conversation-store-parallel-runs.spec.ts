// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { resolveQaapTurnRootId, type QaapAgentConversation } from '../common/qaap-agent-conversation';
import { QaapAgentConversationSseBatcher } from '../common/qaap-agent-conversation-sse-batcher';
import { MAX_CONCURRENT_CONVERSATION_RUNS, QaapAgentConversationStore } from './qaap-agent-conversation-store';
import { QAAP_COALESCE_WINDOW_MS } from './qaap-agent-conversation-store-constants';
import type { QaapAgentTask, QaapAgentTaskDetail } from '../common/qaap-agent-task';
import { QaapAgentTaskRunner } from './qaap-agent-task-runner';

/** Hands out fake task ids instead of spawning agent CLIs. */
class TestTaskRunner extends QaapAgentTaskRunner {
    readonly createdIds: string[] = [];
    readonly cancelledIds: string[] = [];
    readonly injectedPrompts: string[] = [];
    /** When true, mid-turn stdin inject succeeds (stream-json agents). */
    injectResult = false;
    /** Runs while `detail()` is awaited — used to simulate a peer run streaming mid-outcome. */
    onDetailAwaited?: () => void;
    private nextId = 1;

    override async detail(id: string): Promise<QaapAgentTaskDetail | undefined> {
        this.onDetailAwaited?.();
        return { id, state: 'completed', log: 'peer-safe reply' } as unknown as QaapAgentTaskDetail;
    }

    override create(): QaapAgentTask {
        const id = `task-${this.nextId++}`;
        this.createdIds.push(id);
        return { id, state: 'running' } as unknown as QaapAgentTask;
    }

    override cancel(id: string): QaapAgentTask | undefined {
        this.cancelledIds.push(id);
        return undefined;
    }

    override injectStdioUserMessage(_taskId: string, content: string): boolean {
        if (!this.injectResult) {
            return false;
        }
        this.injectedPrompts.push(content);
        return true;
    }

    override list(): QaapAgentTask[] {
        return [];
    }

    public override async persist(): Promise<void> {
        /* no-op — keep ~/.qaap/agent-tasks out of the tests */
    }
}

class TestConversationStore extends QaapAgentConversationStore {

    override async persist(): Promise<void> {
        /* no-op — keep ~/.qaap/agent-conversations out of the tests */
    }

    override async restoreFromDisk(): Promise<void> {
        /* no-op — tests seed conversations directly */
    }

    override startTurnWatchdog(): void {
        /* no-op */
    }

    override captureGitSha(): string | undefined {
        return undefined;
    }

    /** Optional async git-stats seam: runs while the settle awaits turn git (see race spec). */
    gitStatsHook?: () => Promise<{ added: number; removed: number } | undefined>;

    override async computeGitDiffStats(): Promise<{ added: number; removed: number } | undefined> {
        return this.gitStatsHook ? this.gitStatsHook() : undefined;
    }

    override async captureCheckpoint(): Promise<undefined> {
        return undefined;
    }

    /** Drives the task-outcome path directly (normally invoked by the task runner's events). */
    async settleRun(conversationId: string, userMessageId: string, taskId: string, state: 'completed' | 'cancelled' = 'completed'): Promise<void> {
        const ref = (this as unknown as {
            taskToConversation: Map<string, {
                conversationId: string;
                userMessageId: string;
                turnAgentId: string;
                agentMessageId?: string;
            }>;
        }).taskToConversation.get(taskId) ?? {
            conversationId,
            userMessageId,
            turnAgentId: this.get(conversationId)!.messages.find(message => message.id === userMessageId)?.turnAgentId
                ?? this.get(conversationId)!.agentId,
        };
        await (this as unknown as {
            applyTaskOutcome: (r: unknown, t: QaapAgentTask) => Promise<void>;
        }).applyTaskOutcome(ref, { id: taskId, state } as QaapAgentTask);
    }

    appendPeerMessage(conversationId: string, content: string): void {
        const conversations = (this as unknown as { conversations: Map<string, QaapAgentConversation> }).conversations;
        const conv = conversations.get(conversationId)!;
        conversations.set(conversationId, {
            ...conv,
            messages: [...conv.messages, { id: `peer-${content}`, role: 'agent', content, createdAt: Date.now() }],
        });
    }

    configureForTest(taskRunner: QaapAgentTaskRunner): void {
        (this as unknown as { sseBatcher: QaapAgentConversationSseBatcher }).sseBatcher =
            new QaapAgentConversationSseBatcher(event => { this.onDidChangeEmitter.fire(event); });
        (this as unknown as { taskRunner: QaapAgentTaskRunner }).taskRunner = taskRunner;
    }

    seed(conv: QaapAgentConversation): void {
        (this as unknown as { conversations: Map<string, QaapAgentConversation> }).conversations.set(conv.id, conv);
    }

    activeTaskIds(conversationId: string): string[] {
        return this.getActiveTaskIdsForConversation(conversationId);
    }

    /** Drives the same settle decision the task-outcome path uses. */
    statusWhenRunSettles(conversationId: string, taskId: string, settled: 'idle' | 'failed'): string {
        return (this as unknown as {
            settleStatusForRun: (c: string, t: string, s: string) => string;
        }).settleStatusForRun(conversationId, taskId, settled);
    }
}

function idleConversation(id: string): QaapAgentConversation {
    const now = Date.now();
    return {
        id,
        cwd: '/tmp/project',
        agentId: 'qaiq',
        title: 'Session',
        status: 'idle',
        createdAt: now,
        updatedAt: now,
        messages: [],
    };
}

/** The production queue intentionally coalesces follow-ups for a short window before dispatch. */
async function waitForPendingDrain(): Promise<void> {
    await new Promise<void>(resolve => setTimeout(resolve, QAAP_COALESCE_WINDOW_MS + 10));
}

describe('QaapAgentConversationStore in-session parallel runs', () => {

    function createStore(): { store: TestConversationStore; runner: TestTaskRunner } {
        const runner = new TestTaskRunner();
        const store = new TestConversationStore();
        store.configureForTest(runner);
        store.seed(idleConversation('c1'));
        return { store, runner };
    }

    it('starts a peer run in the same conversation when delivery mode is parallel', () => {
        const { store, runner } = createStore();

        store.postUserMessage('c1', 'first');
        const afterSecond = store.postUserMessage('c1', 'second', undefined, undefined, undefined,
            undefined, undefined, undefined, undefined, undefined, 'parallel');

        expect(runner.createdIds).to.deep.equal(['task-1', 'task-2']);
        expect(runner.cancelledIds).to.deep.equal([]);
        expect(store.activeTaskIds('c1')).to.have.length(2);
        expect(afterSecond.status).to.equal('streaming');
        expect(afterSecond.pendingUserMessages).to.equal(undefined);
        expect(afterSecond.messages.filter(m => m.role === 'user').map(m => m.content)).to.deep.equal(['first', 'second']);
    });

    it('uses the optimistic client message id to make a retried submit idempotent', () => {
        const { store, runner } = createStore();
        const internal = { clientMessageId: 'pending-user-123' };

        store.postUserMessage(
            'c1', 'como estas?', undefined, undefined, undefined, undefined, undefined, undefined, undefined, internal,
        );
        const retried = store.postUserMessage(
            'c1', 'como estas?', undefined, undefined, undefined, undefined, undefined, undefined, undefined, internal,
        );

        expect(runner.createdIds).to.deep.equal(['task-1']);
        expect(retried.messages.filter(message => message.role === 'user')).to.have.length(1);
        expect(retried.messages.find(message => message.role === 'user')?.clientMessageId)
            .to.equal('pending-user-123');
    });

    it('keeps parallel follow-ups in the same conversation and queues above the run cap', () => {
        const { store } = createStore();
        store.postUserMessage('c1', 'first');
        for (let i = 0; i < MAX_CONCURRENT_CONVERSATION_RUNS - 1; i++) {
            store.postUserMessage('c1', `run ${i}`, undefined, undefined, undefined,
                undefined, undefined, undefined, undefined, undefined, 'parallel');
        }
        const overflow = store.postUserMessage('c1', 'one too many', undefined, undefined, undefined,
            undefined, undefined, undefined, undefined, undefined, 'parallel');
        expect(store.activeTaskIds('c1')).to.have.length(MAX_CONCURRENT_CONVERSATION_RUNS);
        expect(overflow.messages.filter(message => message.role === 'user')).to.have.length(MAX_CONCURRENT_CONVERSATION_RUNS);
        expect(overflow.pendingUserMessages?.map(message => message.content)).to.deep.equal(['one too many']);
    });

    it('recovers a stale streaming conversation that has no live run', () => {
        const { store, runner } = createStore();
        store.seed({ ...idleConversation('c2'), status: 'streaming' });

        const conv = store.postUserMessage('c2', 'after a backend restart');

        expect(conv.status).to.equal('streaming');
        expect(runner.cancelledIds).to.deep.equal([]);
        expect(store.activeTaskIds('c2')).to.deep.equal(['task-1']);
    });

    it('leaves the session idle when the run stopped was the last one', () => {
        const { store } = createStore();
        const conv = store.postUserMessage('c1', 'only');
        const userMessageId = conv.messages.filter(m => m.role === 'user')[0].id;

        const after = store.cancelRun('c1', userMessageId);

        expect(after?.status).to.equal('idle');
        expect(store.activeTaskIds('c1')).to.deep.equal([]);
    });

    it('treats a repeat Stop on a conversation with no live run as a no-op', () => {
        const { store, runner } = createStore();
        const before = store.get('c1');

        const first = store.cancel('c1');
        const second = store.cancel('c1');

        expect(runner.cancelledIds).to.deep.equal([]);
        expect(first?.messages).to.deep.equal(before?.messages);
        expect(second?.messages).to.deep.equal(before?.messages);
        expect(second?.status).to.equal('idle');
    });

});

// ─── Delivery mode: queue (default) ──────────────────────────────────────────

describe('QaapAgentConversationStore delivery mode: queue (default)', function (): void {
    this.timeout(Math.max(5_000, QAAP_COALESCE_WINDOW_MS + 1_000));

    function createStore(): { store: TestConversationStore; runner: TestTaskRunner } {
        const runner = new TestTaskRunner();
        const store = new TestConversationStore();
        store.configureForTest(runner);
        store.seed(idleConversation('c1'));
        return { store, runner };
    }

    it('enqueues the message instead of spawning a peer run when an agent is running', () => {
        const { store, runner } = createStore();

        store.postUserMessage('c1', 'first');
        // Default delivery mode is 'queue' — the second message should be enqueued, not spawned.
        const afterSecond = store.postUserMessage('c1', 'second');

        // Only one task was created (for the first message).
        expect(runner.createdIds).to.deep.equal(['task-1']);
        expect(store.activeTaskIds('c1')).to.have.length(1);
        // The conversation is still streaming (first run).
        expect(afterSecond.status).to.equal('streaming');
        // The second message is in the pending queue, not in the messages array.
        expect(afterSecond.pendingUserMessages).to.have.length(1);
        expect(afterSecond.pendingUserMessages![0].content).to.equal('second');
        // The user message was NOT added to the transcript yet.
        expect(afterSecond.messages.filter(m => m.role === 'user').map(m => m.content))
            .to.deep.equal(['first']);
    });

    it('does not enqueue a retried follow-up twice while the agent is running', () => {
        const { store, runner } = createStore();
        const internal = { clientMessageId: 'pending-user-123' };

        store.postUserMessage('c1', 'first');
        store.postUserMessage(
            'c1', 'follow-up', undefined, undefined, undefined, undefined, undefined, undefined, undefined, internal,
        );
        const retried = store.postUserMessage(
            'c1', 'follow-up', undefined, undefined, undefined, undefined, undefined, undefined, undefined, internal,
        );

        expect(runner.createdIds).to.deep.equal(['task-1']);
        expect(retried.pendingUserMessages).to.have.length(1);
        expect(retried.pendingUserMessages![0].clientMessageId).to.equal('pending-user-123');
        expect(retried.pendingUserMessages![0].content).to.equal('follow-up');
    });

    it('drains the pending queue when the agent finishes its turn', async () => {
        const { store, runner } = createStore();

        const conv1 = store.postUserMessage('c1', 'first');
        const firstUserMessageId = conv1.messages.find(m => m.role === 'user')!.id;
        store.postUserMessage('c1', 'queued message');

        // The queue has one message.
        expect(store.get('c1')!.pendingUserMessages).to.have.length(1);

        // Settle the first run — this should drain the queue.
        await store.settleRun('c1', firstUserMessageId, 'task-1');
        await waitForPendingDrain();

        // The queued message was drained and a new task was created for it.
        expect(runner.createdIds).to.deep.equal(['task-1', 'task-2']);
        // The pending queue is now empty.
        expect(store.get('c1')!.pendingUserMessages).to.be.undefined;
        // The drained message is now in the transcript.
        expect(store.get('c1')!.messages.filter(m => m.role === 'user').map(m => m.content))
            .to.include('queued message');
    });

    it('tells the runner about the background jobs of a task, but not about its watchers', () => {
        const { store, runner } = createStore();
        (store as unknown as { init(): void }).init();
        store.postUserMessage('c1', 'first');
        const withJob = (job: { state: 'running' | 'succeeded'; kind?: 'watch' }): boolean => {
            store.conversations.set('c1', { ...store.get('c1')!, backgroundJobs: [{ id: 'bg-1', command: 'x', startedAt: 1, logPath: '/l', ...job }] });
            return runner.hasBackgroundJobsForTask!('task-1');
        };
        expect(withJob({ state: 'running' })).to.equal(true);
        expect(withJob({ state: 'succeeded' })).to.equal(false);
        expect(withJob({ state: 'running', kind: 'watch' })).to.equal(false);
    });

    it('moves what the agent read while it waited into its running turn, and does not send it again', async () => {
        const { store, runner } = createStore();
        const first = store.postUserMessage('c1', 'first').messages.find(message => message.role === 'user')!;
        store.postUserMessage('c1', 'changed my mind');
        store.postUserMessage('c1', 'and one more');
        const [read, unread] = store.get('c1')!.pendingUserMessages!;
        store.acceptPendingInLiveTurn('c1', [read.id]);
        expect(store.get('c1')!.pendingUserMessages!.map(message => message.id)).to.deep.equal([unread.id]);
        expect(store.get('c1')!.messages.filter(message => message.role === 'user').map(message => [message.content, message.taskId]))
            .to.deep.equal([['first', 'task-1'], ['changed my mind', 'task-1']]);
        expect(store.get('c1')!.messages.find(message => message.content === 'changed my mind')!.joinedTurnOfMessageId).to.equal(first.id);
        store.acceptPendingInLiveTurn('c1', [unread.id]);
        await store.settleRun('c1', first.id, 'task-1');
        await waitForPendingDrain();
        expect(runner.createdIds).to.deep.equal(['task-1']);
        const messages = store.get('c1')!.messages;
        expect(resolveQaapTurnRootId(messages, unread.id), 'it belongs to the turn it joined').to.equal(first.id);
    });

    it('retries a turn with what the user added while it ran', async () => {
        const { store } = createStore();
        const first = store.postUserMessage('c1', 'write the report').messages.find(message => message.role === 'user')!;
        store.postUserMessage('c1', 'only one page');
        store.acceptPendingInLiveTurn('c1', [store.get('c1')!.pendingUserMessages![0].id]);
        await store.settleRun('c1', first.id, 'task-1');
        await store.retry('c1', { force: true });
        expect(store.get('c1')!.messages.filter(message => message.role === 'user').map(message => message.content))
            .to.deep.equal(['write the report\n\nonly one page']);
    });

    it('keeps a peer write that lands while the async turn git (stats/checkpoint) is running', async () => {
        const { store } = createStore();
        const conv1 = store.postUserMessage('c1', 'first');
        const firstUserMessageId = conv1.messages.find(m => m.role === 'user')!.id;
        store.gitStatsHook = async () => {
            await new Promise(resolve => setImmediate(resolve));
            store.appendPeerMessage('c1', 'mid-git');
            return { added: 4, removed: 2 };
        };

        await store.settleRun('c1', firstUserMessageId, 'task-1');

        const settled = store.get('c1')!;
        expect(settled.messages.map(m => m.content)).to.include('mid-git');
        expect(settled.gitDiffAdded).to.equal(4);
        expect(settled.gitDiffRemoved).to.equal(2);
    });

    it('batches multiple queued messages into a single agent turn', async () => {
        const { store, runner } = createStore();

        const conv1 = store.postUserMessage('c1', 'first');
        const firstUserMessageId = conv1.messages.find(m => m.role === 'user')!.id;
        store.postUserMessage('c1', 'queued 1');
        store.postUserMessage('c1', 'queued 2');
        store.postUserMessage('c1', 'queued 3');

        // The queue has three messages.
        expect(store.get('c1')!.pendingUserMessages).to.have.length(3);

        // Settle the first run — this should drain and batch all three.
        await store.settleRun('c1', firstUserMessageId, 'task-1');
        await waitForPendingDrain();

        // Only one additional task was created (the batch).
        expect(runner.createdIds).to.deep.equal(['task-1', 'task-2']);
        // The pending queue is now empty.
        expect(store.get('c1')!.pendingUserMessages).to.be.undefined;
        // The batched message contains all three contents joined.
        const userMessages = store.get('c1')!.messages.filter(m => m.role === 'user');
        const batchedMessage = userMessages.find(m => m.batchedFromMessageIds?.length === 3);
        expect(batchedMessage).to.not.be.undefined;
        expect(batchedMessage!.content).to.include('queued 1');
        expect(batchedMessage!.content).to.include('queued 2');
        expect(batchedMessage!.content).to.include('queued 3');
    });

    it('records batchedFromClientMessageIds on drained batches and deduplicates retries of any batch member', async () => {
        const { store } = createStore();
        const drainedEvents: Array<{ drainedCount: number; drainedMessageIds?: readonly string[]; drainedClientMessageIds?: readonly string[] }> = [];
        store.onDidChange(event => {
            if (event.type === 'pending-drained') {
                drainedEvents.push({
                    drainedCount: event.drainedCount,
                    drainedMessageIds: event.drainedMessageIds,
                    drainedClientMessageIds: event.drainedClientMessageIds,
                });
            }
        });

        const conv1 = store.postUserMessage('c1', 'first');
        const firstUserMessageId = conv1.messages.find(m => m.role === 'user')!.id;
        store.postUserMessage('c1', 'queued 1', undefined, undefined, undefined, undefined, undefined, undefined, undefined, { clientMessageId: 'cm-1' });
        store.postUserMessage('c1', 'queued 2', undefined, undefined, undefined, undefined, undefined, undefined, undefined, { clientMessageId: 'cm-2' });
        store.postUserMessage('c1', 'queued 3', undefined, undefined, undefined, undefined, undefined, undefined, undefined, { clientMessageId: 'cm-3' });

        const queuedIds = store.get('c1')!.pendingUserMessages!.map(m => m.id);
        await store.settleRun('c1', firstUserMessageId, 'task-1');
        await waitForPendingDrain();

        const batched = store.get('c1')!.messages.find(m => m.role === 'user' && m.batchedFromMessageIds?.length === 3);
        expect(batched?.batchedFromMessageIds).to.deep.equal(queuedIds);
        expect(batched?.batchedFromClientMessageIds).to.deep.equal(['cm-1', 'cm-2', 'cm-3']);
        expect(drainedEvents).to.deep.equal([{
            drainedCount: 3,
            drainedMessageIds: queuedIds,
            drainedClientMessageIds: ['cm-1', 'cm-2', 'cm-3'],
        }]);

        // Retrying the 2nd or 3rd member of the already-drained batch must be a no-op (no duplicate queue row).
        store.postUserMessage('c1', 'queued 2', undefined, undefined, undefined, undefined, undefined, undefined, undefined, { clientMessageId: 'cm-2' });
        store.postUserMessage('c1', 'queued 3', undefined, undefined, undefined, undefined, undefined, undefined, undefined, { clientMessageId: 'cm-3' });
        expect(store.get('c1')!.pendingUserMessages).to.be.undefined;
    });

    it('drains the pending queue even when the agent turn fails', async () => {
        const { store, runner } = createStore();

        const conv1 = store.postUserMessage('c1', 'first');
        const firstUserMessageId = conv1.messages.find(m => m.role === 'user')!.id;
        store.postUserMessage('c1', 'queued after failure');

        expect(store.get('c1')!.pendingUserMessages).to.have.length(1);

        // Simulate a failed turn: override detail to return 'failed' state.
        const originalDetail = runner.detail.bind(runner);
        runner.onDetailAwaited = undefined;
        (runner as any).detail = async (id: string) => ({ id, state: 'failed', log: 'error' });

        await store.settleRun('c1', firstUserMessageId, 'task-1');
        await waitForPendingDrain();

        // Restore detail for the drain-spawned task.
        (runner as any).detail = originalDetail;

        // The queue should have been drained even though the turn failed.
        expect(runner.createdIds).to.deep.equal(['task-1', 'task-2']);
        expect(store.get('c1')!.pendingUserMessages).to.be.undefined;
        expect(store.get('c1')!.messages.filter(m => m.role === 'user').map(m => m.content))
            .to.include('queued after failure');
    });

    it('Stop pauses the queued follow-ups: nothing is auto-delivered after a cancel', async () => {
        const { store, runner } = createStore();
        const conv1 = store.postUserMessage('c1', 'first');
        const firstUserMessageId = conv1.messages.find(m => m.role === 'user')!.id;
        store.postUserMessage('c1', 'queued');

        store.cancel('c1');
        await store.settleRun('c1', firstUserMessageId, 'task-1', 'cancelled');
        await waitForPendingDrain();

        expect(runner.createdIds).to.deep.equal(['task-1']);
        expect(store.get('c1')!.pendingUserMessages).to.have.length(1);
        expect(store.get('c1')!.pendingUserMessagesPaused).to.equal(true);

        // A second Stop with nothing running must not release the paused queue either.
        store.cancel('c1');
        await waitForPendingDrain();
        expect(runner.createdIds).to.deep.equal(['task-1']);
        expect(store.get('c1')!.pendingUserMessages).to.have.length(1);
    });

    it('an explicit send of a paused follow-up delivers it once and clears the pause', async () => {
        const { store, runner } = createStore();
        const conv1 = store.postUserMessage('c1', 'first');
        const firstUserMessageId = conv1.messages.find(m => m.role === 'user')!.id;
        store.postUserMessage('c1', 'queued');
        store.cancel('c1');
        await store.settleRun('c1', firstUserMessageId, 'task-1', 'cancelled');
        const queuedId = store.get('c1')!.pendingUserMessages![0].id;

        store.dispatchQueuedMessage('c1', queuedId, 'queue');

        expect(runner.createdIds).to.deep.equal(['task-1', 'task-2']);
        expect(store.get('c1')!.pendingUserMessages).to.be.undefined;
        expect(store.get('c1')!.pendingUserMessagesPaused).to.be.undefined;

        // Dispatching the same id again is a no-op.
        store.dispatchQueuedMessage('c1', queuedId, 'queue');
        expect(runner.createdIds).to.deep.equal(['task-1', 'task-2']);
    });

    it('a re-sent paused follow-up with the same clientMessageId creates no new task', async () => {
        const { store, runner } = createStore();
        const internal = { clientMessageId: 'pending-user-456' };
        const conv1 = store.postUserMessage('c1', 'first');
        const firstUserMessageId = conv1.messages.find(m => m.role === 'user')!.id;
        store.postUserMessage(
            'c1', 'queued', undefined, undefined, undefined, undefined, undefined, undefined, undefined, internal,
        );
        store.cancel('c1');
        await store.settleRun('c1', firstUserMessageId, 'task-1', 'cancelled');
        await waitForPendingDrain();

        const resent = store.postUserMessage(
            'c1', 'queued', undefined, undefined, undefined, undefined, undefined, undefined, undefined, internal,
        );
        await waitForPendingDrain();

        expect(runner.createdIds).to.deep.equal(['task-1']);
        expect(resent.pendingUserMessages).to.have.length(1);
        expect(resent.pendingUserMessages![0].clientMessageId).to.equal('pending-user-456');
    });

    it('a late queueOnly mirror after Stop stays queued and paused, and a repeat does not duplicate it', async () => {
        const { store, runner } = createStore();
        const conv1 = store.postUserMessage('c1', 'first');
        const firstUserMessageId = conv1.messages.find(m => m.role === 'user')!.id;
        store.cancel('c1');
        await store.settleRun('c1', firstUserMessageId, 'task-1', 'cancelled');
        const internal = { clientMessageId: 'pending-user-late-1', queueOnly: true };

        store.postUserMessage(
            'c1', 'late follow-up', undefined, undefined, undefined, undefined, undefined, undefined, undefined, internal, 'queue',
        );
        await waitForPendingDrain();

        expect(runner.createdIds).to.deep.equal(['task-1']);
        expect(store.get('c1')!.pendingUserMessages).to.have.length(1);
        expect(store.get('c1')!.pendingUserMessagesPaused).to.equal(true);

        store.postUserMessage(
            'c1', 'late follow-up', undefined, undefined, undefined, undefined, undefined, undefined, undefined, internal, 'queue',
        );
        await waitForPendingDrain();

        expect(runner.createdIds).to.deep.equal(['task-1']);
        expect(store.get('c1')!.pendingUserMessages).to.have.length(1);
    });

    it('a queueOnly post on an idle conversation that was not stopped still starts a turn', async () => {
        const { store, runner } = createStore();
        const conv1 = store.postUserMessage('c1', 'first');
        const firstUserMessageId = conv1.messages.find(m => m.role === 'user')!.id;
        await store.settleRun('c1', firstUserMessageId, 'task-1');

        store.postUserMessage(
            'c1', 'follow-up', undefined, undefined, undefined, undefined, undefined, undefined, undefined,
            { clientMessageId: 'pending-user-ok-1', queueOnly: true }, 'queue',
        );

        expect(runner.createdIds).to.deep.equal(['task-1', 'task-2']);
        expect(store.get('c1')!.pendingUserMessages).to.be.undefined;
    });

    it('a queue post whose clientMessageId already started a turn is deduplicated', () => {
        const { store, runner } = createStore();
        const internal = { clientMessageId: 'pending-user-started-1' };
        store.postUserMessage(
            'c1', 'first', undefined, undefined, undefined, undefined, undefined, undefined, undefined, internal,
        );

        const repost = store.postUserMessage(
            'c1', 'first', undefined, undefined, undefined, undefined, undefined, undefined, undefined, internal, 'queue',
        );

        expect(runner.createdIds).to.deep.equal(['task-1']);
        expect(repost.pendingUserMessages).to.be.undefined;
    });
});

describe('QaapAgentConversationStore delivery mode: queue (tool-round inject)', () => {

    function createStore(): { store: TestConversationStore; runner: TestTaskRunner } {
        const runner = new TestTaskRunner();
        const store = new TestConversationStore();
        store.configureForTest(runner);
        store.seed(idleConversation('c1'));
        return { store, runner };
    }

    it('leaves the queue in place when the live agent cannot take stdin follow-ups', () => {
        const { store, runner } = createStore();
        store.postUserMessage('c1', 'first');
        store.postUserMessage('c1', 'queued');
        store.maybeDrainAtToolRoundBoundary('c1');
        expect(runner.injectedPrompts).to.deep.equal([]);
        expect(runner.createdIds).to.deep.equal(['task-1']);
        expect(store.get('c1')!.pendingUserMessages).to.have.length(1);
        expect(store.get('c1')!.messages.filter(m => m.role === 'user').map(m => m.content))
            .to.deep.equal(['first']);
    });

    it('injects queued follow-ups into the live run without spawning a peer task', () => {
        const { store, runner } = createStore();
        runner.injectResult = true;
        store.postUserMessage('c1', 'first');
        store.postUserMessage('c1', 'also run tests');
        store.maybeDrainAtToolRoundBoundary('c1');
        expect(runner.injectedPrompts).to.deep.equal(['also run tests']);
        expect(runner.createdIds).to.deep.equal(['task-1']);
        expect(store.get('c1')!.pendingUserMessages).to.be.undefined;
        const users = store.get('c1')!.messages.filter(m => m.role === 'user');
        expect(users.map(m => m.content)).to.deep.equal(['first', 'also run tests']);
        expect(users[1].taskId).to.equal('task-1');
    });

    it('batches several queued follow-ups into one stdin user message', () => {
        const { store, runner } = createStore();
        runner.injectResult = true;
        store.postUserMessage('c1', 'first');
        store.postUserMessage('c1', 'queued 1');
        store.postUserMessage('c1', 'queued 2');
        store.maybeDrainAtToolRoundBoundary('c1');
        expect(runner.injectedPrompts).to.have.length(1);
        expect(runner.injectedPrompts[0]).to.include('queued 1');
        expect(runner.injectedPrompts[0]).to.include('queued 2');
        expect(runner.createdIds).to.deep.equal(['task-1']);
        const batched = store.get('c1')!.messages.find(m => m.batchedFromMessageIds?.length === 2);
        expect(batched).to.not.be.undefined;
        expect(store.get('c1')!.pendingUserMessages).to.be.undefined;
    });
});

// ─── Delivery mode: interrupt ────────────────────────────────────────────────

describe('QaapAgentConversationStore delivery mode: interrupt', () => {

    function createStore(): { store: TestConversationStore; runner: TestTaskRunner } {
        const runner = new TestTaskRunner();
        const store = new TestConversationStore();
        store.configureForTest(runner);
        store.seed(idleConversation('c1'));
        return { store, runner };
    }

    it('cancels the running agent and processes the new message immediately', () => {
        const { store, runner } = createStore();

        store.postUserMessage('c1', 'first');
        expect(store.activeTaskIds('c1')).to.deep.equal(['task-1']);

        // Interrupt: cancel the running agent and send the new message.
        const afterInterrupt = store.postUserMessage('c1', 'stop and do this instead',
            undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, 'interrupt');

        // The first task was cancelled.
        expect(runner.cancelledIds).to.deep.equal(['task-1']);
        // A new task was created for the interrupting message.
        expect(runner.createdIds).to.deep.equal(['task-1', 'task-2']);
        // The conversation is streaming again (the new task).
        expect(afterInterrupt.status).to.equal('streaming');
        // The interrupting message is in the transcript.
        expect(afterInterrupt.messages.filter(m => m.role === 'user').map(m => m.content))
            .to.include('stop and do this instead');
    });
});
