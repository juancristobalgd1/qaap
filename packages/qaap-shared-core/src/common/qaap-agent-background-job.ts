// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/*
 * Background jobs an agent started with the sealed `qaaq-bg` CLI. The Qaap backend
 * (`QaapAgentBackgroundJobService`) spawns and owns the process, so the turn-end reap of the agent's
 * process group never touches it; the conversation keeps the last few jobs so the transcript can show
 * what still runs and the agent is resumed with the result. DOM-free and IO-free.
 */

/**
 * Life cycle of a background job. `stopping`: a stop was asked and the process group is being signalled (it still
 * counts as active). `lost`: the backend restarted while it ran, so its outcome is unknown.
 */
export type QaapAgentBackgroundJobState = 'running' | 'stopping' | 'succeeded' | 'failed' | 'stopped' | 'timed-out' | 'lost';

/** Who asked a job to stop: the user (transcript Stop button) or the agent (`qaaq-bg stop`). */
export type QaapAgentBackgroundJobStopper = 'user' | 'agent';

/** One background job, persisted on the conversation (`conv.backgroundJobs`). */
export interface QaapAgentBackgroundJob {
    /** Per-conversation id (`bg-1`, `bg-2`, ...). */
    readonly id: string;
    /** The command, truncated to {@link QAAP_AGENT_BACKGROUND_JOB_COMMAND_PREVIEW_CHARS} characters. */
    readonly command: string;
    readonly startedAt: number;
    readonly state: QaapAgentBackgroundJobState;
    readonly exitCode?: number;
    readonly endedAt?: number;
    /** Set once a stop is asked (state `stopping`, then `stopped`). */
    readonly stoppedBy?: QaapAgentBackgroundJobStopper;
    /**
     * Absolute path of the job's combined stdout/stderr log. Backend-owned: the agent reads it through
     * `qaaq-bg logs <id>`, never by path (the worktree guard keeps it outside the agent's reach).
     */
    readonly logPath: string;
    /** The job ended and the agent has not been told yet (cleared once a resume reports it or the agent looked at it). */
    readonly reportPending?: boolean;
    /**
     * `watch`: a watcher (`qaaq-bg watch`) that waits for an external event. It shares the job life cycle and resumes
     * the agent like a job, but has its own caps and a longer lifetime. Absent for a normal job.
     */
    readonly kind?: 'watch';
}

/** True while the job's process may still run (`running` or `stopping`). */
export function isBackgroundJobActive(job: Pick<QaapAgentBackgroundJob, 'state'>): boolean {
    return job.state === 'running' || job.state === 'stopping';
}

/** True when some job of the list is still active. */
export function hasActiveBackgroundJob(jobs: readonly Pick<QaapAgentBackgroundJob, 'state'>[] | undefined): boolean {
    return !!jobs?.some(isBackgroundJobActive);
}

/** Jobs a conversation keeps (newest last); older finished jobs are dropped. */
export const QAAP_AGENT_BACKGROUND_JOB_MAX_RETAINED = 10;
/** Characters of the command kept on the persisted job. */
export const QAAP_AGENT_BACKGROUND_JOB_COMMAND_PREVIEW_CHARS = 200;

/** Shortens a command for display and persistence. */
export function truncateBackgroundJobCommand(command: string): string {
    const oneLine = command.replace(/\s+/g, ' ').trim();
    return oneLine.length > QAAP_AGENT_BACKGROUND_JOB_COMMAND_PREVIEW_CHARS
        ? `${oneLine.slice(0, QAAP_AGENT_BACKGROUND_JOB_COMMAND_PREVIEW_CHARS - 1)}…`
        : oneLine;
}

/** The active (running or stopping) jobs (undefined when none). */
export function summarizeRunningBackgroundJobs(
    jobs: readonly QaapAgentBackgroundJob[] | undefined,
): readonly QaapAgentBackgroundJob[] | undefined {
    const running = (jobs ?? []).filter(isBackgroundJobActive);
    return running.length > 0 ? running : undefined;
}

/**
 * What the conversation summary carries to the transcript row (undefined when nothing): every active job, plus
 * the jobs stopped or lost (backend restart) since the last user message (`sinceMs`), which the row shows as a
 * trace until the user writes again. Successfully or unsuccessfully finished jobs are not listed: their end
 * resumes the agent with its own transcript event.
 */
export function summarizeDisplayedBackgroundJobs(
    jobs: readonly QaapAgentBackgroundJob[] | undefined,
    sinceMs: number | undefined,
): readonly QaapAgentBackgroundJob[] | undefined {
    const shown = (jobs ?? []).filter(job => isBackgroundJobActive(job)
        || ((job.state === 'stopped' || job.state === 'lost') && (sinceMs === undefined || (job.endedAt ?? 0) >= sinceMs)));
    return shown.length > 0 ? shown : undefined;
}

/** `createdAt` of the newest user message, the cut-off for {@link summarizeDisplayedBackgroundJobs}. */
export function lastUserMessageAt(messages: readonly { readonly role: string; readonly createdAt: number }[]): number | undefined {
    for (let index = messages.length - 1; index >= 0; index--) {
        if (messages[index].role === 'user') {
            return messages[index].createdAt;
        }
    }
    return undefined;
}

/** Keeps every running job plus the newest finished ones, at most {@link QAAP_AGENT_BACKGROUND_JOB_MAX_RETAINED} in all. */
export function retainBackgroundJobs(jobs: readonly QaapAgentBackgroundJob[]): readonly QaapAgentBackgroundJob[] {
    if (jobs.length <= QAAP_AGENT_BACKGROUND_JOB_MAX_RETAINED) {
        return jobs;
    }
    let toDrop = jobs.length - QAAP_AGENT_BACKGROUND_JOB_MAX_RETAINED;
    return jobs.filter(job => {
        if (toDrop > 0 && !isBackgroundJobActive(job)) {
            toDrop--;
            return false;
        }
        return true;
    });
}

/** First line of every resume prompt; also how resumes are counted and recognized in the transcript. */
export const QAAP_AGENT_BG_RESUME_MARKER = '[QAAP background job finished]';

/** One finished job as the resume prompt reports it (and the transcript event shows it). */
export interface QaapAgentBackgroundJobResumeEntry {
    readonly id: string;
    readonly command: string;
    /** Short outcome: `exit 0`, `timed out (120 min limit)`, `lost (the Qaap backend restarted; the process is gone)`. */
    readonly outcome: string;
    /** `less than a minute`, `3 min`. */
    readonly duration: string;
    /** Last lines of the log ('' when none). */
    readonly logTail: string;
    /** `watch` for a watcher (its command line reads `Command (watcher): ...`). Absent for a job. */
    readonly kind?: 'watch';
}

const RESUME_JOB_LINE = /^Job (bg-\d+) · (.+) · after (.+)$/;
const RESUME_COMMAND_LINE = /^Command( \(watcher\))?: (.*)$/;
/** Longest user request quoted in a resume prompt, in characters (the excerpt ends with `…` when cut). */
export const QAAP_AGENT_BG_RESUME_USER_REQUEST_MAX_CHARS = 160;

/** Short outcome label of a finished job for the resume prompt. */
export function describeBackgroundJobOutcome(job: Pick<QaapAgentBackgroundJob, 'state' | 'exitCode'>, maxLifetimeMinutes: number): string {
    if (job.state === 'timed-out') {
        return `timed out (${maxLifetimeMinutes} min limit)`;
    }
    if (job.state === 'lost') {
        return 'lost (the Qaap backend restarted; the process is gone)';
    }
    return job.exitCode !== undefined ? `exit ${job.exitCode}` : `ended (${job.state})`;
}

/** Options of {@link buildBackgroundJobResumePrompt}. */
export interface QaapAgentBackgroundJobResumePromptOptions {
    /** Jobs still running when the agent is resumed: named so the agent knows more reports will follow. */
    readonly stillRunning?: readonly { readonly id: string; readonly command: string }[];
    /**
     * The user's request that started the turn, in their own words. Quoted (one line, shortened) so the agent answers
     * in the user's language; without it the prompt asks for the language of the user's earlier messages.
     */
    readonly userRequest?: string;
}

/**
 * The user's request as the resume prompt quotes it: whitespace collapsed to one line, at most
 * {@link QAAP_AGENT_BG_RESUME_USER_REQUEST_MAX_CHARS} characters (`…` when cut), double quotes replaced by single ones.
 * `undefined` when nothing is left.
 */
export function excerptBackgroundJobUserRequest(userRequest: string | undefined): string | undefined {
    const oneLine = (userRequest ?? '').replace(/\s+/g, ' ').trim();
    if (!oneLine) {
        return undefined;
    }
    const cut = oneLine.length > QAAP_AGENT_BG_RESUME_USER_REQUEST_MAX_CHARS
        ? `${oneLine.slice(0, QAAP_AGENT_BG_RESUME_USER_REQUEST_MAX_CHARS - 1)}…`
        : oneLine;
    return cut.replace(/"/g, '\'');
}

/**
 * The prompt that resumes the agent after its background jobs end. Model-facing (not localized); the transcript
 * renders it as a compact system event through {@link parseBackgroundJobResumePrompt}. It never names the log
 * path: the agent reads logs with `qaaq-bg logs <id>`.
 */
export function buildBackgroundJobResumePrompt(
    entries: readonly QaapAgentBackgroundJobResumeEntry[],
    options?: QaapAgentBackgroundJobResumePromptOptions,
): string {
    const sections = entries.map(entry => [
        `Job ${entry.id} · ${entry.outcome} · after ${entry.duration}`,
        `Command${entry.kind === 'watch' ? ' (watcher)' : ''}: ${entry.command.replace(/\s+/g, ' ')}`,
        `Last lines of its log (full log: \`qaaq-bg logs ${entry.id}\`):`,
        '```',
        // Never let log content close the fence early.
        entry.logTail.replace(/```/g, '\'\'\'') || '(no output)',
        '```',
    ].join('\n'));
    const stillRunning = options?.stillRunning ?? [];
    const userRequest = excerptBackgroundJobUserRequest(options?.userRequest);
    const closing = entries.length === 1
        ? 'Check the result and continue with your plan. Do not start it again unless it failed, and do not repeat your previous summary.'
        : 'Check the results and continue with your plan. Do not start them again unless they failed, and do not repeat your previous summary.';
    const language = userRequest !== undefined
        ? 'Qaap wrote this message, not the user: reply in the language of the user\'s request quoted above.'
        : 'Qaap wrote this message, not the user: reply in the language of the user\'s own messages earlier in this '
            + 'conversation, not in English unless they wrote in English.';
    return [
        QAAP_AGENT_BG_RESUME_MARKER,
        ...sections,
        ...(stillRunning.length > 0
            ? [`Still running in the background (you will be resumed again when they end): ${stillRunning
                .map(job => `${job.id} (${job.command.replace(/\s+/g, ' ')})`).join(', ')}`]
            : []),
        ...(userRequest !== undefined
            ? [`${RESUME_USER_REQUEST_PREFIX}"${userRequest}"`]
            : []),
        `${closing} ${language}`,
    ].join('\n\n');
}

const RESUME_USER_REQUEST_PREFIX = 'The user\'s request, in their own words (answer in this language): ';

/**
 * The language source of a turn's text: for a background-job resume prompt (written by Qaap, in English) the user's
 * request it quotes, or `undefined` when it quotes none; any other text as is. Used to pin the reply language.
 */
export function backgroundJobResumeLanguageSource(text: string | undefined): string | undefined {
    if (!isBackgroundJobResumePrompt(text)) {
        return text;
    }
    const line = text!.split('\n').find(entry => entry.startsWith(RESUME_USER_REQUEST_PREFIX));
    return line ? line.slice(RESUME_USER_REQUEST_PREFIX.length) : undefined;
}

/** True when a user-role message is a background-job resume prompt rather than something the user wrote. */
export function isBackgroundJobResumePrompt(content: string | undefined): boolean {
    return !!content && content.startsWith(QAAP_AGENT_BG_RESUME_MARKER);
}

/** The jobs a resume prompt reports, or `undefined` when `content` is not one. */
export function parseBackgroundJobResumePrompt(content: string | undefined): readonly QaapAgentBackgroundJobResumeEntry[] | undefined {
    if (!isBackgroundJobResumePrompt(content)) {
        return undefined;
    }
    const lines = content!.split('\n');
    const entries: QaapAgentBackgroundJobResumeEntry[] = [];
    for (let index = 0; index < lines.length; index++) {
        const head = RESUME_JOB_LINE.exec(lines[index]);
        if (!head) {
            continue;
        }
        const commandMatch = RESUME_COMMAND_LINE.exec(lines[index + 1] ?? '');
        let cursor = index + (commandMatch ? 2 : 1);
        while (cursor < lines.length && lines[cursor] !== '```') {
            cursor++;
        }
        const tail: string[] = [];
        for (cursor++; cursor < lines.length && lines[cursor] !== '```'; cursor++) {
            tail.push(lines[cursor]);
        }
        const logTail = tail.join('\n');
        const watcher = commandMatch?.[1] !== undefined;
        entries.push({
            id: head[1],
            outcome: head[2],
            duration: head[3],
            command: commandMatch?.[2] ?? '',
            logTail: logTail === '(no output)' ? '' : logTail,
            ...(watcher ? { kind: 'watch' as const } : {}),
        });
        index = cursor;
    }
    return entries;
}
