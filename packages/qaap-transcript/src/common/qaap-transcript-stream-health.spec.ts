// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    resolveTranscriptStreamHealth,
    TRANSCRIPT_FIRST_OUTPUT_SLOW_HINT_MS,
    shouldAutoRetryTranscriptFirstOutput,
    TRANSCRIPT_FIRST_OUTPUT_AUTO_RETRY_MS,
    TRANSCRIPT_SSE_STALE_MS,
    TRANSCRIPT_STREAM_ACTIVE_TOOL_TIMEOUT_MS,
    TRANSCRIPT_STREAM_CONNECTED_IDLE_TIMEOUT_MS,
    TRANSCRIPT_STREAM_FIRST_OUTPUT_TIMEOUT_MS,
} from './qaap-transcript-stream-health';
import { TRANSCRIPT_STREAM_STALL_MS, TRANSCRIPT_STREAM_TIMEOUT_MS } from './qaap-transcript-stream-status';

describe('qaap-transcript-stream-health', () => {

    it('allows one automatic retry after 30 seconds with no first output', () => {
        expect(shouldAutoRetryTranscriptFirstOutput({
            streaming: true,
            awaitingFirstOutput: true,
            idleMs: TRANSCRIPT_FIRST_OUTPUT_AUTO_RETRY_MS,
        })).to.equal(true);
        expect(shouldAutoRetryTranscriptFirstOutput({
            streaming: true,
            awaitingFirstOutput: true,
            idleMs: TRANSCRIPT_FIRST_OUTPUT_AUTO_RETRY_MS,
            retryAttempt: 2,
        })).to.equal(false);
        expect(shouldAutoRetryTranscriptFirstOutput({
            streaming: true,
            awaitingFirstOutput: false,
            idleMs: TRANSCRIPT_FIRST_OUTPUT_AUTO_RETRY_MS * 2,
        })).to.equal(false);
    });

    it('returns idle health when not streaming', () => {
        const health = resolveTranscriptStreamHealth({
            streaming: false,
            lastProgressAtMs: 0,
            lastTransportEventAtMs: 0,
            segments: [{ type: 'thinking', content: 'plan' }],
            now: 100_000,
        });
        expect(health.stalled).to.equal(false);
        expect(health.timedOut).to.equal(false);
        expect(health.timeoutCause).to.equal(undefined);
    });

    it('stalls after the grace window without timing out', () => {
        const now = TRANSCRIPT_STREAM_STALL_MS + 5_000;
        const health = resolveTranscriptStreamHealth({
            streaming: true,
            lastProgressAtMs: 0,
            lastTransportEventAtMs: 0,
            segments: [],
            now,
        });
        expect(health.stalled).to.equal(true);
        expect(health.timedOut).to.equal(false);
    });

    it('times out on semantic idle after the default budget when the stream is not known to be live', () => {
        const now = TRANSCRIPT_STREAM_TIMEOUT_MS + 1_000;
        const health = resolveTranscriptStreamHealth({
            streaming: true,
            lastProgressAtMs: 0,
            lastTransportEventAtMs: undefined,
            segments: [{ type: 'thinking', content: 'plan' }],
            now,
        });
        expect(health.timedOut).to.equal(true);
        expect(health.timeoutCause).to.equal('semantic_idle');
    });

    it('keeps a quiet mid-turn agent alive while the stream still delivers heartbeats, up to the connected budget', () => {
        const segments = [{ type: 'thinking' as const, content: 'plan' }];
        // 3m43s without output, the stream heartbeat 10 s ago (the QA round 3 big-pickle case).
        const quiet = resolveTranscriptStreamHealth({
            streaming: true,
            lastProgressAtMs: 0,
            lastTransportEventAtMs: 213_000,
            segments,
            now: 223_000,
        });
        expect(quiet.timedOut).to.equal(false);
        expect(quiet.stalled).to.equal(true);
        const silent = resolveTranscriptStreamHealth({
            streaming: true,
            lastProgressAtMs: 0,
            lastTransportEventAtMs: TRANSCRIPT_STREAM_CONNECTED_IDLE_TIMEOUT_MS,
            segments,
            now: TRANSCRIPT_STREAM_CONNECTED_IDLE_TIMEOUT_MS + 1_000,
        });
        expect(silent.timedOut).to.equal(true);
        expect(silent.timeoutCause).to.equal('semantic_idle');
    });

    it('gives a cold first run the longer first-output budget before timing out', () => {
        const base = { streaming: true, lastProgressAtMs: 0, segments: [] };
        const early = resolveTranscriptStreamHealth({ ...base, lastTransportEventAtMs: TRANSCRIPT_STREAM_TIMEOUT_MS + 1_000, now: TRANSCRIPT_STREAM_TIMEOUT_MS + 1_000 });
        expect(early.awaitingFirstOutput).to.equal(true);
        expect(early.timedOut).to.equal(false);
        expect(early.stalled).to.equal(true);
        // Without a known-live stream the 90 s first-output budget applies.
        const late = resolveTranscriptStreamHealth({
            ...base,
            lastTransportEventAtMs: undefined,
            now: TRANSCRIPT_STREAM_FIRST_OUTPUT_TIMEOUT_MS + 1_000,
        });
        expect(late.timedOut).to.equal(true);
    });

    it('keeps a slow first token alive on a live stream: slow-start hint, no timeout card, no automatic retry', () => {
        const base = { streaming: true, lastProgressAtMs: 0, segments: [] };
        // 1m41s without a first token, heartbeat 10 s ago (the QA round 4 big-pickle case).
        const slow = resolveTranscriptStreamHealth({ ...base, lastTransportEventAtMs: 91_000, now: 101_000 });
        expect(slow.timedOut).to.equal(false);
        expect(slow.slowFirstOutput).to.equal(true);
        const pastRetry = resolveTranscriptStreamHealth({ ...base, lastTransportEventAtMs: 190_000, now: 200_000 });
        expect(shouldAutoRetryTranscriptFirstOutput({
            streaming: true,
            awaitingFirstOutput: pastRetry.awaitingFirstOutput,
            idleMs: pastRetry.idleMs,
            timedOut: pastRetry.timedOut,
        })).to.equal(false);
        const silent = resolveTranscriptStreamHealth({
            ...base,
            lastTransportEventAtMs: TRANSCRIPT_STREAM_CONNECTED_IDLE_TIMEOUT_MS,
            now: TRANSCRIPT_STREAM_CONNECTED_IDLE_TIMEOUT_MS + 1_000,
        });
        expect(silent.timedOut).to.equal(true);
        expect(shouldAutoRetryTranscriptFirstOutput({
            streaming: true,
            awaitingFirstOutput: silent.awaitingFirstOutput,
            idleMs: silent.idleMs,
            timedOut: silent.timedOut,
        })).to.equal(true);
    });

    it('extends the timeout budget while a tool is still running', () => {
        const now = TRANSCRIPT_STREAM_TIMEOUT_MS + 5_000;
        const withinToolBudget = resolveTranscriptStreamHealth({
            streaming: true,
            lastProgressAtMs: 0,
            lastTransportEventAtMs: now,
            segments: [{ type: 'tool', finished: false }],
            now,
        });
        expect(withinToolBudget.timedOut).to.equal(false);
        expect(withinToolBudget.hasActiveTool).to.equal(true);

        const afterToolBudget = resolveTranscriptStreamHealth({
            streaming: true,
            lastProgressAtMs: 0,
            lastTransportEventAtMs: undefined,
            segments: [{ type: 'tool', finished: false }],
            now: TRANSCRIPT_STREAM_ACTIVE_TOOL_TIMEOUT_MS + 1_000,
        });
        expect(afterToolBudget.timedOut).to.equal(true);
        expect(afterToolBudget.timeoutCause).to.equal('active_tool');

        // A long tool (npm install) with a live stream gets the connected budget instead.
        const liveLongTool = resolveTranscriptStreamHealth({
            streaming: true,
            lastProgressAtMs: 0,
            lastTransportEventAtMs: TRANSCRIPT_STREAM_ACTIVE_TOOL_TIMEOUT_MS,
            segments: [{ type: 'tool', finished: false }],
            now: TRANSCRIPT_STREAM_ACTIVE_TOOL_TIMEOUT_MS + 1_000,
        });
        expect(liveLongTool.timedOut).to.equal(false);
    });

    it('prefers sse_disconnected when transport is stale at timeout', () => {
        const now = TRANSCRIPT_STREAM_TIMEOUT_MS + 1_000;
        const health = resolveTranscriptStreamHealth({
            streaming: true,
            lastProgressAtMs: 0,
            lastTransportEventAtMs: now - TRANSCRIPT_SSE_STALE_MS - 1,
            segments: [{ type: 'thinking', content: 'plan' }],
            now,
        });
        expect(health.timedOut).to.equal(true);
        expect(health.sseStale).to.equal(true);
        expect(health.timeoutCause).to.equal('sse_disconnected');
    });

    it('times out a turn with no output after 90s even when the progress clock was never seeded', () => {
        expect(TRANSCRIPT_STREAM_FIRST_OUTPUT_TIMEOUT_MS).to.equal(90_000);
        const turnStartedAtMs = 1_000;
        const health = resolveTranscriptStreamHealth({
            streaming: true,
            lastProgressAtMs: undefined,
            turnStartedAtMs,
            lastTransportEventAtMs: undefined,
            segments: [],
            now: turnStartedAtMs + TRANSCRIPT_STREAM_FIRST_OUTPUT_TIMEOUT_MS,
        });
        expect(health.awaitingFirstOutput).to.equal(true);
        expect(health.timedOut).to.equal(true);
        expect(health.timeoutCause).to.equal('semantic_idle');
    });

    it('keeps the automatic first-output retry later than the visible 90s timeout', () => {
        expect(TRANSCRIPT_FIRST_OUTPUT_AUTO_RETRY_MS).to.be.greaterThan(TRANSCRIPT_STREAM_FIRST_OUTPUT_TIMEOUT_MS);
    });
});

describe('qaap-transcript-stream-health slow first output (fake clock)', () => {
    const base = { streaming: true, lastProgressAtMs: 1_000, lastTransportEventAtMs: 1_000, segments: [] };

    it('stays quiet before the slow-start budget, then flags it without timing the turn out', () => {
        const before = resolveTranscriptStreamHealth({ ...base, now: 1_000 + TRANSCRIPT_FIRST_OUTPUT_SLOW_HINT_MS - 1 });
        expect(before.slowFirstOutput).to.be.false;
        const at = resolveTranscriptStreamHealth({ ...base, now: 1_000 + TRANSCRIPT_FIRST_OUTPUT_SLOW_HINT_MS });
        expect(at.slowFirstOutput).to.be.true;
        expect(at.timedOut).to.be.false;
    });

    it('does not flag a slow start once the agent has produced output', () => {
        const withText = resolveTranscriptStreamHealth({
            ...base,
            segments: [{ type: 'text', content: 'hi' }],
            now: 1_000 + TRANSCRIPT_FIRST_OUTPUT_SLOW_HINT_MS * 2,
        });
        expect(withText.slowFirstOutput).to.be.false;
    });
    describe('waiting for a user decision (dirty-workspace card)', () => {
        const FIVE_MINUTES_MS = 5 * 60_000;

        it('raises neither stall, timeout nor slow-start while the decision is pending, however long it takes', () => {
            const health = resolveTranscriptStreamHealth({
                streaming: true,
                lastProgressAtMs: 0,
                lastTransportEventAtMs: 0,
                segments: [],
                now: FIVE_MINUTES_MS,
                awaitingUserDecision: true,
            });
            expect(health.timedOut).to.equal(false);
            expect(health.timeoutCause).to.equal(undefined);
            expect(health.stalled).to.equal(false);
            expect(health.slowFirstOutput).to.equal(false);
            expect(health.idleMs).to.equal(0);
        });

        it('does not arm the automatic first-output retry while the decision is pending', () => {
            const health = resolveTranscriptStreamHealth({
                streaming: true,
                lastProgressAtMs: 0,
                lastTransportEventAtMs: 0,
                segments: [],
                now: FIVE_MINUTES_MS,
                awaitingUserDecision: true,
            });
            expect(shouldAutoRetryTranscriptFirstOutput({
                streaming: true,
                awaitingFirstOutput: health.awaitingFirstOutput,
                idleMs: health.idleMs,
            })).to.equal(false);
        });

        it('still times out without a pending decision (control)', () => {
            const health = resolveTranscriptStreamHealth({
                streaming: true,
                lastProgressAtMs: 0,
                lastTransportEventAtMs: 0,
                segments: [],
                now: FIVE_MINUTES_MS,
            });
            expect(health.timedOut).to.equal(true);
        });

        it('counts idle time from the re-seeded clock once the decision is given (Continue here)', () => {
            // The submit flow re-seeds `lastProgressAtMs` right after the user chose; no pending flag any more.
            const decidedAt = FIVE_MINUTES_MS;
            const justAfter = resolveTranscriptStreamHealth({
                streaming: true,
                lastProgressAtMs: decidedAt,
                lastTransportEventAtMs: decidedAt,
                segments: [],
                now: decidedAt + 1_000,
            });
            expect(justAfter.idleMs).to.equal(1_000);
            expect(justAfter.timedOut).to.equal(false);
            expect(justAfter.stalled).to.equal(false);

            const afterBudget = resolveTranscriptStreamHealth({
                streaming: true,
                lastProgressAtMs: decidedAt,
                lastTransportEventAtMs: decidedAt,
                segments: [],
                now: decidedAt + TRANSCRIPT_STREAM_FIRST_OUTPUT_TIMEOUT_MS,
            });
            expect(afterBudget.timedOut).to.equal(true);
        });
    });
});
