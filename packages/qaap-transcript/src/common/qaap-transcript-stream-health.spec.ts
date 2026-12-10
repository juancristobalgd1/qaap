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
import { resolveTranscriptStreamingActivityFromSegments } from './qaap-transcript-streaming-activity';
import type { QaapAgentConversationDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { resolveTranscriptEffectiveStatus } from '@theia/qaap-shared-core/lib/common/qaap-transcript-turn-status';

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
        // A live stream the backend still reports as streaming is slow, never failed: no timeout card.
        const silent = resolveTranscriptStreamHealth({
            streaming: true,
            lastProgressAtMs: 0,
            lastTransportEventAtMs: TRANSCRIPT_STREAM_CONNECTED_IDLE_TIMEOUT_MS,
            segments,
            now: TRANSCRIPT_STREAM_CONNECTED_IDLE_TIMEOUT_MS + 1_000,
        });
        expect(silent.timedOut).to.equal(false);
        expect(silent.stalled).to.equal(true);
        // While our own send POST is still unanswered, the connected budget still applies.
        const unanswered = resolveTranscriptStreamHealth({
            streaming: true,
            lastProgressAtMs: 0,
            lastTransportEventAtMs: TRANSCRIPT_STREAM_CONNECTED_IDLE_TIMEOUT_MS,
            segments,
            now: TRANSCRIPT_STREAM_CONNECTED_IDLE_TIMEOUT_MS + 1_000,
            postPending: true,
        });
        expect(unanswered.timedOut).to.equal(true);
        expect(unanswered.timeoutCause).to.equal('semantic_idle');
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
        // Live stream, backend says streaming: no timeout card and no automatic resend, however long.
        const silent = resolveTranscriptStreamHealth({
            ...base,
            lastTransportEventAtMs: TRANSCRIPT_STREAM_CONNECTED_IDLE_TIMEOUT_MS,
            now: TRANSCRIPT_STREAM_CONNECTED_IDLE_TIMEOUT_MS + 1_000,
        });
        expect(silent.timedOut).to.equal(false);
        expect(shouldAutoRetryTranscriptFirstOutput({
            streaming: true,
            awaitingFirstOutput: silent.awaitingFirstOutput,
            idleMs: silent.idleMs,
            timedOut: silent.timedOut,
        })).to.equal(false);
        // Our POST is unanswered: the old budget and the automatic first-output retry still apply.
        const unanswered = resolveTranscriptStreamHealth({
            ...base,
            lastTransportEventAtMs: TRANSCRIPT_STREAM_CONNECTED_IDLE_TIMEOUT_MS,
            now: TRANSCRIPT_STREAM_CONNECTED_IDLE_TIMEOUT_MS + 1_000,
            postPending: true,
        });
        expect(unanswered.timedOut).to.equal(true);
        expect(shouldAutoRetryTranscriptFirstOutput({
            streaming: true,
            awaitingFirstOutput: unanswered.awaitingFirstOutput,
            idleMs: unanswered.idleMs,
            timedOut: unanswered.timedOut,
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

describe('qaap-transcript-stream-health live stream rule (client never fails a live turn)', () => {
    const FOUR_MINUTES_MS = 240_000;

    // (a) SSE alive + backend streaming + no output for 4 minutes: slow, not failed.
    it('(a) a live stream with no output for 4 minutes shows the slow notice, no failure card, no automatic resend', () => {
        const health = resolveTranscriptStreamHealth({
            streaming: true,
            lastProgressAtMs: 0,
            lastTransportEventAtMs: FOUR_MINUTES_MS - 10_000, // heartbeat every 25 s, last one 10 s ago
            segments: [],
            now: FOUR_MINUTES_MS,
        });
        expect(health.sseStale).to.equal(false);
        expect(health.timedOut).to.equal(false);
        expect(health.timeoutCause).to.equal(undefined);
        expect(health.awaitingFirstOutput).to.equal(true);
        expect(health.slowFirstOutput).to.equal(true);
        expect(health.stalled).to.equal(true);
        expect(shouldAutoRetryTranscriptFirstOutput({
            streaming: true,
            awaitingFirstOutput: health.awaitingFirstOutput,
            idleMs: health.idleMs,
            timedOut: health.timedOut,
        })).to.equal(false);
        const slowAgentReply = resolveTranscriptStreamingActivityFromSegments([], {
            stalled: health.stalled,
            timedOut: health.timedOut,
            slowFirstOutput: health.slowFirstOutput,
        });
        expect(slowAgentReply.kind).to.equal('slow-start');
    });

    it('(a) a live stream with a quiet mid-turn agent for 4 minutes is stalled, never timed out', () => {
        const health = resolveTranscriptStreamHealth({
            streaming: true,
            lastProgressAtMs: 0,
            lastTransportEventAtMs: FOUR_MINUTES_MS - 10_000,
            segments: [{ type: 'thinking', content: 'plan' }],
            now: FOUR_MINUTES_MS,
        });
        expect(health.timedOut).to.equal(false);
        expect(health.stalled).to.equal(true);
    });

    // (b) SSE stale + no output: the failure or timeout still shows, as before.
    it('(b) a stale stream with no output still times out at the first-output budget', () => {
        const base = { streaming: true, lastProgressAtMs: 0, segments: [] };
        // Last transport event 46 s before the check point: the stream is stale.
        const beforeBudget = resolveTranscriptStreamHealth({
            ...base,
            lastTransportEventAtMs: 44_000,
            now: TRANSCRIPT_STREAM_FIRST_OUTPUT_TIMEOUT_MS - 1,
        });
        expect(beforeBudget.sseStale).to.equal(true);
        expect(beforeBudget.timedOut).to.equal(false);
        const atBudget = resolveTranscriptStreamHealth({
            ...base,
            lastTransportEventAtMs: 44_000,
            now: TRANSCRIPT_STREAM_FIRST_OUTPUT_TIMEOUT_MS,
        });
        expect(atBudget.sseStale).to.equal(true);
        expect(atBudget.timedOut).to.equal(true);
        expect(atBudget.timeoutCause).to.equal('sse_disconnected');
    });

    it('(b) a stale stream with a mid-turn agent times out at the semantic budget', () => {
        const health = resolveTranscriptStreamHealth({
            streaming: true,
            lastProgressAtMs: 0,
            lastTransportEventAtMs: 0,
            segments: [{ type: 'thinking', content: 'plan' }],
            now: TRANSCRIPT_STREAM_TIMEOUT_MS,
        });
        expect(health.sseStale).to.equal(true);
        expect(health.timedOut).to.equal(true);
        expect(health.timeoutCause).to.equal('sse_disconnected');
    });

    // (c) backend reports failed: the error is immediate, no threshold involved.
    it('(c) a turn the backend reports failed is not streaming, so no timeout waits and the error shows at once', () => {
        const failedConv = { id: 'conv-1', status: 'failed', messages: [] } as unknown as QaapAgentConversationDTO;
        const effective = resolveTranscriptEffectiveStatus(failedConv);
        expect(effective).to.equal('failed');
        // Even with a live stream and an idle clock far past every budget, nothing waits.
        const health = resolveTranscriptStreamHealth({
            streaming: effective === 'streaming',
            lastProgressAtMs: 0,
            lastTransportEventAtMs: FOUR_MINUTES_MS * 3,
            segments: [],
            now: FOUR_MINUTES_MS * 3,
        });
        expect(health.timedOut).to.equal(false);
        expect(health.stalled).to.equal(false);
        expect(health.slowFirstOutput).to.equal(false);
    });
});
