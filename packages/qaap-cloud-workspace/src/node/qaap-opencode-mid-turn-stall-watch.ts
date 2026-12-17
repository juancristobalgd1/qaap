// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { execFile } from 'child_process';

/** Env override (milliseconds) of {@link QAAP_OPENCODE_MID_TURN_STALL_MS}; `0` turns the cut off. */
export const QAAP_OPENCODE_MID_TURN_STALL_ENV = 'QAAP_OPENCODE_MID_TURN_STALL_MS';

/**
 * How long a free OpenCode model may stay silent in the middle of a turn, with no command running, before the run is
 * cut and the turn moves to the next free model.
 *
 * The silent-start cut only covers the first answer. On 17 Dec 2026 a free model answered, ran its commands (all
 * finished), wrote some text and then never sent anything again: the turn sat for 15–20 minutes until the runner's
 * no-output timer paused it. A healthy free model streams its next step within a minute or two; 5 minutes keeps a wide
 * margin for a slow but working one and is still far below that timer.
 */
export const QAAP_OPENCODE_MID_TURN_STALL_MS = 5 * 60 * 1000;

const MIN_MID_TURN_STALL_MS = 1000;

/** The cut's timeout: the override in milliseconds (at least one second), `undefined` when it is `0`, else the default. */
export function resolveOpencodeMidTurnStallMs(env: NodeJS.ProcessEnv = process.env): number | undefined {
    const raw = env[QAAP_OPENCODE_MID_TURN_STALL_ENV]?.trim();
    if (raw) {
        const value = Number(raw);
        if (Number.isFinite(value) && value >= 0) {
            return value === 0 ? undefined : Math.max(MIN_MID_TURN_STALL_MS, value);
        }
    }
    return QAAP_OPENCODE_MID_TURN_STALL_MS;
}

/** A process as `ps` lists it. */
export interface QaapProcessEntry {
    readonly pid: number;
    readonly ppid: number;
    /** Seconds since the process started. */
    readonly elapsedSeconds: number;
    readonly command: string;
}

/** Clock slack between the last output and a command the model started right after it. */
const COMMAND_START_SLACK_SECONDS = 5;

/**
 * Whether the agent process is running a command the model started while it was silent: `true` when one of its
 * descendants started within the last `silentForSeconds` (OpenCode prints a tool call only once it is done, so a
 * running command always started after the last output), `false` when it has descendants and all are older (its
 * MCP and language servers, started with the session), `undefined` when it has no visible descendant at all — a
 * sandbox in its own PID namespace hides them, so silence there proves nothing and the cut must not fire.
 *
 * The shell's name cannot be used: `bash -c` / `zsh -c` replace themselves with the command they run.
 */
export function agentProcessRunsCommand(rootPid: number, processes: readonly QaapProcessEntry[], silentForSeconds: number): boolean | undefined {
    const childrenOf = new Map<number, QaapProcessEntry[]>();
    for (const entry of processes) {
        const siblings = childrenOf.get(entry.ppid) ?? [];
        siblings.push(entry);
        childrenOf.set(entry.ppid, siblings);
    }
    const queue = [...childrenOf.get(rootPid) ?? []];
    if (!queue.length) {
        return undefined;
    }
    const seen = new Set<number>();
    while (queue.length) {
        const entry = queue.shift()!;
        if (seen.has(entry.pid)) {
            continue;
        }
        seen.add(entry.pid);
        if (entry.elapsedSeconds <= silentForSeconds + COMMAND_START_SLACK_SECONDS) {
            return true;
        }
        queue.push(...childrenOf.get(entry.pid) ?? []);
    }
    return false;
}

/** `ps` `etime` (`[[dd-]hh:]mm:ss`) in seconds; `undefined` when it does not parse. */
export function parsePsElapsed(value: string): number | undefined {
    const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(value.trim());
    if (!match) {
        return undefined;
    }
    const [, days, hours, minutes, seconds] = match;
    return Number(days ?? 0) * 86400 + Number(hours ?? 0) * 3600 + Number(minutes) * 60 + Number(seconds);
}

/** Parses `ps -A -o pid=,ppid=,etime=,comm=` output. */
export function parseProcessList(output: string): QaapProcessEntry[] {
    const entries: QaapProcessEntry[] = [];
    for (const line of output.split('\n')) {
        const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line);
        const elapsedSeconds = match ? parsePsElapsed(match[3]) : undefined;
        if (match && elapsedSeconds !== undefined) {
            entries.push({ pid: Number(match[1]), ppid: Number(match[2]), elapsedSeconds, command: match[4] });
        }
    }
    return entries;
}

/** Lists processes with `ps`; `undefined` when it cannot (no `ps`, Windows, error). */
export function listProcesses(): Promise<QaapProcessEntry[] | undefined> {
    if (process.platform === 'win32') {
        return Promise.resolve(undefined);
    }
    return new Promise(resolve => {
        execFile('ps', ['-A', '-o', 'pid=,ppid=,etime=,comm='], { timeout: 5000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
            resolve(error ? undefined : parseProcessList(stdout));
        });
    });
}

/** A started watch: feed it every stdout chunk, stop it when the process ends. */
export interface OpencodeMidTurnStallWatch {
    pushStdout(chunk: string): void;
    stop(): void;
}

/**
 * Cuts a free OpenCode run that went silent in the middle of its turn: no stdout for `timeoutMs` after its last
 * output, and no command running. Before the first output the silent-start cut is in charge, so this watch only arms
 * on output. It re-arms instead of cutting while the user is asked something, while a command runs (a long build or
 * test prints nothing until it ends), or when the process tree cannot be read.
 */
export function startOpencodeMidTurnStallWatch(options: {
    readonly timeoutMs: number;
    readonly isRunning: () => boolean;
    readonly isWaitingForUser: () => boolean;
    /** See {@link agentProcessRunsCommand}, given the seconds since the last output: `undefined` means "cannot tell". */
    readonly runsCommand: (silentForSeconds: number) => Promise<boolean | undefined>;
    readonly onStalled: () => void;
}): OpencodeMidTurnStallWatch {
    let timer: NodeJS.Timeout | undefined;
    let stopped = false;
    let lastOutputAt = Date.now();
    const clear = (): void => {
        if (timer) {
            clearTimeout(timer);
            timer = undefined;
        }
    };
    const arm = (): void => {
        clear();
        if (stopped) {
            return;
        }
        timer = setTimeout(() => {
            timer = undefined;
            void check();
        }, options.timeoutMs);
        timer.unref?.();
    };
    const check = async (): Promise<void> => {
        if (stopped || !options.isRunning()) {
            return;
        }
        if (options.isWaitingForUser()) {
            arm();
            return;
        }
        let runsCommand: boolean | undefined;
        try {
            runsCommand = await options.runsCommand(Math.ceil((Date.now() - lastOutputAt) / 1000));
        } catch {
            runsCommand = undefined;
        }
        // Output that arrived while the process list was read re-armed the timer: the model is alive.
        if (stopped || timer || !options.isRunning()) {
            return;
        }
        if (runsCommand !== false) {
            arm();
            return;
        }
        options.onStalled();
    };
    return {
        pushStdout(chunk: string): void {
            if (chunk.trim().length > 0) {
                lastOutputAt = Date.now();
                arm();
            }
        },
        stop(): void {
            stopped = true;
            clear();
        },
    };
}
