// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/** The looping animations written for the grid. */
export const QAAP_GRID_ANIMATIONS: ReadonlySet<string> = new Set([
    'qaap-border-beam-spin',
    'qaap-border-beam-counter-spin',
    'qaap-border-beam-hue',
    'qaap-setup-letter-shimmer',
    'qaap-setup-letter-shimmer-real',
    'qaap-work-hub-conversation-tab-pulse',
    'theia-mobile-projects-spin',
]);

/**
 * Puts every grid animation on the document timeline's origin, so that their steps fall on the same
 * instants: animations started at arbitrary moments would take turns and fill every frame again.
 * A loop's phase is arbitrary anyway; delays between elements (the letter wave) are kept.
 *
 * @returns a function that stops listening.
 */
export function alignQaapAnimationsToGrid(doc: Document): () => void {
    const align = (event: Event): void => {
        const { animationName, target } = event as AnimationEvent;
        if (!QAAP_GRID_ANIMATIONS.has(animationName)) {
            return;
        }
        // `subtree` includes the target's pseudo-elements.
        for (const animation of (target as Element).getAnimations?.({ subtree: true }) ?? []) {
            if ((animation as CSSAnimation).animationName === animationName && animation.startTime !== 0) {
                animation.startTime = 0;
            }
        }
    };
    doc.addEventListener('animationstart', align, true);
    return () => doc.removeEventListener('animationstart', align, true);
}
