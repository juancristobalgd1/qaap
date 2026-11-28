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

/** Life cycle of a background job. `lost`: the backend restarted while it ran, so its outcome is unknown. */
export type QaapAgentBackgroundJobState = 'running' | 'succeeded' | 'failed' | 'stopped' | 'timed-out' | 'lost';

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
    /** Absolute path of the job's combined stdout/stderr log (readable by the agent). */
    readonly logPath: string;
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

/** The running jobs, which is what the conversation summary carries to the UI (undefined when none). */
export function summarizeRunningBackgroundJobs(
    jobs: readonly QaapAgentBackgroundJob[] | undefined,
): readonly QaapAgentBackgroundJob[] | undefined {
    const running = (jobs ?? []).filter(job => job.state === 'running');
    return running.length > 0 ? running : undefined;
}

/** Keeps every running job plus the newest finished ones, at most {@link QAAP_AGENT_BACKGROUND_JOB_MAX_RETAINED} in all. */
export function retainBackgroundJobs(jobs: readonly QaapAgentBackgroundJob[]): readonly QaapAgentBackgroundJob[] {
    if (jobs.length <= QAAP_AGENT_BACKGROUND_JOB_MAX_RETAINED) {
        return jobs;
    }
    let toDrop = jobs.length - QAAP_AGENT_BACKGROUND_JOB_MAX_RETAINED;
    return jobs.filter(job => {
        if (toDrop > 0 && job.state !== 'running') {
            toDrop--;
            return false;
        }
        return true;
    });
}
