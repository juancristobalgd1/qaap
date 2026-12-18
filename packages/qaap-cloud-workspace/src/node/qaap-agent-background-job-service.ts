// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { inject, injectable, optional, postConstruct } from '@theia/core/shared/inversify';
import type { BackendApplicationContribution } from '@theia/core/lib/node';
import {
    buildBackgroundJobResumePrompt,
    describeBackgroundJobOutcome,
    hasActiveBackgroundJob,
    isBackgroundJobActive,
    QAAP_AGENT_BG_RESUME_MARKER,
    truncateBackgroundJobCommand,
    type QaapAgentBackgroundJob,
    type QaapAgentBackgroundJobState,
    type QaapAgentBackgroundJobStopper,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-background-job';
import {
    formatQaapInstallBusyMessage,
    guardQaapInstallCommand,
    isQaapDependencyInstallCommand,
} from '@theia/qaap-shared-core/lib/common/qaap-project-install-lock';
import { autoContinueAllowedForInteraction } from '@theia/qaap-transcript/lib/common/qaap-agent-turn-completion';
import type { QaapAgentConversation, QaapAgentConversationEvent } from '../common/qaap-agent-conversation';
import {
    QAAP_AGENT_BG_DEFAULT_LOG_LINES,
    QAAP_AGENT_BG_KILL_GRACE_MS,
    QAAP_AGENT_BG_MAX_LIFETIME_MS,
    QAAP_AGENT_BG_MAX_LOG_BYTES,
    QAAP_AGENT_BG_MAX_LOG_LINES,
    QAAP_AGENT_BG_MAX_RUNNING_PER_BACKEND,
    QAAP_AGENT_BG_MAX_RUNNING_PER_CONVERSATION,
} from '../common/qaap-agent-bg-protocol';
import { isGoalLoopActive } from '../common/qaap-agent-goal-loop';
import { QaapAgentConversationStore } from './qaap-agent-conversation-store';
import { rememberAgentProcessIdentity, signalAgentProcess, type AgentProcessIdentity } from './qaap-agent-process-signal';
import { childProcessEnv } from './qaap-child-process-env';
import { QaapTaskSandboxService, type QaapTaskSandbox } from './qaap-task-sandbox';
import { QaapTenantSpawnService } from './qaap-tenant-spawn-service';
import { QaapProjectInstallLockReader } from './qaap-project-install-lock-reader';

/** Background resumes Qaap posts per human-authored root turn. */
export const QAAP_AGENT_BG_MAX_RESUMES_PER_ROOT = 3;
/** First line of every resume prompt; also how resumes are counted (persisted, so restarts cannot reset it). */
export { QAAP_AGENT_BG_RESUME_MARKER };
/** Delay between the last job ending and the resume, so near-simultaneous job ends coalesce into one prompt. */
export const QAAP_AGENT_BG_RESUME_DELAY_MS = 1500;
const RESUME_LOG_LINES = 40;
const RESUME_LOG_MAX_CHARS = 2048;
/** Bytes read from the end of a log to build a tail. */
const LOG_TAIL_READ_BYTES = 256 * 1024;
/** Log descriptors kept open to pin their inodes; past this the oldest logs fall back to the dev:ino:birthtime check. */
const MAX_LOG_INODE_HOLDS = 256;
/** After SIGKILL, a job whose process never reports its exit is settled anyway after this long. */
export const QAAP_AGENT_BG_FORCE_SETTLE_MS = 3_000;
const LOG_TRUNCATED_NOTICE = '\n[qaaq-bg: log limit reached; further output is discarded]\n';

/** Route-level error carrying an HTTP status code. */
export class QaapAgentBackgroundJobError extends Error {
    constructor(readonly status: number, message: string) {
        super(message);
        this.name = 'QaapAgentBackgroundJobError';
    }
}

/** Who asks: always derived from the authenticated task token or session, never from a request body. */
export interface QaapAgentBackgroundJobCaller {
    readonly conversationId: string;
    readonly taskId?: string;
    readonly cwd: string;
}

/** The part of a child process the service uses; a real `ChildProcess` satisfies it, specs use a fake. */
export interface QaapAgentBackgroundJobChild {
    readonly pid?: number;
    readonly stdout?: NodeJS.ReadableStream | null;
    readonly stderr?: NodeJS.ReadableStream | null;
    once(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
    once(event: 'error', listener: (error: Error) => void): this;
}

export interface QaapAgentBackgroundJobSpawnRequest {
    readonly command: string;
    readonly cwd: string;
    readonly jobId: string;
    readonly conversationId: string;
    /** The task sandbox the job runs in (the spawn seam routes it there), if any. */
    readonly sandbox?: QaapTaskSandbox;
}

export interface QaapAgentBackgroundJobSpawned {
    readonly child: QaapAgentBackgroundJobChild;
    /** The uid the job runs as when the backend dropped privileges (used to relay signals). */
    readonly identity?: AgentProcessIdentity;
}

interface LiveJob {
    readonly conversationId: string;
    readonly id: string;
    readonly child: QaapAgentBackgroundJobChild;
    readonly identity?: AgentProcessIdentity;
    readonly logPath: string;
    logFd: number | undefined;
    logBytes: number;
    logTruncated: boolean;
    stopReason?: 'stopped' | 'timed-out';
    stoppedBy?: QaapAgentBackgroundJobStopper;
    lifetimeTimer?: { cancel(): void };
    killTimer?: { cancel(): void };
    forceSettleTimer?: { cancel(): void };
    /** Holder id registered on the task sandbox the job runs in; released when the job settles. */
    readonly sandboxHolder?: string;
    settled: boolean;
}

interface PendingResume {
    readonly timer: { cancel(): void };
    /** The last user message when the resume was scheduled; a newer one cancels it. */
    readonly lastUserMessageId: string | undefined;
}

/**
 * Runs and owns the background jobs agents start with `qaaq-bg`.
 *
 * - The job is spawned by the BACKEND (`/bin/sh -c <command>` in the task's cwd, tenant uid drop and env
 *   through `QaapTenantSpawnService`, backend secrets stripped by `childProcessEnv()`), detached so it leads
 *   its own process group. It is therefore not in the agent's process group and survives the turn-end reap.
 * - Stop and timeout signal the job's whole group (`-pid`), relayed as the agent uid when the backend cannot.
 * - stdout+stderr go to a log the backend writes and caps; the agent can read it but not write or replace it.
 * - When the last running job of an idle, autonomous conversation ends, the agent is resumed once with the
 *   exit code and log tail (guarded by the loop budget and a per-root-turn cap).
 * - Jobs do not survive a backend restart: running jobs persisted on a conversation are marked `lost` at start.
 * - Sandboxed tasks (`QAAP_TASK_SANDBOX`): the same spawn seam runs the job INSIDE the task's sandbox (as the
 *   sandbox user, cwd and toolchain as the agent saw them) through one attached exec per job: the local exec
 *   client exits with the job's real exit code, and a signal to it (or its death) ends the job's process group
 *   inside the container. The job holds the sandbox (`QaapTaskSandboxService.hold`) until it settles, so the
 *   task's release and the linger never destroy it underneath the job. Its log lives below the sandbox's
 *   `sharedRoot`, which the backend and the sandbox see at the identical path.
 */
@injectable()
export class QaapAgentBackgroundJobService implements BackendApplicationContribution {

    @inject(QaapAgentConversationStore)
    protected readonly store: QaapAgentConversationStore;

    @inject(QaapTenantSpawnService)
    protected readonly tenantSpawn: QaapTenantSpawnService;

    @inject(QaapTaskSandboxService) @optional()
    protected readonly taskSandboxes: QaapTaskSandboxService | undefined;

    protected readonly installLocks = new QaapProjectInstallLockReader();

    /** dev:ino of every log this process created, so a later read can prove it opens that very file. */
    protected readonly logInodes = new Map<string, string>();

    /** Read-only descriptors pinning each log's inode, oldest first (see holdLogInode). */
    protected readonly logInodeHolds = new Map<string, number>();

    /** Running jobs by `${conversationId}\0${jobId}`. */
    protected readonly live = new Map<string, LiveJob>();
    /** Jobs that ended while their conversation was idle and the agent has not been told about yet. */
    protected readonly unreported = new Map<string, string[]>();
    protected readonly pendingResumes = new Map<string, PendingResume>();
    protected started = false;

    @postConstruct()
    protected init(): void {
        this.store.onDidChange(event => this.onConversationEvent(event));
        // Fired for every Stop, idle conversations included: the store's cancel returns before any run to cancel.
        this.store.onDidRequestCancel(conversationId => this.onStopRequested(conversationId));
    }

    onStart(): void {
        this.store.whenReady().then(() => this.markLostJobs()).catch(error => {
            console.warn('[qaap-bg] startup failed:', error);
        });
    }

    onStop(): void {
        // Jobs belong to this backend process: never leave orphans that a restart would report as lost while they run.
        for (const job of this.live.values()) {
            this.signalGroup(job, 'SIGKILL');
        }
        for (const logPath of [...this.logInodeHolds.keys()]) {
            this.releaseLogInode(logPath);
        }
    }

    /** Marks every job persisted as `running` as `lost`: this process did not start it, so its outcome is unknown. */
    markLostJobs(): void {
        if (this.started) {
            return;
        }
        this.started = true;
        const now = this.now();
        for (const conv of [...this.store.conversations.values()]) {
            if (!conv.backgroundJobs?.some(job => isBackgroundJobActive(job) && !this.live.has(this.key(conv.id, job.id)))) {
                continue;
            }
            this.store.recordBackgroundJobs(conv.id, jobs => jobs.map(job => isBackgroundJobActive(job) && !this.live.has(this.key(conv.id, job.id))
                ? { ...job, state: 'lost' as const, endedAt: now }
                : job));
        }
    }

    /** Starts `command` as a background job of the caller's conversation. */
    async start(caller: QaapAgentBackgroundJobCaller, command: string): Promise<QaapAgentBackgroundJob> {
        const conv = this.store.get(caller.conversationId);
        if (!conv) {
            throw new QaapAgentBackgroundJobError(404, 'Conversation not found.');
        }
        const sandbox = this.assertSpawnSupported(caller.cwd);
        const spawnCommand = this.guardDependencyInstall(command, caller.cwd);
        const runningHere = [...this.live.values()].filter(entry => entry.conversationId === caller.conversationId).length;
        if (runningHere >= QAAP_AGENT_BG_MAX_RUNNING_PER_CONVERSATION) {
            throw new QaapAgentBackgroundJobError(429,
                `This conversation already runs ${QAAP_AGENT_BG_MAX_RUNNING_PER_CONVERSATION} background jobs. Wait for one to finish or stop one (qaaq-bg stop <id>).`);
        }
        if (this.live.size >= QAAP_AGENT_BG_MAX_RUNNING_PER_BACKEND) {
            throw new QaapAgentBackgroundJobError(429, 'Too many background jobs are running on this server. Try again when one finishes.');
        }
        const id = this.nextJobId(conv);
        const logDir = this.ensureLogDir(caller.conversationId, caller.cwd, sandbox);
        const logPath = path.join(logDir, `${id}.log`);
        const logFd = this.openLog(logPath, caller.cwd);
        // Hold the sandbox BEFORE spawning: the task that asked may be released (turn end) at any moment.
        const sandboxHolder = sandbox ? `qaaq-bg:${caller.conversationId}:${id}:${this.now()}` : undefined;
        if (sandboxHolder && !this.holdSandbox(sandboxHolder, caller.cwd)) {
            this.closeFd(logFd);
            throw new QaapAgentBackgroundJobError(409, 'The task sandbox has already ended; start the job from an active turn.');
        }
        let spawned: QaapAgentBackgroundJobSpawned;
        try {
            spawned = await this.spawnJob({ command: spawnCommand, cwd: caller.cwd, jobId: id, conversationId: caller.conversationId, ...(sandbox ? { sandbox } : {}) });
        } catch (error) {
            this.closeFd(logFd);
            if (sandboxHolder) {
                this.releaseSandbox(sandboxHolder);
            }
            throw new QaapAgentBackgroundJobError(500, `Could not start the background job: ${error instanceof Error ? error.message : String(error)}`);
        }
        const startedAt = this.now();
        const record: QaapAgentBackgroundJob = {
            id,
            command: truncateBackgroundJobCommand(command),
            startedAt,
            state: 'running',
            logPath,
        };
        const job: LiveJob = {
            conversationId: caller.conversationId,
            id,
            child: spawned.child,
            ...(spawned.identity ? { identity: spawned.identity } : {}),
            logPath,
            logFd,
            logBytes: 0,
            logTruncated: false,
            ...(sandboxHolder ? { sandboxHolder } : {}),
            settled: false,
        };
        this.live.set(this.key(caller.conversationId, id), job);
        this.writeLog(job, `$ ${command}\n`);
        spawned.child.stdout?.on('data', (chunk: Buffer | string) => this.writeLog(job, chunk));
        spawned.child.stderr?.on('data', (chunk: Buffer | string) => this.writeLog(job, chunk));
        spawned.child.once('error', error => {
            this.writeLog(job, `\n[qaaq-bg: ${error.message}]\n`);
            this.settle(job, 127, null);
        });
        spawned.child.once('exit', (code, signal) => this.settle(job, code, signal));
        job.lifetimeTimer = this.schedule(() => this.terminate(job, 'timed-out'), this.maxLifetimeMs());
        // A new job means the agent is working with jobs again: whatever was waiting to be reported joins this run.
        this.cancelPendingResume(caller.conversationId);
        this.store.recordBackgroundJobs(caller.conversationId, jobs => [...jobs, record]);
        return record;
    }

    /** Running jobs on this backend, or only those of `ownerLogin`'s conversations (busy probe). */
    runningJobCount(ownerLogin?: string): number {
        const owner = ownerLogin?.trim().toLowerCase();
        return [...this.live.values()].filter(job => !owner
            || this.store.get(job.conversationId)?.ownerLogin?.trim().toLowerCase() === owner).length;
    }

    /** The conversation's jobs (newest last), or one job. */
    list(conversationId: string): readonly QaapAgentBackgroundJob[] {
        return this.store.get(conversationId)?.backgroundJobs ?? [];
    }

    find(conversationId: string, jobId: string): QaapAgentBackgroundJob | undefined {
        return this.list(conversationId).find(job => job.id === jobId);
    }

    /** The last `tail` lines of a job's log (ANSI escapes removed). */
    readLog(conversationId: string, jobId: string, tail: number = QAAP_AGENT_BG_DEFAULT_LOG_LINES): string {
        const job = this.find(conversationId, jobId);
        if (!job) {
            throw new QaapAgentBackgroundJobError(404, `No background job ${jobId} in this conversation.`);
        }
        const lines = Math.max(1, Math.min(QAAP_AGENT_BG_MAX_LOG_LINES, Math.floor(tail) || QAAP_AGENT_BG_DEFAULT_LOG_LINES));
        return this.readLogTail(job.logPath, lines);
    }

    /**
     * Stops a running job of the conversation: SIGTERM to its group, SIGKILL after a short grace. Returns at once
     * with the job in state `stopping` (the UI shows "Stopping…"); it becomes `stopped` when the process exits.
     */
    stop(conversationId: string, jobId: string, by: QaapAgentBackgroundJobStopper = 'user'): QaapAgentBackgroundJob {
        const persisted = this.find(conversationId, jobId);
        if (!persisted) {
            throw new QaapAgentBackgroundJobError(404, `No background job ${jobId} in this conversation.`);
        }
        const job = this.live.get(this.key(conversationId, jobId));
        if (!job || job.settled) {
            return persisted;
        }
        this.requestStop(job, by);
        return this.find(conversationId, jobId) ?? persisted;
    }

    /** Marks a live job `stopping` (once) and signals it; it settles as `stopped`. */
    protected requestStop(job: LiveJob, by: QaapAgentBackgroundJobStopper): void {
        if (!job.stopReason) {
            job.stoppedBy = by;
            this.store.recordBackgroundJobs(job.conversationId, jobs => jobs.map(entry => entry.id === job.id && entry.state === 'running'
                ? { ...entry, state: 'stopping' as const, stoppedBy: by }
                : entry));
        }
        this.terminate(job, 'stopped');
    }

    /** Stops every running job of a conversation (deleted conversation). */
    stopAll(conversationId: string): void {
        for (const job of [...this.live.values()]) {
            if (job.conversationId === conversationId) {
                this.terminate(job, 'stopped');
            }
        }
    }

    /**
     * A Stop reached the conversation (the user, or a parent's cascade for a delegated child). Its running jobs stop
     * now, a resume that waits is dropped and nothing resumes the agent afterwards: a job stopped here settles as
     * `stopped`, which is never reported (see `settle`).
     */
    protected onStopRequested(conversationId: string): void {
        this.cancelPendingResume(conversationId);
        this.unreported.delete(conversationId);
        for (const job of [...this.live.values()]) {
            if (job.conversationId === conversationId) {
                this.requestStop(job, 'user');
            }
        }
    }

    /** True while the job end of the conversation waits for its resume (the agent is about to be resumed). */
    hasPendingResume(conversationId: string): boolean {
        return this.pendingResumes.has(conversationId);
    }

    protected onConversationEvent(event: QaapAgentConversationEvent): void {
        if (event.type === 'deleted') {
            this.cancelPendingResume(event.conversationId);
            this.unreported.delete(event.conversationId);
            this.stopAll(event.conversationId);
            return;
        }
        // The user wrote while a resume waited: their message is newer intent. The jobs stay visible.
        if ((event.type === 'message' && event.message.role === 'user') || event.type === 'pending-queued') {
            if (this.pendingResumes.has(event.conversationId)) {
                this.cancelPendingResume(event.conversationId);
                this.unreported.delete(event.conversationId);
            }
        }
    }

    protected terminate(job: LiveJob, reason: 'stopped' | 'timed-out'): void {
        if (job.settled) {
            return;
        }
        job.stopReason ??= reason;
        if (reason === 'timed-out') {
            this.writeLog(job, `\n[qaaq-bg: timed out after ${Math.round(this.maxLifetimeMs() / 60_000)} min]\n`);
        } else if (job.killTimer) {
            // A repeated stop must not push the SIGKILL deadline back.
            return;
        } else {
            this.writeLog(job, `\n[qaaq-bg: stopped by the ${job.stoppedBy ?? 'user'}]\n`);
        }
        this.signalGroup(job, 'SIGTERM');
        job.killTimer?.cancel();
        job.killTimer = this.schedule(() => {
            if (job.settled) {
                return;
            }
            this.signalGroup(job, 'SIGKILL');
            // A process that cannot even be killed (or whose exit is never reported) must not pin the slot,
            // the conversation's row or the sandbox forever.
            job.forceSettleTimer = this.schedule(() => {
                if (!job.settled) {
                    this.writeLog(job, '\n[qaaq-bg: the job did not report its exit after SIGKILL]\n');
                    this.settle(job, null, 'SIGKILL');
                }
            }, QAAP_AGENT_BG_FORCE_SETTLE_MS);
        }, QAAP_AGENT_BG_KILL_GRACE_MS);
    }

    protected settle(job: LiveJob, code: number | null, signal: NodeJS.Signals | null): void {
        if (job.settled) {
            return;
        }
        job.settled = true;
        job.lifetimeTimer?.cancel();
        job.killTimer?.cancel();
        job.forceSettleTimer?.cancel();
        // The shell is gone; make sure nothing it started keeps running in its group.
        this.signalGroup(job, 'SIGKILL', true);
        this.live.delete(this.key(job.conversationId, job.id));
        if (job.sandboxHolder) {
            // The normal release path: the sandbox ends after its linger once no task or job holds it.
            this.releaseSandbox(job.sandboxHolder);
        }
        const state: QaapAgentBackgroundJobState = job.stopReason
            ?? (code === 0 ? 'succeeded' : 'failed');
        const exitCode = typeof code === 'number' ? code : undefined;
        if (signal && !job.stopReason) {
            this.writeLog(job, `\n[qaaq-bg: terminated by ${signal}]\n`);
        }
        this.closeFd(job.logFd);
        job.logFd = undefined;
        const endedAt = this.now();
        const before = this.store.get(job.conversationId);
        // The bookkeeping comes before the record: recording the job fires an update that waiters re-read, and the
        // resume that is still to come must already be pending then, or the conversation would look finished meanwhile.
        // A job that ended while the agent's turn ran was visible to the agent (`qaaq-bg status`); a job the
        // user or agent stopped needs no report. Only jobs ending while the conversation waits are reported.
        if (before && state !== 'stopped' && before.status !== 'streaming' && this.store.getActiveTaskIdsForConversation(job.conversationId).length === 0) {
            this.unreported.set(job.conversationId, [...(this.unreported.get(job.conversationId) ?? []), job.id]);
        }
        const stillRunning = [...this.live.values()].some(entry => entry.conversationId === job.conversationId);
        if (!stillRunning && (this.unreported.get(job.conversationId)?.length ?? 0) > 0) {
            this.scheduleResume(job.conversationId);
        }
        const conv = this.store.recordBackgroundJobs(job.conversationId, jobs => jobs.map(entry => entry.id === job.id
            ? { ...entry, state, ...(exitCode !== undefined ? { exitCode } : {}), ...(job.stoppedBy ? { stoppedBy: job.stoppedBy } : {}), endedAt }
            : entry));
        if (!conv) {
            this.cancelPendingResume(job.conversationId);
            this.unreported.delete(job.conversationId);
        }
    }

    /** Fires an update for the conversation so its waiters re-read it: its pending resume is over, one way or another. */
    protected announce(conversationId: string): void {
        this.store.recordBackgroundJobs(conversationId, jobs => jobs);
    }

    protected scheduleResume(conversationId: string): void {
        this.cancelPendingResume(conversationId);
        const conv = this.store.get(conversationId);
        const lastUserMessageId = conv ? [...conv.messages].reverse().find(message => message.role === 'user')?.id : undefined;
        const timer = this.schedule(() => {
            this.pendingResumes.delete(conversationId);
            if (!this.maybeResume(conversationId, lastUserMessageId)) {
                this.announce(conversationId);
            }
        }, QAAP_AGENT_BG_RESUME_DELAY_MS);
        this.pendingResumes.set(conversationId, { timer, lastUserMessageId });
    }

    protected cancelPendingResume(conversationId: string): void {
        const pending = this.pendingResumes.get(conversationId);
        if (pending) {
            pending.timer.cancel();
            this.pendingResumes.delete(conversationId);
        }
    }

    /**
     * Posts one auto-continue turn reporting the finished jobs, when every guard holds. Whatever the outcome,
     * the reported set is cleared: a job's end is reported at most once.
     */
    protected maybeResume(conversationId: string, expectedLastUserMessageId: string | undefined): boolean {
        const jobIds = this.unreported.get(conversationId) ?? [];
        this.unreported.delete(conversationId);
        const conv = this.store.get(conversationId);
        // A delegated child its parent stopped is never resumed: its jobs were stopped and nobody waits for them.
        if (!conv || jobIds.length === 0 || conv.archived || conv.delegation?.cancelRequested === true) {
            return false;
        }
        const lastUser = [...conv.messages].reverse().find(message => message.role === 'user');
        // The user wrote since the job ended: their message is newer intent, the jobs stay visible.
        if (lastUser?.id !== expectedLastUserMessageId || !lastUser) {
            return false;
        }
        if (conv.status !== 'idle' || (conv.pendingUserMessages?.length ?? 0) > 0 || isGoalLoopActive(conv)) {
            return false;
        }
        if (!autoContinueAllowedForInteraction(conv)) {
            return false;
        }
        if (this.store.getActiveTaskIdsForConversation(conversationId).length > 0) {
            return false;
        }
        if (hasActiveBackgroundJob(conv.backgroundJobs)) {
            return false;
        }
        const root = this.store.resolveLoopBudgetKey(conv, lastUser.id);
        const resumesSoFar = conv.messages.filter(message => message.role === 'user'
            && message.autoContinueRootMessageId === root
            && message.content.startsWith(QAAP_AGENT_BG_RESUME_MARKER)).length;
        if (resumesSoFar >= QAAP_AGENT_BG_MAX_RESUMES_PER_ROOT || !this.store.hasLoopSpawnBudget(root)) {
            return false;
        }
        const jobs = jobIds
            .map(id => conv.backgroundJobs?.find(job => job.id === id))
            .filter((job): job is QaapAgentBackgroundJob => !!job);
        if (jobs.length === 0) {
            return false;
        }
        this.store.recordLoopSpawn(root);
        const turnAgentId = lastUser.turnAgentId ?? conv.agentId;
        try {
            this.store.postAutoContinueMessage(conversationId, this.buildResumePrompt(jobs), conv, root, turnAgentId, lastUser.turnAgentModel);
            return true;
        } catch (error) {
            console.warn(`[qaap-bg] could not resume conversation ${conversationId}:`, error);
            return false;
        }
    }

    /** The prompt that resumes the agent: per job its outcome, duration and the tail of its log (never its path). */
    buildResumePrompt(jobs: readonly QaapAgentBackgroundJob[]): string {
        const maxMinutes = Math.round(this.maxLifetimeMs() / 60_000);
        return buildBackgroundJobResumePrompt(jobs.map(job => {
            const minutes = Math.max(0, Math.round(((job.endedAt ?? this.now()) - job.startedAt) / 60_000));
            return {
                id: job.id,
                command: job.command,
                outcome: describeBackgroundJobOutcome(job, maxMinutes),
                duration: minutes < 1 ? 'less than a minute' : `${minutes} min`,
                logTail: this.resumeLogTail(job.logPath),
            };
        }));
    }

    protected resumeLogTail(logPath: string): string {
        let tail = this.readLogTail(logPath, RESUME_LOG_LINES).replace(/\s+$/, '');
        if (tail.length > RESUME_LOG_MAX_CHARS) {
            tail = `…${tail.slice(tail.length - RESUME_LOG_MAX_CHARS + 1)}`;
        }
        return tail;
    }

    protected readLogTail(logPath: string, lines: number): string {
        let fd: number | undefined;
        try {
            // Never follow a link planted at the path, and only read the file this backend created.
            fd = fs.openSync(logPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
            const stat = fs.fstatSync(fd);
            const currentUid = typeof process.getuid === 'function' ? process.getuid() : undefined;
            const knownInode = this.logInodes.get(logPath);
            if (!stat.isFile() || stat.nlink !== 1 || (currentUid !== undefined && stat.uid !== currentUid)
                || (knownInode !== undefined && knownInode !== this.logIdentity(stat))) {
                return '';
            }
            const size = stat.size;
            const length = Math.min(size, LOG_TAIL_READ_BYTES);
            const buffer = Buffer.alloc(length);
            fs.readSync(fd, buffer, 0, length, size - length);
            const text = stripAnsi(buffer.toString('utf8')).replace(/\r(?!\n)/g, '\n');
            const all = text.split('\n');
            if (all.length > 0 && all[all.length - 1] === '') {
                all.pop();
            }
            return all.slice(-lines).join('\n');
        } catch {
            return '';
        } finally {
            this.closeFd(fd);
        }
    }

    protected nextJobId(conv: QaapAgentConversation): string {
        const max = (conv.backgroundJobs ?? []).reduce((acc, job) => {
            const n = Number.parseInt(job.id.replace(/^bg-/, ''), 10);
            return Number.isInteger(n) && n > acc ? n : acc;
        }, 0);
        let next = max + 1;
        while (this.live.has(this.key(conv.id, `bg-${next}`))) {
            next++;
        }
        return `bg-${next}`;
    }

    /**
     * Refuses where the backend cannot own the job (per-tenant container isolation), and sandboxes that share no
     * directory with the backend (nowhere to put a log the agent can read). Returns the task sandbox, if any.
     */
    protected assertSpawnSupported(cwd: string): QaapTaskSandbox | undefined {
        if (this.tenantSpawn.isContainerIsolationEnabled()) {
            throw new QaapAgentBackgroundJobError(501, 'Background jobs are not supported with per-tenant container isolation yet.');
        }
        const sandbox = this.tenantSpawn.agentSandboxFor(cwd);
        if (sandbox && !sandbox.sharedRoot) {
            throw new QaapAgentBackgroundJobError(501, 'Background jobs need a task sandbox that shares a directory with the backend.');
        }
        return sandbox;
    }

    /**
     * One dependency install at a time per project: refuses an install while the preview bootstrap or another
     * job installs there (409, message for the agent), and otherwise runs it holding the project install lock
     * so the bootstrap waits for it; the lock's `mkdir` also closes the race between this check and the spawn.
     * Other commands are returned unchanged.
     */
    protected guardDependencyInstall(command: string, cwd: string): string {
        if (!isQaapDependencyInstallCommand(command)) {
            return command;
        }
        const active = this.installLocks.activeLock(cwd);
        if (active) {
            throw new QaapAgentBackgroundJobError(409, formatQaapInstallBusyMessage(active.holder));
        }
        return guardQaapInstallCommand(command, 'refuse', 'qaaq-bg');
    }

    /** Registers `holderId` on the live sandbox owning `cwd` (see `QaapTaskSandboxService.hold`). */
    protected holdSandbox(holderId: string, cwd: string): boolean {
        return !!this.taskSandboxes?.hold(holderId, cwd);
    }

    protected releaseSandbox(holderId: string): void {
        this.taskSandboxes?.release(holderId);
    }

    /**
     * Spawns `/bin/sh -c <command>` in the task's cwd through the tenant spawn service (uid drop, tenant HOME,
     * resource limits; backend secrets stripped). `detached`: the shell leads a NEW process group, so it is
     * outside the agent's group (the turn-end reap does not reach it) and stop/timeout can signal the whole job.
     */
    protected async spawnJob(request: QaapAgentBackgroundJobSpawnRequest): Promise<QaapAgentBackgroundJobSpawned> {
        const env = this.tenantSpawn.resolveProcessEnv(request.cwd, {
            ...childProcessEnv(),
            QAAP_BG_JOB_ID: request.jobId,
        });
        const child = await this.tenantSpawn.spawnArgvPreparedAsync('/bin/sh', ['-c', request.command], {
            cwd: request.cwd,
            env,
            stdio: ['ignore', 'pipe', 'pipe'],
            detached: process.platform !== 'win32',
        });
        // In a sandbox the local child is the backend-owned exec client: signals go to it (it forwards them to the
        // job's group inside the container), never through the agent-uid relay.
        const identity = request.sandbox ? undefined : this.spawnIdentity(request.cwd);
        rememberAgentProcessIdentity(child, identity);
        return { child, ...(identity ? { identity } : {}) };
    }

    protected spawnIdentity(cwd: string): AgentProcessIdentity | undefined {
        // Also the group the log is shared with: the sandbox user is the tenant agent uid too.
        try {
            const identity = this.tenantSpawn.resolveSpawnIdentity(cwd);
            return identity.uid !== undefined ? { uid: identity.uid, ...(identity.gid !== undefined ? { gid: identity.gid } : {}) } : undefined;
        } catch {
            return undefined;
        }
    }

    /** Signals the job's process group, then the leader when the group is already gone. */
    protected signalGroup(job: LiveJob, signal: NodeJS.Signals, groupOnly: boolean = false): void {
        const pid = job.child.pid;
        if (!pid || process.platform === 'win32') {
            return;
        }
        const group = signalAgentProcess(-pid, signal, job.identity);
        if (group === 'gone' && !groupOnly) {
            signalAgentProcess(pid, signal, job.identity);
        }
    }

    /**
     * Where job logs live: `<os tmpdir>/qaap-agent-bg/<conversation>/`, outside the repository (the agent's
     * `git status` stays clean) and independent of the task cwd (a later turn in another worktree can still read
     * it). The backend owns the directory and the files (0750/0640) and gives the group to the agent's gid, so the
     * agent can READ the log (`cat`, `tail`) but cannot write, replace or symlink it: the backend later reads the
     * same path for `qaaq-bg logs` and the resume prompt, and must never be tricked into reading another file. In
     * production each tenant backend has its own container and tmpdir.
     */
    protected ensureLogDir(conversationId: string, cwd: string, sandbox?: QaapTaskSandbox): string {
        const base = this.logBaseDir(sandbox);
        try {
            fs.mkdirSync(base, { mode: 0o711 });
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
                throw error;
            }
        }
        // The base sits in a directory others can write (/tmp, a sandbox sharedRoot the agent uid may write):
        // only a real directory this backend owns and nobody else can write is trusted.
        this.assertBackendOwnedDir(base, 0o022);
        const dir = path.join(base, conversationId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 96) || 'conversation');
        try {
            fs.mkdirSync(dir, { mode: 0o750 });
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
                throw error;
            }
        }
        this.assertBackendOwnedDir(dir, 0o022);
        this.shareWithAgentGroup(dir, cwd, 0o750);
        return dir;
    }

    protected assertBackendOwnedDir(dir: string, forbiddenModeBits: number): void {
        const stat = fs.lstatSync(dir);
        const currentUid = typeof process.getuid === 'function' ? process.getuid() : undefined;
        // Windows has no POSIX mode bits (directories always report group/other write): only ACLs apply there.
        const modeBits = process.platform === 'win32' ? 0 : stat.mode & forbiddenModeBits;
        if (!stat.isDirectory() || (currentUid !== undefined && stat.uid !== currentUid) || modeBits !== 0) {
            throw new QaapAgentBackgroundJobError(500, `Refusing the background job log directory ${dir}: it is not a directory only the backend can write.`);
        }
    }

    /** Host: `<tmpdir>/qaap-agent-bg`. Sandbox: `<sharedRoot>/.qaap-bg`, at the identical path inside the sandbox. */
    protected logBaseDir(sandbox?: QaapTaskSandbox): string {
        return sandbox?.sharedRoot ? path.join(sandbox.sharedRoot, '.qaap-bg') : path.join(os.tmpdir(), 'qaap-agent-bg');
    }

    protected openLog(logPath: string, cwd: string): number {
        // Windows keeps a deleted file's name while any handle (our inode hold) is open: release it first.
        this.releaseLogInode(logPath);
        try {
            fs.rmSync(logPath, { force: true });
        } catch {
            /* replaced below */
        }
        const fd = fs.openSync(logPath, 'wx', 0o640);
        const stat = fs.fstatSync(fd);
        this.logInodes.set(logPath, this.logIdentity(stat));
        this.holdLogInode(logPath);
        this.shareWithAgentGroup(logPath, cwd, 0o640);
        return fd;
    }

    /**
     * Keeps a read-only descriptor of the log open so its inode stays allocated: Linux reuses a freed inode at once,
     * so a file planted after the log was deleted could otherwise come back with the same `dev:ino` (birth time does
     * not tell them apart on every filesystem). The oldest holds are released past {@link MAX_LOG_INODE_HOLDS}.
     */
    protected holdLogInode(logPath: string): void {
        this.releaseLogInode(logPath);
        try {
            this.logInodeHolds.set(logPath, fs.openSync(logPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)));
        } catch {
            return;
        }
        while (this.logInodeHolds.size > MAX_LOG_INODE_HOLDS) {
            const oldest = this.logInodeHolds.keys().next().value;
            if (oldest === undefined) {
                break;
            }
            this.releaseLogInode(oldest);
        }
    }

    protected releaseLogInode(logPath: string): void {
        const held = this.logInodeHolds.get(logPath);
        if (held !== undefined) {
            this.logInodeHolds.delete(logPath);
            this.closeFd(held);
        }
    }

    /** Identity of the log file this backend created (see {@link holdLogInode} for why the inode cannot be reused). */
    protected logIdentity(stat: fs.Stats): string {
        return `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
    }

    protected shareWithAgentGroup(target: string, cwd: string, mode: number): void {
        if (process.platform === 'win32') {
            return;
        }
        const identity = this.spawnIdentity(cwd);
        const currentUid = typeof process.getuid === 'function' ? process.getuid() : undefined;
        try {
            if (identity && identity.uid !== currentUid && currentUid !== undefined) {
                fs.chownSync(target, currentUid, identity.gid ?? identity.uid);
            }
            fs.chmodSync(target, mode);
        } catch (error) {
            console.warn(`[qaap-bg] could not share ${target} with the agent: ${(error as NodeJS.ErrnoException)?.code ?? 'error'}`);
        }
    }

    protected writeLog(job: LiveJob, chunk: Buffer | string): void {
        if (job.logFd === undefined || job.logTruncated) {
            return;
        }
        const buffer = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
        const room = QAAP_AGENT_BG_MAX_LOG_BYTES - job.logBytes;
        try {
            if (buffer.length <= room) {
                fs.writeSync(job.logFd, buffer);
                job.logBytes += buffer.length;
                return;
            }
            if (room > 0) {
                fs.writeSync(job.logFd, buffer.subarray(0, room));
            }
            fs.writeSync(job.logFd, LOG_TRUNCATED_NOTICE);
            job.logBytes = QAAP_AGENT_BG_MAX_LOG_BYTES;
            job.logTruncated = true;
        } catch {
            job.logTruncated = true;
        }
    }

    protected closeFd(fd: number | undefined): void {
        if (fd === undefined) {
            return;
        }
        try {
            fs.closeSync(fd);
        } catch {
            /* already closed */
        }
    }

    protected key(conversationId: string, jobId: string): string {
        return `${conversationId}\0${jobId}`;
    }

    protected maxLifetimeMs(): number {
        return QAAP_AGENT_BG_MAX_LIFETIME_MS;
    }

    protected now(): number {
        return Date.now();
    }

    protected schedule(run: () => void, delayMs: number): { cancel(): void } {
        const handle = setTimeout(run, delayMs);
        handle.unref?.();
        return { cancel: () => clearTimeout(handle) };
    }
}

/** Removes ANSI escape sequences (colors, cursor moves) from log text. */
export function stripAnsi(text: string): string {
    // eslint-disable-next-line no-control-regex
    return text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g, '');
}
