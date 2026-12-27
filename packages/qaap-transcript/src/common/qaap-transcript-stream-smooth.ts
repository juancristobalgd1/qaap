// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Token smoothing for streaming transcript text: SSE deltas arrive in bursts, but revealing
 * them at a steady pace reads faster and avoids layout jumps. The reveal rate adapts to the
 * backlog so the visible text always catches up to the wire within {@link STREAM_SMOOTH_CATCH_UP_MS}.
 */

/** Floor reveal speed so short tails never crawl. */
export const STREAM_SMOOTH_MIN_CHARS_PER_SECOND = 120;

/** The visible text catches up to the latest received chunk within this window. */
export const STREAM_SMOOTH_CATCH_UP_MS = 350;

/**
 * Backlogs beyond this jump straight to the end (tab restore, huge paste-like chunks).
 *
 * Kept well above a typical agent burst (~1–2k chars): the reveal rate is
 * `backlog / STREAM_SMOOTH_CATCH_UP_MS`, so every backlog under this cap still converges
 * within the same catch-up window — the cap only decides whether the text *paces* there or
 * *snaps* there. Cutting in at burst size made ordinary streaming visibly jump.
 */
export const STREAM_SMOOTH_MAX_LAG_CHARS = 6000;

/**
 * Next reveal length for a smoothing tick.
 *
 * Monotonic (never reveals less than `revealed`), clamps to `targetLength`, jumps when the
 * backlog exceeds {@link STREAM_SMOOTH_MAX_LAG_CHARS}, and otherwise advances at
 * `max(minRate, backlog / catchUpWindow)` so pace stays steady yet bounded.
 */
export function nextStreamSmoothRevealLength(
    revealed: number,
    targetLength: number,
    elapsedMs: number,
): number {
    if (targetLength <= revealed) {
        return targetLength;
    }
    const backlog = targetLength - revealed;
    if (backlog > STREAM_SMOOTH_MAX_LAG_CHARS) {
        return targetLength;
    }
    const charsPerSecond = Math.max(
        STREAM_SMOOTH_MIN_CHARS_PER_SECOND,
        backlog * (1000 / STREAM_SMOOTH_CATCH_UP_MS),
    );
    const step = Math.max(1, Math.round(charsPerSecond * Math.max(0, elapsedMs) / 1000));
    return Math.min(targetLength, revealed + step);
}

/** Smoothing renders at most this often (~30 a second): each render lays out the tail and rescans the message. */
export const STREAM_SMOOTH_FRAME_MS = 33;

/** The slowest cadence a device that cannot keep up is backed off to. */
export const STREAM_SMOOTH_MAX_FRAME_MS = 100;

/** A first frame arriving later than this after a render means that render did not fit the budget. */
const STREAM_SMOOTH_SLOW_RENDER_MS = 50;

/** Time between smoothing renders, given how long the previous one kept the next frame waiting. */
export function nextStreamSmoothFrameMs(blockedMs: number): number {
    return blockedMs > STREAM_SMOOTH_SLOW_RENDER_MS
        ? Math.min(STREAM_SMOOTH_MAX_FRAME_MS, blockedMs * 2)
        : STREAM_SMOOTH_FRAME_MS;
}
