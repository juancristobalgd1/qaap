// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Emitter } from '@theia/core/lib/common/event';
import { isBackgroundJobActive, type QaapAgentBackgroundJob } from '@theia/qaap-shared-core/lib/common/qaap-agent-background-job';
import { toConversationSummary, type QaapAgentConversation, type QaapAgentConversationEvent, type QaapAgentMessage } from '../common/qaap-agent-conversation';
import { QAAP_AGENT_BG_KILL_GRACE_MS, QAAP_AGENT_BG_MAX_LIFETIME_MS, QAAP_AGENT_BG_MAX_WATCH_LIFETIME_MS } from '../common/qaap-agent-bg-protocol';
import {
    QAAP_AGENT_BG_FORCE_SETTLE_MS,
    QAAP_AGENT_BG_MAX_RESUMES_HARD_CAP,
    QAAP_AGENT_BG_RESUME_DELAY_MS,
    QAAP_AGENT_BG_RESUME_MARKER,
    QaapAgentBackgroundJobService,
    stripAnsi,
    type QaapAgentBackgroundJobChild,
    type QaapAgentBackgroundJobSpawnRequest,
    type QaapAgentBackgroundJobSpawned,
} from './qaap-agent-background-job-service';
import { recordBackgroundJobsExtracted } from './qaap-agent-conversation-store-background-jobs';
import type { QaapTaskSandbox } from './qaap-task-sandbox';
import { QaapTrackedConversationMap } from './qaap-tracked-conversation-map';
import { maybeAutoContinueIncompleteTurn } from './qaap-agent-conversation-store-helpers';
import { resolveLoopBudgetKey } from './qaap-agent-conversation-store-utils';

class FakeChild extends EventEmitter {
    readonly stdout = new EventEmitter();
    readonly stderr = new EventEmitter();
    constructor(readonly pid: number) {
        super();
    }
    out(text: string): void {
        this.stdout.emit('data', Buffer.from(text, 'utf8'));
    }
    exit(code: number | null, signal: NodeJS.Signals | null = null): void {
        this.emit('exit', code, signal);
    }
}

interface Timer { at: number; run: () => void; cancelled: boolean }

class TestableJobService extends QaapAgentBackgroundJobService {
    clock = 1_000_000;
    timers: Timer[] = [];
    children: FakeChild[] = [];
    spawned: QaapAgentBackgroundJobSpawnRequest[] = [];
    signals: Array<{ pid: number | undefined; signal: NodeJS.Signals }> = [];
    baseDir = '';
    spawnError: Error | undefined;
    /** Holders registered on the (fake) task sandbox, in order; `released` lists the ones let go. */
    held: string[] = [];
    released: string[] = [];
    holdFails = false;

    protected override holdSandbox(holderId: string): boolean {
        if (this.holdFails) {
            return false;
        }
        this.held.push(holderId);
        return true;
    }

    protected override releaseSandbox(holderId: string): void {
        this.released.push(holderId);
    }

    protected override async spawnJob(request: QaapAgentBackgroundJobSpawnRequest): Promise<QaapAgentBackgroundJobSpawned> {
        if (this.spawnError) {
            throw this.spawnError;
        }
        this.spawned.push(request);
        const child = new FakeChild(4000 + this.children.length);
        this.children.push(child);
        return { child: child as unknown as QaapAgentBackgroundJobChild };
    }

    protected override signalGroup(job: { readonly child: QaapAgentBackgroundJobChild }, signal: NodeJS.Signals): void {
        this.signals.push({ pid: job.child.pid, signal });
    }

    protected override logBaseDir(sandbox?: QaapTaskSandbox): string {
        return sandbox ? super.logBaseDir(sandbox) : this.baseDir;
    }

    jobIdentity(conversationId: string, jobId: string): unknown {
        return (this.live.get(`${conversationId}\0${jobId}`) as { identity?: unknown } | undefined)?.identity;
    }

    protected override now(): number {
        return this.clock;
    }

    protected override schedule(run: () => void, delayMs: number): { cancel(): void } {
        const timer: Timer = { at: this.clock + delayMs, run, cancelled: false };
        this.timers.push(timer);
        return { cancel: () => { timer.cancelled = true; } };
    }

    advance(ms: number): void {
        this.clock += ms;
        for (const timer of [...this.timers]) {
            if (!timer.cancelled && timer.at <= this.clock) {
                timer.cancelled = true;
                timer.run();
            }
        }
    }
}

interface Harness {
    readonly service: TestableJobService;
    readonly conversations: Map<string, QaapAgentConversation>;
    readonly posted: Array<{ conversationId: string; content: string; root: string; agentId: string }>;
    readonly events: Emitter<QaapAgentConversationEvent>;
    /** A user Stop on a conversation (the store fires this from `cancel`, idle conversations included). */
    readonly cancelRequests: Emitter<string>;
    activeTasks: Set<string>;
    spawnBudget: Map<string, number>;
    /** Loop spawns one root may take (the store's `hasLoopSpawnBudget`). */
    spawnLimit: number;
    sandboxed: boolean;
    sandbox: Partial<QaapTaskSandbox> | undefined;
}

/** Ends the agent's turn the way the store does: the conversation leaves `streaming` and the update is announced. */
function endTurn(h: Harness, conversationId = 'conv-a'): void {
    const next: QaapAgentConversation = { ...h.conversations.get(conversationId)!, status: 'idle' };
    h.conversations.set(conversationId, next);
    h.events.fire({ type: 'updated', conversation: toConversationSummary(next) });
}

function conversation(overrides: Partial<QaapAgentConversation> = {}): QaapAgentConversation {
    return {
        id: 'conv-a',
        cwd: '/repo',
        agentId: 'claude',
        ownerLogin: 'alice',
        title: 'Install',
        status: 'idle',
        createdAt: 1,
        updatedAt: 1,
        interactionModeId: 'agent',
        messages: [
            { id: 'u1', role: 'user', content: 'install deps and run the tests', createdAt: 10, turnAgentId: 'claude' },
            { id: 'a1', role: 'agent', content: 'Started npm install in the background.', createdAt: 20 },
        ],
        ...overrides,
    };
}

function createHarness(
    initial: QaapAgentConversation[] = [conversation()],
    conversations: Map<string, QaapAgentConversation> = new Map(initial.map(conv => [conv.id, conv])),
    serviceClass: new () => TestableJobService = TestableJobService,
): Harness {
    const events = new Emitter<QaapAgentConversationEvent>();
    const cancelRequests = new Emitter<string>();
    const posted: Harness['posted'] = [];
    const state = {
        activeTasks: new Set<string>(), spawnBudget: new Map<string, number>(), spawnLimit: 4, sandboxed: false,
        sandbox: undefined as Partial<QaapTaskSandbox> | undefined,
    };
    const ctx = {
        conversations,
        fire: (event: QaapAgentConversationEvent) => events.fire(event),
        schedulePersist: () => undefined,
    } as unknown as Parameters<typeof recordBackgroundJobsExtracted>[0];
    const store = {
        conversations,
        onDidChange: events.event,
        onDidRequestCancel: cancelRequests.event,
        whenReady: async () => undefined,
        get: (id: string) => conversations.get(id),
        recordBackgroundJobs: (id: string, mutate: (jobs: readonly QaapAgentBackgroundJob[]) => readonly QaapAgentBackgroundJob[]) =>
            recordBackgroundJobsExtracted(ctx, id, mutate),
        getActiveTaskIdsForConversation: (id: string) => state.activeTasks.has(id) ? ['task-1'] : [],
        resolveLoopBudgetKey: (conv: QaapAgentConversation, userMessageId: string) => resolveLoopBudgetKey(conv, userMessageId),
        hasLoopSpawnBudget: (root: string) => (state.spawnBudget.get(root) ?? 0) < state.spawnLimit,
        recordLoopSpawn: (root: string) => state.spawnBudget.set(root, (state.spawnBudget.get(root) ?? 0) + 1),
        postAutoContinueMessage: (conversationId: string, content: string, conv: QaapAgentConversation, root: string, agentId: string) => {
            posted.push({ conversationId, content, root, agentId });
            const message: QaapAgentMessage = { id: `auto-${posted.length}`, role: 'user', content, createdAt: 99, autoContinueRootMessageId: root };
            const next = { ...conversations.get(conversationId)!, status: 'streaming' as const, messages: [...conversations.get(conversationId)!.messages, message] };
            conversations.set(conversationId, next);
            return next;
        },
    };
    const service = new serviceClass();
    service.baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-bg-spec-'));
    Object.assign(service, {
        store,
        tenantSpawn: {
            agentSandboxFor: () => state.sandbox ?? (state.sandboxed ? { name: 'sbx' } : undefined),
            isContainerIsolationEnabled: () => false,
            resolveSpawnIdentity: () => ({}),
        },
    });
    (service as unknown as { init(): void }).init();
    return {
        service,
        conversations,
        posted,
        events,
        cancelRequests,
        get activeTasks(): Set<string> { return state.activeTasks; },
        set activeTasks(value: Set<string>) { state.activeTasks = value; },
        get spawnBudget(): Map<string, number> { return state.spawnBudget; },
        set spawnBudget(value: Map<string, number>) { state.spawnBudget = value; },
        get spawnLimit(): number { return state.spawnLimit; },
        set spawnLimit(value: number) { state.spawnLimit = value; },
        get sandboxed(): boolean { return state.sandboxed; },
        set sandboxed(value: boolean) { state.sandboxed = value; },
        get sandbox(): Partial<QaapTaskSandbox> | undefined { return state.sandbox; },
        set sandbox(value: Partial<QaapTaskSandbox> | undefined) { state.sandbox = value; },
    };
}

/** The `markLostJobs` that hydrated every conversation, kept as the oracle for what the head scan must still do. */
class HydratingJobService extends TestableJobService {
    override markLostJobs(): void {
        if (this.started) {
            return;
        }
        this.started = true;
        const now = this.now();
        const ids = [...this.store.conversations.keys()];
        for (const id of ids) {
            const conv = this.store.get(id);
            if (conv?.backgroundJobs?.some(job => isBackgroundJobActive(job) && !this.live.has(this.key(id, job.id)))) {
                this.store.recordBackgroundJobs(id, jobs => jobs.map(job => isBackgroundJobActive(job) && !this.live.has(this.key(id, job.id))
                    ? { ...job, state: 'lost' as const, endedAt: now, reportPending: true }
                    : job));
            }
        }
        for (const id of ids) {
            const conv = this.store.get(id);
            if (conv && this.hasReportPending(conv) && this.canResumeNow(conv)) {
                this.scheduleResume(id);
            }
        }
    }
}

/** A restored store: every row persisted, only `maxHot` kept in RAM, and each load from disk counted. */
function coldStore(initial: readonly QaapAgentConversation[], maxHot: number): { map: QaapTrackedConversationMap; loads: string[] } {
    const disk = new Map(initial.map(conv => [conv.id, JSON.stringify(conv)]));
    const loads: string[] = [];
    const map = new QaapTrackedConversationMap();
    for (const [id, raw] of disk) {
        map.load(id, JSON.parse(raw) as QaapAgentConversation, raw);
    }
    map.attachColdStorage({
        maxHotEntries: maxHot,
        loadRow: id => {
            loads.push(id);
            return JSON.parse(disk.get(id)!) as QaapAgentConversation;
        },
    });
    return { map, loads };
}

const persistedJob = (state: QaapAgentBackgroundJob['state'], reportPending?: boolean): QaapAgentBackgroundJob => ({
    id: 'bg-1', command: 'npm test', startedAt: 5, state, logPath: '/nonexistent/bg-1.log',
    ...(reportPending !== undefined ? { reportPending } : {}),
});

const caller = (conversationId = 'conv-a'): { conversationId: string; cwd: string } => ({ conversationId, cwd: '/repo' });

describe('QaapAgentBackgroundJobService', () => {
    let harnesses: Harness[] = [];
    const make = (initial?: QaapAgentConversation[], map?: Map<string, QaapAgentConversation>, serviceClass?: new () => TestableJobService): Harness => {
        const h = createHarness(initial, map, serviceClass);
        harnesses.push(h);
        return h;
    };
    afterEach(() => {
        for (const h of harnesses) {
            fs.rmSync(h.service.baseDir, { recursive: true, force: true });
        }
        harnesses = [];
    });

    it('runs a job, records it running, then succeeded with exit code and log, and resumes the idle agent once', async () => {
        const h = make();
        const job = await h.service.start(caller(), 'npm install');
        expect(job).to.deep.include({ id: 'bg-1', command: 'npm install', state: 'running' });
        expect(h.service.spawned[0]).to.deep.include({ cwd: '/repo', jobId: 'bg-1' });
        // An install runs holding the project install lock (qaap-project-install-lock.spec.ts).
        expect(h.service.spawned[0].command).to.contain('\nnpm install\n').and.contain('qaap-install.lock');
        expect(toConversationSummary(h.conversations.get('conv-a')!).backgroundJobs?.map(j => j.id)).to.deep.equal(['bg-1']);

        h.service.children[0].out('\u001b[32madded 1200 packages\u001b[0m\n');
        h.service.advance(6 * 60_000);
        h.service.children[0].exit(0);

        const settled = h.conversations.get('conv-a')!.backgroundJobs![0];
        expect(settled).to.deep.include({ state: 'succeeded', exitCode: 0 });
        expect(toConversationSummary(h.conversations.get('conv-a')!).backgroundJobs).to.equal(undefined);
        expect(fs.readFileSync(job.logPath, 'utf8')).to.contain('added 1200 packages');
        expect(h.service.readLog('conv-a', 'bg-1', 5)).to.contain('added 1200 packages').and.not.contain('\u001b');

        expect(h.posted).to.have.length(0);
        h.service.advance(QAAP_AGENT_BG_RESUME_DELAY_MS);
        expect(h.posted).to.have.length(1);
        expect(h.posted[0]).to.deep.include({ conversationId: 'conv-a', root: 'u1', agentId: 'claude' });
        expect(h.posted[0].content).to.contain(QAAP_AGENT_BG_RESUME_MARKER)
            .and.contain('Job bg-1 · exit 0 · after 6 min')
            .and.contain('Command: npm install')
            .and.contain('qaaq-bg logs bg-1')
            .and.contain('added 1200 packages')
            .and.contain('Do not start it again unless it failed');
        expect(h.posted[0].content).not.to.contain(job.logPath);
        h.service.advance(QAAP_AGENT_BG_RESUME_DELAY_MS * 2);
        expect(h.posted).to.have.length(1);
    });

    it('resumes as each job ends, naming the jobs still running, and again when the last one ends', async () => {
        const h = make();
        await h.service.start(caller(), 'npm install');
        await h.service.start(caller(), 'npm run build');
        h.service.children[0].exit(1);
        h.service.advance(QAAP_AGENT_BG_RESUME_DELAY_MS);
        expect(h.posted).to.have.length(1);
        // chai keeps `not` for the rest of the chain: the negated check goes last.
        expect(h.posted[0].content).to.contain('Job bg-1 · exit 1')
            .and.contain('Still running in the background (you will be resumed again when they end): bg-2 (npm run build)')
            .and.not.contain('Job bg-2 · exit');
        endTurn(h);
        h.service.children[1].exit(0);
        h.service.advance(QAAP_AGENT_BG_RESUME_DELAY_MS);
        expect(h.posted).to.have.length(2);
        expect(h.posted[1].content).to.contain('Job bg-2 · exit 0')
            .and.not.contain('Job bg-1 · exit 1')
            .and.not.contain('Still running');
    });

    it('reports a job that ends during a streaming turn when the turn ends, not before', async () => {
        const h = make([conversation({ status: 'streaming' })]);
        await h.service.start(caller(), 'npm ci');
        h.service.children[0].exit(0);
        h.service.advance(QAAP_AGENT_BG_RESUME_DELAY_MS);
        expect(h.posted).to.have.length(0);
        expect(h.service.list('conv-a')[0].reportPending).to.equal(true);
        endTurn(h);
        h.service.advance(QAAP_AGENT_BG_RESUME_DELAY_MS);
        expect(h.posted).to.have.length(1);
        expect(h.posted[0].content).to.contain('Job bg-1 · exit 0');
        expect(h.service.list('conv-a')[0].reportPending).to.equal(false);
    });

    it('does not report or resume for a conversation whose lease is held by the other side', async () => {
        const h = make([conversation({ status: 'streaming', handoff: { state: 'cloud', epoch: 2 } as QaapAgentConversation['handoff'] })]);
        await h.service.start(caller(), 'npm ci');
        h.service.children[0].exit(0);
        endTurn(h);
        h.service.advance(QAAP_AGENT_BG_RESUME_DELAY_MS * 2);
        expect(h.posted).to.have.length(0);
    });

    it('does not report a streaming-turn job the agent already looked at, and reports only the unobserved one', async () => {
        const h = make([conversation({ status: 'streaming' })]);
        await h.service.start(caller(), 'npm ci');
        await h.service.start(caller(), 'npm test');
        h.service.children[0].exit(0);
        h.service.children[1].exit(0);
        // `qaaq-bg status bg-1` / `qaaq-bg logs bg-1` during the turn.
        h.service.markObserved('conv-a', ['bg-1']);
        expect(h.service.list('conv-a').map(job => job.reportPending)).to.deep.equal([false, true]);
        endTurn(h);
        h.service.advance(QAAP_AGENT_BG_RESUME_DELAY_MS);
        expect(h.posted).to.have.length(1);
        expect(h.posted[0].content).to.contain('Job bg-2 · exit 0').and.not.contain('Job bg-1');
    });

    it('does not report anything when the agent saw every ended job (`qaaq-bg status` without an id) before the turn ended', async () => {
        const h = make([conversation({ status: 'streaming' })]);
        await h.service.start(caller(), 'npm ci');
        h.service.children[0].exit(0);
        h.service.markObserved('conv-a');
        endTurn(h);
        h.service.advance(QAAP_AGENT_BG_RESUME_DELAY_MS);
        expect(h.posted).to.have.length(0);
    });

    it('does not resume for pending messages, non-autonomous modes, an exhausted budget or an active task (and keeps the report pending)', async () => {
        const pending = make([conversation({ pendingUserMessages: [{ id: 'p1', content: 'also lint', createdAt: 30 }] as QaapAgentConversation['pendingUserMessages'] })]);
        await pending.service.start(caller(), 'npm ci');
        pending.service.children[0].exit(0);
        pending.service.advance(QAAP_AGENT_BG_RESUME_DELAY_MS);
        expect(pending.posted).to.have.length(0);

        for (const overrides of [{ interactionModeId: 'plan' }, { autoApprove: false }, { approvalPolicyId: 'request-approval' }]) {
            const manual = make([conversation(overrides)]);
            await manual.service.start(caller(), 'npm ci');
            manual.service.children[0].exit(0);
            manual.service.advance(QAAP_AGENT_BG_RESUME_DELAY_MS);
            expect(manual.posted, JSON.stringify(overrides)).to.have.length(0);
        }

        const priorResumes: QaapAgentMessage[] = [1, 2, 3].map(n => ({
            id: `r${n}`, role: 'user', content: `${QAAP_AGENT_BG_RESUME_MARKER}\n\nprevious`, createdAt: 30 + n, autoContinueRootMessageId: 'u1',
        }));
        const capped = make([conversation({ messages: [...conversation().messages, ...priorResumes] })]);
        await capped.service.start(caller(), 'npm ci');
        capped.service.children[0].exit(0);
        capped.service.advance(QAAP_AGENT_BG_RESUME_DELAY_MS);
        expect(capped.posted).to.have.length(0);

        const budget = make();
        budget.spawnBudget.set('u1', 4);
        await budget.service.start(caller(), 'npm ci');
        budget.service.children[0].exit(0);
        budget.service.advance(QAAP_AGENT_BG_RESUME_DELAY_MS);
        expect(budget.posted).to.have.length(0);

        const active = make();
        await active.service.start(caller(), 'npm ci');
        active.activeTasks.add('conv-a');
        active.service.children[0].exit(0);
        active.service.advance(QAAP_AGENT_BG_RESUME_DELAY_MS);
        expect(active.posted).to.have.length(0);
    });

    it('cancels a pending resume when the user sends a message, clears the report and keeps the job visible', async () => {
        const h = make();
        await h.service.start(caller(), 'npm ci');
        h.service.children[0].exit(0);
        expect(h.service.list('conv-a')[0].reportPending).to.equal(true);
        const message: QaapAgentMessage = { id: 'u2', role: 'user', content: 'actually, stop', createdAt: 50 };
        h.conversations.set('conv-a', { ...h.conversations.get('conv-a')!, messages: [...h.conversations.get('conv-a')!.messages, message] });
        h.events.fire({ type: 'message', conversationId: 'conv-a', cwd: '/repo', message });
        h.service.advance(QAAP_AGENT_BG_RESUME_DELAY_MS);
        expect(h.posted).to.have.length(0);
        expect(h.service.list('conv-a')[0]).to.deep.include({ state: 'succeeded', reportPending: false });
        expect(toConversationSummary(h.conversations.get('conv-a')!).backgroundJobs?.map(j => j.id)).to.equal(undefined);
    });

    it('drops the pending reports when the user presses Stop, stops the jobs still running and posts nothing', async () => {
        const h = make();
        await h.service.start(caller(), 'npm run build');
        await h.service.start(caller(), 'gh run watch 1 --exit-status');
        h.service.children[0].exit(0);
        h.cancelRequests.fire('conv-a');
        h.service.children[1].exit(null, 'SIGTERM');
        h.service.advance(QAAP_AGENT_BG_RESUME_DELAY_MS);
        expect(h.posted).to.have.length(0);
        expect(h.service.list('conv-a').map(job => ({ id: job.id, state: job.state, reportPending: job.reportPending }))).to.deep.equal([
            { id: 'bg-1', state: 'succeeded', reportPending: false },
            { id: 'bg-2', state: 'stopped', reportPending: undefined },
        ]);
    });

    it('gives a root turn one resume per job it started (at least three), as long as the loop budget allows', async () => {
        const h = make();
        for (let i = 0; i < 4; i++) {
            await h.service.start(caller(), `step ${i}`);
            h.service.children[i].exit(0);
            h.service.advance(QAAP_AGENT_BG_RESUME_DELAY_MS);
            endTurn(h);
        }
        expect(h.posted).to.have.length(4);
        expect(h.posted.map(post => post.root)).to.deep.equal(['u1', 'u1', 'u1', 'u1']);
    });

    it('caps the resumes of one root turn at the hard cap, however many jobs it started', async () => {
        expect(QAAP_AGENT_BG_MAX_RESUMES_HARD_CAP).to.equal(10);
        const h = make();
        h.spawnLimit = 50;
        for (let i = 0; i < 12; i++) {
            await h.service.start(caller(), `step ${i}`);
            h.service.children[i].exit(0);
            h.service.advance(QAAP_AGENT_BG_RESUME_DELAY_MS);
            endTurn(h);
        }
        expect(h.posted).to.have.length(QAAP_AGENT_BG_MAX_RESUMES_HARD_CAP);
        expect(h.service.list('conv-a').some(job => job.reportPending)).to.equal(false);
    });

    it('enforces the per-conversation and per-backend caps', async () => {
        const many = Array.from({ length: 5 }, (_, i) => conversation({ id: `conv-${i}` }));
        const h = make(many);
        for (let i = 0; i < 3; i++) {
            await h.service.start(caller('conv-0'), `job ${i}`);
        }
        let error: unknown;
        try {
            await h.service.start(caller('conv-0'), 'one too many');
        } catch (e) {
            error = e;
        }
        expect((error as { status?: number }).status).to.equal(429);
        for (const id of ['conv-1', 'conv-2']) {
            for (let i = 0; i < 3; i++) {
                await h.service.start(caller(id), `job ${i}`);
            }
        }
        await h.service.start(caller('conv-3'), 'tenth');
        error = undefined;
        try {
            await h.service.start(caller('conv-4'), 'eleventh');
        } catch (e) {
            error = e;
        }
        expect((error as { status?: number }).status).to.equal(429);
        expect(h.service.spawned).to.have.length(10);
    });

    it('caps watchers apart from jobs: 3 per conversation and 10 per backend, and neither kind counts toward the other', async () => {
        const many = Array.from({ length: 5 }, (_, i) => conversation({ id: `conv-${i}` }));
        const h = make(many);
        const refusal = async (conversationId: string, command: string, kind?: 'watch'): Promise<{ status?: number; message?: string } | undefined> => {
            try {
                await h.service.start(caller(conversationId), command, kind);
                return undefined;
            } catch (error) {
                return error as { status?: number; message?: string };
            }
        };
        for (let i = 0; i < 3; i++) {
            await h.service.start(caller('conv-0'), `gh run watch ${i}`, 'watch');
        }
        const fourthWatcher = await refusal('conv-0', 'gh run watch 9', 'watch');
        expect(fourthWatcher?.status).to.equal(429);
        expect(fourthWatcher?.message).to.contain('already runs 3 watchers');
        // Watchers take no job slot: the conversation still starts its three jobs ...
        for (let i = 0; i < 3; i++) {
            await h.service.start(caller('conv-0'), `job ${i}`);
        }
        // ... and then refuses a fourth job with the job message.
        const fourthJob = await refusal('conv-0', 'one job too many');
        expect(fourthJob?.status).to.equal(429);
        expect(fourthJob?.message).to.contain('already runs 3 background jobs');
        // Ten watchers on the backend (3 + 3 + 3 + 1): the eleventh is refused, a job of another conversation still starts.
        for (const id of ['conv-1', 'conv-2']) {
            for (let i = 0; i < 3; i++) {
                await h.service.start(caller(id), `gh run watch ${i}`, 'watch');
            }
        }
        await h.service.start(caller('conv-3'), 'gh run watch tenth', 'watch');
        const eleventhWatcher = await refusal('conv-4', 'gh run watch eleventh', 'watch');
        expect(eleventhWatcher?.status).to.equal(429);
        expect(eleventhWatcher?.message).to.contain('Too many watchers');
        expect(await refusal('conv-4', 'npm ci')).to.equal(undefined);
        // 6 (conv-0) + 6 (conv-1, conv-2) + 1 (conv-3) + 1 job (conv-4).
        expect(h.service.spawned).to.have.length(14);
    });

    it('gives a watcher six hours where a job gets 120 minutes, logs the limit it hit and resumes the agent like a job', async () => {
        const h = make();
        await h.service.start(caller(), 'gh run watch 42 --exit-status', 'watch');
        expect(h.service.list('conv-a')[0]).to.deep.include({ id: 'bg-1', kind: 'watch', state: 'running' });
        h.service.advance(QAAP_AGENT_BG_MAX_LIFETIME_MS);
        expect(h.service.signals).to.deep.equal([]);
        h.service.advance(QAAP_AGENT_BG_MAX_WATCH_LIFETIME_MS - QAAP_AGENT_BG_MAX_LIFETIME_MS);
        expect(h.service.signals).to.deep.equal([{ pid: 4000, signal: 'SIGTERM' }]);
        h.service.children[0].exit(null, 'SIGTERM');
        expect(h.service.list('conv-a')[0].state).to.equal('timed-out');
        expect(h.service.readLog('conv-a', 'bg-1')).to.contain('timed out after 360 min');
        h.service.advance(QAAP_AGENT_BG_RESUME_DELAY_MS);
        expect(h.posted).to.have.length(1);
        expect(h.posted[0].content).to.contain('Job bg-1 · timed out (360 min limit) · after 360 min')
            .and.contain('Command (watcher): gh run watch 42 --exit-status');
    });

    it('a watcher that ends resumes the agent like a job, naming it as a watcher', async () => {
        const h = make();
        await h.service.start(caller(), 'gh run watch 42 --exit-status', 'watch');
        h.service.children[0].out('completed success\n');
        h.service.advance(4 * 60_000);
        h.service.children[0].exit(0);
        expect(h.service.list('conv-a')[0]).to.deep.include({ id: 'bg-1', kind: 'watch', state: 'succeeded', exitCode: 0 });
        h.service.advance(QAAP_AGENT_BG_RESUME_DELAY_MS);
        expect(h.posted).to.have.length(1);
        expect(h.posted[0].content).to.contain('Job bg-1 · exit 0 · after 4 min')
            .and.contain('Command (watcher): gh run watch 42 --exit-status')
            .and.contain('completed success');
    });

    it('quotes the root user request in the resume prompt, so the agent answers in the user\'s language', async () => {
        const request = 'Instala las dependencias y ejecuta las pruebas, "ya"';
        const h = make([conversation({
            messages: [
                { id: 'u1', role: 'user', content: request, createdAt: 10, turnAgentId: 'claude' },
                { id: 'a1', role: 'agent', content: 'Empiezo.', createdAt: 20 },
            ],
        })]);
        await h.service.start(caller(), 'npm install');
        h.service.children[0].exit(0);
        h.service.advance(QAAP_AGENT_BG_RESUME_DELAY_MS);
        expect(h.posted).to.have.length(1);
        expect(h.posted[0].content)
            .to.contain('The user\'s request, in their own words (answer in this language): "Instala las dependencias y ejecuta las pruebas, \'ya\'"')
            .and.contain('reply in the language of the user\'s request quoted above')
            .and.not.contain('not in English unless');
    });

    it('takes the user request from the newest real user message when the root is missing or is a resume', () => {
        const h = make();
        const resumeUserRequest = (h.service as unknown as {
            resumeUserRequest(conv: QaapAgentConversation, root: string): string | undefined;
        }).resumeUserRequest.bind(h.service);
        const conv = conversation({
            messages: [
                { id: 'u1', role: 'user', content: 'first request', createdAt: 10 },
                { id: 'u2', role: 'user', content: `${QAAP_AGENT_BG_RESUME_MARKER}\n\nold resume`, createdAt: 20 },
                { id: 'u3', role: 'user', content: 'auto continue', createdAt: 30, autoContinueRootMessageId: 'u1' },
            ],
        });
        expect(resumeUserRequest(conv, 'u1')).to.equal('first request');
        expect(resumeUserRequest(conv, 'missing')).to.equal('first request');
        expect(resumeUserRequest(conversation({ messages: [] }), 'missing')).to.equal(undefined);
    });

    it('stop signals the whole group, escalates to SIGKILL after the grace, records stopped and does not resume', async () => {
        const h = make();
        await h.service.start(caller(), 'npm test');
        h.service.stop('conv-a', 'bg-1');
        expect(h.service.signals).to.deep.equal([{ pid: 4000, signal: 'SIGTERM' }]);
        h.service.advance(QAAP_AGENT_BG_KILL_GRACE_MS);
        expect(h.service.signals.map(s => s.signal)).to.deep.equal(['SIGTERM', 'SIGKILL']);
        h.service.children[0].exit(null, 'SIGKILL');
        expect(h.service.list('conv-a')[0]).to.deep.include({ state: 'stopped', stoppedBy: 'user' });
        h.service.advance(QAAP_AGENT_BG_RESUME_DELAY_MS);
        expect(h.posted).to.have.length(0);
    });

    it('stop returns at once with the job stopping (still active), keeps the SIGKILL deadline on a repeat and leaves a stopped trace', async () => {
        const h = make();
        await h.service.start(caller(), 'sleep 120');
        const returned = h.service.stop('conv-a', 'bg-1', 'agent');
        expect(returned).to.deep.include({ state: 'stopping', stoppedBy: 'agent' });
        const summary = toConversationSummary(h.conversations.get('conv-a')!);
        expect(summary.backgroundJobs?.map(j => j.state)).to.deep.equal(['stopping']);
        expect(QAAP_AGENT_BG_KILL_GRACE_MS).to.be.at.most(3000);
        h.service.advance(QAAP_AGENT_BG_KILL_GRACE_MS - 1000);
        h.service.stop('conv-a', 'bg-1');
        h.service.advance(1000);
        expect(h.service.signals.map(s => s.signal)).to.deep.equal(['SIGTERM', 'SIGKILL']);
        h.service.children[0].exit(null, 'SIGKILL');
        const settled = h.service.list('conv-a')[0];
        expect(settled).to.deep.include({ state: 'stopped', stoppedBy: 'agent' });
        // The stopped job stays on the summary as a trace until the user writes again.
        expect(toConversationSummary(h.conversations.get('conv-a')!).backgroundJobs?.map(j => j.state)).to.deep.equal(['stopped']);
        expect(h.service.readLog('conv-a', 'bg-1')).to.contain('stopped by the agent');
        h.service.advance(QAAP_AGENT_BG_RESUME_DELAY_MS);
        expect(h.posted).to.have.length(0);
    });

    it('deleting a conversation stops its jobs, and its worktree can wait until the last one ended', async () => {
        const h = make([conversation(), conversation({ id: 'conv-b' })]);
        await h.service.start(caller(), 'npm test');
        await h.service.start(caller('conv-b'), 'npm test');
        expect(h.service.waitForJobsExit('conv-none', 1000)).to.equal(undefined);
        h.events.fire({ type: 'deleted', conversationId: 'conv-a', cwd: '/repo' });
        const exit = h.service.waitForJobsExit('conv-a', 60_000);
        expect(h.service.signals).to.deep.equal([{ pid: 4000, signal: 'SIGTERM' }]);
        h.service.children[0].exit(null, 'SIGTERM');
        expect(await exit).to.equal(true);
        expect(h.service.waitForJobsExit('conv-a', 1000)).to.equal(undefined);
        expect(h.service.waitForJobsExit('conv-b', 0)).to.not.equal(undefined);
    });

    it('a Stop on the idle conversation stops its running job at once, which settles stopped and never resumes the agent', async () => {
        const h = make();
        await h.service.start(caller(), 'npm test');
        h.cancelRequests.fire('conv-a');
        expect(h.conversations.get('conv-a')!.backgroundJobs![0]).to.deep.include({ state: 'stopping', stoppedBy: 'user' });
        expect(h.service.signals.map(signal => signal.signal)).to.deep.equal(['SIGTERM']);
        // The process exits 0 after the signal: the job still ends as stopped, so nothing is reported to the agent.
        h.service.children[0].exit(0);
        expect(h.conversations.get('conv-a')!.backgroundJobs![0]).to.deep.include({ state: 'stopped', stoppedBy: 'user' });
        expect(h.service.hasPendingResume('conv-a')).to.equal(false);
        h.service.advance(QAAP_AGENT_BG_RESUME_DELAY_MS * 4);
        expect(h.posted).to.have.length(0);
    });

    it('a Stop drops the resume a finished job was waiting to post', async () => {
        const h = make();
        await h.service.start(caller(), 'npm ci');
        h.service.children[0].exit(0);
        expect(h.service.hasPendingResume('conv-a')).to.equal(true);
        h.cancelRequests.fire('conv-a');
        expect(h.service.hasPendingResume('conv-a')).to.equal(false);
        h.service.advance(QAAP_AGENT_BG_RESUME_DELAY_MS);
        expect(h.posted).to.have.length(0);
    });

    it('a job end whose resume is refused still announces the change, so waiters re-read the conversation', async () => {
        const h = make([conversation({ interactionModeId: 'plan' })]);
        await h.service.start(caller(), 'npm ci');
        const updated: string[] = [];
        h.events.event(event => {
            if (event.type === 'updated') {
                updated.push(event.conversation.id);
            }
        });
        h.service.children[0].exit(0);
        expect(h.service.hasPendingResume('conv-a')).to.equal(true);
        const before = updated.length;
        h.service.advance(QAAP_AGENT_BG_RESUME_DELAY_MS);
        expect(h.posted).to.have.length(0);
        expect(h.service.hasPendingResume('conv-a')).to.equal(false);
        expect(updated.length).to.be.greaterThan(before);
    });

    it('never lets one conversation see or stop another conversation\'s jobs', async () => {
        const h = make([conversation(), conversation({ id: 'conv-b' })]);
        await h.service.start(caller('conv-a'), 'npm ci');
        expect(h.service.list('conv-b')).to.deep.equal([]);
        expect(h.service.find('conv-b', 'bg-1')).to.equal(undefined);
        expect(() => h.service.stop('conv-b', 'bg-1')).to.throw('No background job bg-1');
        expect(() => h.service.readLog('conv-b', 'bg-1')).to.throw('No background job bg-1');
        expect(h.service.signals).to.deep.equal([]);
    });

    it('times out after the max lifetime, kills the group and reports "timed out" to the agent', async () => {
        const h = make();
        await h.service.start(caller(), 'npm run e2e');
        h.service.advance(QAAP_AGENT_BG_MAX_LIFETIME_MS);
        expect(h.service.signals[0]).to.deep.equal({ pid: 4000, signal: 'SIGTERM' });
        h.service.children[0].exit(null, 'SIGTERM');
        expect(h.service.list('conv-a')[0].state).to.equal('timed-out');
        h.service.advance(QAAP_AGENT_BG_RESUME_DELAY_MS);
        expect(h.posted).to.have.length(1);
        expect(h.posted[0].content).to.contain('timed out (120 min limit)');
    });

    it('marks jobs persisted as running as lost on startup', async () => {
        const h = make([conversation({
            backgroundJobs: [
                { id: 'bg-1', command: 'npm ci', startedAt: 1, state: 'running', logPath: '/tmp/x.log' },
                { id: 'bg-2', command: 'npm test', startedAt: 1, state: 'succeeded', exitCode: 0, endedAt: 2, logPath: '/tmp/y.log' },
            ],
        })]);
        h.service.onStart();
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(h.service.list('conv-a').map(job => job.state)).to.deep.equal(['lost', 'succeeded']);
        expect(h.service.list('conv-a').map(job => job.reportPending)).to.deep.equal([true, undefined]);
        // Ids continue after the persisted ones.
        const next = await h.service.start(caller(), 'npm ci');
        expect(next.id).to.equal('bg-3');
    });

    it('reports the job a restart lost and the jobs that ended before it unreported, in one resume', async () => {
        const h = make([conversation({
            backgroundJobs: [
                { id: 'bg-1', command: 'npm run deploy', startedAt: 1, state: 'running', logPath: '/tmp/x.log' },
                { id: 'bg-2', command: 'npm run build', startedAt: 2, state: 'succeeded', exitCode: 0, endedAt: 3, logPath: '/tmp/y.log', reportPending: true },
            ],
        })]);
        h.service.onStart();
        await new Promise(resolve => setTimeout(resolve, 0));
        h.service.advance(QAAP_AGENT_BG_RESUME_DELAY_MS);
        expect(h.posted).to.have.length(1);
        expect(h.posted[0].content).to.contain('Job bg-1 · lost (the Qaap backend restarted; the process is gone)')
            .and.contain('Job bg-2 · exit 0')
            .and.not.contain('Still running');
        expect(h.service.list('conv-a').map(job => job.reportPending)).to.deep.equal([false, false]);
    });

    it('does not resume after a restart while the conversation still streams; the turn end reports it', async () => {
        const h = make([conversation({
            status: 'streaming',
            backgroundJobs: [{ id: 'bg-1', command: 'npm ci', startedAt: 1, state: 'succeeded', exitCode: 0, endedAt: 2, logPath: '/tmp/y.log', reportPending: true }],
        })]);
        h.service.onStart();
        await new Promise(resolve => setTimeout(resolve, 0));
        h.service.advance(QAAP_AGENT_BG_RESUME_DELAY_MS);
        expect(h.posted).to.have.length(0);
        endTurn(h);
        h.service.advance(QAAP_AGENT_BG_RESUME_DELAY_MS);
        expect(h.posted).to.have.length(1);
        expect(h.posted[0].content).to.contain('Job bg-1 · exit 0');
    });

    it('refuses a sandbox that shares no directory with the backend, and caps the log file', async () => {
        const sandboxed = make();
        sandboxed.sandboxed = true;
        let error: unknown;
        try {
            await sandboxed.service.start(caller(), 'npm ci');
        } catch (e) {
            error = e;
        }
        expect(String((error as Error).message)).to.contain('shares a directory with the backend');
        expect(sandboxed.service.spawned).to.have.length(0);

        const h = make();
        const job = await h.service.start(caller(), 'yes');
        const chunk = 'y'.repeat(1024 * 1024);
        for (let i = 0; i < 12; i++) {
            h.service.children[0].out(chunk);
        }
        h.service.children[0].exit(0);
        const size = fs.statSync(job.logPath).size;
        expect(size).to.be.lessThan(10 * 1024 * 1024 + 200);
        expect(fs.readFileSync(job.logPath, 'utf8')).to.contain('log limit reached');
    });

    it('keeps at most 10 jobs per conversation, dropping the oldest finished ones', async () => {
        const h = make();
        for (let i = 0; i < 12; i++) {
            await h.service.start(caller(), `step ${i}`);
            h.service.children[i].exit(0);
        }
        const ids = h.service.list('conv-a').map(job => job.id);
        expect(ids).to.have.length(10);
        expect(ids[0]).to.equal('bg-3');
        expect(ids[9]).to.equal('bg-12');
    });

    // Task sandboxes are Linux/macOS only (they fail closed on win32) and these specs assert POSIX modes.
    (process.platform === 'win32' ? describe.skip : describe)('in a task sandbox', () => {
        const sandboxFor = (): Partial<QaapTaskSandbox> => {
            const sharedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-bg-shared-'));
            fs.chmodSync(sharedRoot, 0o777);
            return { name: 'qaap-task-abc', root: '/repo', sharedRoot };
        };

        it('runs the job through the sandbox exec, captures its exit code, logs below sharedRoot and holds the sandbox until it ends', async () => {
            const h = make();
            h.sandbox = sandboxFor();
            try {
                const job = await h.service.start(caller(), 'npm install');
                expect(h.service.spawned[0].sandbox?.name).to.equal('qaap-task-abc');
                expect(job.logPath.startsWith(path.join(h.sandbox.sharedRoot!, '.qaap-bg') + path.sep)).to.equal(true);
                expect((fs.statSync(path.join(h.sandbox.sharedRoot!, '.qaap-bg')).mode & 0o777).toString(8)).to.equal('711');
                expect(h.service.held).to.have.length(1);
                expect(h.service.released).to.deep.equal([]);
                // The local child is the backend-owned exec client: no agent-uid relay identity.
                expect(h.service.jobIdentity('conv-a', 'bg-1')).to.equal(undefined);

                h.service.children[0].out('ERR! peer dep\n');
                h.service.children[0].exit(3);
                expect(h.service.list('conv-a')[0]).to.deep.include({ state: 'failed', exitCode: 3 });
                expect(h.service.released).to.deep.equal(h.service.held);
                expect(h.service.readLog('conv-a', 'bg-1')).to.contain('ERR! peer dep');
                h.service.advance(QAAP_AGENT_BG_RESUME_DELAY_MS);
                expect(h.posted[0].content).to.contain('Job bg-1 · exit 3');
                expect(h.posted[0].content).not.to.contain(job.logPath);
            } finally {
                fs.rmSync(h.sandbox.sharedRoot!, { recursive: true, force: true });
            }
        });

        it('stop signals the exec client (which ends the job group inside the sandbox) and releases the sandbox even if no exit is reported', async () => {
            const h = make();
            h.sandbox = sandboxFor();
            try {
                await h.service.start(caller(), 'npm test');
                h.service.stop('conv-a', 'bg-1');
                expect(h.service.signals[0]).to.deep.equal({ pid: 4000, signal: 'SIGTERM' });
                h.service.advance(QAAP_AGENT_BG_KILL_GRACE_MS);
                expect(h.service.signals.map(entry => entry.signal)).to.deep.equal(['SIGTERM', 'SIGKILL']);
                expect(h.service.released).to.deep.equal([]);
                h.service.advance(QAAP_AGENT_BG_FORCE_SETTLE_MS);
                expect(h.service.list('conv-a')[0].state).to.equal('stopped');
                expect(h.service.released).to.deep.equal(h.service.held);
            } finally {
                fs.rmSync(h.sandbox.sharedRoot!, { recursive: true, force: true });
            }
        });

        it('refuses when the sandbox already ended, without spawning', async () => {
            const h = make();
            h.sandbox = sandboxFor();
            h.service.holdFails = true;
            try {
                let error: unknown;
                try {
                    await h.service.start(caller(), 'npm ci');
                } catch (e) {
                    error = e;
                }
                expect((error as { status?: number }).status).to.equal(409);
                expect(h.service.spawned).to.have.length(0);
            } finally {
                fs.rmSync(h.sandbox.sharedRoot!, { recursive: true, force: true });
            }
        });

        it('refuses a log base the backend does not own or others can write', async () => {
            const h = make();
            h.sandbox = sandboxFor();
            try {
                fs.mkdirSync(path.join(h.sandbox.sharedRoot!, '.qaap-bg'), { mode: 0o777 });
                fs.chmodSync(path.join(h.sandbox.sharedRoot!, '.qaap-bg'), 0o777);
                let error: unknown;
                try {
                    await h.service.start(caller(), 'npm ci');
                } catch (e) {
                    error = e;
                }
                expect(String((error as Error).message)).to.contain('only the backend can write');
                expect(h.service.held).to.deep.equal([]);
            } finally {
                fs.rmSync(h.sandbox.sharedRoot!, { recursive: true, force: true });
            }
        });
    });

    it('never reads a log replaced by a link or another file', async function (): Promise<void> {
        if (process.platform === 'win32') {
            this.skip(); // creating symlinks needs elevated rights on Windows runners
        }
        const h = make();
        const job = await h.service.start(caller(), 'echo hi');
        h.service.children[0].out('hi\n');
        h.service.children[0].exit(0);
        expect(h.service.readLog('conv-a', 'bg-1')).to.contain('hi');
        const secret = path.join(h.service.baseDir, 'secret.txt');
        fs.writeFileSync(secret, 'top secret\n');
        fs.rmSync(job.logPath);
        fs.symlinkSync(secret, job.logPath);
        expect(h.service.readLog('conv-a', 'bg-1')).to.equal('');
        fs.rmSync(job.logPath);
        fs.copyFileSync(secret, job.logPath);
        expect(h.service.readLog('conv-a', 'bg-1')).to.equal('');
    });

    it('counts running jobs for the busy probe, per owner', async () => {
        const h = make([conversation(), conversation({ id: 'conv-b', ownerLogin: 'bob' })]);
        await h.service.start(caller('conv-a'), 'npm ci');
        await h.service.start(caller('conv-b'), 'npm ci');
        expect(h.service.runningJobCount()).to.equal(2);
        expect(h.service.runningJobCount('Alice')).to.equal(1);
        h.service.children[0].exit(0);
        expect(h.service.runningJobCount('alice')).to.equal(0);
    });

    it('strips ANSI escapes', () => {
        expect(stripAnsi('\u001b[1m\u001b[31mERR\u001b[0m ok')).to.equal('ERR ok');
    });
    it('reloads from disk only the conversations with a job to settle or report after a restart', () => {
        const initial = Array.from({ length: 60 }, (_, index) => conversation({ id: `conv-${index}` }));
        initial[3] = conversation({ id: 'conv-3', backgroundJobs: [persistedJob('running')] });
        initial[7] = conversation({ id: 'conv-7', backgroundJobs: [persistedJob('succeeded', true)] });
        initial[9] = conversation({ id: 'conv-9', backgroundJobs: [persistedJob('succeeded')] });
        const { map, loads } = coldStore(initial, 2);
        const h = make(initial, map);
        h.service.markLostJobs();
        expect([...new Set(loads)].sort()).to.deep.equal(['conv-3', 'conv-7']);
        expect(loads).to.have.length(2);
        h.service.advance(QAAP_AGENT_BG_RESUME_DELAY_MS);
        expect(h.posted.map(post => post.conversationId).sort()).to.deep.equal(['conv-3', 'conv-7']);
        expect(map.get('conv-3')!.backgroundJobs![0].state).to.equal('lost');
    });

    it('settles and resumes the same as the hydrating sweep on random restored stores', () => {
        let seed = 11;
        const pick = <T>(values: readonly T[]): T => values[(seed = (seed * 48271) % 2147483647) % values.length];
        const states = ['running', 'stopping', 'succeeded', 'failed', 'stopped', 'timed-out', 'lost'] as const;
        for (let round = 0; round < 40; round++) {
            const initial = Array.from({ length: 30 }, (_, index) => {
                const jobs = Array.from({ length: pick([0, 0, 0, 1, 2]) }, (_unused, job) =>
                    ({ ...persistedJob(pick(states), pick([undefined, false, true])), id: `bg-${job + 1}` }));
                return conversation({
                    id: `conv-${index}`,
                    status: pick(['idle', 'idle', 'idle', 'failed', 'streaming']),
                    archived: pick([false, false, false, true]),
                    interactionModeId: pick(['agent', 'agent', 'agent', 'plan']),
                    ...(jobs.length ? { backgroundJobs: jobs } : {}),
                });
            });
            const busy = initial.filter(() => pick([true, false, false, false, false, false])).map(conv => conv.id);
            const touched = initial.filter(() => pick([true, false, false, false])).map(conv => conv.id);
            const run = (serviceClass: new () => TestableJobService) => {
                const { map } = coldStore(initial, 4);
                const h = make(initial, map, serviceClass);
                h.activeTasks = new Set(busy);
                // Hot rows changed in place are read from the live object, not from what was on disk or evicted.
                for (const id of touched) {
                    const conv = map.get(id)!;
                    (conv as { backgroundJobs?: readonly QaapAgentBackgroundJob[] }).backgroundJobs = [persistedJob('running')];
                }
                h.service.markLostJobs();
                h.service.advance(QAAP_AGENT_BG_RESUME_DELAY_MS);
                return {
                    jobs: initial.map(conv => map.get(conv.id)!.backgroundJobs),
                    posted: h.posted.map(post => [post.conversationId, post.content]),
                };
            };
            expect(run(TestableJobService)).to.deep.equal(run(HydratingJobService));
        }
    });
});

describe('textual auto-continue while a background job runs', () => {
    const userMessage: QaapAgentMessage = {
        id: 'u1', role: 'user', createdAt: 1, turnAgentId: 'claude',
        content: 'Crea una landing page moderna para vinos Rioja, responsive, con hero y formulario de contacto.',
    };
    const agentMessage: QaapAgentMessage = {
        id: 'a1', role: 'agent', content: 'Installing dependencies first.', createdAt: 2, runUserMessageId: 'u1',
        segments: [{ type: 'tool', toolUseId: 't1', name: 'Bash', args: JSON.stringify({ command: 'qaaq-bg run -- npm install' }), finished: true }],
    };
    const run = (backgroundJobs?: QaapAgentBackgroundJob[]): number => {
        let posts = 0;
        const conv: QaapAgentConversation = {
            id: 'c', cwd: '/repo', agentId: 'claude', title: 't', status: 'idle', createdAt: 1, updatedAt: 1,
            interactionModeId: 'agent', messages: [userMessage, agentMessage], ...(backgroundJobs ? { backgroundJobs } : {}),
        };
        maybeAutoContinueIncompleteTurn('c', conv, 'u1', 'a1', 'claude', {
            resolveLoopBudgetKey: (c, u) => resolveLoopBudgetKey(c, u),
            countAutoContinueAttempts: () => 0,
            hasLoopSpawnBudget: () => true,
            recordLoopSpawn: () => undefined,
            postAutoContinueMessage: () => { posts++; },
            reportPreviewBootstrapFailure: () => undefined,
        });
        return posts;
    };

    it('is suppressed at settle while a job runs (the job end resumes instead), and works otherwise', () => {
        expect(run()).to.equal(1);
        expect(run([{ id: 'bg-1', command: 'npm install', startedAt: 1, state: 'running', logPath: '/tmp/l' }])).to.equal(0);
        expect(run([{ id: 'bg-1', command: 'npm install', startedAt: 1, state: 'succeeded', exitCode: 0, endedAt: 2, logPath: '/tmp/l' }])).to.equal(1);
    });

});
