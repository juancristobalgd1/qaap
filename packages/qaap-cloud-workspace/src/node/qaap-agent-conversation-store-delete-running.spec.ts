// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { QaapAgentConversation } from '../common/qaap-agent-conversation';
import { QaapAgentConversationSseBatcher } from '../common/qaap-agent-conversation-sse-batcher';
import type { QaapAgentTask } from '../common/qaap-agent-task';
import { QaapAgentConversationStore } from './qaap-agent-conversation-store';
import { QaapAgentTaskRunner } from './qaap-agent-task-runner';
import type { TurnPrefetchCall, TurnPrefetchResult } from './qaap-agent-turn-context-prefetch';
import { spawnProcessWhenReadyExtracted } from './qaap-agent-task-runner-timeline2';

/** Task states and live processes without spawning anything: a cancelled task keeps its process until `exit`. */
class TestTaskRunner extends QaapAgentTaskRunner {
    readonly cancelledIds: string[] = [];
    readonly alive = new Set<string>();
    readonly testTasks = new Map<string, QaapAgentTask>();
    readonly children = new Map<string, ChildProcess>();
    readonly gitPrefetchCalls: TurnPrefetchCall[] = [];
    private prefetchStarted?: () => void;
    private prefetchReleased?: Promise<void>;
    private releasePrefetch?: () => void;
    private nextId = 1;

    holdGitPrefetch(): { started: Promise<void>; release: () => void } {
        let started!: () => void;
        let release!: () => void;
        const startedPromise = new Promise<void>(resolve => { started = resolve; });
        this.prefetchReleased = new Promise<void>(resolve => { release = resolve; });
        this.prefetchStarted = started;
        this.releasePrefetch = release;
        return { started: startedPromise, release: () => {
            this.releasePrefetch?.();
            this.alive.delete('task-1');
        } };
    }

    protected override async runPrefetchCall(call: TurnPrefetchCall): Promise<TurnPrefetchResult> {
        if (call.kind === 'git' && this.prefetchReleased) {
            this.gitPrefetchCalls.push(call);
            this.prefetchStarted?.();
            await this.prefetchReleased;
        }
        return { status: 0, stdout: '', stderr: '' };
    }

    override create(): QaapAgentTask {
        const task = { id: `task-${this.nextId++}`, state: 'running' } as unknown as QaapAgentTask;
        this.testTasks.set(task.id, task);
        this.alive.add(task.id);
        return task;
    }

    addSubtask(id: string, parentId: string, state: 'running' | 'queued'): void {
        this.testTasks.set(id, { id, parentId, state } as unknown as QaapAgentTask);
        if (state === 'running') {
            this.alive.add(id);
        }
    }

    startRealProcess(id: string): ChildProcess {
        const child = spawn(process.execPath, ['-e', 'setInterval(() => undefined, 1000)'], { stdio: 'ignore' });
        this.children.set(id, child);
        this.alive.add(id);
        child.once('exit', () => this.alive.delete(id));
        return child;
    }

    override cancel(id: string): QaapAgentTask | undefined {
        this.cancelledIds.push(id);
        this.children.get(id)?.kill('SIGTERM');
        const task = { ...this.testTasks.get(id)!, state: 'cancelled' } as QaapAgentTask;
        this.testTasks.set(id, task);
        return task;
    }

    override list(): QaapAgentTask[] {
        return [...this.testTasks.values()];
    }

    override hasLiveProcess(id: string): boolean {
        return this.alive.has(id);
    }

    override async waitForProcessExit(ids: readonly string[]): Promise<boolean> {
        while (ids.some(id => this.alive.has(id))) {
            await new Promise(resolve => setTimeout(resolve, 1));
        }
        return true;
    }

    public override async persist(): Promise<void> { /* keep ~/.qaap out of the tests */ }
}

class TestConversationStore extends QaapAgentConversationStore {
    override async persist(): Promise<void> { /* keep ~/.qaap out of the tests */ }
    override async restoreFromDisk(): Promise<void> { /* conversations are seeded */ }
    override startTurnWatchdog(): void { /* no timers */ }
    override captureGitSha(): string | undefined { return undefined; }
    override async computeGitDiffStats(): Promise<undefined> { return undefined; }
    override async captureCheckpoint(): Promise<undefined> { return undefined; }

    setup(runner: QaapAgentTaskRunner, conversations: readonly QaapAgentConversation[]): void {
        const internals = this as unknown as {
            sseBatcher: QaapAgentConversationSseBatcher; taskRunner: QaapAgentTaskRunner; conversations: Map<string, QaapAgentConversation>;
        };
        internals.sseBatcher = new QaapAgentConversationSseBatcher(event => { this.onDidChangeEmitter.fire(event); });
        internals.taskRunner = runner;
        conversations.forEach(conv => internals.conversations.set(conv.id, conv));
    }
}

describe('QaapAgentConversationStore: deleting a conversation that works', () => {

    const idle = (id: string): QaapAgentConversation =>
        ({ id, cwd: '/tmp/project', agentId: 'qaiq', title: 'Session', status: 'idle', createdAt: 1, updatedAt: 1, messages: [] });

    function build(): { store: TestConversationStore; runner: TestTaskRunner; stops: string[] } {
        const runner = new TestTaskRunner();
        const store = new TestConversationStore();
        store.setup(runner, [idle('c1'), idle('other')]);
        const stops: string[] = [];
        store.onDidRequestCancel(id => { stops.push(id); });
        return { store, runner, stops };
    }

    it('cancels every run, running and queued subtasks included, and tells its helpers and jobs to stop', async () => {
        const { store, runner, stops } = build();
        store.postUserMessage('c1', 'first');
        store.postUserMessage('c1', 'second', undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, 'parallel');
        store.postUserMessage('other', 'not mine');
        runner.addSubtask('sub-running', 'task-1', 'running');
        runner.addSubtask('sub-queued', 'task-1', 'queued');

        const exit = store.stopForDeletion('c1');
        expect(store.delete('c1')).to.equal(true);

        expect([...runner.cancelledIds].sort()).to.deep.equal(['sub-queued', 'sub-running', 'task-1', 'task-2']);
        expect(stops).to.deep.equal(['c1']);
        expect(store.get('c1')).to.equal(undefined);
        expect(store.getActiveTaskIdsForConversation('other')).to.deep.equal(['task-3']);

        let exited = false;
        const done = exit!.then(result => { exited = result; });
        runner.alive.delete('task-1');
        runner.alive.delete('task-2');
        await new Promise(resolve => setTimeout(resolve, 5));
        expect(exited, 'a subtask still runs').to.equal(false);
        runner.alive.delete('sub-running');
        await done;
        expect(exited).to.equal(true);
    });

    it('waits for the process of a turn the user had already stopped', () => {
        const { store, runner } = build();
        store.postUserMessage('c1', 'first');
        store.cancel('c1');
        expect(store.stopForDeletion('c1')).to.not.equal(undefined);
        runner.alive.clear();
        expect(store.stopForDeletion('c1')).to.equal(undefined);
    });

    it('waits for real agent and subagent processes to exit before its worktree cleanup can run', async () => {
        const { store, runner } = build();
        store.postUserMessage('c1', 'first');
        runner.addSubtask('sub-running', 'task-1', 'running');
        const agent = runner.startRealProcess('task-1');
        const subagent = runner.startRealProcess('sub-running');
        const agentExit = new Promise<void>(resolve => agent.once('exit', () => resolve()));
        const subagentExit = new Promise<void>(resolve => subagent.once('exit', () => resolve()));
        const worktreePath = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-delete-running-'));
        let worktreeRemovals = 0;
        let cleanupSawLiveProcess = false;

        const processesExited = store.stopForDeletion('c1');
        expect(processesExited).to.not.equal(undefined);
        expect(agent.killed).to.equal(true);
        expect(subagent.killed).to.equal(true);
        const cleanup = processesExited!.then(exited => {
            if (exited) {
                worktreeRemovals++;
                cleanupSawLiveProcess = runner.hasLiveProcess('task-1') || runner.hasLiveProcess('sub-running');
                fs.rmSync(worktreePath, { recursive: true, force: true });
            }
        });
        expect(fs.existsSync(worktreePath), 'the worktree remains while the agent stops').to.equal(true);
        await Promise.all([agentExit, subagentExit, cleanup]);

        expect(runner.hasLiveProcess('task-1')).to.equal(false);
        expect(runner.hasLiveProcess('sub-running')).to.equal(false);
        expect(cleanupSawLiveProcess).to.equal(false);
        expect(worktreeRemovals).to.equal(1);
        expect(fs.existsSync(worktreePath), 'the worktree is removed after both processes exit').to.equal(false);
    });

    it('deleting during a pending Git context prefetch settles it without starting an agent or restoring the conversation', async function (): Promise<void> {
        this.timeout(10_000);
        const { store, runner } = build();
        const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-delete-prefetch-'));
        fs.mkdirSync(path.join(cwd, '.git'));
        const prefetch = runner.holdGitPrefetch();
        try {
            store.postUserMessage('c1', 'first');
            const created = runner.testTasks.get('task-1')!;
            const task = { ...created, cwd, state: 'running' as const };
            runner.testTasks.set(task.id, task);
            const child = runner.startRealProcess(task.id);
            runner.processes.set(task.id, child);
            child.once('exit', () => runner.processes.delete(task.id));

            let spawned = 0;
            const start = {
                tasks: runner.testTasks,
                processes: new Map(),
                logPath: () => path.join(cwd, 'start.log'),
                recordTaskLatencyMark: () => undefined,
                prefetchTurnContext: (dir: string) => runner.prefetchTurnContext(dir, undefined),
                discardTurnContextPrefetch: (dir: string) => runner.discardTurnContextPrefetch(dir, undefined),
                captureWorktreeFingerprintAsync: () => Promise.resolve(undefined),
                captureWorktreeBaseline: () => ({}),
                normalizeAgentId: (id: string | undefined) => id,
                awaitAgentSessionSettled: () => Promise.resolve(),
                buildAgentCommand: () => ({ command: 'qaiq run', agentId: 'qaiq' }),
                stripLeadingAgentMention: (text: string) => text,
                warmTenantWorkspaceAccess: () => undefined,
                ensureAgentCwdOwnershipAsync: () => Promise.resolve(),
                taskSandbox: undefined,
                finishTask: (id: string, state: 'failed' | 'completed' | 'cancelled') => {
                    const current = runner.testTasks.get(id);
                    if (current) {
                        runner.testTasks.set(id, { ...current, state } as QaapAgentTask);
                    }
                    return current;
                },
                spawnProcess: () => { spawned++; return Promise.resolve(undefined); },
                persist: () => Promise.resolve(),
                taskStartStepTimeoutMs: 100,
            };
            const running = spawnProcessWhenReadyExtracted(start as never, task, { cwd, prompt: 'first', agent: 'qaiq' });
            await prefetch.started;
            expect(runner.gitPrefetchCalls.some(call => call.kind === 'git'), 'the real turn-prefetch path reached its Git read').to.equal(true);

            const processesExited = store.stopForDeletion('c1');
            expect(processesExited).to.not.equal(undefined);
            expect(child.killed).to.equal(true);
            expect(store.delete('c1')).to.equal(true);
            prefetch.release();
            await running;
            expect(await processesExited).to.equal(true);

            expect(spawned).to.equal(0);
            expect(runner.testTasks.get(task.id)?.state).to.equal('cancelled');
            expect(store.get('c1')).to.equal(undefined);
            expect(store.getActiveTaskIdsForConversation('c1')).to.deep.equal([]);
        } finally {
            prefetch.release();
            fs.rmSync(cwd, { recursive: true, force: true });
        }
    });

    it('stops nothing for an idle conversation, an unknown one or a copy a computer holds', () => {
        const { store, runner } = build();
        expect(store.stopForDeletion('c1')).to.equal(undefined);
        expect(store.stopForDeletion('nope')).to.equal(undefined);
        const held = { ...idle('held'), handoff: { state: 'to-cloud', epoch: 1, holder: 'desktop' } } as unknown as QaapAgentConversation;
        store.setup(runner, [held]);
        expect(store.stopForDeletion('held')).to.equal(undefined);
        expect(runner.cancelledIds).to.deep.equal([]);
    });
});
