// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { TranscriptSemanticProgressSegment } from './qaap-transcript-semantic-progress';
import {
    hasActiveTranscriptToolSegment,
    isTranscriptAgentThinkingPhase,
    TRANSCRIPT_STREAM_STALL_MS,
    TRANSCRIPT_STREAM_TIMEOUT_MS,
} from './qaap-transcript-stream-status';

/** Longer budget while a tool call is still running without finishing. */
export const TRANSCRIPT_STREAM_ACTIVE_TOOL_TIMEOUT_MS = 120_000;

/**
 * Mid-turn budget (after the first output) while the conversation stream is still delivering events,
 * server heartbeats included (every 25 s). A slow model can go quiet for minutes between outputs and
 * then finish normally: with a healthy stream the 60 s / 120 s budgets showed "The agent didn't respond
 * in time" on a turn that was alive (QA round 3, Dec 9 2026, OpenCode big-pickle at 3m43s). The
 * backend still stops a turn after 20 minutes without output; the 20 s stall status stays as the
 * "slow" signal. A stale stream keeps the short budgets.
 */
export const TRANSCRIPT_STREAM_CONNECTED_IDLE_TIMEOUT_MS = 300_000;

/**
 * Budget before the turn's first agent output. A cold first run (tenant wake, CLI boot, provider
 * auth, model cold start) can need more than a minute, so 60s was too eager; past 90s the user
 * gets the timeout card with Retry instead of an open-ended "Starting the agent…" spinner. The
 * timeout card does not stop the agent; the backend keeps its own idle watchdog.
 */
export const TRANSCRIPT_STREAM_FIRST_OUTPUT_TIMEOUT_MS = 90_000;

/**
 * First-output budget after which the activity row says the model has not responded yet and offers
 * keep waiting / pick another model. Between the 20s "Still starting" stall and the 90s timeout card;
 * status only, the turn keeps running.
 */
export const TRANSCRIPT_FIRST_OUTPUT_SLOW_HINT_MS = 45_000;

/**
 * Retry a turn once automatically when the agent has produced no output. Later than the visible
 * timeout: a forced retry kills the running agent, so the user gets the Retry card first.
 */
export const TRANSCRIPT_FIRST_OUTPUT_AUTO_RETRY_MS = 180_000;

export interface TranscriptFirstOutputRetryInput {
    readonly streaming: boolean;
    readonly awaitingFirstOutput: boolean;
    readonly idleMs: number;
    /** The original turn is attempt 1; a missing value is also the original turn. */
    readonly retryAttempt?: number;
    /**
     * {@link TranscriptStreamHealth.timedOut} of the same health read. `false` (a live stream inside its
     * longer budget) keeps the retry off: it kills the running agent.
     */
    readonly timedOut?: boolean;
}

/**
 * Whether the one automatic first-output retry is due. Later retries stay user initiated so a
 * provider failure cannot create an unbounded retry loop.
 */
export function shouldAutoRetryTranscriptFirstOutput(input: TranscriptFirstOutputRetryInput): boolean {
    return input.streaming
        && input.awaitingFirstOutput
        && input.timedOut !== false
        && input.idleMs >= TRANSCRIPT_FIRST_OUTPUT_AUTO_RETRY_MS
        && (input.retryAttempt ?? 1) <= 1;
}

/** No SSE/WS payload for this long while status is still streaming. */
export const TRANSCRIPT_SSE_STALE_MS = 45_000;

export type TranscriptStreamTimeoutCause = 'semantic_idle' | 'active_tool' | 'sse_disconnected';

export interface TranscriptStreamHealthInput {
    readonly streaming: boolean;
    readonly lastProgressAtMs: number | undefined;
    /**
     * Start of the in-flight turn (last user message). Used as the progress baseline when the
     * client never seeded its progress clock, so a turn that never starts still times out.
     */
    readonly turnStartedAtMs?: number;
    readonly lastTransportEventAtMs: number | undefined;
    readonly segments: readonly TranscriptSemanticProgressSegment[];
    readonly now?: number;
    /**
     * The backend reported automatic post-turn verification (repo checks / fix turns) in progress.
     * Those phases legitimately run for minutes without agent output, so the stall / timeout
     * watchdog stays quiet while this is set.
     */
    readonly verifying?: boolean;
    /**
     * The turn waits for a decision only the user can give (the dirty-workspace card before the agent
     * starts). The agent is not silent, so the watchdog stays quiet like for `verifying`.
     */
    readonly awaitingUserDecision?: boolean;
}

export interface TranscriptStreamHealth {
    readonly stalled: boolean;
    readonly timedOut: boolean;
    readonly timeoutCause: TranscriptStreamTimeoutCause | undefined;
    readonly sseStale: boolean;
    readonly hasActiveTool: boolean;
    readonly thinkingActive: boolean;
    readonly idleMs: number;
    /** Streaming, but the agent has not produced anything for this turn yet. */
    readonly awaitingFirstOutput: boolean;
    /** Still no first output past {@link TRANSCRIPT_FIRST_OUTPUT_SLOW_HINT_MS}; the turn is not stopped. */
    readonly slowFirstOutput: boolean;
}

export function resolveTranscriptStreamHealth(
    input: TranscriptStreamHealthInput,
): TranscriptStreamHealth {
    const now = input.now ?? Date.now();
    const lastProgressAtMs = input.lastProgressAtMs ?? input.turnStartedAtMs;
    if (!input.streaming || lastProgressAtMs === undefined || input.verifying || input.awaitingUserDecision) {
        return {
            stalled: false,
            timedOut: false,
            timeoutCause: undefined,
            sseStale: false,
            hasActiveTool: hasActiveTranscriptToolSegment(input.segments),
            thinkingActive: isTranscriptAgentThinkingPhase(input.segments, input.streaming),
            idleMs: 0,
            awaitingFirstOutput: false,
            slowFirstOutput: false,
        };
    }
    const idleMs = Math.max(0, now - lastProgressAtMs);
    const hasActiveTool = hasActiveTranscriptToolSegment(input.segments);
    const thinkingActive = isTranscriptAgentThinkingPhase(input.segments, input.streaming);
    const sseStale = input.lastTransportEventAtMs !== undefined
        && now - input.lastTransportEventAtMs >= TRANSCRIPT_SSE_STALE_MS;
    const awaitingFirstOutput = input.segments.length === 0;
    // A known-live stream (an event within TRANSCRIPT_SSE_STALE_MS) earns the longer mid-turn budget.
    const streamConnected = input.lastTransportEventAtMs !== undefined && !sseStale;
    // A live stream also covers a slow first token: QA round 4 (Dec 9 2026) saw the 90 s card on a
    // big-pickle turn that then streamed all of its answer. The 45 s slow-start hint stays the signal.
    const timeoutBudget = streamConnected
        ? TRANSCRIPT_STREAM_CONNECTED_IDLE_TIMEOUT_MS
        : awaitingFirstOutput
            ? TRANSCRIPT_STREAM_FIRST_OUTPUT_TIMEOUT_MS
            : hasActiveTool ? TRANSCRIPT_STREAM_ACTIVE_TOOL_TIMEOUT_MS : TRANSCRIPT_STREAM_TIMEOUT_MS;
    const timedOut = idleMs >= timeoutBudget;
    let timeoutCause: TranscriptStreamTimeoutCause | undefined;
    if (timedOut) {
        if (sseStale) {
            timeoutCause = 'sse_disconnected';
        } else if (hasActiveTool) {
            timeoutCause = 'active_tool';
        } else {
            timeoutCause = 'semantic_idle';
        }
    }
    const stalled = !timedOut && idleMs >= TRANSCRIPT_STREAM_STALL_MS;
    return {
        stalled,
        timedOut,
        timeoutCause,
        sseStale,
        hasActiveTool,
        thinkingActive,
        idleMs,
        awaitingFirstOutput,
        slowFirstOutput: awaitingFirstOutput && !timedOut && idleMs >= TRANSCRIPT_FIRST_OUTPUT_SLOW_HINT_MS,
    };
}
