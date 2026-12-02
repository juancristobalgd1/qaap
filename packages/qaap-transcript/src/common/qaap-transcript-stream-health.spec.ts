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

    it('times out on semantic idle after the default budget', () => {
        const now = TRANSCRIPT_STREAM_TIMEOUT_MS + 1_000;
        const health = resolveTranscriptStreamHealth({
            streaming: true,
            lastProgressAtMs: 0,
            lastTransportEventAtMs: now,
            segments: [{ type: 'thinking', content: 'plan' }],
            now,
        });
        expect(health.timedOut).to.equal(true);
        expect(health.timeoutCause).to.equal('semantic_idle');
    });

    it('gives a cold first run the longer first-output budget before timing out', () => {
        const base = { streaming: true, lastProgressAtMs: 0, segments: [] };
        const early = resolveTranscriptStreamHealth({ ...base, lastTransportEventAtMs: TRANSCRIPT_STREAM_TIMEOUT_MS + 1_000, now: TRANSCRIPT_STREAM_TIMEOUT_MS + 1_000 });
        expect(early.awaitingFirstOutput).to.equal(true);
        expect(early.timedOut).to.equal(false);
        expect(early.stalled).to.equal(true);
        const late = resolveTranscriptStreamHealth({
            ...base,
            lastTransportEventAtMs: TRANSCRIPT_STREAM_FIRST_OUTPUT_TIMEOUT_MS + 1_000,
            now: TRANSCRIPT_STREAM_FIRST_OUTPUT_TIMEOUT_MS + 1_000,
        });
        expect(late.timedOut).to.equal(true);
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
            lastTransportEventAtMs: TRANSCRIPT_STREAM_ACTIVE_TOOL_TIMEOUT_MS + 1_000,
            segments: [{ type: 'tool', finished: false }],
            now: TRANSCRIPT_STREAM_ACTIVE_TOOL_TIMEOUT_MS + 1_000,
        });
        expect(afterToolBudget.timedOut).to.equal(true);
        expect(afterToolBudget.timeoutCause).to.equal('active_tool');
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
