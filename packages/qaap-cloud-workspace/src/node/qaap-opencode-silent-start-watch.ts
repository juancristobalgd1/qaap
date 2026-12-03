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
 * Whether a run is eligible for the cut: OpenCode on a free model, either through its native `opencode run` or
 * through the ACP bridge with the OpenCode flavor (`acpFlavor` `opencode`, the only one that runs OpenCode). Paid
 * models, other harnesses and the other ACP flavors (Copilot, Grok, Antigravity) keep only the runner's no-output
 * timer.
 */
export function opencodeSilentStartCutApplies(
    agentId: string | undefined,
    modelId: string | undefined,
    acpFlavor: string | undefined,
): boolean {
    return agentId?.trim().toLowerCase() === 'opencode'
        && !!modelId?.trim()
        && isOpenCodeFreeModelId(modelId)
        && (acpFlavor === undefined || acpFlavor === 'opencode');
}

/** The line written to the task log when the free model stayed silent (`seconds` after the spawn). */
export function formatOpencodeSilentStartLogLine(timeoutMs: number): string {
    return `\n${QAAP_OPENCODE_SILENT_START_LOG_PREFIX} within ${Math.round(timeoutMs / 1000)}s — trying another free model.\n`;
}

/** A started watch: feed it stdout, and stop it when the process ends. */
export interface OpencodeSilentStartWatch {
    /** Feeds a stdout chunk. The first line that shows the model answering disarms the watch for the rest of the run. */
    pushStdout(chunk: string): void;
    /** Whether an event was seen. */
    hasSeenEvent(): boolean;
    stop(): void;
}

/** What one stdout line tells the watch: the model answered, the bridge is waiting for the user, or nothing. */
export type OpencodeStdoutLineKind = 'output' | 'waiting' | 'ignored';

/** Longest head of a stdout line the watch reads: a record's type sits within its first bytes. */
const LINE_HEAD_CHARS = 256;

/**
 * Record types of the ACP bridge's stream that only a model turn produces (see `AcpStreamTranslator` in
 * `resources/qaap-acp-bridge.mjs`): text and reasoning deltas, tool calls, tool results, the closing result.
 */
const ACP_MODEL_RECORD_TYPES: ReadonlySet<string> = new Set(['stream_event', 'assistant', 'user', 'result']);

/** The `type` a JSON record starts with (the bridge writes it first). */
const RECORD_TYPE_HEAD = /^\{\s*"type"\s*:\s*"([^"]*)"/;

/** The bridge's heartbeat: sent every 15 s while a permission request waits for the user. */
const ACP_HEARTBEAT = /"subtype"\s*:\s*"qaap_heartbeat"/;

/**
 * Classifies a stdout line from its head (its first {@link LINE_HEAD_CHARS} characters), or `undefined` while the
 * head cannot tell yet. `complete` says the line has ended, which settles every line.
 *
 * - Native `opencode run --format json`: any JSON line is an event and disarms the watch, as it always did. Kept on
 *   purpose: `opencode run` prints each part once it is complete, so silence after `step_start` can be a long,
 *   healthy generation, and cutting it at 3 minutes would kill a working answer.
 * - ACP bridge stream: `system/init` is written the moment the bridge starts, before the agent has opened a session,
 *   so it proves nothing. `system/qaap_heartbeat` means a permission request is pending: the wait is kept and the
 *   timer restarts. Only the records of a turn (`stream_event`, `assistant`, `user`, `result`) disarm. Any other
 *   record, and any line that is not JSON, is ignored.
 */
export function classifyOpencodeStdoutLine(head: string, complete: boolean, viaAcp: boolean): OpencodeStdoutLineKind | undefined {
    const trimmed = head.trimStart();
    const unlessComplete = (): OpencodeStdoutLineKind | undefined => (complete ? 'ignored' : undefined);
    if (!trimmed.startsWith('{')) {
        return trimmed.length > 0 ? 'ignored' : unlessComplete();
    }
    if (!viaAcp) {
        return 'output';
    }
    const type = RECORD_TYPE_HEAD.exec(trimmed)?.[1];
    if (type === undefined) {
        return trimmed.length >= LINE_HEAD_CHARS ? 'ignored' : unlessComplete();
    }
    if (type === 'system') {
        return ACP_HEARTBEAT.test(trimmed) ? 'waiting' : unlessComplete();
    }
    return ACP_MODEL_RECORD_TYPES.has(type) ? 'output' : 'ignored';
}

/**
 * Cuts a free OpenCode run that shows no model output for `timeoutMs` after the spawn.
 *
 * - Only stdout counts: stderr is the CLI's retry logging, which is exactly what a silent run prints.
 * - One shot: once the model answered (see {@link classifyOpencodeStdoutLine}) the watch is gone, so later silence is
 *   left to the runner's no-output timer and the turn watchdog, which pause the turn instead of swapping the model.
 * - A run that waits for an approval is waiting for the user, not for the API: the watch re-arms.
 */
export function startOpencodeSilentStartWatch(options: {
    readonly timeoutMs: number;
    /** The run goes through the ACP bridge: its stream-json records decide, not the native `opencode run` events. */
    readonly viaAcp: boolean;
    readonly isRunning: () => boolean;
    readonly isWaitingForUser: () => boolean;
    readonly onSilent: () => void;
}): OpencodeSilentStartWatch {
    let sawEvent = false;
    // The current stdout line: its head so far, and whether the head already decided it.
    let head = '';
    let decided = false;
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
            let rest = chunk;
            while (!sawEvent) {
                const newline = rest.indexOf('\n');
                const part = newline === -1 ? rest : rest.slice(0, newline);
                if (!decided) {
                    head = `${head}${part}`.slice(0, LINE_HEAD_CHARS);
                    const kind = classifyOpencodeStdoutLine(head, newline !== -1, options.viaAcp);
                    if (kind === 'output') {
                        sawEvent = true;
                        stop();
                        return;
                    }
                    if (kind === 'waiting') {
                        arm();
                    }
                    decided = kind !== undefined;
                }
                if (newline === -1) {
                    return;
                }
                head = '';
                decided = false;
                rest = rest.slice(newline + 1);
            }
        },
        hasSeenEvent: () => sawEvent,
        stop,
    };
}
