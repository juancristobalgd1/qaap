// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { isOpenCodeFreeModelId } from '@theia/qaap-shared-core/lib/common/qaap-opencode-model-catalog';

/** Env override (milliseconds) of {@link QAAP_OPENCODE_SILENT_START_TIMEOUT_MS}; `0` turns the cut off. */
export const QAAP_OPENCODE_SILENT_START_TIMEOUT_ENV = 'QAAP_OPENCODE_SILENT_START_TIMEOUT_MS';

/**
 * How long a free OpenCode model may stay completely silent after the spawn before the run is cut.
 *
 * A healthy `opencode run --format json` prints its first event (`step_start`) within seconds, even on a cold
 * start with MCP/LSP servers booting. When the free opencode.ai API does not answer, the CLI prints nothing and
 * retries with cuts at 300 s (1 Dec 2026: turns of 9–12 min with no output). 3 minutes leaves several times the
 * slowest healthy start and stays well under both that 300 s retry cut and the runner's 20-minute no-output
 * timer, so the next free model gets the turn while the user is still looking at it.
 */
export const QAAP_OPENCODE_SILENT_START_TIMEOUT_MS = 3 * 60 * 1000;

/** Shortest accepted override: below this a slow-but-healthy start would be cut. */
const MIN_SILENT_START_TIMEOUT_MS = 1000;

/** The log line the runner writes when it cuts the run; the failure message and the transcript notice read it. */
export const QAAP_OPENCODE_SILENT_START_LOG_PREFIX = '[qaap] The free model did not respond';

/**
 * The cut's timeout: the env override when it is a number of milliseconds (clamped to at least one second),
 * `undefined` when the override is `0` (the cut is off), the default otherwise.
 */
export function resolveOpencodeSilentStartTimeoutMs(env: NodeJS.ProcessEnv = process.env): number | undefined {
    const raw = env[QAAP_OPENCODE_SILENT_START_TIMEOUT_ENV]?.trim();
    if (raw) {
        const value = Number(raw);
        if (Number.isFinite(value) && value >= 0) {
            return value === 0 ? undefined : Math.max(MIN_SILENT_START_TIMEOUT_MS, value);
        }
    }
    return QAAP_OPENCODE_SILENT_START_TIMEOUT_MS;
}

/**
 * Whether a run is eligible for the cut: the OpenCode harness (not through ACP) on a free model.
 * Paid models and every other harness keep only the runner's no-output timer.
 */
export function opencodeSilentStartCutApplies(
    agentId: string | undefined,
    modelId: string | undefined,
    viaAcp: boolean,
): boolean {
    return !viaAcp
        && agentId?.trim().toLowerCase() === 'opencode'
        && !!modelId?.trim()
        && isOpenCodeFreeModelId(modelId);
}

/** The line written to the task log when the free model stayed silent (`seconds` after the spawn). */
export function formatOpencodeSilentStartLogLine(timeoutMs: number): string {
    return `\n${QAAP_OPENCODE_SILENT_START_LOG_PREFIX} within ${Math.round(timeoutMs / 1000)}s — trying another free model.\n`;
}

/** A started watch: feed it stdout, and stop it when the process ends. */
export interface OpencodeSilentStartWatch {
    /** Feeds a stdout chunk. The first line that starts a JSON event disarms the watch for the rest of the run. */
    pushStdout(chunk: string): void;
    /** Whether an event was seen. */
    hasSeenEvent(): boolean;
    stop(): void;
}

/**
 * Cuts a free OpenCode run that emits no JSON event at all for `timeoutMs` after the spawn.
 *
 * - Only stdout counts: stderr is the CLI's retry logging, which is exactly what a silent run prints.
 * - One shot: once any event arrived (`step_start`, text, a tool…) the watch is gone, so later silence is left to
 *   the runner's no-output timer and the turn watchdog, which pause the turn instead of swapping the model.
 * - A run that waits for an approval is waiting for the user, not for the API: the watch re-arms.
 */
export function startOpencodeSilentStartWatch(options: {
    readonly timeoutMs: number;
    readonly isRunning: () => boolean;
    readonly isWaitingForUser: () => boolean;
    readonly onSilent: () => void;
}): OpencodeSilentStartWatch {
    let sawEvent = false;
    let pending = '';
    let timer: NodeJS.Timeout | undefined;
    const stop = (): void => {
        if (timer) {
            clearTimeout(timer);
            timer = undefined;
        }
    };
    const arm = (): void => {
        stop();
        timer = setTimeout(() => {
            timer = undefined;
            if (sawEvent || !options.isRunning()) {
                return;
            }
            if (options.isWaitingForUser()) {
                arm();
                return;
            }
            options.onSilent();
        }, options.timeoutMs);
        timer.unref?.();
    };
    arm();
    return {
        pushStdout(chunk: string): void {
            if (sawEvent) {
                return;
            }
            // A partial line already tells: the CLI's stdout in `--format json` mode is one JSON event per line.
            pending = `${pending}${chunk}`;
            const lines = pending.split('\n');
            if (lines.some(line => line.trimStart().startsWith('{'))) {
                sawEvent = true;
                pending = '';
                stop();
                return;
            }
            // Keep only the unfinished line: nothing before it can start an event later.
            pending = lines[lines.length - 1].slice(-64);
        },
        hasSeenEvent: () => sawEvent,
        stop,
    };
}
