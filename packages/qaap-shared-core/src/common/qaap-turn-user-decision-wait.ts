// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * A turn that is waiting for the USER, not for the agent.
 *
 * Sending a task into a workspace with uncommitted changes makes the server refuse the create (409
 * `dirty_workspace`) and the client ask "Cancel / Continue here / Start clean" before the agent starts. The
 * transcript already shows the optimistic "working" turn while that card is open, and its no-progress
 * watchdog used to read the wait as the agent's silence: after a few minutes it put up "The agent didn't
 * respond in time" with Cancel / Retry, blaming the agent for a decision that was the user's.
 *
 * While at least one such wait is open the watchdog stays quiet (like for a pending tool approval). The
 * caller restarts the progress clock when the user has decided (the agent only starts for real then), see
 * `createWithDirtyWorkspaceDecision`. The state is per page, which is enough because the card is modal.
 */
let openWaits = 0;

/**
 * Marks the start of a wait for a user decision. Returns the function that ends it; calling it more than
 * once ends the wait only once.
 */
export function beginTurnUserDecisionWait(): () => void {
    openWaits++;
    let ended = false;
    return () => {
        if (ended) {
            return;
        }
        ended = true;
        openWaits = Math.max(0, openWaits - 1);
    };
}

/** Whether a turn is currently waiting for a decision only the user can give. */
export function isTurnUserDecisionPending(): boolean {
    return openWaits > 0;
}

/** Forgets every wait (tests). */
export function resetTurnUserDecisionWait(): void {
    openWaits = 0;
}
